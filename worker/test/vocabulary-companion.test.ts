import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DESIRED_RETENTION,
  PARAMETERS_VERSION,
  PARAMETER_FINGERPRINT,
  SCHEDULER_KIND,
  SCHEDULER_VERSION,
} from "../src/domain/scheduling";
import { encodeReal } from "../src/domain/snapshot";
import { normalizeReverseAnswer } from "../src/domain/routing";
import type { SnapshotCard, SnapshotV2 } from "../src/domain/snapshot";
import { TELEGRAM_PHOTO_TIMEOUT_MS } from "../src/integrations/telegram";

const VISUAL_INTENT = {
  senseIndex: 0,
  category: "object",
  query: "street object",
  description: "An object beside a paved street.",
} as const;

const PROVIDER_VISUAL = {
  sense_index: 0,
  category: "object",
  query: "street object",
  description: "An object beside a paved street.",
} as const;

const LONG_VISUAL_SENSES = Array.from({ length: 6 }, (_value, index) => ({
  part_of_speech: "noun",
  definition: `an object beside a street in sense ${index}. ${"Solid ".repeat(70)}`.trim(),
  example_sentence: `The object remained beside the street. ${"Nearby ".repeat(60)}`.trim(),
}));

function message(updateId: number, text: string, receivedAt = "2026-07-23T04:00:00Z") {
  return {
    updateId,
    messageId: updateId,
    chatId: "123456",
    senderId: "123456",
    text,
    receivedAt,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function newCard(
  id: number,
  entryId: number,
  senseId: number | null,
  direction: "forward" | "reverse",
  createdAt: string,
): SnapshotCard {
  return {
    id,
    entryId,
    senseId,
    direction,
    state: "new",
    stability: null,
    difficulty: null,
    dueAt: createdAt,
    effectiveDueAt: createdAt,
    lastReviewAt: null,
    repetitions: 0,
    lapses: 0,
    schedulerKind: SCHEDULER_KIND,
    schedulerVersion: SCHEDULER_VERSION,
    parametersVersion: PARAMETERS_VERSION,
    parameterFingerprint: PARAMETER_FINGERPRINT,
    desiredRetention: encodeReal(DESIRED_RETENTION),
    introducedLocalDate: null,
    buriedUntilLocalDate: null,
    createdAt,
  };
}

/** A library of `count` single-sense entries, each with both card directions. */
function library(count: number): SnapshotV2 {
  const entries: SnapshotV2["entries"][number][] = [];
  const senses: SnapshotV2["senses"][number][] = [];
  const cards: SnapshotCard[] = [];
  for (let index = 1; index <= count; index += 1) {
    const dateAdded = `2026-06-${String(index).padStart(2, "0")}T00:00:00Z`;
    entries.push({
      id: index,
      displayText: `word-${index}`,
      normalizedText: `word-${index}`,
      dateAdded,
      lastReviewed: null,
      reviewStatus: "new",
    });
    senses.push({
      id: index,
      entryId: index,
      definition: `definition ${index}`,
      partOfSpeech: "noun",
      exampleSentence: `Example ${index}.`,
      sourceContext: null,
      dateAdded,
    });
    cards.push(newCard(index * 2 - 1, index, null, "forward", dateAdded));
    cards.push(newCard(index * 2, index, index, "reverse", dateAdded));
  }
  return {
    formatVersion: 2,
    entries,
    senses,
    reviewEvents: [],
    testSessions: [],
    testQuestions: [],
    cards,
    studySessions: [],
    studyQueue: [],
    studyPrompts: [],
    deliveryAttempts: [],
    answerDrafts: [],
    reviewAttempts: [],
  };
}

interface Transport {
  readonly keyboards: { messageId: number; buttons: { text: string; callback_data: string }[] }[];
  readonly sent: string[];
  readonly textAttempts: string[];
  readonly photos: { readonly photo: string; readonly caption: string }[];
  readonly sequence: string[];
  readonly modelCalls: () => number;
  readonly wikimediaCalls: () => number;
  readonly photoCalls: () => number;
  readonly holdWikimedia: () => void;
  readonly waitForWikimedia: () => Promise<void>;
  readonly waitForPhoto: () => Promise<void>;
  readonly releaseWikimedia: () => void;
  readonly textFailureCalls: Set<number>;
  photoGate: Promise<void> | null;
  textGate: Promise<void> | null;
  telegramFailAfterCall: number | null;
  telegramFails: boolean;
  modelStatus: number;
  evaluation: { grade: string; feedback: string };
  definitionVisual: unknown;
  selectionVisual: unknown;
  imageSelection: number | null;
  openverseMode: "empty" | "success";
  definitionSenses: readonly {
    readonly part_of_speech: string;
    readonly definition: string;
    readonly example_sentence: string;
  }[] | null;
  wikimediaMode: "empty" | "success" | "malformed" | "reject";
  telegramPhotoMode:
    | "success"
    | "api-reject"
    | "reject-file-id"
    | "rate-limit"
    | "malformed"
    | "missing-photo"
    | "fetch-reject"
    | "timeout";
}

/** Stub model, image catalogues, and Telegram while recording delivery order. */
function transport(): Transport {
  const sent: string[] = [];
  const textAttempts: string[] = [];
  const photos: { photo: string; caption: string }[] = [];
  const sequence: string[] = [];
  let modelCalls = 0;
  let wikimediaCalls = 0;
  let photoCalls = 0;
  let messageId = 1_000;
  let textCall = 0;
  let wikimediaGate: Promise<void> | null = null;
  let releaseWikimedia = (): void => {};
  let resolveWikimediaStarted = (): void => {};
  const wikimediaStarted = new Promise<void>((resolve) => {
    resolveWikimediaStarted = resolve;
  });
  let resolvePhotoStarted = (): void => {};
  const photoStarted = new Promise<void>((resolve) => {
    resolvePhotoStarted = resolve;
  });
  const state: Transport = {
    keyboards: [],
    sent,
    textAttempts,
    photos,
    sequence,
    modelCalls: () => modelCalls,
    wikimediaCalls: () => wikimediaCalls,
    photoCalls: () => photoCalls,
    holdWikimedia: () => {
      wikimediaGate = new Promise<void>((resolve) => {
        releaseWikimedia = resolve;
      });
    },
    releaseWikimedia: () => releaseWikimedia(),
    waitForWikimedia: () => wikimediaStarted,
    waitForPhoto: () => photoStarted,
    textFailureCalls: new Set<number>(),
    photoGate: null,
    textGate: null,
    telegramFails: false,
    telegramFailAfterCall: null,
    modelStatus: 200,
    evaluation: { grade: "correct", feedback: "Accurate." },
    definitionVisual: undefined,
    selectionVisual: null,
    imageSelection: 0,
    openverseMode: "empty",
    definitionSenses: null,
    wikimediaMode: "empty",
    telegramPhotoMode: "success",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/responses") || url.includes("/chat/completions")) {
        modelCalls += 1;
        if (state.modelStatus !== 200) return jsonResponse({}, state.modelStatus);
        const body = JSON.parse(init!.body as string) as {
          input?: unknown;
          messages?: { content: unknown }[];
        };
        const userContent = body.input ?? body.messages?.[1]?.content;
        const imageRequest = Array.isArray(userContent);
        const user = typeof userContent === "string" ? JSON.parse(userContent) as Record<string, unknown> : {};
        const senses = state.definitionSenses ?? [{
          part_of_speech: "noun",
          definition: state.definitionVisual === undefined
            ? "a street"
            : "an object beside a street",
          example_sentence: state.definitionVisual === undefined
            ? "The street was quiet."
            : "The object stood beside the street.",
        }];
        const content = imageRequest ? JSON.stringify({ index: state.imageSelection })
          : !Object.hasOwn(user, "senses")
          ? JSON.stringify({
              senses,
              ...(state.definitionVisual === undefined
                ? {}
                : { visual: state.definitionVisual }),
            })
          : !Object.hasOwn(user, "answer_text")
            ? JSON.stringify({ visual: state.selectionVisual })
            : JSON.stringify(state.evaluation);
        return url.includes("/responses")
          ? jsonResponse({
              output: [{
                type: "message",
                content: [{ type: "output_text", text: content }],
              }],
            })
          : jsonResponse({ choices: [{ message: { content } }] });
      }
      if (url.startsWith("https://commons.wikimedia.org/")) {
        resolveWikimediaStarted();
        wikimediaCalls += 1;
        sequence.push("wikimedia");
        if (state.wikimediaMode === "reject") throw new TypeError("Commons unavailable");
        if (wikimediaGate !== null) await wikimediaGate;
        if (state.wikimediaMode === "malformed") return new Response("{", { status: 200 });
        if (state.wikimediaMode !== "success") {
          return jsonResponse({ batchcomplete: true, query: { pages: [] } });
        }
        return jsonResponse({
          batchcomplete: true,
          query: {
            pages: [{
              pageid: 1,
              ns: 6,
              index: 1,
              title: "File:Street object.jpg",
              imageinfo: [{
                thumburl:
                  "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a2/Street_object.jpg/1280px-Street_object.jpg",
                thumbwidth: 1_280,
                thumbheight: 853,
                mime: "image/jpeg",
                descriptionurl:
                  "https://commons.wikimedia.org/wiki/File:Street_object.jpg",
                extmetadata: {
                  Artist: { value: "Jane Smith" },
                  Credit: { value: "Own work" },
                  ImageDescription: { value: "An object beside a paved street." },
                  LicenseShortName: { value: "CC BY-SA 4.0" },
                  LicenseUrl: {
                    value: "https://creativecommons.org/licenses/by-sa/4.0/",
                  },
                  UsageTerms: {
                    value: "Creative Commons Attribution-Share Alike 4.0",
                  },
                  Copyrighted: { value: "True" },
                  Restrictions: { value: "" },
                },
              }],
            }],
          },
        });
      }
      if (url.startsWith("https://api.openverse.org/")) {
        return jsonResponse({ results: state.openverseMode === "empty" ? [] : [{
          id: "3b6d770b-675b-40ca-8535-ba9c084bbb11",
          title: "Street object",
          creator: "Jane Smith",
          source: "flickr",
          foreign_landing_url: "https://www.flickr.com/photos/example/123",
          license: "by",
          license_version: "4.0",
          license_url: "https://creativecommons.org/licenses/by/4.0/",
          mature: false,
          width: 1024,
          height: 768,
          tags: [{ name: "street" }],
        }] });
      }
      const body = JSON.parse(init!.body as string) as {
        text?: string;
        photo?: string;
        caption?: string;
        reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] };
      };
      if (url.endsWith("/sendPhoto")) {
        photoCalls += 1;
        sequence.push("photo");
        resolvePhotoStarted();
        if (state.photoGate !== null) await state.photoGate;
        if (state.telegramPhotoMode === "fetch-reject") {
          throw new TypeError("Telegram unavailable");
        }
        if (state.telegramPhotoMode === "timeout") {
          return new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (signal?.aborted === true) reject(signal.reason);
            else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        if (state.telegramPhotoMode === "malformed") return new Response("{", { status: 200 });
        if (state.telegramPhotoMode === "reject-file-id" && body.photo === "photo-file") {
          return jsonResponse({ ok: false });
        }
        if (state.telegramPhotoMode === "api-reject") return jsonResponse({ ok: false });
        if (state.telegramPhotoMode === "rate-limit") {
          return jsonResponse({ ok: false, parameters: { retry_after: 40 } }, 429);
        }
        if (state.telegramPhotoMode === "missing-photo") {
          return jsonResponse({ ok: true, result: { message_id: ++messageId } });
        }
        photos.push({ photo: body.photo!, caption: body.caption! });
        return jsonResponse({
          ok: true,
          result: {
            message_id: ++messageId,
            photo: [{
              file_id: "photo-file",
              file_unique_id: "unique-photo",
              width: 1_280,
              height: 853,
            }],
          },
        });
      }
      textCall += 1;
      textAttempts.push(body.text!);
      if (state.textGate !== null) await state.textGate;
      sequence.push("text");
      if (
        state.telegramFails ||
        (state.telegramFailAfterCall !== null && textCall >= state.telegramFailAfterCall) ||
        state.textFailureCalls.has(textCall)
      ) {
        return jsonResponse({ ok: false });
      }
      sent.push(body.text!);
      messageId += 1;
      if (body.reply_markup) {
        state.keyboards.push({ messageId, buttons: body.reply_markup.inline_keyboard.flat() });
      }
      return jsonResponse({ ok: true, result: { message_id: messageId } });
    }),
  );
  return state;
}

async function drain(stub: DurableObjectStub, limit = 12): Promise<void> {
  for (let attempt = 0; attempt < limit; attempt += 1) {
    if (!(await runDurableObjectAlarm(stub))) return;
  }
}

function companion(name: string) {
  return env.VOCABULARY.getByName(`${name}-${crypto.randomUUID()}`);
}

// Review queues are shuffled; an identity shuffle keeps prompt order assertable.
beforeEach(() => {
  vi.setSystemTime(Date.now() + 3_600_000);
  vi.spyOn(Math, "random").mockReturnValue(0.999999);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("VocabularyCompanion capture", () => {
  it("deduplicates updates, coalesces equivalent captures, and projects both card directions", async () => {
    const io = transport();
    const stub = companion("coalesce");

    expect(await stub.enqueueTelegramUpdate(message(1, "Straße"))).toBe("enqueued");
    expect(await stub.enqueueTelegramUpdate(message(1, "Straße"))).toBe("duplicate");
    expect(await stub.enqueueTelegramUpdate(message(2, "  STRASSE  "))).toBe("enqueued");
    await drain(stub);

    expect(io.modelCalls()).toBe(1);
    expect(io.sent).toHaveLength(2);
    const exported = (await stub.exportSnapshot())!;
    expect(exported.entries).toHaveLength(1);
    expect(exported.cards.map((card) => [card.direction, card.senseId])).toEqual([
      ["forward", null],
      ["reverse", exported.senses[0]!.id],
    ]);
    expect(await stub.summary()).toMatchObject({ entries: 1, senses: 1, pendingInbox: 0, failedInbox: 0 });
  });

  it("keeps one leader photo association through retries and eviction while duplicates stay null", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.telegramFails = true;
    const stub = companion("photo-entry-lifecycle");

    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await stub.enqueueTelegramUpdate(message(2, " street "));
    expect(await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.sql.exec<{
        dedupe_key: string;
        status: string;
        photo_entry_id: number | null;
      }>(
        `SELECT dedupe_key, status, photo_entry_id
         FROM inbox_events ORDER BY id`,
      ))
    )).toEqual([
      { dedupe_key: "telegram:1", status: "pending", photo_entry_id: null },
      { dedupe_key: "telegram:2", status: "waiting", photo_entry_id: null },
    ]);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.sql.exec<{
        dedupe_key: string;
        status: string;
        response_text: string | null;
        photo_entry_id: number | null;
      }>(
        `SELECT dedupe_key, status, response_text, photo_entry_id
         FROM inbox_events ORDER BY id`,
      ))
    )).toEqual([
      expect.objectContaining({
        dedupe_key: "telegram:1",
        status: "ready",
        response_text: expect.stringContaining("✓ Saved."),
        photo_entry_id: 1,
      }),
      expect.objectContaining({
        dedupe_key: "telegram:2",
        status: "ready",
        response_text: expect.stringContaining("✓ Saved."),
        photo_entry_id: null,
      }),
    ]);

    await evictDurableObject(stub);
    expect(await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.sql.exec<{ photo_entry_id: number | null }>(
        "SELECT photo_entry_id FROM inbox_events ORDER BY id",
      ))
    )).toEqual([
      { photo_entry_id: 1 },
      { photo_entry_id: null },
    ]);

    io.telegramFails = false;
    await drain(stub);
    expect(await stub.enqueueTelegramUpdate(message(3, "STREET"))).toBe("enqueued");
    expect(await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.sql.exec<{
        status: string;
        response_text: string | null;
        photo_entry_id: number | null;
      }>(
        `SELECT status, response_text, photo_entry_id
         FROM inbox_events WHERE dedupe_key = 'telegram:3'`,
      ))
    )).toEqual([{
      status: "ready",
      response_text: expect.stringContaining("Already saved."),
      photo_entry_id: null,
    }]);
    await drain(stub);
    expect(await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.sql.exec<{ status: string; photo_entry_id: number | null }>(
        "SELECT status, photo_entry_id FROM inbox_events ORDER BY id",
      ))
    )).toEqual([
      { status: "completed", photo_entry_id: null },
      { status: "completed", photo_entry_id: null },
      { status: "completed", photo_entry_id: null },
    ]);
  });

  it("does not copy a retrying capture's photo entry to an already-saved response", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.telegramFails = true;
    const stub = companion("photo-ready-follower");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    await stub.enqueueTelegramUpdate(message(2, " street "));

    const events = await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.sql.exec<{
        dedupe_key: string;
        response_text: string | null;
        photo_entry_id: number | null;
      }>(
        `SELECT dedupe_key, response_text, photo_entry_id
         FROM inbox_events ORDER BY id`,
      ))
    );
    expect(events[0]).toMatchObject({
      dedupe_key: "telegram:1",
      response_text: expect.stringContaining("✓ Saved."),
      photo_entry_id: 1,
    });
    expect(events[1]).toMatchObject({
      dedupe_key: "telegram:2",
      response_text: expect.stringContaining("Already saved."),
      photo_entry_id: null,
    });
    await runInDurableObject(stub, async (_instance, state) => {
      Array.from(state.storage.sql.exec(
        `UPDATE inbox_events
         SET status = 'completed', response_text = NULL, photo_entry_id = NULL
         WHERE status = 'ready'`,
      ));
      await state.storage.deleteAlarm();
    });
  });

  it("clears photo entry ids on generic and terminal delivery failures", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.telegramFails = true;
    const stub = companion("photo-entry-failures");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_instance, state) => {
      Array.from(state.storage.sql.exec(
        "UPDATE inbox_events SET attempt_count = 9 WHERE dedupe_key = 'telegram:1'",
      ));
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    await stub.enqueueTelegramUpdate(message(2, "Another street"));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `UPDATE inbox_events
         SET payload = '{', photo_entry_id = 1
         WHERE dedupe_key = 'telegram:2'`,
      );
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);

    expect(await runInDurableObject(stub, (_instance, state) =>
      Array.from(state.storage.sql.exec<{
        dedupe_key: string;
        status: string;
        photo_entry_id: number | null;
      }>(
        `SELECT dedupe_key, status, photo_entry_id
         FROM inbox_events ORDER BY id`,
      ))
    )).toEqual([
      { dedupe_key: "telegram:1", status: "failed", photo_entry_id: null },
      { dedupe_key: "telegram:2", status: "failed", photo_entry_id: null },
    ]);
  });

  it("keeps imported senses while pruning untouched reverse cards to three diverse meanings", async () => {
    const stub = companion("reverse-cap-import");
    const snapshot = library(1);
    const dateAdded = snapshot.entries[0]!.dateAdded;
    const definitions = [
      ["noun", "a place that stores money for customers", "She deposited her pay at the bank."],
      ["noun", "a business that stores money for customers", "The bank approved the loan."],
      ["noun", "the sloping land beside a river", "They picnicked on the river bank."],
      ["verb", "to tilt an aircraft during a turn", "The pilot banked left."],
      ["noun", "an organization that stores money for customers", "The bank safeguards deposits."],
    ] as const;
    const senses: SnapshotV2["senses"] = definitions.map(
      ([partOfSpeech, definition, exampleSentence], index) => ({
        id: index + 1,
        entryId: 1,
        definition,
        partOfSpeech,
        exampleSentence,
        sourceContext: null,
        dateAdded,
      }),
    );
    const cards = [
      newCard(1, 1, null, "forward", dateAdded),
      ...senses.map((sense, index) => newCard(index + 2, 1, sense.id, "reverse", dateAdded)),
    ];

    const summary = await stub.importSnapshot({ ...snapshot, senses, cards });
    const exported = (await stub.exportSnapshot())!;

    expect(summary).toMatchObject({ entries: 1, senses: 5, cards: 4 });
    expect(exported.senses).toHaveLength(5);
    expect(
      exported.cards
        .filter((card) => card.direction === "reverse")
        .map((card) => card.senseId),
    ).toEqual([1, 3, 4]);
  });

  it("prunes existing untouched reverse cards when the Durable Object restarts", async () => {
    const stub = companion("reverse-cap-restart");
    const snapshot = library(1);
    const dateAdded = snapshot.entries[0]!.dateAdded;
    await stub.importSnapshot(snapshot);
    await runInDurableObject(stub, (_instance, state) => {
      for (let senseId = 2; senseId <= 5; senseId += 1) {
        Array.from(
          state.storage.sql.exec(
            `INSERT INTO vocabulary_senses
               (id, entry_id, definition, part_of_speech, example_sentence,
                source_context, date_added)
             VALUES (?, 1, ?, 'noun', ?, NULL, ?)`,
            senseId,
            `legacy definition ${senseId}`,
            `Legacy example ${senseId}.`,
            dateAdded,
          ),
        );
        Array.from(
          state.storage.sql.exec(
            `INSERT INTO vocabulary_cards (
               id, entry_id, sense_id, direction, state, stability, difficulty,
               due_at, effective_due_at, last_review_at, repetitions, lapses,
               scheduler_kind, scheduler_version, parameters_version,
               parameter_fingerprint, desired_retention,
               introduced_local_date, buried_until_local_date, created_at
             )
             SELECT ?, entry_id, ?, 'reverse', state, stability, difficulty,
                    due_at, effective_due_at, last_review_at, repetitions, lapses,
                    scheduler_kind, scheduler_version, parameters_version,
                    parameter_fingerprint, desired_retention,
                    introduced_local_date, buried_until_local_date, created_at
             FROM vocabulary_cards
             WHERE id = 1`,
            senseId + 1,
            senseId,
          ),
        );
      }
      Array.from(state.storage.sql.exec("DELETE FROM maintenance_migrations"));
      expect(
        state.storage.sql.exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM vocabulary_cards WHERE direction = 'reverse'",
        ).one().count,
      ).toBe(5);
    });

    await evictDurableObject(stub);
    const exported = (await stub.exportSnapshot())!;

    expect(exported.senses).toHaveLength(5);
    expect(exported.cards.filter((card) => card.direction === "reverse")).toHaveLength(3);
  });
});

describe("VocabularyCompanion optional photo delivery", () => {
  it("delivers complete text before one attributed photo for only the coalesced leader", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("photo-happy-path");

    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await stub.enqueueTelegramUpdate(message(2, " street "));
    await drain(stub);
    await io.waitForPhoto();
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));

    expect(io.sent).toHaveLength(2);
    expect(io.sequence.indexOf("text")).toBeLessThan(io.sequence.indexOf("photo"));
    expect(io.wikimediaCalls()).toBe(1);
    expect(io.photoCalls()).toBe(1);
    expect(io.photos[0]).toEqual({
      photo:
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a2/Street_object.jpg/1280px-Street_object.jpg",
      caption: expect.stringMatching(
        /^An object beside a paved street\.\n\n[\s\S]*License: CC BY-SA 4\.0[\s\S]*Source: Wikimedia Commons/u,
      ),
    });
    expect(await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{
        photo_url: string | null;
        caption: string | null;
        source_url: string | null;
        telegram_file_id: string | null;
        telegram_file_unique_id: string | null;
      }>(
        `SELECT photo_url, caption, source_url, telegram_file_id, telegram_file_unique_id
         FROM vocabulary_entry_images`,
      ).one()
    )).toMatchObject({
      photo_url:
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a2/Street_object.jpg/1280px-Street_object.jpg",
      caption: io.photos[0]!.caption,
      source_url: "https://commons.wikimedia.org/wiki/File:Street_object.jpg",
      telegram_file_id: "photo-file",
      telegram_file_unique_id: "unique-photo",
    });

    await stub.enqueueTelegramUpdate(message(3, "STREET"));
    await drain(stub);
    expect(io.sent).toHaveLength(3);
    expect(io.wikimediaCalls()).toBe(1);
    expect(io.photoCalls()).toBe(1);
  });

  it.each([
    ["correct", "Good"],
    ["partial", "Hard"],
    ["incorrect", null],
  ] as const)(
    "sends a persisted image after a fresh %s evaluation, never with its prompt or rating",
    async (grade, rating) => {
      const io = transport();
      io.definitionVisual = PROVIDER_VISUAL;
      io.wikimediaMode = "success";
      io.evaluation = { grade, feedback: `${grade} feedback.` };
      const stub = companion(`study-photo-${grade}`);

      await stub.enqueueTelegramUpdate(message(1, "Street"));
      await drain(stub);
      await vi.waitFor(() => expect(io.photos).toHaveLength(1));
      const caption = io.photos[0]!.caption;

      await stub.enqueueTelegramUpdate(message(2, "/review", "2030-07-23T04:01:00Z"));
      await drain(stub);
      expect(io.sent.at(-1)).toContain("What does 'Street' mean?");
      expect(io.photos).toHaveLength(1);
      io.sequence.length = 0;

      await stub.enqueueTelegramUpdate(
        message(3, "an object beside a street", "2030-07-23T04:02:00Z"),
      );
      await drain(stub);
      await vi.waitFor(() => expect(io.photos).toHaveLength(2));
      expect(io.photos[1]).toEqual({ photo: "photo-file", caption });
      expect(io.wikimediaCalls()).toBe(1);

      if (rating !== null) {
        expect(io.sequence).toEqual(["text", "photo", "text"]);
        expect(io.sent.at(-2)).toContain(`Grade: ${grade === "correct" ? "Correct" : "Partial"}`);
        expect(io.sent.at(-2)).not.toContain("Choose effort:");
        expect(io.sent.at(-1)).toMatch(/^Choose effort:/u);
        expect(io.sent.at(-1)).toContain(rating);
        expect(io.sent.at(-1)).not.toContain("Grade:");
        await stub.enqueueTelegramUpdate(message(4, rating, "2030-07-23T04:03:00Z"));
        await drain(stub);
        expect(io.photos).toHaveLength(2);
      }
    },
  );

  it("keeps effort choices last after a slow rejected image and a retried choice message", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("study-effort-after-image-failure");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    await stub.enqueueTelegramUpdate(message(2, "/review", "2030-07-23T04:01:00Z"));
    await drain(stub);

    io.telegramPhotoMode = "api-reject";
    vi.spyOn(console, "error").mockImplementation(() => {});
    let releasePhoto!: () => void;
    io.photoGate = new Promise<void>((resolve) => { releasePhoto = resolve; });
    await stub.enqueueTelegramUpdate(
      message(3, "an object beside a street", "2030-07-23T04:02:00Z"),
    );
    const feedbackAlarm = runDurableObjectAlarm(stub);
    await vi.waitFor(() => expect(io.photoCalls()).toBe(2));
    expect(io.sent.at(-1)).toContain("Grade: Correct");
    expect(io.sent.at(-1)).not.toContain("Choose effort:");
    releasePhoto();
    expect(await feedbackAlarm).toBe(true);
    expect(io.photoCalls()).toBe(3);
    expect(io.sent.at(-1)).not.toContain("Choose effort:");

    io.telegramFails = true;
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await evictDurableObject(stub);
    io.telegramFails = false;
    await drain(stub);
    expect(io.sent.at(-1)).toMatch(/^Choose effort:/u);
    expect(io.sent.at(-1)).not.toContain("Grade:");
    expect(io.sent.filter((text) => text.includes("Grade: Correct"))).toHaveLength(1);
    expect(io.photoCalls()).toBe(3);

    await stub.enqueueTelegramUpdate(message(4, "Good", "2030-07-23T04:03:00Z"));
    await drain(stub);
    expect((await stub.exportSnapshot())?.reviewAttempts).toMatchObject([
      { rating: "good", evaluatorGrade: "correct" },
    ]);
  });

  it("keeps effort choices when a pending reply prevents accepting a typed rating", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("pending-rating");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    await stub.enqueueTelegramUpdate(message(2, "/review", "2030-07-23T04:01:00Z"));
    await drain(stub);
    let release!: () => void;
    io.photoGate = new Promise<void>(resolve => { release = resolve; });
    await stub.enqueueTelegramUpdate(message(3, "an object beside a street", "2030-07-23T04:02:00Z"));
    const alarm = runDurableObjectAlarm(stub);
    await vi.waitFor(() => expect(io.photoCalls()).toBe(2));
    await stub.enqueueTelegramUpdate(message(4, "ok", "2030-07-23T04:02:01Z"));
    await stub.enqueueTelegramUpdate(message(5, "good", "2030-07-23T04:02:02Z"));
    release();
    await alarm;
    await drain(stub);
    expect(io.sent).toContain("Choose effort: Hard or Good or Easy.");
    expect(io.keyboards.at(-1)?.buttons.map(button => button.text)).toEqual(["Hard", "Good", "Easy"]);
    expect((await stub.exportSnapshot())?.reviewAttempts).toEqual([]);
  });

  it("honors a photo rate limit without invalidating the cached receipt or retrying the URL", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("photo-retry-after");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    await stub.enqueueTelegramUpdate(message(2, "/review", "2030-07-23T04:01:00Z"));
    await drain(stub);
    io.telegramPhotoMode = "rate-limit";
    await stub.enqueueTelegramUpdate(message(3, "idk", "2030-07-23T04:02:00Z"));
    const start = Date.now();
    await runDurableObjectAlarm(stub);
    expect(io.photoCalls()).toBe(2);
    expect(await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT telegram_file_id FROM vocabulary_entry_images").one().telegram_file_id
    )).toBe("photo-file");
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()))
      .toBeGreaterThanOrEqual(start + 40_000);
    await runDurableObjectAlarm(stub);
    expect(io.sent.at(-1)).toContain("Grade: Incorrect");
    vi.setSystemTime(start + 40_001);
    await drain(stub);
    expect(io.sent.at(-1)).toContain("What does 'Street' mean?");
  });

  it("sends the next question after deletion of the illustrated entry between chunks", async () => {
    const io = transport();
    const stub = companion("delete-between-chunks");
    const initial = library(2);
    await stub.importSnapshot({
      ...initial,
      senses: [{ ...initial.senses[0]!, definition: "An object beside a paved street." }, initial.senses[1]!],
    });
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`INSERT INTO vocabulary_entry_images
        (entry_id, sense_id, category, query, description, origin, created_at, updated_at)
        VALUES (1, 1, 'object', 'street object', 'An object beside a paved street.', 'capture',
                '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z')`);
    });
    io.wikimediaMode = "success";
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(2, "idk"));
    await runDurableObjectAlarm(stub);
    expect(io.sent.at(-1)).toContain("Grade: Incorrect");
    expect(io.sent.at(-1)).not.toContain("word-2");
    await stub.deleteEntries({ normalizedTexts: ["word-1"] });
    await evictDurableObject(stub);
    io.telegramFails = true;
    await runDurableObjectAlarm(stub);
    expect(await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT status FROM study_prompts").one().status
    )).toBe("prepared");
    io.telegramFails = false;
    await drain(stub);
    expect(io.sent.at(-1)).toContain("What does 'word-2' mean?");
    expect(io.sent.filter(text => text.includes("Grade: Incorrect"))).toHaveLength(1);
    const snapshot = (await stub.exportSnapshot())!;
    expect(snapshot.studyPrompts[0]?.status).toBe("delivered");
    expect(snapshot.deliveryAttempts.at(-1)?.outboundDeliveryId?.split(",").at(-1))
      .toBe(String(io.keyboards.at(-1)?.messageId));
  });

  it("accepts a rating sent after the grade arrives but before the image and effort choices", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("study-rating-mid-reveal");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    await stub.enqueueTelegramUpdate(message(2, "/review", "2030-07-23T04:01:00Z"));
    await drain(stub);

    let releasePhoto!: () => void;
    io.photoGate = new Promise<void>((resolve) => { releasePhoto = resolve; });
    await stub.enqueueTelegramUpdate(
      message(3, "an object beside a street", "2030-07-23T04:02:00Z"),
    );
    const feedbackAlarm = runDurableObjectAlarm(stub);
    await vi.waitFor(() => expect(io.photoCalls()).toBe(2));
    expect(io.sent.at(-1)).toContain("Grade: Correct");

    // The user has read the grade and answers while the image is still uploading.
    await stub.enqueueTelegramUpdate(message(4, "good", "2030-07-23T04:02:01Z"));
    releasePhoto();
    await feedbackAlarm;
    await drain(stub);

    const rated = io.sent.findIndex((text) => text.includes("Rated: Good"));
    expect(rated).toBeGreaterThan(-1);
    expect(io.sent.some((text) => /^Choose effort:/u.test(text))).toBe(false);

    expect(io.sent.some((text) => text.includes("was not delivered"))).toBe(false);
    expect(io.sent.filter((text) => text.includes("Grade: Correct"))).toHaveLength(1);
    expect((await stub.exportSnapshot())?.reviewAttempts).toMatchObject([
      { rating: "good", evaluatorGrade: "correct" },
    ]);
  });

  it.each(["success", "api-reject"] as const)(
    "finishes the previous image before delaying the next review prompt (%s)",
    async (photoMode) => {
      const io = transport();
      io.definitionVisual = PROVIDER_VISUAL;
      io.wikimediaMode = "success";
      const stub = companion(`study-photo-order-${photoMode}`);
      const promptStatus = () => runInDurableObject(stub, (_instance, state) =>
        state.storage.sql.exec<{ status: string }>(
          "SELECT status FROM study_prompts ORDER BY id DESC LIMIT 1",
        ).one().status
      );
      await stub.enqueueTelegramUpdate(message(1, "Street"));
      await drain(stub);
      await vi.waitFor(() => expect(io.photos).toHaveLength(1));
      await stub.enqueueTelegramUpdate(message(2, "/review", "2030-07-23T04:01:00Z"));
      await drain(stub);

      io.telegramPhotoMode = photoMode;
      vi.spyOn(console, "error").mockImplementation(() => {});
      io.sequence.length = 0;
      let releasePhoto!: () => void;
      io.photoGate = new Promise<void>((resolve) => { releasePhoto = resolve; });
      await stub.enqueueTelegramUpdate(message(3, "idk", "2030-07-23T04:02:00Z"));
      const feedbackAlarm = runDurableObjectAlarm(stub);
      await vi.waitFor(() => expect(io.photoCalls()).toBe(2));
      expect(io.sent.at(-1)).not.toContain("What does 'Street' mean?");
      const photoReleasedAt = Date.now();
      releasePhoto();
      expect(await feedbackAlarm).toBe(true);

      expect(io.sent.at(-1)).toContain("Grade: Incorrect");
      expect(io.sent.at(-1)).not.toContain("What does 'Street' mean?");
      expect(io.sequence).toEqual(photoMode === "success" ? ["text", "photo"] : ["text", "photo", "photo"]);
      expect(await promptStatus()).toBe("prepared");
      const resumeAt = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
      expect(resumeAt).toBeGreaterThanOrEqual(photoReleasedAt);
      expect(resumeAt).toBeLessThan(photoReleasedAt + 1_000);

      // Restart and a failed next-question send must not replay the reveal or image.
      const photoCalls = io.photoCalls();
      await evictDurableObject(stub);
      io.telegramFails = true;
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await promptStatus()).toBe("prepared");
      io.telegramFails = false;
      await drain(stub);
      expect(io.sent.at(-1)).toContain("What does 'Street' mean?");
      expect(io.sent.at(-1)).not.toContain("Grade: Incorrect");
      expect(io.photoCalls()).toBe(photoCalls);
      expect(await promptStatus()).toBe("delivered");
    },
  );

  it("falls back to the persisted URL and refreshes an unusable Telegram file ID", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("study-photo-file-id-fallback");

    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    const first = io.photos[0]!;

    io.telegramPhotoMode = "reject-file-id";
    await stub.enqueueTelegramUpdate(message(2, "/review", "2030-07-23T04:01:00Z"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(
      message(3, "an object beside a street", "2030-07-23T04:02:00Z"),
    );
    await drain(stub);
    await vi.waitFor(() => expect(io.photoCalls()).toBe(3));

    expect(io.photos).toEqual([
      first,
      {
        photo:
          "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a2/Street_object.jpg/1280px-Street_object.jpg",
        caption: first.caption,
      },
    ]);
    expect(io.wikimediaCalls()).toBe(1);
    expect(await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{ telegram_file_id: string | null }>(
        "SELECT telegram_file_id FROM vocabulary_entry_images",
      ).one().telegram_file_id
    )).toBe("photo-file");
  });

  it.each([false, true])("avoids a different reverse sense image (replaced during retry: %s)", async (replace) => {
    const io = transport();
    const stub = companion("reverse-other-sense");
    const initial = library(5);
    await stub.importSnapshot({
      ...initial,
      senses: [...initial.senses, {
        ...initial.senses[0]!, id: 6, definition: "An object beside a paved street.",
        exampleSentence: "The object stood beside the street.",
      }],
    });
    await stub.enqueueTelegramUpdate(message(1, "/test reverse"));
    await drain(stub);
    expect(io.sent[0]).toContain("definition 1");
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`INSERT INTO vocabulary_entry_images
        (entry_id, sense_id, category, query, description, origin, created_at, updated_at)
        VALUES (1, 6, 'object', 'street object', 'An object beside a paved street.', 'capture',
                '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z')`);
    });
    if (replace) {
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec("UPDATE vocabulary_entry_images SET sense_id = 1");
      });
      io.telegramFails = true;
    }
    await stub.enqueueTelegramUpdate(message(2, "word-1"));
    if (replace) {
      await runDurableObjectAlarm(stub);
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec("UPDATE vocabulary_entry_images SET sense_id = 6");
      });
      await evictDurableObject(stub);
      io.telegramFails = false;
    }
    await drain(stub);
    expect(io.sent.join("\n")).toContain("Grade: Correct");
    expect(io.sent.at(-1)).toContain("Choose effort:");
    expect(io.wikimediaCalls()).toBe(0);
    expect(io.photoCalls()).toBe(0);
  });

  it("backfills a persisted candidate without sending Telegram messages", async () => {
    const io = transport();
    io.selectionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("image-backfill");
    await stub.importSnapshot(library(1));

    await expect(
      stub.backfillImages({ limit: 1, retryFailures: false }),
    ).resolves.toMatchObject({
      processed: 1,
      associated: 1,
      failed: 0,
      status: {
        totalEntries: 1,
        associatedEntries: 1,
        neverAttemptedEntries: 0,
      },
    });

    expect(io.wikimediaCalls()).toBe(1);
    expect(io.sent).toHaveLength(0);
    expect(io.photoCalls()).toBe(0);
    expect(await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec<{
        origin: string;
        photo_url: string | null;
        caption: string | null;
        telegram_file_id: string | null;
      }>(
        `SELECT origin, photo_url, caption, telegram_file_id
         FROM vocabulary_entry_images`,
      ).one()
    )).toMatchObject({
      origin: "backfill",
      photo_url:
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a2/Street_object.jpg/1280px-Street_object.jpg",
      caption: expect.stringContaining("Source: Wikimedia Commons"),
      telegram_file_id: null,
    });
  });

  it.each([
    ["terminal first-chunk failure", false],
    ["terminal partial-send failure", true],
  ])("does not look up an image after %s", async (_label, partial) => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    if (partial) {
      io.definitionSenses = LONG_VISUAL_SENSES;
      io.telegramFailAfterCall = 2;
    } else {
      io.telegramFails = true;
    }
    const stub = companion(`photo-text-failure-${String(partial)}`);

    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub, 12);

    expect(io.wikimediaCalls()).toBe(0);
    expect(io.photoCalls()).toBe(0);
    expect(io.sent).toHaveLength(partial ? 1 : 0);
    expect(await stub.summary()).toMatchObject({ pendingInbox: 0, failedInbox: 1 });
  });

  it("waits through chunk retry and starts the image only after the final chunk succeeds", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.definitionSenses = LONG_VISUAL_SENSES;
    io.wikimediaMode = "success";
    io.textFailureCalls.add(2);
    const stub = companion("photo-chunk-retry");

    await stub.enqueueTelegramUpdate(message(1, "Street"));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(io.wikimediaCalls()).toBe(0);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(io.wikimediaCalls()).toBe(0);

    await drain(stub);
    await io.waitForPhoto();
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    expect(io.textAttempts.length).toBeGreaterThan(io.sent.length);
    expect(io.wikimediaCalls()).toBe(1);
    expect(io.photoCalls()).toBe(1);
  });

  it.each(["empty", "malformed", "reject"] as const)(
    "keeps completed text silent when Wikimedia is %s",
    async (wikimediaMode) => {
      const io = transport();
      io.definitionVisual = PROVIDER_VISUAL;
      io.wikimediaMode = wikimediaMode;
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const stub = companion(`photo-wikimedia-${wikimediaMode}`);

      await stub.enqueueTelegramUpdate(message(1, "Street"));
      await drain(stub);

      expect(io.sent).toHaveLength(1);
      expect(io.photoCalls()).toBe(0);
      expect(await stub.summary()).toMatchObject({ pendingInbox: 0, failedInbox: 0 });
      expect(await runInDurableObject(stub, (_instance, state) =>
        state.storage.sql.exec<{ status: string; attempt_count: number }>(
          "SELECT status, attempt_count FROM inbox_events WHERE dedupe_key = 'telegram:1'",
        ).one()
      )).toEqual({ status: "completed", attempt_count: 0 });
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(JSON.stringify({
        event: "optional_photo_failed",
        eventId: 1,
        stage: "image_search",
        kind: "unavailable",
      })));
      expect(log.mock.calls.flat().join(" ")).not.toMatch(
        /Street|street object|wikimedia\.org\/wiki|creativecommons/u,
      );
    },
  );

  it.each([
    "success",
    "api-reject",
    "malformed",
    "missing-photo",
    "fetch-reject",
  ] as const)(
    "recovers the inbox after Telegram photo %s without a retry or user error",
    async (telegramPhotoMode) => {
      const io = transport();
      io.definitionVisual = PROVIDER_VISUAL;
      io.wikimediaMode = "success";
      io.telegramPhotoMode = telegramPhotoMode;
      vi.spyOn(console, "error").mockImplementation(() => {});
      const stub = companion(`photo-telegram-${telegramPhotoMode}`);

      await stub.enqueueTelegramUpdate(message(1, "Street"));
      await drain(stub);
      await io.waitForPhoto();
      expect(io.photoCalls()).toBe(1);

      io.definitionVisual = undefined;
      await stub.enqueueTelegramUpdate(message(2, "Avenue"));
      await drain(stub);

      expect(io.sent).toHaveLength(2);
      expect(io.photoCalls()).toBe(1);
      expect(await stub.summary()).toMatchObject({ pendingInbox: 0, failedInbox: 0 });
      expect(io.photos).toHaveLength(telegramPhotoMode === "success" ? 1 : 0);
    },
  );

  it("completes optional work and keeps later definitions deliverable", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("photo-queue-recovery");

    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await io.waitForPhoto();
    expect(io.sent).toHaveLength(1);
    expect(io.photos).toHaveLength(1);

    io.definitionVisual = undefined;
    await stub.enqueueTelegramUpdate(message(2, "Avenue"));
    await drain(stub);
    expect(io.sent).toHaveLength(2);
    expect(io.photos[0]!.caption).toMatch(/^An object beside a paved street\./u);
  });

  it("does not replay optional work after completed-state eviction", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "malformed";
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const stub = companion("photo-crash-boundary");

    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    const lookupCalls = io.wikimediaCalls();
    await evictDurableObject(stub);

    expect(await stub.enqueueTelegramUpdate(message(1, "Street"))).toBe("duplicate");
    await stub.enqueueTelegramUpdate(message(2, "STREET"));
    await drain(stub);
    expect(io.wikimediaCalls()).toBe(lookupCalls);
    expect(io.photoCalls()).toBe(0);
  });

  it("times out a hung photo once without changing the delivered text", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    io.telegramPhotoMode = "timeout";
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stub = companion("photo-timeout-recovery");

    await stub.enqueueTelegramUpdate(message(1, "Street"));
    const firstAlarm = runDurableObjectAlarm(stub);
    await io.waitForPhoto();
    await firstAlarm;
    expect(io.sent).toHaveLength(1);
    expect(io.photoCalls()).toBe(1);
    expect(io.photos).toHaveLength(0);
  });

  it("captures and persists an Openverse image when Commons has no picture", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.openverseMode = "success";
    const stub = companion("photo-independent-catalogue");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    expect(io.sequence.indexOf("text")).toBeLessThan(io.sequence.indexOf("photo"));
    expect(io.photos[0]!.photo).toContain("https://api.openverse.org/v1/images/");
    expect(io.photos[0]!.caption).toContain("flickr (via Openverse)");
    const exported = await stub.exportSnapshot();
    expect(exported?.vocabularyEntryImages[0]?.sourceUrl).toBe("https://www.flickr.com/photos/example/123");
    expect(await stub.summary()).toMatchObject({ entries: 1, pendingInbox: 0, failedInbox: 0 });
  });

  it("keeps the saved definition without a photo when the literal image check rejects every candidate", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    io.openverseMode = "success";
    io.imageSelection = null;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const stub = companion("photo-no-literal-candidate");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(io.photos).toEqual([]);
    expect(io.sent).toHaveLength(1);
    expect(await stub.summary()).toMatchObject({ entries: 1, pendingInbox: 0, failedInbox: 0 });
    expect((await stub.exportSnapshot())?.vocabularyEntryImages[0]?.photoUrl).toBeNull();
  });

  it("refreshes existing and missing images across cursor pages without touching study data or sending messages", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("refresh-library-images");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    io.definitionVisual = undefined;
    await stub.enqueueTelegramUpdate(message(2, "Avenue"));
    await drain(stub);
    const before = (await stub.exportSnapshot())!;
    const sentBefore = [...io.sent];
    const photosBefore = [...io.photos];
    io.selectionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "empty";
    io.openverseMode = "success";
    const first = await stub.refreshImages({ afterId: 0, limit: 1 });
    expect(first).toEqual({
      results: [{ entryId: before.entries[0]!.id, status: "refreshed" }],
      nextAfterId: before.entries[0]!.id, done: false,
    });
    const second = await stub.refreshImages({ afterId: first.nextAfterId, limit: 1 });
    expect(second.done).toBe(true);
    expect(second.results).toEqual([{ entryId: before.entries[1]!.id, status: "refreshed" }]);
    const after = (await stub.exportSnapshot())!;
    expect(after.vocabularyEntryImages.map(image => image.sourceUrl)).toEqual([
      "https://www.flickr.com/photos/example/123", "https://www.flickr.com/photos/example/123",
    ]);
    expect(after.vocabularyEntryImages.every(image => image.telegramFileId === null)).toBe(true);
    const { vocabularyEntryImages: _oldImages, imageBackfillAttempts: _oldAttempts, ...oldStudy } = before;
    const { vocabularyEntryImages: _newImages, imageBackfillAttempts: _newAttempts, ...newStudy } = after;
    expect(newStudy).toEqual(oldStudy);
    expect(io.sent).toEqual(sentBefore);
    expect(io.photos).toEqual(photosBefore);
  });

  it("preserves an existing image on provider failure but removes it on an explicit no-literal-image decision", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("refresh-no-literal-image");
    await stub.enqueueTelegramUpdate(message(1, "Street"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    const before = (await stub.exportSnapshot())!;
    io.modelStatus = 400;
    const failed = await stub.refreshImages({ afterId: 0, limit: 1 });
    expect(failed.results[0]?.status).toBe("provider_error");
    expect(failed.done).toBe(true);
    expect((await stub.exportSnapshot())?.vocabularyEntryImages).toEqual(before.vocabularyEntryImages);
    io.modelStatus = 200;
    io.selectionVisual = null;
    expect((await stub.refreshImages({ afterId: 0, limit: 1 })).results[0]?.status).toBe("no_literal_image");
    const after = (await stub.exportSnapshot())!;
    expect(after.vocabularyEntryImages).toEqual([]);
    expect(after.cards).toEqual(before.cards);
    expect(after.imageBackfillAttempts[0]?.status).toBe("no_visual");
  });

  it("removes legacy generic-concept pictures and never sends them through cached study delivery", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("tangible-legacy-generic-image");
    await stub.enqueueTelegramUpdate(message(1, "Constituent"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE vocabulary_senses SET definition = ?",
        "A component or part of something.",
      );
    });
    await stub.enqueueTelegramUpdate(message(2, "/review", "2030-07-23T04:01:00Z"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(3, "A part of a whole", "2030-07-23T04:02:00Z"));
    await drain(stub);
    expect(io.photos).toHaveLength(1);
    const before = (await stub.exportSnapshot())!;
    const result = await stub.auditImages({ afterId: 0, limit: 1 });
    expect(result.results).toEqual([{ entryId: before.entries[0]!.id, status: "removed_ineligible" }]);
    const after = (await stub.exportSnapshot())!;
    expect(after.vocabularyEntryImages).toEqual([]);
    expect(after.entries).toEqual(before.entries);
    expect(after.senses).toEqual(before.senses);
    expect(after.cards).toEqual(before.cards);
    expect(after.reviewAttempts).toEqual(before.reviewAttempts);
    expect(io.photos).toHaveLength(1);
  });

  it("audits the saved sense, preserves tangible images, and leaves provider failures untouched", async () => {
    const io = transport();
    io.definitionVisual = PROVIDER_VISUAL;
    io.wikimediaMode = "success";
    const stub = companion("tangible-audit-safe-image");
    await stub.enqueueTelegramUpdate(message(1, "Teapot"));
    await drain(stub);
    await vi.waitFor(() => expect(io.photos).toHaveLength(1));
    const before = (await stub.exportSnapshot())!;
    io.selectionVisual = PROVIDER_VISUAL;
    expect((await stub.auditImages({ afterId: 0, limit: 1 })).results[0]?.status).toBe("kept_tangible");
    expect((await stub.exportSnapshot())?.vocabularyEntryImages).toEqual(before.vocabularyEntryImages);
    io.modelStatus = 400;
    expect((await stub.auditImages({ afterId: 0, limit: 1 })).results[0]?.status).toBe("provider_error");
    expect((await stub.exportSnapshot())?.vocabularyEntryImages).toEqual(before.vocabularyEntryImages);
    io.modelStatus = 200;
    io.selectionVisual = null;
    expect((await stub.auditImages({ afterId: 0, limit: 1 })).results[0]?.status).toBe("removed_ineligible");
    expect((await stub.exportSnapshot())?.vocabularyEntryImages).toEqual([]);
  });
});

describe("VocabularyCompanion automatic review pause", () => {
  it("preserves an active review, captures words while paused, and resumes explicitly", async () => {
    const io = transport();
    const stub = companion("pause-active-review");
    await stub.importSnapshot(library(2));

    await stub.enqueueTelegramUpdate(message(1, "/review", "2026-07-23T04:00:00Z"));
    await drain(stub);
    expect(io.sent[0]).toContain("What does 'word-1' mean?");

    await stub.enqueueTelegramUpdate(message(2, "/pause", "2026-07-23T04:01:00Z"));
    await drain(stub);

    await stub.enqueueTelegramUpdate(message(3, "obdurate", "2026-07-23T04:02:00Z"));
    await drain(stub);
    expect(io.modelCalls()).toBe(1);
    expect(io.sent[2]).toContain("obdurate");
    expect((await stub.summary()).entries).toBe(3);

    await stub.enqueueTelegramUpdate(message(4, "/unpause", "2026-07-23T04:03:00Z"));
    await drain(stub);

    expect(await stub.enqueueDailyReview({
      dedupeKey: "pause-manual-resume",
      nowUtc: "2026-07-23T04:04:00Z",
    })).toBe("silent");
    await drain(stub);
    expect(io.sent[3]).toContain("What does 'word-1' mean?");
    expect(io.sent[3]).toContain("Review 1 of 3");
  });

  it("persists across eviction, extends on vocabulary requests, and expires after inactivity", async () => {
    const io = transport();
    const stub = companion("pause-inactivity");
    await stub.importSnapshot(library(1));

    await stub.enqueueTelegramUpdate(message(1, "/pause", "2026-07-23T04:00:00Z"));
    await drain(stub);
    await evictDurableObject(stub);

    expect(await stub.enqueueDailyReview({
      dedupeKey: "pause-before-word",
      nowUtc: "2026-07-23T04:09:00Z",
    })).toBe("silent");
    await stub.enqueueTelegramUpdate(message(2, "obdurate", "2026-07-23T04:09:00Z"));
    await drain(stub);
    await evictDurableObject(stub);

    expect(await stub.enqueueDailyReview({
      dedupeKey: "pause-after-word",
      nowUtc: "2026-07-23T04:18:00Z",
    })).toBe("silent");
    expect(await stub.enqueueDailyReview({
      dedupeKey: "pause-expired",
      nowUtc: "2026-07-23T04:20:00Z",
    })).toBe("enqueued");
    await drain(stub);

    expect(io.sent).toHaveLength(3);
    expect(io.sent[1]).toContain("obdurate");
    expect(io.sent[2]).toContain("What does 'word-1' mean?");
  });

  it("allows an explicit review while automatic prompts remain paused", async () => {
    const io = transport();
    const stub = companion("pause-manual-review");
    await stub.importSnapshot(library(1));

    await stub.enqueueTelegramUpdate(message(1, "/pause", "2026-07-23T04:00:00Z"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(2, "/review", "2026-07-23T04:01:00Z"));
    await drain(stub);

    expect(io.sent[1]).toContain("What does 'word-1' mean?");
  });

  it.each([
    ["/review", "2026-07-23T04:20:00Z"],
    ["/unpause", "2026-07-23T04:20:00Z"],
    ["expiry", "2026-07-23T16:00:00Z"],
  ])("preserves Again retries and merges eligible work on %s", async (resume, resumeAt) => {
    const io = transport();
    const stub = companion(`pause-retry-${resume}`);
    const initial = library(2);
    await stub.importSnapshot({
      ...initial,
      cards: initial.cards.map((card) => card.entryId === 1 ? card : {
        ...card,
        state: "review",
        stability: encodeReal(3.5),
        difficulty: encodeReal(5),
        dueAt: "2026-07-23T04:15:00Z",
        effectiveDueAt: "2026-07-23T04:15:00Z",
        lastReviewAt: "2026-07-22T04:00:00Z",
        repetitions: 1,
        introducedLocalDate: "2026-07-22",
      }),
    });
    await stub.enqueueTelegramUpdate(message(1, "/review", "2026-07-23T04:00:00Z"));
    await drain(stub);
    io.evaluation = { grade: "incorrect", feedback: "Wrong." };
    await stub.enqueueTelegramUpdate(message(2, "wrong", "2026-07-23T04:01:00Z"));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("Review 2 of 2 · 1 due · retry");
    const before = (await stub.exportSnapshot())!;

    await stub.enqueueTelegramUpdate(message(3, "/pause", "2026-07-23T04:02:00Z"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(4, "Supra", "2026-07-23T04:11:00Z"));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("✓ Saved.");
    await evictDurableObject(stub);
    expect(await stub.enqueueDailyReview({
      dedupeKey: "still-paused", nowUtc: "2026-07-23T04:19:00Z",
    })).toBe("silent");

    if (resume === "expiry") {
      expect(await stub.enqueueDailyReview({ dedupeKey: "resumed", nowUtc: resumeAt }))
        .toBe("enqueued");
    } else {
      await stub.enqueueTelegramUpdate(message(5, resume, resumeAt));
    }
    await drain(stub);
    expect(io.sent.at(-1)).toContain("What does 'word-1' mean?");
    expect(io.sent.at(-1)).toContain("Review 2 of 4 · 3 due · retry");
    const resumed = (await stub.exportSnapshot())!;
    expect(resumed.studySessions.map((session) => session.id))
      .toEqual(before.studySessions.map((session) => session.id));
    expect(resumed.cards.filter((card) => card.entryId <= 2)).toEqual(before.cards);
    expect(resumed.studyQueue.filter((item) => item.status !== "completed").map((item) => item.cardId))
      .toEqual([1, 3, 5]);

    io.evaluation = { grade: "correct", feedback: "Accurate." };
    await stub.enqueueTelegramUpdate(message(6, "definition one", resumeAt));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(7, "good", resumeAt));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("What does 'word-2' mean?");
    const finished = (await stub.exportSnapshot())!;
    expect(finished.reviewAttempts.at(-1)).toMatchObject({
      isSameSessionRetry: 1,
      retryOfAttemptId: before.reviewAttempts[0]!.id,
    });
  });

  it("resumes an unanswered effort rating without losing or regrading the answer", async () => {
    const io = transport();
    const stub = companion("pause-awaiting-rating");
    await stub.importSnapshot(library(2));
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(2, "definition one"));
    await drain(stub);
    const before = (await stub.exportSnapshot())!;
    await stub.enqueueTelegramUpdate(message(3, "/pause"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(4, "Supra"));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("✓ Saved.");
    await stub.enqueueTelegramUpdate(message(5, "/unpause"));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("Grade: Correct");
    expect(io.sent.at(-1)).toContain("Good");
    const modelCalls = io.modelCalls();
    await stub.enqueueTelegramUpdate(message(6, "good"));
    await drain(stub);
    expect(io.modelCalls()).toBe(modelCalls);
    expect(io.sent.at(-1)).toContain("What does 'word-2' mean?");
    const after = (await stub.exportSnapshot())!;
    expect(after.answerDrafts).toEqual(before.answerDrafts);
    expect(after.reviewAttempts[0]!.answerDraftId).toBe(before.answerDrafts[0]!.id);
  });

  it("suppresses an unsent prompt during pause and delivers it after resumption", async () => {
    const io = transport();
    const stub = companion("pause-prepared");
    await stub.importSnapshot(library(1));
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await stub.enqueueTelegramUpdate(message(2, "/pause"));
    await drain(stub);
    expect(io.sent.some((text) => text.includes("What does"))).toBe(false);
    await stub.enqueueTelegramUpdate(message(3, "/unpause", "2026-07-24T04:00:00Z"));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("What does 'word-1' mean?");
    await stub.enqueueTelegramUpdate(message(4, "definition one", "2026-07-24T04:00:00Z"));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("Grade: Correct");
  });
});

describe("Telegram study buttons", () => {
  it("binds hints, reveal and effort to a delivered message across restarts and repeated taps", async () => {
    const io = transport();
    const stub = companion("buttons");
    await stub.importSnapshot(library(3));
    const tap = (update: number, keyboard: number, index: number, delta = 0) => {
      const { buttons, messageId } = io.keyboards[keyboard]!;
      return stub.enqueueTelegramCallback({
        ...message(update, buttons[index]!.callback_data), messageId: messageId + delta,
      });
    };
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    const scheduled = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(scheduled).toBeLessThan(Date.now() + 500);
    await drain(stub);
    expect(io.keyboards[0]?.buttons.map(b => b.text)).toEqual(["Hint", "Show answer"]);
    expect(await tap(2, 0, 0, 1)).toBe("stale");
    expect(await tap(3, 0, 0)).toBe("enqueued");
    await drain(stub);
    expect(io.sent.at(-1)).toBe("Hint: Example 1.");
    expect(await tap(4, 0, 1)).toBe("enqueued");
    expect(await tap(4, 0, 1)).toBe("duplicate");
    expect(await tap(5, 0, 1)).toBe("stale");
    await drain(stub);
    expect(io.modelCalls()).toBe(0);
    expect(io.sent.at(-1)).toContain("Rated: Again");
    expect(io.sent.at(-1)).toContain("What does 'word-2' mean?");
    expect(await tap(6, 0, 1)).toBe("stale");
    await stub.enqueueTelegramUpdate(message(7, "definition two"));
    await drain(stub);
    expect(io.keyboards[2]?.buttons.map(b => b.text)).toEqual(["Hard", "Good", "Easy"]);
    await evictDurableObject(stub);
    expect(await tap(8, 2, 1)).toBe("enqueued");
    expect(await tap(9, 2, 2)).toBe("stale");
    await drain(stub);
    expect(io.sent.at(-1)).toContain("Rated: Good");
    expect(await tap(10, 2, 2)).toBe("stale");
    io.evaluation = { grade: "partial", feedback: "Almost." };
    await stub.enqueueTelegramUpdate(message(11, "part"));
    await drain(stub);
    expect(io.keyboards[4]?.buttons.map(b => b.text)).toEqual(["Again", "Hard"]);
    await stub.enqueueTelegramUpdate(message(12, "/pause"));
    expect(await tap(13, 4, 0)).toBe("stale");
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(14, "/unpause"));
    await drain(stub);
    expect(await tap(15, 4, 0)).toBe("stale");
    expect(await tap(16, 5, 1)).toBe("enqueued");
    await drain(stub);
    expect((await stub.exportSnapshot())?.reviewAttempts.map(a => a.rating)).toEqual(["again", "good", "hard"]);
  });

  it("drops a queued question when grading changes the phase before /review is delivered", async () => {
    const io = transport();
    const stub = companion("phase-after-grade");
    await stub.importSnapshot(library(2));
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(2, "definition one"));
    await stub.enqueueTelegramUpdate(message(3, "/review"));
    await runDurableObjectAlarm(stub);
    await evictDurableObject(stub);
    await drain(stub);
    expect(io.sent).toHaveLength(2);
    expect(io.sent[1]).toContain("Grade: Correct");
    const keyboard = io.keyboards[1]!;
    expect(await stub.enqueueTelegramCallback({
      ...message(4, keyboard.buttons[1]!.callback_data), messageId: keyboard.messageId,
    })).toBe("enqueued");
    await drain(stub);
    expect((await stub.exportSnapshot())?.reviewAttempts.map(a => a.rating)).toEqual(["good"]);
  });

  it("does not apply a second answer as a rating before feedback arrives", async () => {
    const io = transport();
    const stub = companion("racing-answers");
    await stub.importSnapshot(library(2));
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(2, "definition one"));
    await stub.enqueueTelegramUpdate(message(3, "easy"));
    await drain(stub);
    const snapshot = (await stub.exportSnapshot())!;
    expect(snapshot.answerDrafts.map(d => d.submittedAnswer)).toEqual(["definition one"]);
    expect(snapshot.reviewAttempts).toEqual([]);
    expect(io.modelCalls()).toBe(1);
    await stub.enqueueTelegramUpdate(message(4, "good"));
    await drain(stub);
    expect((await stub.exportSnapshot())?.reviewAttempts.map(a => a.rating)).toEqual(["good"]);
  });
});

describe("VocabularyCompanion delivery gating", () => {
  it("rejects a late Telegram receipt when deletion reuses the prompt id", async () => {
    const io = transport();
    const stub = companion("late-receipt");
    await stub.importSnapshot(library(2));
    let release!: () => void;
    io.textGate = new Promise<void>(resolve => { release = resolve; });
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    const alarm = runDurableObjectAlarm(stub);
    await vi.waitFor(() => expect(io.textAttempts[0]).toContain("word-1"));
    await stub.deleteEntries({ normalizedTexts: ["word-1"] });
    await stub.enqueueTelegramUpdate(message(2, "/review"));
    release();
    await alarm;
    expect(await runInDurableObject(stub, (_instance, state) =>
      state.storage.sql.exec("SELECT id, status FROM study_prompts").one()
    )).toEqual({ id: 1, status: "prepared" });
    const old = io.keyboards[0]!;
    expect(await stub.enqueueTelegramCallback({
      ...message(3, old.buttons[1]!.callback_data), messageId: old.messageId,
    })).toBe("stale");
    await drain(stub);
    expect(io.sent[1]).toContain("word-2");
    const snapshot = (await stub.exportSnapshot())!;
    expect(snapshot.deliveryAttempts.filter(d => d.status === "delivered").map(d => d.outboundDeliveryId))
      .toEqual(["1002"]);
  });

  it.each([0, 9])("retries receipt persistence after eviction without resending after %i failures", async (failures) => {
    const io = transport();
    const stub = companion("receipt-retry");
    await stub.importSnapshot(library(2));
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    io.telegramFails = true;
    await drain(stub, failures);
    io.telegramFails = false;
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON prompt_delivery_attempts
        WHEN NEW.status = 'delivered' BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`);
    });
    await runDurableObjectAlarm(stub);
    expect(await stub.summary()).toMatchObject({ pendingInbox: 1 });
    expect(io.sent).toHaveLength(1);
    await evictDurableObject(stub);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("DROP TRIGGER reject_receipt");
    });
    await drain(stub);
    expect(io.sent).toHaveLength(1);
    const snapshot = (await stub.exportSnapshot())!;
    expect(snapshot.studyPrompts[0]?.status).toBe("delivered");
    expect(snapshot.deliveryAttempts.at(-1)).toMatchObject({ status: "delivered", outboundDeliveryId: "1001" });
  });

  it("honors Telegram retry_after and stops on a permanent rejection", async () => {
    const stub = companion("retry-after");
    await stub.importSnapshot(library(1));
    const fetchMock = vi.fn()
      .mockImplementationOnce(async () => jsonResponse({ ok: false, parameters: { retry_after: 40 } }, 429))
      .mockImplementationOnce(async () => jsonResponse({ ok: false }, 403));
    vi.stubGlobal("fetch", fetchMock);
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    const start = Date.now();
    await runDurableObjectAlarm(stub);
    await stub.enqueueTelegramUpdate(message(1, "/review"));
    expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()))
      .toBeGreaterThanOrEqual(start + 40_000);
    vi.setSystemTime(start + 40_001);
    await runDurableObjectAlarm(stub);
    expect(await stub.summary()).toMatchObject({ pendingInbox: 0, failedInbox: 1 });
    expect((await stub.exportSnapshot())?.studyPrompts[0]?.status).toBe("prepared");
    expect(await stub.enqueueDailyReview({ dedupeKey: "retry-rejected", nowUtc: "2026-07-23T05:00:00Z" }))
      .toBe("enqueued");
    transport();
    await drain(stub);
    expect((await stub.exportSnapshot())?.studyPrompts[0]?.status).toBe("delivered");
  });

  it("never makes a prompt answerable when its send fails, and echoes the next message", async () => {
    const io = transport();
    io.telegramFails = true;
    const stub = companion("failed-send");
    await stub.importSnapshot(library(2));

    expect(await stub.enqueueTelegramUpdate(message(1, "/review"))).toBe("enqueued");
    await drain(stub, 12);
    expect(await stub.summary()).toMatchObject({ pendingInbox: 0, failedInbox: 1 });
    expect(io.sent).toHaveLength(0);

    // The prompt was never delivered, so the next ordinary message is neither an
    // answer nor a capture: it comes back verbatim with the outstanding question.
    io.telegramFails = false;
    expect(await stub.enqueueTelegramUpdate(message(2, "obdurate"))).toBe("enqueued");
    await drain(stub);

    expect(io.modelCalls()).toBe(0);
    expect(io.sent).toHaveLength(1);
    expect(io.sent[0]).toContain("Review due. Answer this delivered question first:");
    expect(io.sent[0]).toContain("What does 'word-1' mean?");
    expect(io.sent[0]).toContain("Your original message was:\nobdurate");
    expect(io.sent[0]).toContain("Complete or exit the study session, then resubmit it.");
    expect((await stub.summary()).entries).toBe(2);
  });

  it("still interrupts capture after a day rollover cancels the undelivered prompt", async () => {
    const io = transport();
    io.telegramFails = true;
    const stub = companion("rollover-gap");
    await stub.importSnapshot(library(2));

    expect(await stub.enqueueTelegramUpdate(message(1, "/review"))).toBe("enqueued");
    await drain(stub, 12);
    expect(io.sent).toHaveLength(0);

    // The next ordinary message arrives on the following local day: the
    // rollover reconcile cancels the prepared prompt, but the message must
    // still surface the review instead of being captured.
    io.telegramFails = false;
    expect(
      await stub.enqueueTelegramUpdate(message(2, "obdurate", "2026-07-24T04:00:00Z")),
    ).toBe("enqueued");
    await drain(stub);

    expect(io.modelCalls()).toBe(0);
    expect(io.sent).toHaveLength(1);
    expect(io.sent[0]).toContain("Review due. Answer this delivered question first:");
    expect(io.sent[0]).toContain("Your original message was:\nobdurate");
    expect((await stub.summary()).entries).toBe(2);
  });

  it("replays undelivered evaluation feedback before accepting a rating", async () => {
    const io = transport();
    const stub = companion("evaluation-delivery");
    await stub.importSnapshot(library(2));

    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);

    io.telegramFails = true;
    await stub.enqueueTelegramUpdate(message(2, "a street of some kind"));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    }

    io.telegramFails = false;
    await stub.enqueueTelegramUpdate(message(3, "not a rating"));
    await drain(stub);

    expect(io.sent[1]).toContain("Your previous evaluation was not delivered");
    expect(io.sent[1]).toContain("Grade: Correct");
    expect(io.sent[1]).toContain("Choose effort: Hard or Good or Easy.");
    expect(io.sent[1]).toContain("Your original message was:\nnot a rating");

    await stub.enqueueTelegramUpdate(message(4, "good"));
    await drain(stub);
    expect(io.sent[2]).toContain("Rated: Good");
  });

  it("does not send a prompt that was cancelled before delivery", async () => {
    const io = transport();
    const stub = companion("cancelled-before-delivery");
    await stub.importSnapshot(library(2));

    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await stub.enqueueTelegramUpdate(message(2, "/endstudy"));
    await drain(stub);

    expect(io.sent).toEqual(["Review exited. Unfinished cards are still due."]);
  });

  it("delivers, grades an answer, applies the rating, and buries the entry's siblings", async () => {
    const io = transport();
    const stub = companion("graded");
    await stub.importSnapshot(library(3));

    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);
    expect(io.sent[0]).toContain("Review 1 of 3 · 3 due");
    expect(io.sent[0]).toContain("What does 'word-1' mean?");

    await stub.enqueueTelegramUpdate(message(2, "hint"));
    await drain(stub);
    expect(io.sent[1]).toBe("Hint: Example 1.");
    expect(io.modelCalls()).toBe(0);

    await stub.enqueueTelegramUpdate(message(3, "a street of some kind"));
    await drain(stub);
    expect(io.modelCalls()).toBe(1);
    expect(io.sent[2]).toContain("Grade: Correct");
    expect(io.sent[2]).toContain("Feedback: Accurate.");
    expect(io.sent[2]).toContain("Choose effort: Hard or Good or Easy.");

    await stub.enqueueTelegramUpdate(message(4, "nonsense"));
    await drain(stub);
    expect(io.sent[3]).toBe("Send one of the listed effort ratings.");

    await stub.enqueueTelegramUpdate(message(5, "Good"));
    await drain(stub);
    expect(io.sent[4]).toContain("Rated: Good");
    expect(io.sent[4]).toContain("Next due: ");
    expect(io.sent[4]).toContain("Progress: 1 of 3 complete.");
    // The next prompt rides along and is itself only answerable once delivered.
    expect(io.sent[4]).toContain("What does 'word-2' mean?");

    const exported = (await stub.exportSnapshot())!;
    const forward = exported.cards.find((card) => card.id === 1)!;
    expect(forward.state).toBe("review");
    expect(forward.repetitions).toBe(1);
    expect(exported.cards.find((card) => card.id === 2)!.buriedUntilLocalDate).toBe("2026-07-23");
    expect(exported.reviewAttempts).toHaveLength(1);
    expect(exported.reviewAttempts[0]).toMatchObject({
      rating: "good",
      evaluatorGrade: "correct",
      submittedAnswer: "a street of some kind",
    });
    const delivered = exported.deliveryAttempts.filter((attempt) => attempt.status === "delivered");
    expect(delivered).toHaveLength(2);
    expect(delivered[0]!.contentFingerprint).toMatch(/^[0-9a-f]{64}$/u);
  });

  it("refreshes the due total when a review answer is rated after local-day rollover", async () => {
    const io = transport();
    const stub = companion("rated-after-rollover");
    const snapshot = library(3);
    await stub.importSnapshot({
      ...snapshot,
      cards: snapshot.cards.map((card) =>
        card.entryId === 1 ? card : { ...card, buriedUntilLocalDate: "2026-07-23" },
      ),
    });

    await stub.enqueueTelegramUpdate(message(1, "/review", "2026-07-23T04:00:00Z"));
    await drain(stub);
    expect(io.sent[0]).toContain("Review 1 of 1 · 1 due");

    await stub.enqueueTelegramUpdate(message(2, "definition one", "2026-07-24T04:00:00Z"));
    await drain(stub);
    expect(io.sent[1]).toContain("Grade: Correct");

    await stub.enqueueTelegramUpdate(message(3, "Easy", "2026-07-24T04:01:00Z"));
    await drain(stub);

    expect(io.sent).toHaveLength(3);
    expect(io.sent[2]).toContain("Progress: 1 of 3 complete.");
    expect(io.sent[2]).toContain("Review 2 of 3 · 2 due");
  });

  it("adds an incorrect daily-review card once at the queue tail", async () => {
    const io = transport();
    const stub = companion("daily-review-tail-retry");
    await stub.importSnapshot(library(2));

    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);
    expect(io.sent[0]).toContain("What does 'word-1' mean?");

    io.evaluation = { grade: "incorrect", feedback: "Wrong." };
    await stub.enqueueTelegramUpdate(message(2, "wrong"));
    await drain(stub);
    expect(io.sent[1]).toContain("Rated: Again");
    expect(io.sent[1]).toContain("Retry added at the end.");
    expect(io.sent[1]).toContain("What does 'word-2' mean?");

    io.evaluation = { grade: "correct", feedback: "Accurate." };
    await stub.enqueueTelegramUpdate(message(3, "definition two"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(4, "good"));
    await drain(stub);
    expect(io.sent[3]).toContain("Review 3 of 3 · 1 due · retry");
    expect(io.sent[3]).toContain("What does 'word-1' mean?");
  });

  it("explains a provider limit and grades the resubmission after recovery", async () => {
    const io = transport();
    const stub = companion("provider-limit");
    await stub.importSnapshot(library(1));

    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);

    io.modelStatus = 429;
    await stub.enqueueTelegramUpdate(message(2, "definition one"));
    await drain(stub);

    expect(io.modelCalls()).toBe(3);
    expect(io.sent[1]).toBe(
      "OpenCode's rate or usage limit was reached. Nothing was recorded. " +
        "Try again after the limit resets or usage is restored — the next message you send is graded as your answer.",
    );
    expect((await stub.exportSnapshot())!.answerDrafts).toHaveLength(0);

    io.modelStatus = 200;
    await stub.enqueueTelegramUpdate(message(3, "definition one"));
    await drain(stub);

    expect(io.modelCalls()).toBe(4);
    expect(io.sent[2]).toContain("Grade: Correct");
    expect((await stub.exportSnapshot())!.answerDrafts).toHaveLength(1);
  });

  it("surfaces due work as an interruption when no tick ever prepared a prompt", async () => {
    const io = transport();
    const stub = companion("cold-backlog");
    const snapshot = library(2);
    await stub.importSnapshot({
      ...snapshot,
      cards: [
        {
          ...snapshot.cards[0]!,
          state: "review" as const,
          stability: encodeReal(3.5),
          difficulty: encodeReal(5),
          dueAt: "2026-07-18T00:00:00Z",
          effectiveDueAt: "2026-07-18T00:00:00Z",
          lastReviewAt: "2026-07-15T00:00:00Z",
          repetitions: 1,
          introducedLocalDate: "2026-07-15",
        },
        ...snapshot.cards.slice(1),
      ],
    });

    await stub.enqueueTelegramUpdate(message(1, "obdurate"));
    await drain(stub);

    expect(io.modelCalls()).toBe(0);
    expect(io.sent[0]).toContain("Review due. Answer this delivered question first:");
    expect(io.sent[0]).toContain("Your original message was:\nobdurate");
    expect(io.sent[0]).toContain("Complete or exit the review, then resubmit it.");
    expect((await stub.summary()).entries).toBe(2);
  });

  it("captures the resubmitted word after /endstudy instead of re-arming the review", async () => {
    // R4 promises resubmission works after an exit. Re-arming on the very next
    // message made the bot's own instruction — "exit the review, then resubmit
    // it" — impossible to follow, and no word could be saved while due work
    // existed, which is almost always.
    const io = transport();
    const stub = companion("exit-then-capture");
    const snapshot = library(2);
    await stub.importSnapshot({
      ...snapshot,
      cards: [
        {
          ...snapshot.cards[0]!,
          state: "review" as const,
          stability: encodeReal(3.5),
          difficulty: encodeReal(5),
          dueAt: "2026-07-18T00:00:00Z",
          effectiveDueAt: "2026-07-18T00:00:00Z",
          lastReviewAt: "2026-07-15T00:00:00Z",
          repetitions: 1,
          introducedLocalDate: "2026-07-15",
        },
        ...snapshot.cards.slice(1),
      ],
    });

    await stub.enqueueTelegramUpdate(message(1, "obdurate"));
    await drain(stub);
    expect(io.sent[0]).toContain("Review due. Answer this delivered question first:");
    expect((await stub.summary()).entries).toBe(2);

    await stub.enqueueTelegramUpdate(message(2, "/endstudy"));
    await drain(stub);
    expect(io.sent[1]).toBe("Review exited. Unfinished cards are still due.");

    await stub.enqueueTelegramUpdate(message(3, "obdurate"));
    await drain(stub);

    expect(io.sent[2]).not.toContain("Answer this delivered question first");
    expect(io.sent[2]).toContain("obdurate");
    expect((await stub.summary()).entries).toBe(3);
  });

  it("grades punctuation-equivalent reverse answers without calling the evaluator", async () => {
    expect(normalizeReverseAnswer("  Pro-forma...  ")).toBe("proforma");
    expect(normalizeReverseAnswer("can't")).toBe(normalizeReverseAnswer("cant"));
    expect(normalizeReverseAnswer("C++")).toBe(normalizeReverseAnswer("C"));

    const io = transport();
    const stub = companion("reverse-test");
    const snapshot = library(5);
    await stub.importSnapshot({
      ...snapshot,
      entries: snapshot.entries.map((entry, index) =>
        index === 0
          ? { ...entry, displayText: "Pro-forma", normalizedText: "pro-forma" }
          : entry,
      ),
    });

    await stub.enqueueTelegramUpdate(message(1, "/test reverse"));
    await drain(stub);
    expect(io.sent[0]).toBe(
      "Question 1 of 5\nWhich saved word matches this definition?\ndefinition 1",
    );

    await stub.enqueueTelegramUpdate(message(2, "pro forma"));
    await drain(stub);
    expect(io.modelCalls()).toBe(0);
    expect(io.sent[1]).toContain("Grade: Correct\nFeedback: Exact match to the saved entry.");
    expect(io.sent[1]).toContain("Answer: Pro-forma");

    await stub.enqueueTelegramUpdate(message(3, "easy"));
    await drain(stub);
    expect(io.sent[2]).toContain("Rated: Easy");
    expect(io.sent[2]).toContain("Question 2 of 5");

    // An incorrect answer settles itself: no rating is offered and a retry is queued.
    await stub.enqueueTelegramUpdate(message(4, "not the saved word"));
    await drain(stub);
    expect(io.modelCalls()).toBe(0);
    expect(io.sent[3]).toContain("Grade: Incorrect");
    expect(io.sent[3]).toContain("That does not exactly match the saved entry.");
    expect(io.sent[3]).toContain("Retry added at the end.");
  });
});

describe("VocabularyCompanion study commands", () => {
  it("runs a five-question forward test and refuses a conflicting review", async () => {
    const io = transport();
    const stub = companion("test-command");
    await stub.importSnapshot(library(5));

    await stub.enqueueTelegramUpdate(message(1, "/test"));
    await drain(stub);
    expect(io.sent[0]).toBe(
      "Usage: /test forward|reverse\n" +
        "Forward: recall each saved meaning from its word.\n" +
        "Reverse: recall the saved word from one exact definition.",
    );

    await stub.enqueueTelegramUpdate(message(2, "/test sideways"));
    await drain(stub);
    expect(io.sent[1]).toContain("Usage: /test forward|reverse");

    await stub.enqueueTelegramUpdate(message(3, "/test forward"));
    await drain(stub);
    expect(io.sent[2]).toBe("Question 1 of 5\nWhat does 'word-1' mean?");

    await stub.enqueueTelegramUpdate(message(4, "/review"));
    await drain(stub);
    expect(io.sent[3]).toBe("Finish or exit your active test first.");
  });

  it("reports the shortfall for a test that cannot fill five distinct entries", async () => {
    const io = transport();
    const stub = companion("test-shortfall");
    await stub.importSnapshot(library(3));

    await stub.enqueueTelegramUpdate(message(1, "/test reverse"));
    await drain(stub);
    expect(io.sent[0]).toBe(
      "You have 3 eligible distinct reverse entries. Add or unbury 2 more to start.",
    );
    expect((await stub.exportSnapshot())!.studySessions).toHaveLength(0);
  });

  it("exits a study session and leaves the unanswered cards due", async () => {
    const io = transport();
    const stub = companion("endstudy");
    await stub.importSnapshot(library(2));

    await stub.enqueueTelegramUpdate(message(1, "/endstudy"));
    await drain(stub);
    expect(io.sent[0]).toBe("There is no active vocabulary study session.");

    await stub.enqueueTelegramUpdate(message(2, "/review"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(3, "/endstudy"));
    await drain(stub);
    expect(io.sent[2]).toBe("Review exited. Unfinished cards are still due.");

    const exported = (await stub.exportSnapshot())!;
    expect(exported.cards.every((card) => card.repetitions === 0 && card.state === "new")).toBe(true);
    expect(exported.studySessions[0]!.status).toBe("exited");
    expect(exported.studyPrompts[0]!.status).toBe("cancelled");

    // The carried-over cards come back in the next session.
    await stub.enqueueTelegramUpdate(message(4, "/review"));
    await drain(stub);
    expect(io.sent[3]).toContain("What does 'word-1' mean?");
  });
});

describe("VocabularyCompanion review ticker", () => {
  it("stays silent before the review hour unless an older backlog exists", async () => {
    transport();
    const stub = companion("ticker-silent");
    await stub.importSnapshot(library(2));

    expect(await stub.enqueueDailyReview({ dedupeKey: "cron:1", nowUtc: "2026-07-20T01:00:00Z" }))
      .toBe("silent");
    expect(await stub.summary()).toMatchObject({ pendingInbox: 0 });
  });

  it("sends at most one prompt per run and never while one is in flight", async () => {
    const io = transport();
    const stub = companion("ticker-once");
    await stub.importSnapshot(library(3));

    // 04:00Z is 12:00 in Asia/Kuala_Lumpur, the configured review hour.
    expect(await stub.enqueueDailyReview({ dedupeKey: "cron:1", nowUtc: "2026-07-20T04:00:00Z" }))
      .toBe("enqueued");
    // The prompt is prepared but not yet sent, so the next run must stay quiet.
    expect(await stub.enqueueDailyReview({ dedupeKey: "cron:2", nowUtc: "2026-07-20T05:00:00Z" }))
      .toBe("silent");

    await drain(stub);
    expect(io.sent).toHaveLength(1);
    expect(io.sent[0]).toContain("What does 'word-1' mean?");

    // Now it is answerable, so later runs keep quiet rather than dumping the queue.
    expect(await stub.enqueueDailyReview({ dedupeKey: "cron:3", nowUtc: "2026-07-20T06:00:00Z" }))
      .toBe("silent");
    await drain(stub);
    expect(io.sent).toHaveLength(1);
  });

  it("prompts before the review hour when an overdue card is waiting", async () => {
    const io = transport();
    const stub = companion("ticker-backlog");
    const snapshot = library(2);
    const overdue = {
      ...snapshot.cards[0]!,
      state: "review" as const,
      stability: encodeReal(3.5),
      difficulty: encodeReal(5),
      dueAt: "2026-07-18T00:00:00Z",
      effectiveDueAt: "2026-07-18T00:00:00Z",
      lastReviewAt: "2026-07-15T00:00:00Z",
      repetitions: 1,
      introducedLocalDate: "2026-07-15",
    };
    await stub.importSnapshot({ ...snapshot, cards: [overdue, ...snapshot.cards.slice(1)] });

    expect(await stub.enqueueDailyReview({ dedupeKey: "cron:1", nowUtc: "2026-07-20T01:00:00Z" }))
      .toBe("enqueued");
    await drain(stub);
    expect(io.sent).toHaveLength(1);
    expect(io.sent[0]).toContain("What does 'word-1' mean?");
  });
});

describe("VocabularyCompanion concurrency", () => {
  it("explains that a racing second answer was not graded or saved", async () => {
    const io = transport();
    const stub = companion("racing");
    await stub.importSnapshot(library(2));

    await stub.enqueueTelegramUpdate(message(1, "/review"));
    await drain(stub);

    await stub.enqueueTelegramUpdate(message(2, "stubborn"));
    await stub.enqueueTelegramUpdate(message(3, "unyielding"));
    await drain(stub);

    expect(io.modelCalls()).toBe(1);
    expect(io.sent[1]).toContain("Choose effort:");
    expect(io.sent[2]).toContain("wasn't graded or saved");
    expect((await stub.exportSnapshot())?.reviewAttempts).toEqual([]);
  });

  it("does not shorten a delivery retry when a duplicate update arrives", async () => {
    const io = transport();
    io.telegramFails = true;
    const stub = companion("retry-deadline");
    await stub.importSnapshot(library(1));

    await stub.enqueueTelegramUpdate(message(1, "/review"));
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const retryAt = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm()
    );

    expect(await stub.enqueueTelegramUpdate(message(1, "/review"))).toBe("duplicate");
    const afterDuplicate = await runInDurableObject(stub, (_instance, state) =>
      state.storage.getAlarm()
    );

    expect(retryAt).not.toBeNull();
    expect(afterDuplicate).toBe(retryAt);
  });

  it("allows snapshot export after a terminal inbox delivery failure", async () => {
    const io = transport();
    io.telegramFails = true;
    const stub = companion("failed-export");
    await stub.importSnapshot(library(1));

    await stub.enqueueTelegramUpdate(message(1, "/review"));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    }

    expect(await stub.summary()).toMatchObject({ pendingInbox: 0, failedInbox: 1 });
    expect(await stub.exportSnapshot()).not.toBeNull();
  });

  it("marks a prepared response failed after ten Telegram send failures", async () => {
    const io = transport();
    io.telegramFails = true;
    const stub = companion("failure");
    await stub.importSnapshot(library(1));

    await stub.enqueueTelegramUpdate(message(1, "/test forward"));
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect(await runDurableObjectAlarm(stub)).toBe(true);
    }
    expect(await stub.summary()).toMatchObject({ pendingInbox: 0, failedInbox: 1 });
  });
});

describe("VocabularyCompanion admin entry repair", () => {
  it("replaces a mis-entered display and normalized text in place", async () => {
    const stub = companion("fix-entry");
    await stub.importSnapshot({
      ...library(1),
      entries: [
        {
          id: 1,
          displayText: "Abscond\nAbscond",
          normalizedText: "abscond abscond",
          dateAdded: "2026-07-19T12:45:48.055085Z",
          lastReviewed: null,
          reviewStatus: "new",
        },
      ],
    });

    expect(await stub.fixEntry({ id: 1, displayText: "Abscond" })).toEqual({
      status: "updated",
      displayText: "Abscond",
      normalizedText: "abscond",
    });

    const exported = (await stub.exportSnapshot())!;
    expect(exported.entries).toEqual([
      expect.objectContaining({ id: 1, displayText: "Abscond", normalizedText: "abscond" }),
    ]);
    // Senses, cards, and every audit row survive untouched.
    expect(exported.senses).toHaveLength(1);
    expect(exported.cards).toHaveLength(2);
  });

  it("rejects an unknown id and a normalized-text collision", async () => {
    const stub = companion("fix-entry-miss");
    await stub.importSnapshot(library(2));

    expect(await stub.fixEntry({ id: 99, displayText: "word-9" })).toEqual({
      status: "not_found",
    });
    // "word-2" normalizes to entry 2's normalized text, which is taken.
    expect(await stub.fixEntry({ id: 1, displayText: "word-2" })).toEqual({
      status: "conflict",
    });
  });
});

describe("VocabularyCompanion /replay", () => {
  /** The entry number of the definition asked last in `text`. */
  function askedEntry(text: string): number {
    const asked = [...text.matchAll(/definition (\d+)/gu)].at(-1);
    if (asked === undefined) throw new Error(`no definition prompt in: ${text}`);
    return Number(asked[1]);
  }

  it("forgives typos and misdirected ratings mid-session and stays idempotent", async () => {
    const io = transport();
    const stub = companion("replay");
    await stub.importSnapshot(library(5));

    await stub.enqueueTelegramUpdate(message(1, "/test reverse"));
    await drain(stub);
    const misspelled = askedEntry(io.sent.at(-1)!);
    await stub.enqueueTelegramUpdate(message(2, `wrod-${misspelled}`));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("Retry added at the end.");
    const misdirected = askedEntry(io.sent.at(-1)!);
    await stub.enqueueTelegramUpdate(message(3, "Good"));
    await drain(stub);
    const confused = askedEntry(io.sent.at(-1)!);
    const otherWord = confused === 1 ? 2 : 1;
    await stub.enqueueTelegramUpdate(message(4, `word-${otherWord}`));
    await drain(stub);
    const outstanding = io.sent.at(-1)!;

    await stub.enqueueTelegramUpdate(message(5, "/replay"));
    await drain(stub);
    expect(io.sent.at(-1)).toBe(
      "Replay checked 3 wrong answers from your latest session.\n" +
        `• "wrod-${misspelled}" for Word-${misspelled}: misspelling, now counted as Good.\n` +
        `• "Good" for Word-${misdirected}: effort rating sent to the next prompt, no longer counted.`,
    );

    const exported = (await stub.exportSnapshot())!;
    const reverseCard = (entry: number) => exported.cards.find((card) => card.id === entry * 2)!;
    // The typo counts as a first Good review instead of a failure.
    expect(reverseCard(misspelled)).toMatchObject({ state: "review", repetitions: 1, lapses: 0 });
    // The misdirected rating is undone; the card is still owed an answer.
    expect(reverseCard(misdirected)).toMatchObject({ state: "new", repetitions: 0 });
    // Naming a different saved word is a real mistake.
    expect(reverseCard(confused)).toMatchObject({ state: "relearning" });
    const retryOf = (entry: number) => {
      const original = exported.studyQueue.find(
        (item) => item.cardId === entry * 2 && item.retryOfQueueItemId === null,
      )!;
      return exported.studyQueue.find((item) => item.retryOfQueueItemId === original.id)!;
    };
    expect(retryOf(misspelled).status).toBe("skipped");
    expect(retryOf(misdirected).status).toBe("queued");
    expect(retryOf(confused).status).toBe("queued");

    await stub.enqueueTelegramUpdate(message(6, "/replay"));
    await drain(stub);
    expect(io.sent.at(-1)).toContain(`misspelling, now counted as Good (already fixed).`);
    expect((await stub.exportSnapshot())!.cards).toEqual(exported.cards);

    // The outstanding question still accepts its answer.
    await stub.enqueueTelegramUpdate(message(7, `word-${askedEntry(outstanding)}`));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("Grade: Correct");
  });

  it("withdraws a delivered retry of the corrected word and moves on", async () => {
    const io = transport();
    const stub = companion("replay-current");
    await stub.importSnapshot(library(5));

    await stub.enqueueTelegramUpdate(message(1, "/test reverse"));
    await drain(stub);
    let update = 2;
    for (let question = 1; question <= 4; question += 1) {
      await stub.enqueueTelegramUpdate(message(update++, `word-${askedEntry(io.sent.at(-1)!)}`));
      await drain(stub);
      await stub.enqueueTelegramUpdate(message(update++, "easy"));
      await drain(stub);
    }
    const last = askedEntry(io.sent.at(-1)!);
    await stub.enqueueTelegramUpdate(message(update++, `word-${last}x`));
    await drain(stub);
    // The only remaining work is the retry, so it is asked immediately.
    expect(askedEntry(io.sent.at(-1)!)).toBe(last);

    await stub.enqueueTelegramUpdate(message(update++, "/replay"));
    await drain(stub);
    expect(io.sent.at(-1)).toBe(
      "Replay checked 1 wrong answer from your latest session.\n" +
        `• "word-${last}x" for Word-${last}: misspelling, now counted as Good.\n\n` +
        "Reverse test complete.\nResults: 5 correct, 0 partial, 0 incorrect.",
    );
    const exported = (await stub.exportSnapshot())!;
    expect(exported.studySessions.at(-1)!.status).toBe("completed");
    expect(exported.studyPrompts.at(-1)!.status).toBe("cancelled");
    expect(exported.cards.find((card) => card.id === last * 2)).toMatchObject({ lapses: 0 });

    // With the session over, ordinary text is captured, not graded.
    await stub.enqueueTelegramUpdate(message(update++, `word-${last}`));
    await drain(stub);
    expect(io.sent.at(-1)).toContain("Already saved.");
  });

  it("rescores a finished test, crediting a misdirected rating with its retry's grade", async () => {
    const io = transport();
    const stub = companion("replay-finished");
    await stub.importSnapshot(library(5));

    await stub.enqueueTelegramUpdate(message(1, "/test reverse"));
    await drain(stub);
    await stub.enqueueTelegramUpdate(message(2, "good"));
    await drain(stub);
    let update = 3;
    // Four remaining originals, then the retry of the misdirected question.
    for (let question = 1; question <= 5; question += 1) {
      await stub.enqueueTelegramUpdate(message(update++, `word-${askedEntry(io.sent.at(-1)!)}`));
      await drain(stub);
      await stub.enqueueTelegramUpdate(message(update++, "easy"));
      await drain(stub);
    }
    expect(io.sent.at(-1)).toContain("Results: 4 correct, 0 partial, 1 incorrect.");

    await stub.enqueueTelegramUpdate(message(update++, "/replay"));
    await drain(stub);
    expect(io.sent.at(-1)).toMatch(
      /no longer counted\.\n\nReverse test complete\.\nResults: 5 correct, 0 partial, 0 incorrect\.$/u,
    );
  });
});

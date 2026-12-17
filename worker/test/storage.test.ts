import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CaptureStatus,
  CardDirection,
  EvaluationGrade,
  FinalizeStatus,
  ReviewRating,
  StudyMode,
  StudyMutationStatus,
  StudyPromptStatus,
  StudyQueueStatus,
  StudyStartStatus,
} from "../src/domain/models";
import type { Evaluation, FinalizeResult, SenseCard, StudyPromptSnapshot } from "../src/domain/models";
import { readInspectorData } from "../src/domain/inspector";
import {
  initializeSchema,
  migrateEntryApostrophes,
  migrateInboxVisualIntent,
} from "../src/storage/schema";
import { VocabularyStore, localMidnightUtc } from "../src/storage/vocabulary-store";

// Review queues are shuffled; an identity shuffle keeps selection priority assertable.
beforeEach(() => {
  vi.spyOn(Math, "random").mockReturnValue(0.999999);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const CARD: SenseCard = {
  partOfSpeech: "noun",
  definition: "a definition",
  exampleSentence: "An example sentence.",
};
const SECOND_CARD: SenseCard = {
  partOfSpeech: "verb",
  definition: "to define",
  exampleSentence: "I define it.",
};

const DIVERSE_CARDS: readonly SenseCard[] = [
  {
    partOfSpeech: "noun",
    definition: "a place that stores money for customers",
    exampleSentence: "She deposited her pay at the bank.",
  },
  {
    partOfSpeech: "noun",
    definition: "a business that stores money for customers",
    exampleSentence: "The bank approved the loan.",
  },
  {
    partOfSpeech: "noun",
    definition: "the sloping land beside a river",
    exampleSentence: "They picnicked on the river bank.",
  },
  {
    partOfSpeech: "verb",
    definition: "to tilt an aircraft during a turn",
    exampleSentence: "The pilot banked left.",
  },
  {
    partOfSpeech: "noun",
    definition: "an organization that stores money for customers",
    exampleSentence: "The bank safeguards deposits.",
  },
];
const CORRECT: Evaluation = { grade: EvaluationGrade.CORRECT, feedback: "Accurate." };

function stub() {
  return env.VOCABULARY.getByName(`storage-${crypto.randomUUID()}`);
}

function rows<T extends Record<string, SqlStorageValue>>(
  storage: DurableObjectStorage,
  query: string,
  ...bindings: SqlStorageValue[]
): T[] {
  return Array.from(storage.sql.exec<T>(query, ...bindings));
}

/** Capture `count` single-sense entries one day apart, oldest first. */
function seedEntries(store: VocabularyStore, count: number, prefix = "entry"): void {
  for (let index = 1; index <= count; index += 1) {
    store.captureEntry(
      `${prefix}-${index}`,
      [CARD],
      new Date(`2026-06-${String(index).padStart(2, "0")}T00:00:00Z`),
    );
  }
}

/** Force a card into a reviewed state with an explicit effective due instant. */
function makeDue(storage: DurableObjectStorage, cardId: number, effectiveDue: string): void {
  Array.from(
    storage.sql.exec(
      `UPDATE vocabulary_cards
       SET state = 'review', stability = 4.0, difficulty = 5.0, due_at = ?,
           effective_due_at = ?, last_review_at = ?, repetitions = 1, lapses = 0,
           introduced_local_date = substr(?, 1, 10)
       WHERE id = ?`,
      effectiveDue,
      effectiveDue,
      "2026-06-01T00:00:00Z",
      effectiveDue,
      cardId,
    ),
  );
}

/** Prepare, deliver, answer, and finalize the current prompt in one step. */
function answerCurrent(
  store: VocabularyStore,
  rating: ReviewRating,
  now: Date,
  grade = CORRECT,
  answer = "an answer",
): { prompt: StudyPromptSnapshot; result: FinalizeResult } {
  const plan = store.currentPromptPlan(now);
  if (plan === null) throw new Error("no current prompt plan");
  const prompt =
    plan.snapshot.currentPrompt ??
    store.prepareCurrentPrompt(plan.promptKey, `Prompt for ${plan.promptKey}`, now);
  if (prompt === null) throw new Error("prompt not prepared");
  store.recordDelivery(prompt.id, {
    deliveryId: `msg-${prompt.id}`,
    contentFingerprint: `sha-${prompt.id}`,
    now,
  });
  store.recordAnswer(prompt.id, answer, grade, now);
  return { prompt, result: store.finalize(prompt.id, rating, now) };
}

describe("inbox schema migration", () => {
  it("creates the transient visual intent column on a cold database", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      initializeSchema(state.storage.sql);
      migrateInboxVisualIntent(state.storage.sql);

      expect(rows<{ name: string }>(
        state.storage,
        "PRAGMA table_info(inbox_events)",
      ).map(({ name }) => name)).toContain("visual_intent");
    });
  });

  it("upgrades a populated old inbox once without losing its rows", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      Array.from(state.storage.sql.exec("DROP TABLE inbox_events"));
      Array.from(state.storage.sql.exec(`
        CREATE TABLE inbox_events (
          id INTEGER PRIMARY KEY,
          dedupe_key TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL CHECK (kind IN ('telegram', 'daily_review')),
          status TEXT NOT NULL CHECK (
            status IN ('pending', 'waiting', 'ready', 'completed', 'failed')
          ),
          payload TEXT,
          prepared_target_id INTEGER,
          normalized_key TEXT,
          coalesced_to_event_id INTEGER REFERENCES inbox_events(id),
          response_text TEXT,
          next_chunk_index INTEGER NOT NULL DEFAULT 0 CHECK (next_chunk_index >= 0),
          attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 10),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_error TEXT,
          CHECK (
            (status = 'waiting' AND coalesced_to_event_id IS NOT NULL)
            OR status != 'waiting'
          )
        )
      `));
      Array.from(state.storage.sql.exec(
        `INSERT INTO inbox_events
          (dedupe_key, kind, status, payload, prepared_target_id, normalized_key,
           coalesced_to_event_id, response_text, created_at, updated_at)
         VALUES (?, 'telegram', 'ready', NULL, NULL, ?, NULL, ?, ?, ?)`,
        "telegram:old",
        "aster",
        "saved response",
        "2026-08-27T00:00:00Z",
        "2026-08-27T00:00:00Z",
      ));

      initializeSchema(state.storage.sql);
      migrateInboxVisualIntent(state.storage.sql);
      initializeSchema(state.storage.sql);
      migrateInboxVisualIntent(state.storage.sql);

      expect(rows<{ name: string }>(
        state.storage,
        "PRAGMA table_info(inbox_events)",
      ).filter(({ name }) => name === "visual_intent")).toHaveLength(1);
      expect(rows<{ dedupe_key: string; response_text: string; visual_intent: string | null }>(
        state.storage,
        "SELECT dedupe_key, response_text, visual_intent FROM inbox_events",
      )).toEqual([{
        dedupe_key: "telegram:old",
        response_text: "saved response",
        visual_intent: null,
      }]);
      expect(rows<{ count: number }>(
        state.storage,
        `SELECT COUNT(*) AS count FROM maintenance_migrations
         WHERE name = 'inbox_visual_intent_v1'`,
      )).toEqual([{ count: 1 }]);
    });
  });
});

describe("VocabularyStore capture", () => {
  it("keeps every sense but projects one forward and at most three diverse reverse cards atomically", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      const result = store.captureEntry(
        "  Bank  ",
        DIVERSE_CARDS,
        new Date("2026-07-20T00:00:00Z"),
      );

      expect(result.status).toBe(CaptureStatus.SAVED);
      expect(result.entry?.normalizedText).toBe("bank");
      expect(result.entry?.senses).toHaveLength(5);
      const cards = rows<{
        direction: string;
        sense_id: number | null;
        state: string;
        due_at: string;
        effective_due_at: string;
        scheduler_kind: string;
        created_at: string;
      }>(
        state.storage,
        "SELECT * FROM vocabulary_cards WHERE entry_id = ? ORDER BY id",
        result.entry!.id,
      );
      expect(cards.map(({ direction, sense_id }) => [direction, sense_id])).toEqual([
        ["forward", null],
        ["reverse", result.entry!.senses[0]!.id],
        ["reverse", result.entry!.senses[2]!.id],
        ["reverse", result.entry!.senses[3]!.id],
      ]);
      for (const card of cards) {
        expect(card.state).toBe("new");
        expect(card.due_at).toBe("2026-07-20T00:00:00Z");
        expect(card.effective_due_at).toBe("2026-07-20T00:00:00Z");
        expect(card.created_at).toBe("2026-07-20T00:00:00Z");
        expect(card.scheduler_kind).toBe("fsrs-6");
      }
    });
  });

  it("introduces a new word through its forward card before reverse siblings", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      const result = store.captureEntry(
        "bank",
        DIVERSE_CARDS,
        new Date("2026-07-20T09:00:00Z"),
      );

      const started = store.startReview(new Date("2026-07-20T10:00:00Z"));

      expect(started.status).toBe(StudyStartStatus.STARTED);
      expect(started.snapshot!.queue.map((item) => [
        item.card.direction,
        item.card.senseId,
      ])).toEqual([["forward", null]]);
      expect(result.entry?.senses).toHaveLength(5);
    });
  });

  it.each([false, true])("repairs introductions before pruning on restart, preserving queued extras (v1 recorded: %s)", async (recorded) => {
    const target = stub();
    const retained = await runInDurableObject(target, (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      const result = store.captureEntry(
        "bank",
        DIVERSE_CARDS,
        new Date("2026-07-20T00:00:00Z"),
      );
      const senses = result.entry!.senses;
      const legacySenseIds = [senses[1]!.id, senses[4]!.id];
      Array.from(
        state.storage.sql.exec(
          `DELETE FROM vocabulary_cards
           WHERE direction = 'reverse' AND sense_id IN (?, ?)`,
          ...legacySenseIds,
        ),
      );
      for (const senseId of legacySenseIds) {
        Array.from(
          state.storage.sql.exec(
            `INSERT INTO vocabulary_cards (
               entry_id, sense_id, direction, state, stability, difficulty,
               due_at, effective_due_at, last_review_at, repetitions, lapses,
               scheduler_kind, scheduler_version, parameters_version,
               parameter_fingerprint, desired_retention,
               introduced_local_date, buried_until_local_date, created_at
             )
             SELECT entry_id, ?, 'reverse', state, stability, difficulty,
                    due_at, effective_due_at, last_review_at, repetitions, lapses,
                    scheduler_kind, scheduler_version, parameters_version,
                    parameter_fingerprint, desired_retention,
                    introduced_local_date, buried_until_local_date, created_at
             FROM vocabulary_cards
             WHERE entry_id = ? AND direction = 'forward'`,
            senseId,
            result.entry!.id,
          ),
        );
      }
      const queuedCardId = rows<{ id: number }>(
        state.storage,
        "SELECT id FROM vocabulary_cards WHERE sense_id = ?",
        senses[4]!.id,
      )[0]!.id;
      Array.from(
        state.storage.sql.exec(
          `INSERT INTO study_sessions
             (mode, status, started_at, completed_at, local_date)
           VALUES ('review', 'exited', ?, ?, '2026-07-20')`,
          "2026-07-20T01:00:00Z",
          "2026-07-20T02:00:00Z",
        ),
      );
      Array.from(
        state.storage.sql.exec(
          `INSERT INTO study_queue
             (session_id, card_id, position, status, introduced_local_date)
           VALUES (last_insert_rowid(), ?, 1, 'skipped', '2026-07-20')`,
          queuedCardId,
        ),
      );

      rows(state.storage, `UPDATE vocabulary_cards SET introduced_local_date = '2026-07-20'
        WHERE direction = 'reverse'`);
      if (recorded) {
        rows(state.storage, `INSERT INTO maintenance_migrations (name, applied_at) VALUES
          ('reverse-card-cap-v1', '2026-07-20T03:00:00Z'),
          ('stranded-introductions-v1', '2026-07-20T03:00:00Z')`);
      }
      return [senses[0]!.id, senses[3]!.id, senses[4]!.id];
    });

    await evictDurableObject(target);
    const exported = (await target.exportSnapshot())!;
    expect(exported.senses).toHaveLength(5);
    expect(exported.cards.filter((card) => card.direction === "reverse")
      .map((card) => [card.senseId, card.introducedLocalDate]))
      .toEqual([[retained[0], null], [retained[1], null], [retained[2], "2026-07-20"]]);
  });

  it("leaves no cards behind when the capture aggregate is rejected", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      expect(store.captureEntry("invalid", [CARD, { ...CARD, partOfSpeech: " Noun " }]).status)
        .toBe(CaptureStatus.INVALID);
      store.captureEntry("kept", [CARD], new Date("2026-07-20T00:00:00Z"));
      expect(store.captureEntry("KEPT", [CARD]).status).toBe(CaptureStatus.ALREADY_EXISTS);

      const cards = rows<{ count: number }>(
        state.storage,
        "SELECT COUNT(*) AS count FROM vocabulary_cards",
      )[0]!.count;
      expect(cards).toBe(2);
    });
  });
});

describe("apostrophe folding", () => {
  it("treats typographic and straight apostrophes as one entry for capture and deletion", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      expect(store.captureEntry("It’s", [CARD]).status).toBe(CaptureStatus.SAVED);
      expect(store.captureEntry("it's", [CARD]).status).toBe(CaptureStatus.ALREADY_EXISTS);
      expect(store.getEntry("IT‘S")?.displayText).toBe("It’s");

      const result = store.deleteEntries(["it's"]);
      expect(result.deleted.map(({ displayText }) => displayText)).toEqual(["It’s"]);
      expect(rows(state.storage, "SELECT id FROM vocabulary_entries")).toHaveLength(0);
    });
  });

  it("rekeys legacy curly keys and leaves pre-existing duplicate pairs intact", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      store.captureEntry("don't", [CARD]);
      store.captureEntry("can't", [CARD]);
      store.captureEntry("won't", [CARD]);
      // Simulate rows written before folding: "can’t" alone, "don’t" twinned with "don't".
      rows(state.storage, "UPDATE vocabulary_entries SET normalized_text = 'can’t' WHERE id = 2");
      rows(
        state.storage,
        `INSERT INTO vocabulary_entries (display_text, normalized_text, date_added)
         VALUES ('Don’t', 'don’t', '2026-07-20T00:00:00Z')`,
      );

      migrateEntryApostrophes(state.storage.sql);
      migrateEntryApostrophes(state.storage.sql);

      expect(rows<{ normalized_text: string }>(
        state.storage,
        "SELECT normalized_text FROM vocabulary_entries ORDER BY id",
      ).map(({ normalized_text }) => normalized_text)).toEqual(["don't", "can't", "won't", "don’t"]);
      expect(store.getEntry("can’t")?.id).toBe(2);
    });
  });
});

describe("VocabularyStore image receipts", () => {
  it("ignores late attachment and clearing after a candidate is replaced", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage);
      const entry = store.captureEntry("teapot", [CARD]).entry!;
      const replace = (photoUrl: string) => store.replaceEntryImage(entry.id, {
        senseId: entry.senses[0]!.id,
        intent: { senseIndex: 0, category: "object", query: "teapot", description: "A teapot." },
        candidate: { photoUrl, caption: "A teapot", sourceUrl: "https://example.org/teapot" },
      });
      const oldUrl = "https://example.org/old.jpg";
      const newUrl = "https://example.org/new.jpg";
      const oldReceipt = { telegramFileId: "old", telegramFileUniqueId: "old-id" };
      const newReceipt = { telegramFileId: "new", telegramFileUniqueId: "new-id" };
      replace(oldUrl);
      replace(newUrl);
      expect(store.attachEntryImageReceipt(entry.id, oldReceipt, oldUrl)).toBe(false);
      expect(store.attachEntryImageReceipt(entry.id, newReceipt, newUrl)).toBe(true);
      store.clearEntryImageReceipt(entry.id, oldUrl);
      expect(store.getEntryImage(entry.id)).toMatchObject(newReceipt);
      store.clearEntryImageReceipt(entry.id, newUrl);
      expect(store.getEntryImage(entry.id)?.telegramFileId).toBeNull();
    });
  });
});

describe("VocabularyStore deletion", () => {
  it("deletes only the confirmed literal id and display text, including a legacy curly twin", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage);
      const first = store.captureEntry("Don't", [CARD]).entry!;
      const second = store.captureEntry("other", [CARD]).entry!;
      rows(state.storage, "UPDATE vocabulary_entries SET display_text = 'Don’t', normalized_text = 'don’t' WHERE id = 2");
      rows(state.storage, `INSERT INTO inbox_events
        (dedupe_key, kind, status, photo_entry_id, created_at, updated_at)
        VALUES ('one', 'telegram', 'ready', 1, '2026-07-20', '2026-07-20'),
               ('two', 'telegram', 'ready', 2, '2026-07-20', '2026-07-20')`);

      expect(store.deleteEntryById(2, "Don't", second.dateAdded)).toEqual({ deleted: [], notFound: ["Don't"] });
      expect(store.deleteEntryById(1, "Don’t", first.dateAdded).deleted).toEqual([]);
      expect(store.deleteEntryById(2, "Don’t", second.dateAdded)).toEqual({
        deleted: [{ id: 2, displayText: "Don’t", normalizedText: "don’t" }],
        notFound: [],
      });
      expect(store.getEntryById(1)?.displayText).toBe("Don't");
      expect(store.getEntryById(2)).toBeNull();
      expect(rows(state.storage, "SELECT photo_entry_id FROM inbox_events ORDER BY id"))
        .toEqual([{ photo_entry_id: 1 }, { photo_entry_id: null }]);
      store.captureEntry("replacement", [CARD]);
      expect(store.deleteEntryById(2, "Don’t", second.dateAdded).deleted).toEqual([]);
      expect(store.getEntryById(2)?.displayText).toBe("replacement");
    });
  });

  it("rejects a stale selection when the same spelling is recaptured with the same id", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage);
      const old = store.captureEntry("bank", [CARD], new Date("2026-07-20T00:00:00Z")).entry!;
      store.deleteEntries([old.normalizedText]);
      const current = store.captureEntry("bank", [SECOND_CARD], new Date("2026-07-20T00:00:00.001Z")).entry!;
      expect(current.id).toBe(old.id);
      expect(store.deleteEntryById(old.id, old.displayText, old.dateAdded).deleted).toEqual([]);
      expect(store.getEntryById(current.id)).toEqual(current);
    });
  });

  it("deletes complete aggregates while preserving and advancing unrelated session work", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 2);
      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);
      answerCurrent(store, ReviewRating.GOOD, now);

      expect(store.deleteEntries(["entry-1", "missing"], new Date("2026-07-20T10:05:00Z")))
        .toEqual({
          deleted: [{ id: 1, displayText: "entry-1", normalizedText: "entry-1" }],
          notFound: ["missing"],
        });
      expect(rows<{ normalized_text: string }>(
        state.storage,
        "SELECT normalized_text FROM vocabulary_entries ORDER BY id",
      )).toEqual([{ normalized_text: "entry-2" }]);
      expect(rows<{ count: number }>(
        state.storage,
        "SELECT COUNT(*) AS count FROM review_attempts",
      )[0]!.count).toBe(0);
      expect(rows<{ count: number }>(
        state.storage,
        "SELECT COUNT(*) AS count FROM study_prompts",
      )[0]!.count).toBe(0);
      expect(rows<{ status: string; card_id: number }>(
        state.storage,
        "SELECT status, card_id FROM study_queue",
      )).toEqual([{ status: "current", card_id: 3 }]);

      expect(store.deleteEntries(["entry-2"], new Date("2026-07-20T10:10:00Z"))).toEqual({
        deleted: [{ id: 2, displayText: "entry-2", normalizedText: "entry-2" }],
        notFound: [],
      });
      expect(rows<{ status: string }>(
        state.storage,
        "SELECT status FROM study_sessions",
      )).toEqual([{ status: "completed" }]);
      expect(rows<{ name: string }>(
        state.storage,
        `SELECT name FROM sqlite_schema
         WHERE type = 'trigger' AND name IN (
           'prompt_delivery_attempts_immutable_delete',
           'answer_drafts_immutable_delete',
           'review_attempts_immutable_delete'
         ) ORDER BY name`,
      ).map(({ name }) => name)).toEqual([
        "answer_drafts_immutable_delete",
        "prompt_delivery_attempts_immutable_delete",
        "review_attempts_immutable_delete",
      ]);
    });
  });

  it("clears transient capture intent when its vocabulary aggregate is deleted", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      store.captureEntry("aster", [CARD], new Date("2026-08-27T00:00:00Z"));
      Array.from(state.storage.sql.exec(
        `INSERT INTO inbox_events
          (dedupe_key, kind, status, normalized_key, response_text, visual_intent,
           created_at, updated_at)
         VALUES (?, 'telegram', 'ready', ?, ?, ?, ?, ?)`,
        "telegram:visual",
        "aster",
        "✓ Saved.",
        JSON.stringify({
          senseIndex: 0,
          category: "plant",
          query: "aster flower",
          description: "An aster flower.",
        }),
        "2026-08-27T00:00:00Z",
        "2026-08-27T00:00:00Z",
      ));

      store.deleteEntries(["aster"], new Date("2026-08-27T00:01:00Z"));

      expect(rows<{ visual_intent: string | null }>(
        state.storage,
        "SELECT visual_intent FROM inbox_events WHERE dedupe_key = 'telegram:visual'",
      )).toEqual([{ visual_intent: null }]);
    });
  });
});

describe("VocabularyStore selection", () => {
  it("orders due cards ahead of unseen ones and skips cards buried for the local day", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 3);
      // entry-1 forward is due later than entry-3 forward; entry-2 forward is buried.
      makeDue(state.storage, 1, "2026-07-20T06:00:00Z");
      makeDue(state.storage, 3, "2026-07-20T09:00:00Z");
      makeDue(state.storage, 5, "2026-07-20T03:00:00Z");
      Array.from(
        state.storage.sql.exec(
          "UPDATE vocabulary_cards SET buried_until_local_date = '2026-07-20' WHERE id = 3",
        ),
      );

      const started = store.startReview(new Date("2026-07-20T10:00:00Z"));
      expect(started.status).toBe(StudyStartStatus.STARTED);
      const cardIds = started.snapshot!.queue.map((item) => item.card.id);
      expect(cardIds.slice(0, 2)).toEqual([5, 1]);
      expect(cardIds).not.toContain(3);
    });
  });

  it("introduces ten distinct unseen entries per local day across sessions", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 16);
      const expectedCardIds = Array.from({ length: 10 }, (_, index) => index * 2 + 1);

      const started = store.startReview(new Date("2026-07-20T10:00:00Z"));
      expect(started.snapshot!.queue.map((item) => item.card.id)).toEqual(expectedCardIds);
      expect(new Set(started.snapshot!.queue.map((item) => item.card.entryId)).size).toBe(10);
      expect(
        rows<{ count: number }>(
          state.storage,
          "SELECT COUNT(DISTINCT entry_id) AS count FROM vocabulary_cards " +
            "WHERE introduced_local_date = '2026-07-20'",
        )[0]!.count,
      ).toBe(10);
      expect(
        rows<{ id: number }>(
          state.storage,
          "SELECT id FROM vocabulary_cards " +
            "WHERE introduced_local_date = '2026-07-20' ORDER BY id",
        ).map(({ id }) => id),
      ).toEqual(expectedCardIds);

      expect(store.exitStudy(new Date("2026-07-20T10:05:00Z"))).toBe(
        StudyMutationStatus.COMPLETED,
      );
      const second = store.startReview(new Date("2026-07-20T11:00:00Z"));
      expect(second.snapshot!.queue.map((item) => item.card.id)).toEqual(expectedCardIds);
    });
  });

  it("shuffles the selected review cards instead of presenting them in capture order", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      // random() = 0 swaps each tail element with the head: [1..n] -> [2, 3, ..., n, 1].
      const store = new VocabularyStore(state.storage, "UTC", () => 0);
      seedEntries(store, 4);
      const started = store.startReview(new Date("2026-07-20T10:00:00Z"));
      expect(started.snapshot!.queue.map((item) => item.card.id)).toEqual([3, 5, 7, 1]);
    });
  });

  it("repairs unqueued siblings incorrectly marked as introduced", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      store.captureEntry("polyseme", [CARD, SECOND_CARD], new Date("2026-07-20T09:00:00Z"));
      const started = store.startReview(new Date("2026-07-20T10:00:00Z"));
      expect(started.snapshot!.queue.map((item) => item.card.id)).toEqual([1]);

      Array.from(
        state.storage.sql.exec(
          `UPDATE vocabulary_cards
           SET introduced_local_date = '2026-07-20'
           WHERE entry_id = 1`,
        ),
      );

      initializeSchema(state.storage.sql);
      expect(
        rows<{ introduced_local_date: string | null }>(
          state.storage,
          `SELECT introduced_local_date FROM vocabulary_cards
           WHERE entry_id = 1 ORDER BY id`,
        ),
      ).toEqual([
        { introduced_local_date: "2026-07-20" },
        { introduced_local_date: "2026-07-20" },
        { introduced_local_date: "2026-07-20" },
      ]);

      store.runCardMaintenance();
      expect(
        rows<{ id: number; introduced_local_date: string | null }>(
          state.storage,
          `SELECT id, introduced_local_date
           FROM vocabulary_cards
           WHERE entry_id = 1
           ORDER BY id`,
        ),
      ).toEqual([
        { id: 1, introduced_local_date: "2026-07-20" },
        { id: 2, introduced_local_date: null },
        { id: 3, introduced_local_date: null },
      ]);
    });
  });

  it("repairs skipped-only history once, preserving active work and rechecking imports", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 3);
      const now = new Date("2026-07-20T10:00:00Z");
      const session = store.startReview(now).snapshot!;
      // Reconstruct a retired queue item with no remaining route into study.
      rows(state.storage, "UPDATE study_queue SET status = 'skipped' WHERE card_id = 5");
      const before = rows(state.storage, "SELECT * FROM study_queue ORDER BY id");
      store.runCardMaintenance();
      expect(rows(state.storage, "SELECT id FROM vocabulary_cards WHERE introduced_local_date IS NOT NULL ORDER BY id"))
        .toEqual([{ id: 1 }, { id: 3 }]);
      expect(rows(state.storage, "SELECT * FROM study_queue ORDER BY id")).toEqual(before);
      rows(state.storage, "UPDATE vocabulary_cards SET introduced_local_date = '2026-07-20' WHERE id = 5");
      store.runCardMaintenance();
      expect(rows(state.storage, "SELECT introduced_local_date FROM vocabulary_cards WHERE id = 5"))
        .toEqual([{ introduced_local_date: "2026-07-20" }]);
      store.normalizeImportedCards();
      expect(store.snapshot(now)?.sessionId).toBe(session.sessionId);
      expect(store.snapshot(new Date("2026-07-21T10:00:00Z"))!.queue
        .filter((item) => item.status !== StudyQueueStatus.SKIPPED)
        .map((item) => item.card.id)).toEqual([1, 3, 5]);
    });
  });

  it("keeps last-exit carryovers but releases one superseded while buried", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 2);
      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);
      store.exitStudy(now);
      store.runCardMaintenance();
      expect(rows(state.storage, "SELECT id FROM vocabulary_cards WHERE introduced_local_date IS NOT NULL ORDER BY id"))
        .toEqual([{ id: 1 }, { id: 3 }]);
      rows(state.storage, "UPDATE vocabulary_cards SET buried_until_local_date = '2026-07-20' WHERE id = 1");
      expect(store.startReview(now).snapshot!.queue.map((item) => item.card.id)).toEqual([3]);
      expect(rows(state.storage, "SELECT introduced_local_date FROM vocabulary_cards WHERE id = 1"))
        .toEqual([{ introduced_local_date: null }]);
      store.exitStudy(now);
      const tomorrow = new Date("2026-07-21T10:00:00Z");
      expect(store.startReview(tomorrow).snapshot!.queue.map((item) => item.card.id)).toEqual([3, 1]);
    });
  });

  it("introduces every sense card on later days after sibling burial", async () => {
    await runInDurableObject(stub(), (_instance, _state) => {
      const store = new VocabularyStore(_state.storage, "UTC");
      store.captureEntry("polyseme", [CARD, SECOND_CARD], new Date("2026-07-19T09:00:00Z"));

      const firstDay = new Date("2026-07-20T10:00:00Z");
      const first = store.startReview(firstDay);
      expect(first.snapshot!.queue.map((item) => item.card.id)).toEqual([1]);
      answerCurrent(store, ReviewRating.GOOD, firstDay);

      const secondDay = new Date("2026-07-21T10:00:00Z");
      const second = store.startReview(secondDay);
      expect(second.snapshot!.queue.map((item) => item.card.id)).toEqual([2]);
      answerCurrent(store, ReviewRating.GOOD, secondDay);

      const seen = new Set([1, 2]);
      for (let day = 22; day <= 31 && !seen.has(3); day += 1) {
        const now = new Date(`2026-07-${day}T10:00:00Z`);
        const started = store.startReview(now);
        if (started.status === StudyStartStatus.EMPTY) continue;
        expect(started.status).toBe(StudyStartStatus.STARTED);
        const cardId = started.snapshot!.queue[0]!.card.id;
        seen.add(cardId);
        if (cardId !== 3) answerCurrent(store, ReviewRating.GOOD, now);
      }
      expect(seen).toEqual(new Set([1, 2, 3]));
    });
  });

  it("reserves seven introductions for untouched entries and three for practiced siblings", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      for (let index = 1; index <= 3; index += 1) {
        store.captureEntry(
          `practiced-${index}`,
          [CARD, SECOND_CARD],
          new Date(`2026-05-0${index}T00:00:00Z`),
        );
      }
      const firstDay = new Date("2026-07-20T10:00:00Z");
      const practiced = store.startReview(firstDay);
      expect(practiced.snapshot!.queue.map((item) => item.card.direction)).toEqual([
        CardDirection.FORWARD,
        CardDirection.FORWARD,
        CardDirection.FORWARD,
      ]);
      for (let index = 0; index < 3; index += 1) {
        answerCurrent(store, ReviewRating.GOOD, firstDay);
      }

      seedEntries(store, 10, "untouched");
      const started = store.startReview(new Date("2026-07-21T10:00:00Z"));
      expect(started.status).toBe(StudyStartStatus.STARTED);
      expect(started.snapshot!.queue.map((item) => item.card.entryId)).toEqual([
        4, 5, 6, 7, 8, 9, 10, 1, 2, 3,
      ]);
      expect(started.snapshot!.queue.map((item) => item.card.direction)).toEqual([
        CardDirection.FORWARD,
        CardDirection.FORWARD,
        CardDirection.FORWARD,
        CardDirection.FORWARD,
        CardDirection.FORWARD,
        CardDirection.FORWARD,
        CardDirection.FORWARD,
        CardDirection.REVERSE,
        CardDirection.REVERSE,
        CardDirection.REVERSE,
      ]);
    });
  });

  it("gives first reverse definitions priority over older words' additional definitions", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      for (let index = 1; index <= 10; index += 1) {
        store.captureEntry(
          `multi-${index}`,
          DIVERSE_CARDS,
          new Date(`2026-06-${String(index).padStart(2, "0")}T00:00:00Z`),
        );
      }
      const forwardDay = new Date("2026-07-01T10:00:00Z");
      store.startReview(forwardDay);
      for (let index = 0; index < 10; index += 1) {
        answerCurrent(store, ReviewRating.GOOD, forwardDay);
      }
      const reverseDay = new Date("2026-07-02T10:00:00Z");
      store.startTest(CardDirection.REVERSE, reverseDay);
      for (let index = 0; index < 5; index += 1) {
        answerCurrent(store, ReviewRating.GOOD, reverseDay);
      }
      Array.from(state.storage.sql.exec(
        "UPDATE vocabulary_cards SET effective_due_at = ? WHERE state != 'new'",
        "2026-08-01T00:00:00Z",
      ));
      const review = store.startReview(new Date("2026-07-09T10:00:00Z"));
      expect(review.status).toBe(StudyStartStatus.STARTED);
      expect(review.snapshot!.queue.map((item) => item.card.entryId)).toEqual([
        6, 7, 8, 9, 10, 1, 2, 3, 4, 5,
      ]);
      expect(review.snapshot!.queue.every((item) => item.card.direction === CardDirection.REVERSE))
        .toBe(true);
      const rollover = store.startReview(new Date("2026-07-10T10:00:00Z"));
      expect(rollover.status).toBe(StudyStartStatus.RESUMED);
      expect(rollover.snapshot!.queue.map((item) => item.card.entryId)).toEqual([
        6, 7, 8, 9, 10, 1, 2, 3, 4, 5,
      ]);
    });
  });

  it("lends unused untouched capacity to practiced siblings", async () => {
    await runInDurableObject(stub(), (_instance, _state) => {
      const store = new VocabularyStore(_state.storage, "UTC");
      for (let index = 1; index <= 10; index += 1) {
        store.captureEntry(
          `practiced-${index}`,
          [CARD],
          new Date(`2026-06-${String(index).padStart(2, "0")}T00:00:00Z`),
        );
      }
      const firstDay = new Date("2026-07-20T10:00:00Z");
      store.startReview(firstDay);
      for (let index = 0; index < 10; index += 1) {
        answerCurrent(store, ReviewRating.GOOD, firstDay);
      }

      const second = store.startReview(new Date("2026-07-21T10:00:00Z"));
      expect(second.snapshot!.queue).toHaveLength(10);
      expect(second.snapshot!.queue.every(
        (item) => item.card.direction === CardDirection.REVERSE,
      )).toBe(true);
    });
  });

  it("does not let directional tests consume daily review introductions", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 20);
      const now = new Date("2026-07-20T10:00:00Z");

      const test = store.startTest(CardDirection.FORWARD, now);
      expect(test.snapshot!.queue.map((item) => item.card.entryId)).toEqual([1, 2, 3, 4, 5]);
      expect(store.exitStudy(now)).toBe(StudyMutationStatus.COMPLETED);

      const review = store.startReview(now);
      expect(review.snapshot!.queue.map((item) => item.card.entryId)).toEqual(
        Array.from({ length: 10 }, (_, index) => index + 1),
      );
    });
  });

  it("reports an empty library rather than an empty session", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      const started = store.startReview(new Date("2026-07-20T10:00:00Z"));
      expect(started.status).toBe(StudyStartStatus.EMPTY);
      expect(rows(state.storage, "SELECT id FROM study_sessions")).toHaveLength(0);
    });
  });
});

describe("VocabularyStore prompt delivery gating", () => {
  it("keeps a prepared prompt unanswerable until a delivery is recorded", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 2);
      store.startReview(new Date("2026-07-20T10:00:00Z"));
      const plan = store.currentPromptPlan(new Date("2026-07-20T10:00:00Z"))!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "What does it mean?", new Date("2026-07-20T10:00:00Z"));

      expect(prompt!.status).toBe(StudyPromptStatus.PREPARED);
      expect(store.answerablePrompt()).toBeNull();
      expect(store.recordAnswer(prompt!.id, "guess", CORRECT)).toBeNull();

      const delivered = store.recordDelivery(prompt!.id, {
        deliveryId: "5150",
        contentFingerprint: "a".repeat(64),
      });
      expect(delivered!.status).toBe(StudyPromptStatus.DELIVERED);
      expect(store.answerablePrompt()?.id).toBe(prompt!.id);
      const attempt = rows<{ status: string; outbound_delivery_id: string; receipt_at: string }>(
        state.storage,
        "SELECT * FROM prompt_delivery_attempts WHERE prompt_id = ?",
        prompt!.id,
      );
      expect(attempt).toHaveLength(1);
      expect(attempt[0]).toMatchObject({ status: "delivered", outbound_delivery_id: "5150" });
    });
  });

  it("records a failed attempt without ever making the prompt answerable", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 2);
      store.startReview(new Date("2026-07-20T10:00:00Z"));
      const plan = store.currentPromptPlan(new Date("2026-07-20T10:00:00Z"))!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "What does it mean?", new Date("2026-07-20T10:00:00Z"))!;

      expect(store.recordDeliveryFailure(prompt.id, { error: "telegram_delivery_failed" })!.status)
        .toBe(StudyPromptStatus.PREPARED);
      expect(store.answerablePrompt()).toBeNull();
      expect(rows(state.storage, "SELECT id FROM prompt_delivery_attempts WHERE status = 'failed'"))
        .toHaveLength(1);

      // The same prompt stays retryable and can still be promoted later.
      expect(
        store.recordDelivery(prompt.id, { deliveryId: "7", contentFingerprint: "b".repeat(64) })!
          .status,
      ).toBe(StudyPromptStatus.DELIVERED);
      expect(
        rows<{ attempt_number: number }>(
          state.storage,
          "SELECT attempt_number FROM prompt_delivery_attempts WHERE prompt_id = ? ORDER BY id",
          prompt.id,
        ).map(({ attempt_number }) => attempt_number),
      ).toEqual([1, 2]);
    });
  });

  it("blocks new delivery only while the ready inbox owns this prepared prompt", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 1);
      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);
      const plan = store.currentPromptPlan(now)!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "Question?", now)!;
      rows(state.storage, `INSERT INTO inbox_events
        (dedupe_key, kind, status, prepared_target_id, created_at, updated_at)
        VALUES ('ticker', 'daily_review', 'ready', ?, ?, ?)`, prompt.id, now.toISOString(), now.toISOString());
      expect(store.inFlightDelivery()).toBe(true);
      store.recordDeliveryIntent(prompt.id, { deliveryId: "out", contentFingerprint: "abc", now });
      rows(state.storage, "UPDATE inbox_events SET status = 'failed'");
      expect(store.inFlightDelivery()).toBe(false);
      rows(state.storage, "DELETE FROM inbox_events");
      expect(store.inFlightDelivery()).toBe(false);
      expect(store.currentPromptPlan(now)?.snapshot.currentPrompt?.id).toBe(prompt.id);
    });
  });

  it("moves a delivered prompt to awaiting rating on an immutable answer draft", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 2);
      store.startReview(new Date("2026-07-20T10:00:00Z"));
      const plan = store.currentPromptPlan(new Date("2026-07-20T10:00:00Z"))!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "Question?", new Date("2026-07-20T10:00:00Z"))!;
      store.recordDelivery(prompt.id, { deliveryId: "9", contentFingerprint: "c".repeat(64) });

      expect(store.recordAnswer(prompt.id, "  ", CORRECT)).toBeNull();
      expect(store.recordAnswer(prompt.id, "answer", { grade: EvaluationGrade.CORRECT, feedback: " " }))
        .toBeNull();
      expect(store.recordAnswer(prompt.id, "answer", CORRECT)!.status)
        .toBe(StudyPromptStatus.ANSWERED);
      expect(store.awaitingRating()?.id).toBe(prompt.id);
      expect(store.currentAnswerContext()?.draft).toMatchObject({
        submittedAnswer: "answer",
        evaluation: CORRECT,
      });
      expect(() =>
        Array.from(
          state.storage.sql.exec("UPDATE answer_drafts SET submitted_answer = 'x' WHERE prompt_id = ?", prompt.id),
        ),
      ).toThrow(/immutable/u);
    });
  });
});

describe("VocabularyStore finalization", () => {
  it("applies the FSRS transition, buries siblings, and advances the queue", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      store.captureEntry("obdurate", [CARD], new Date("2026-06-01T00:00:00Z"));
      store.captureEntry("laconic", [CARD], new Date("2026-06-02T00:00:00Z"));
      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);

      const { prompt, result } = answerCurrent(store, ReviewRating.GOOD, now);
      expect(result.status).toBe(FinalizeStatus.COMPLETED);
      expect(result.transition!.after.repetitions).toBe(1);
      expect(readInspectorData(state.storage, now.toISOString()).entries[0]).toMatchObject({
        lastReviewed: "2026-07-20T10:00:00Z",
        status: "learning",
      });
      expect(rows(state.storage, "SELECT source FROM review_attempts")).toEqual([{ source: "review" }]);

      const card = rows<{
        state: string;
        stability: number;
        difficulty: number;
        effective_due_at: string;
        repetitions: number;
      }>(state.storage, "SELECT * FROM vocabulary_cards WHERE id = 1")[0]!;
      expect(card.state).toBe("review");
      expect(card.repetitions).toBe(1);
      expect(card.stability).toBeCloseTo(result.transition!.after.stability!, 12);
      expect(new Date(card.effective_due_at).getTime())
        .toBe(result.transition!.effectiveDue.getTime());

      // The reverse sibling of the same entry was not selected into this
      // distinct-entry queue, and finalization still buries it for the day.
      const sibling = rows<{ buried_until_local_date: string | null; effective_due_at: string }>(
        state.storage,
        "SELECT * FROM vocabulary_cards WHERE id = 2",
      )[0]!;
      expect(sibling.buried_until_local_date).toBe("2026-07-20");
      expect(sibling.effective_due_at).toBe("2026-06-01T00:00:00Z");
      const queue = result.snapshot!.queue;
      expect(queue.find((item) => item.card.id === 3)!.status).toBe(StudyQueueStatus.CURRENT);
      expect(
        rows<{ status: string }>(state.storage, "SELECT status FROM study_prompts WHERE id = ?", prompt.id)[0],
      ).toEqual({ status: "completed" });
      expect(
        rows<{ count: number }>(state.storage, "SELECT COUNT(*) AS count FROM review_attempts")[0]!.count,
      ).toBe(1);
    });
  });

  it("refuses to finalize a prompt that has no answer and one already completed", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 2);
      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);
      const plan = store.currentPromptPlan(now)!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "Question?", now)!;
      store.recordDelivery(prompt.id, { deliveryId: "1", contentFingerprint: "d".repeat(64) });

      expect(store.finalize(prompt.id, ReviewRating.GOOD, now).status).toBe(FinalizeStatus.NO_ANSWER);
      store.recordAnswer(prompt.id, "answer", CORRECT, now);
      expect(store.finalize(prompt.id, ReviewRating.GOOD, now).status).toBe(FinalizeStatus.COMPLETED);
      expect(store.finalize(prompt.id, ReviewRating.GOOD, now).status).toBe(FinalizeStatus.STALE);
    });
  });

  it("preserves migrated audit fields through finalization, replay and release on exit", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 1);
      const legacy = { lastReviewed: "2026-06-02T10:00:00.123456Z", reviewStatus: "reviewed" };
      rows(state.storage, `UPDATE vocabulary_entries SET last_reviewed = ?, review_status = ? WHERE id = 1`,
        legacy.lastReviewed, legacy.reviewStatus);
      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);
      answerCurrent(store, ReviewRating.AGAIN, now, {
        grade: EvaluationGrade.INCORRECT, feedback: "Wrong.",
      }, "good");
      const original = rows(state.storage, "SELECT * FROM review_attempts");
      expect(store.getEntryById(1)).toMatchObject(legacy);
      expect(readInspectorData(state.storage, now.toISOString()).entries[0]).toMatchObject({
        lastReviewed: "2026-07-20T10:00:00Z", status: "learning",
      });
      expect(store.replayWrongAnswers(now)?.corrections[0]?.applied).toBe(true);
      expect(store.getEntryById(1)).toMatchObject(legacy);
      expect(readInspectorData(state.storage, now.toISOString()).entries[0]).toMatchObject({
        lastReviewed: legacy.lastReviewed, status: "unseen",
      });
      expect(store.currentPromptPlan(now)?.context.queueItem.card.state).toBe("new");
      expect(store.exitStudy(now)).toBe(StudyMutationStatus.COMPLETED);
      expect(rows(state.storage, "SELECT introduced_local_date FROM vocabulary_cards WHERE id = 1"))
        .toEqual([{ introduced_local_date: null }]);
      expect(store.startReview(now).snapshot!.queue.map((item) => item.card.id)).toEqual([1]);
      expect(rows(state.storage, "SELECT * FROM review_attempts")).toEqual(original);
    });
  });

  it("restores the latest sibling review and leaves historical attempts alone during maintenance", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 1);
      const first = new Date("2026-07-20T10:00:00Z");
      store.startReview(first);
      answerCurrent(store, ReviewRating.GOOD, first);
      const tomorrow = new Date("2026-07-21T10:00:00Z");
      expect(store.startReview(tomorrow).snapshot!.queue[0]!.card.id).toBe(2);
      answerCurrent(store, ReviewRating.AGAIN, tomorrow, {
        grade: EvaluationGrade.INCORRECT, feedback: "Wrong.",
      }, "hard");
      expect(store.replayWrongAnswers(tomorrow)?.corrections[0]?.applied).toBe(true);
      expect(readInspectorData(state.storage, tomorrow.toISOString()).entries[0]).toMatchObject({
        lastReviewed: "2026-07-20T10:00:00Z",
        status: "learning",
      });
      store.exitStudy(tomorrow);
      expect(store.startReview(tomorrow).snapshot!.queue.map((item) => item.card.id)).toEqual([2]);
      store.exitStudy(tomorrow);
      rows(state.storage, `INSERT INTO study_sessions(mode, status, started_at, completed_at, local_date)
        VALUES ('review', 'completed', ?, ?, '2026-07-21')`, tomorrow.toISOString(), tomorrow.toISOString());
      store.runCardMaintenance();
      expect(rows(state.storage, "SELECT introduced_local_date FROM vocabulary_cards WHERE id = 2"))
        .toEqual([{ introduced_local_date: "2026-07-21" }]);
    });
  });

  it("appends one tail retry after Again in a daily review", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      store.captureEntry("obdurate", [CARD], new Date("2026-06-01T00:00:00Z"));
      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);

      const first = answerCurrent(store, ReviewRating.AGAIN, now, {
        grade: EvaluationGrade.INCORRECT,
        feedback: "Wrong.",
      });
      expect(first.result.transition!.retrySameSession).toBe(true);
      expect(first.result.snapshot!.status).toBe("active");
      expect(first.result.snapshot!.queue.map((item) => [
        item.status,
        item.retryOfQueueItemId,
      ])).toEqual([
        [StudyQueueStatus.COMPLETED, null],
        [StudyQueueStatus.CURRENT, first.result.snapshot!.queue[0]!.id],
      ]);

      const retryAt = new Date("2026-07-20T10:05:00Z");
      const retry = answerCurrent(store, ReviewRating.GOOD, retryAt);
      expect(retry.result.transition!.retrySameSession).toBe(false);
      expect(retry.result.snapshot!.status).toBe("completed");
      expect(retry.result.snapshot!.queue).toHaveLength(2);
      expect(retry.result.snapshot!.queue.every(
        (item) => item.status === StudyQueueStatus.COMPLETED,
      )).toBe(true);
      expect(
        rows<{ is_same_session_retry: number }>(
          state.storage,
          "SELECT is_same_session_retry FROM review_attempts ORDER BY id",
        ),
      ).toEqual([{ is_same_session_retry: 0 }, { is_same_session_retry: 1 }]);
    });
  });

  it("appends another tail retry whenever a daily-review retry is Again", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      store.captureEntry("obdurate", [CARD], new Date("2026-06-01T00:00:00Z"));
      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);
      const first = answerCurrent(store, ReviewRating.AGAIN, now, {
        grade: EvaluationGrade.INCORRECT,
        feedback: "Wrong.",
      });

      const retryAt = new Date("2026-07-20T10:05:00Z");
      const second = answerCurrent(store, ReviewRating.AGAIN, retryAt, {
        grade: EvaluationGrade.INCORRECT,
        feedback: "Still wrong.",
      });
      expect(second.result.transition!.retrySameSession).toBe(true);
      expect(second.result.snapshot!.status).toBe("active");
      expect(second.result.snapshot!.queue.map((item) => [
        item.status,
        item.retryOfQueueItemId,
      ])).toEqual([
        [StudyQueueStatus.COMPLETED, null],
        [StudyQueueStatus.COMPLETED, first.result.snapshot!.queue[0]!.id],
        [StudyQueueStatus.CURRENT, second.result.snapshot!.queue[1]!.id],
      ]);

      const third = answerCurrent(store, ReviewRating.AGAIN, new Date("2026-07-20T10:10:00Z"), {
        grade: EvaluationGrade.INCORRECT,
        feedback: "Still wrong.",
      });
      expect(third.result.transition!.retrySameSession).toBe(true);
      expect(third.result.snapshot!.status).toBe("active");
      expect(third.result.snapshot!.queue.map((item) => item.retryOfQueueItemId)).toEqual([
        null,
        first.result.snapshot!.queue[0]!.id,
        second.result.snapshot!.queue[1]!.id,
        third.result.snapshot!.queue[2]!.id,
      ]);

      const completed = answerCurrent(store, ReviewRating.GOOD, new Date("2026-07-20T10:15:00Z"));
      expect(completed.result.snapshot!.status).toBe("completed");
      expect(completed.result.snapshot!.queue).toHaveLength(4);
      expect(
        rows<{ is_same_session_retry: number }>(
          state.storage,
          "SELECT is_same_session_retry FROM review_attempts ORDER BY id",
        ),
      ).toEqual([
        { is_same_session_retry: 0 },
        { is_same_session_retry: 1 },
        { is_same_session_retry: 1 },
        { is_same_session_retry: 1 },
      ]);
    });
  });
});

describe("VocabularyStore directional tests", () => {
  it("resumes a migrated interrupted forward test with no current item", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 5);
      const now = new Date("2026-07-20T10:00:00Z");
      const started = store.startTest(CardDirection.FORWARD, now);
      answerCurrent(store, ReviewRating.GOOD, now);
      rows(state.storage, "UPDATE study_sessions SET status = 'interrupted'");
      rows(state.storage, "UPDATE study_queue SET status = 'queued' WHERE status = 'current'");
      expect(store.startTest(CardDirection.REVERSE, now).status).toBe(StudyStartStatus.CONFLICT);
      const resumed = store.startTest(CardDirection.FORWARD, now);
      expect(resumed.status).toBe(StudyStartStatus.RESUMED);
      expect(resumed.snapshot?.sessionId).toBe(started.snapshot?.sessionId);
      expect(store.currentPromptPlan(now)?.context.entry.id).toBe(2);
      expect(answerCurrent(store, ReviewRating.GOOD, now).result.snapshot?.progress.completed).toBe(2);
      expect(rows(state.storage, "SELECT DISTINCT source FROM review_attempts"))
        .toEqual([{ source: "test_forward" }]);
    });
  });

  it("requires five cards from five distinct entries and starts nothing on a shortfall", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 4);
      const short = store.startTest(CardDirection.FORWARD, new Date("2026-07-20T10:00:00Z"));
      expect(short.status).toBe(StudyStartStatus.EMPTY);
      expect(short.availableCount).toBe(4);
      expect(rows(state.storage, "SELECT id FROM study_sessions")).toHaveLength(0);
      expect(rows(state.storage, "SELECT id FROM study_queue")).toHaveLength(0);

      store.captureEntry("entry-5", [CARD, SECOND_CARD], new Date("2026-06-05T00:00:00Z"));
      const started = store.startTest(CardDirection.FORWARD, new Date("2026-07-20T10:00:00Z"));
      expect(started.status).toBe(StudyStartStatus.STARTED);
      expect(started.snapshot!.mode).toBe(StudyMode.TEST_FORWARD);
      const entryIds = started.snapshot!.queue.map((item) => item.card.entryId);
      expect(entryIds).toHaveLength(5);
      expect(new Set(entryIds).size).toBe(5);
      expect(started.snapshot!.queue.every((item) => item.card.direction === "forward")).toBe(true);
    });
  });

  it("selects only unseen entries and bypasses the daily quota for explicit tests", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 10);
      for (const cardId of [1, 3, 5, 7, 9]) {
        makeDue(state.storage, cardId, "2026-07-25T00:00:00Z");
      }
      Array.from(
        state.storage.sql.exec(
          `UPDATE vocabulary_cards
           SET introduced_local_date = '2026-07-20'
           WHERE id IN (1, 3, 5, 7, 9)`,
        ),
      );

      const started = store.startTest(
        CardDirection.FORWARD,
        new Date("2026-07-20T10:00:00Z"),
      );

      expect(started.status).toBe(StudyStartStatus.STARTED);
      expect(started.snapshot!.queue.map((item) => item.card.id)).toEqual([
        11, 13, 15, 17, 19,
      ]);
      expect(
        started.snapshot!.queue.every((item) => item.card.state === "new"),
      ).toBe(true);
    });
  });

  it("introduces reverse definitions breadth-first across successive test sessions", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      for (let index = 1; index <= 10; index += 1) {
        store.captureEntry(
          `multi-${index}`,
          DIVERSE_CARDS,
          new Date(`2026-06-${String(index).padStart(2, "0")}T00:00:00Z`),
        );
      }
      for (let batch = 0; batch < 6; batch += 1) {
        const now = new Date(Date.UTC(2026, 6, 1 + batch * 7, 10));
        const started = store.startTest(CardDirection.REVERSE, now);
        expect(started.status).toBe(StudyStartStatus.STARTED);
        expect(started.snapshot!.queue.map((item) => item.card.entryId)).toEqual(
          batch % 2 === 0 ? [1, 2, 3, 4, 5] : [6, 7, 8, 9, 10],
        );
        for (let index = 0; index < 5; index += 1) {
          expect(answerCurrent(store, ReviewRating.GOOD, now).result.status)
            .toBe(FinalizeStatus.COMPLETED);
        }
      }
      expect(store.startTest(CardDirection.REVERSE, new Date("2026-08-20T10:00:00Z")).status)
        .toBe(StudyStartStatus.EMPTY);
    });
  });

  it("spaces new reverse definitions by seven local days without delaying due reviews", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "Asia/Kuala_Lumpur");
      for (let index = 1; index <= 5; index += 1) {
        store.captureEntry(`multi-${index}`, DIVERSE_CARDS, new Date("2026-06-01T00:00:00Z"));
      }
      const firstDay = new Date("2026-07-20T16:30:00Z"); // July 21 locally.
      const first = store.startTest(CardDirection.REVERSE, firstDay);
      const firstCardIds = first.snapshot!.queue.map((item) => item.card.id);
      for (let index = 0; index < 5; index += 1) {
        answerCurrent(store, ReviewRating.GOOD, firstDay);
      }
      Array.from(state.storage.sql.exec(
        "UPDATE vocabulary_cards SET effective_due_at = ? WHERE state != 'new'",
        "2026-07-25T00:00:00Z",
      ));
      const reviewDay = new Date("2026-07-25T10:00:00Z");
      const due = store.startReview(reviewDay);
      expect(due.snapshot!.queue.map((item) => item.card.id)).toEqual(firstCardIds);
      for (let index = 0; index < 5; index += 1) {
        answerCurrent(store, ReviewRating.GOOD, reviewDay);
      }
      expect(store.startTest(CardDirection.REVERSE, new Date("2026-07-27T15:59:59Z")).status)
        .toBe(StudyStartStatus.EMPTY);
      const next = store.startTest(CardDirection.REVERSE, new Date("2026-07-27T16:00:00Z"));
      expect(next.status).toBe(StudyStartStatus.STARTED);
      expect(next.snapshot!.queue.map((item) => item.card.entryId)).toEqual([1, 2, 3, 4, 5]);
      expect(next.snapshot!.queue.every((item) => !firstCardIds.includes(item.card.id))).toBe(true);
    });
  });

  it("selects one reverse card per entry and refuses a conflicting review", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      for (let index = 1; index <= 5; index += 1) {
        store.captureEntry(
          `multi-${index}`,
          [CARD, SECOND_CARD],
          new Date(`2026-06-0${index}T00:00:00Z`),
        );
      }
      const started = store.startTest(CardDirection.REVERSE, new Date("2026-07-20T10:00:00Z"));
      expect(started.status).toBe(StudyStartStatus.STARTED);
      expect(new Set(started.snapshot!.queue.map((item) => item.card.entryId)).size).toBe(5);
      expect(started.snapshot!.queue.every((item) => item.card.senseId !== null)).toBe(true);

      expect(store.startReview(new Date("2026-07-20T10:05:00Z")).status)
        .toBe(StudyStartStatus.CONFLICT);
      expect(store.startTest(CardDirection.REVERSE, new Date("2026-07-20T10:06:00Z")).status)
        .toBe(StudyStartStatus.RESUMED);
      expect(store.activeMode()).toBe(StudyMode.TEST_REVERSE);
      expect(rows(state.storage, "SELECT id FROM study_sessions")).toHaveLength(1);
      answerCurrent(store, ReviewRating.GOOD, new Date("2026-07-20T10:07:00Z"));
      expect(rows(state.storage, "SELECT source FROM review_attempts")).toEqual([{ source: "test_reverse" }]);
    });
  });

  it("keeps a tail retry out of the five-question denominator and the summary", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 5);
      const now = new Date("2026-07-20T10:00:00Z");
      const started = store.startTest(CardDirection.FORWARD, now);
      const sessionId = started.snapshot!.sessionId;

      const first = answerCurrent(store, ReviewRating.AGAIN, now, {
        grade: EvaluationGrade.INCORRECT,
        feedback: "Wrong.",
      });
      expect(first.result.snapshot!.progress).toEqual({ completed: 1, total: 5 });
      expect(first.result.snapshot!.queue).toHaveLength(6);

      for (let index = 0; index < 5; index += 1) {
        const outcome = answerCurrent(store, ReviewRating.GOOD, now);
        expect(outcome.result.status).toBe(FinalizeStatus.COMPLETED);
        expect(outcome.result.snapshot!.progress.total).toBe(5);
      }
      expect(store.activeMode()).toBeNull();
      expect(store.summary(sessionId)).toEqual({ correct: 4, partial: 0, incorrect: 1 });
      expect(
        rows<{ count: number }>(state.storage, "SELECT COUNT(*) AS count FROM review_attempts")[0]!
          .count,
      ).toBe(6);
      expect(
        rows<{
          rating: string;
          is_same_session_retry: number;
          retry_of_attempt_id: number | null;
        }>(
          state.storage,
          `SELECT rating, is_same_session_retry, retry_of_attempt_id
           FROM review_attempts
           WHERE retry_of_attempt_id IS NOT NULL`,
        ),
      ).toEqual([{
        rating: ReviewRating.GOOD,
        is_same_session_retry: 1,
        retry_of_attempt_id: 1,
      }]);
    });
  });
});

describe("VocabularyStore session boundaries", () => {
  it("leaves unanswered cards due on exit and carries them into the next session", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 3);
      const now = new Date("2026-07-20T10:00:00Z");
      const started = store.startReview(now);
      const queued = started.snapshot!.queue.map((item) => item.card.id);
      const plan = store.currentPromptPlan(now)!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "Question?", now)!;
      store.recordDelivery(prompt.id, { deliveryId: "3", contentFingerprint: "e".repeat(64) });

      expect(store.exitStudy(new Date("2026-07-20T10:30:00Z"))).toBe(StudyMutationStatus.COMPLETED);
      expect(store.activeMode()).toBeNull();
      expect(store.answerablePrompt()).toBeNull();
      expect(
        rows<{ status: string }>(state.storage, "SELECT status FROM study_prompts WHERE id = ?", prompt.id)[0],
      ).toEqual({ status: "cancelled" });
      expect(
        rows<{ repetitions: number }>(
          state.storage,
          "SELECT repetitions FROM vocabulary_cards WHERE id IN (SELECT id FROM vocabulary_cards)",
        ).every(({ repetitions }) => repetitions === 0),
      ).toBe(true);

      const resumed = store.startReview(new Date("2026-07-20T11:00:00Z"));
      expect(resumed.status).toBe(StudyStartStatus.STARTED);
      expect(resumed.snapshot!.queue.map((item) => item.card.id)).toEqual(queued);
    });
  });

  it("reconciles a local-day rollover once and pins the in-flight delivered prompt", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      // UTC+8: 2026-07-20T02:00Z is local 10:00, 2026-07-20T17:00Z is the next day.
      const store = new VocabularyStore(state.storage, "Asia/Kuala_Lumpur");
      seedEntries(store, 3);
      const started = store.startReview(new Date("2026-07-20T02:00:00Z"));
      expect(started.snapshot!.localDate).toBe("2026-07-20");
      const second = started.snapshot!.queue[1]!;

      // Deliver the second queue item's prompt, then roll the local day over.
      Array.from(
        state.storage.sql.exec(
          "UPDATE study_queue SET status = 'queued' WHERE session_id = ? AND status = 'current'",
          started.snapshot!.sessionId,
        ),
      );
      Array.from(
        state.storage.sql.exec("UPDATE study_queue SET status = 'current' WHERE id = ?", second.id),
      );
      const plan = store.currentPromptPlan(new Date("2026-07-20T02:05:00Z"))!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "Pinned question?", new Date("2026-07-20T02:05:00Z"))!;
      store.recordDelivery(prompt.id, { deliveryId: "11", contentFingerprint: "f".repeat(64) });

      const rolled = store.snapshot(new Date("2026-07-20T17:00:00Z"))!;
      expect(rolled.localDate).toBe("2026-07-21");
      expect(rolled.queue[0]!.id).toBe(second.id);
      expect(rolled.queue[0]!.status).toBe(StudyQueueStatus.CURRENT);
      expect(rolled.currentPrompt?.id).toBe(prompt.id);
      expect(store.answerablePrompt()?.id).toBe(prompt.id);

      const again = store.snapshot(new Date("2026-07-20T18:00:00Z"))!;
      expect(again.queue.map((item) => item.id)).toEqual(rolled.queue.map((item) => item.id));
      expect(again.queue.map((item) => item.position)).toEqual(
        rolled.queue.map((item) => item.position),
      );
    });
  });

  it("keeps rollover queues distinct by vocabulary entry", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "Asia/Kuala_Lumpur");
      store.captureEntry("polyseme", [CARD, SECOND_CARD], new Date("2026-06-01T00:00:00Z"));
      store.captureEntry("other", [CARD], new Date("2026-06-02T00:00:00Z"));
      for (const cardId of [1, 2, 3, 4, 5]) {
        makeDue(state.storage, cardId, "2026-07-19T00:00:00Z");
      }

      const started = store.startReview(new Date("2026-07-20T02:00:00Z"));
      expect(started.snapshot!.queue.map((item) => item.card.entryId)).toEqual([1, 2]);

      const rolled = store.snapshot(new Date("2026-07-20T17:00:00Z"))!;
      expect(
        rolled.queue
          .filter((item) => item.status !== StudyQueueStatus.SKIPPED)
          .map((item) => item.card.entryId),
      ).toEqual([1, 2]);
    });
  });

  it("continues a review when the first rating lands after local midnight", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "Asia/Kuala_Lumpur");
      seedEntries(store, 3);
      const beforeMidnight = new Date("2026-07-20T15:55:00Z");
      const afterMidnight = new Date("2026-07-20T16:05:00Z");
      const started = store.startReview(beforeMidnight);
      const plan = store.currentPromptPlan(beforeMidnight)!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "Question?", beforeMidnight)!;
      store.recordDelivery(prompt.id, {
        deliveryId: "midnight-1",
        contentFingerprint: "a".repeat(64),
        now: beforeMidnight,
      });
      store.recordAnswer(prompt.id, "an answer", CORRECT, beforeMidnight);

      const finalized = store.finalize(prompt.id, ReviewRating.EASY, afterMidnight);
      const continued = store.currentPromptPlan(afterMidnight);

      expect(finalized.status).toBe(FinalizeStatus.COMPLETED);
      expect(finalized.snapshot?.progress).toEqual({ completed: 1, total: 3 });
      expect(continued).not.toBeNull();
      expect(continued?.snapshot.localDate).toBe("2026-07-21");
      expect(continued?.snapshot.progress).toEqual({ completed: 1, total: 3 });
      expect(continued?.context.queueItem.card.id).not.toBe(plan.context.queueItem.card.id);
    });
  });

  it("retires a merely prepared prompt across a rollover and reselects its card", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "Asia/Kuala_Lumpur");
      seedEntries(store, 2);
      const started = store.startReview(new Date("2026-07-20T02:00:00Z"));
      const firstCardId = started.snapshot!.queue[0]!.card.id;
      const plan = store.currentPromptPlan(new Date("2026-07-20T02:05:00Z"))!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "Never delivered?", new Date("2026-07-20T02:05:00Z"))!;

      const rolled = store.snapshot(new Date("2026-07-20T17:00:00Z"))!;
      expect(rolled.localDate).toBe("2026-07-21");
      expect(
        rows<{ status: string }>(state.storage, "SELECT status FROM study_prompts WHERE id = ?", prompt.id)[0],
      ).toEqual({ status: "cancelled" });
      expect(rolled.currentPrompt).toBeNull();
      expect(rolled.queue.filter((item) => item.status !== StudyQueueStatus.SKIPPED)
        .map((item) => item.card.id)).toContain(firstCardId);
      expect(rows(state.storage,
        "SELECT introduced_local_date FROM study_queue WHERE card_id = ? AND status != 'skipped'",
        firstCardId,
      )).toEqual([{ introduced_local_date: "2026-07-20" }]);
    });
  });

  it("counts only backlog strictly before local midnight, including fractional timestamps", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "Asia/Kuala_Lumpur");
      seedEntries(store, 1);
      const now = new Date("2026-07-20T17:00:00Z"); // July 21 at 01:00.
      for (const due of ["2026-07-20T16:00:00Z", "2026-07-20T16:00:00.001Z", "2026-07-20T16:30:00Z"]) {
        makeDue(state.storage, 1, due);
        expect(store.overdueBacklog(now)).toBe(false);
      }
      makeDue(state.storage, 1, "2026-07-20T15:59:59.999Z");
      expect(store.overdueBacklog(now)).toBe(true);
      rows(state.storage, "UPDATE vocabulary_cards SET buried_until_local_date = '2026-07-21'");
      expect(store.overdueBacklog(now)).toBe(false);
    });
  });

  it("reports due work that no prompt can answer", async () => {
    await runInDurableObject(stub(), (_instance, state) => {
      const store = new VocabularyStore(state.storage, "UTC");
      seedEntries(store, 2);
      expect(store.dueButNotAnswerable(new Date("2026-07-20T10:00:00Z"))).toBe(false);
      makeDue(state.storage, 1, "2026-07-19T00:00:00Z");
      expect(store.dueButNotAnswerable(new Date("2026-07-20T10:00:00Z"))).toBe(true);
      expect(store.overdueBacklog(new Date("2026-07-20T10:00:00Z"))).toBe(true);
      expect(store.inFlightDelivery()).toBe(false);

      const now = new Date("2026-07-20T10:00:00Z");
      store.startReview(now);
      const plan = store.currentPromptPlan(now)!;
      const prompt = store.prepareCurrentPrompt(plan.promptKey, "Question?", now)!;
      expect(store.inFlightDelivery()).toBe(false);
      store.recordDeliveryFailure(prompt.id, { error: "boom" });
      expect(store.inFlightDelivery()).toBe(false);

      store.recordDelivery(prompt.id, { deliveryId: "13", contentFingerprint: "0".repeat(64) });
      expect(store.dueButNotAnswerable(now)).toBe(false);
    });
  });
});

describe("localMidnightUtc", () => {
  it("resolves fractional-offset zones exactly, matching Python's ZoneInfo", () => {
    expect(localMidnightUtc("2026-07-24", "Asia/Kolkata").toISOString()).toBe(
      "2026-07-23T18:30:00.000Z",
    );
    expect(localMidnightUtc("2026-07-24", "Asia/Kathmandu").toISOString()).toBe(
      "2026-07-23T18:15:00.000Z",
    );
    expect(localMidnightUtc("2026-07-24", "America/St_Johns").toISOString()).toBe(
      "2026-07-24T02:30:00.000Z",
    );
  });

  it("keeps whole-hour zones correct across DST", () => {
    expect(localMidnightUtc("2026-07-24", "UTC").toISOString()).toBe("2026-07-24T00:00:00.000Z");
    expect(localMidnightUtc("2026-07-24", "America/New_York").toISOString()).toBe(
      "2026-07-24T04:00:00.000Z",
    );
    expect(localMidnightUtc("2026-01-24", "America/New_York").toISOString()).toBe(
      "2026-01-24T05:00:00.000Z",
    );
  });
});

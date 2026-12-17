import { DurableObject } from "cloudflare:workers";

import {
  formatDirectionalTotals,
  formatEntry,
  formatHint,
  formatStudyEffortChoices,
  formatStudyEvaluation,
  formatStudyEvaluationResult,
  formatStudyPrompt,
  formatReplay,
  formatStudySchedule,
} from "./domain/formatting";
import { readInspectorData } from "./domain/inspector";
import type { InspectorData } from "./domain/inspector";
import {
  CaptureStatus,
  EntryImageOrigin,
  ImageBackfillStatus,
  CardDirection,
  EntryTextStatus,
  EvaluationGrade,
  FinalizeStatus,
  StudyMode,
  StudyMutationStatus,
  StudyPromptStatus,
  StudySessionStatus,
  StudyStartStatus,
} from "./domain/models";
import type {
  ReviewRating,
  StudyAnswerContext,
  StudyPromptSnapshot,
} from "./domain/models";
import { caseFold, normalizeEntryText, trimPythonWhitespace } from "./domain/normalization";
import {
  allowedRatings,
  isHintRequest,
  normalizeReverseAnswer,
  parseRating,
  parseStudyCommand,
} from "./domain/routing";
import type { StudyCommand, StudyCommandName } from "./domain/routing";
import {
  parseSnapshot, parseVerifiedEnvelope, readSnapshot, restoreSnapshot,
  sha256Snapshot, SnapshotConflict, streamSnapshotEnvelope, summarizeSnapshot,
} from "./domain/snapshot";
import { readSnapshotEnvelope } from "./domain/snapshot-stream";
import type { SnapshotImport, SnapshotSummary, SnapshotV3 } from "./domain/snapshot";
import { isTangibleVisualSense, validateVisualIntent } from "./domain/visual-enrichment";
import {
  DefinitionStatus,
  EvaluationStatus,
  OpenCodeAdapter,
  VisualSelectionStatus,
} from "./integrations/opencode";
import type { EvaluationResult } from "./integrations/opencode";
import { splitTelegramMessage, TelegramAdapter, TelegramSendError } from "./integrations/telegram";
import { ImageSearchAdapter } from "./integrations/image-search";
import type { ImageLookupRequest, PhotoCandidate } from "./integrations/image-types";
import {
  initializeSchema,
  migrateEntryApostrophes,
  migrateInboxDelivery,
  migrateInboxPhotoEntry,
  migrateInboxVisualIntent,
} from "./storage/schema";
import {
  TEST_REQUIRED_CARDS,
  VocabularyStore,
} from "./storage/vocabulary-store";
import type { ImageBackfillSummary } from "./storage/vocabulary-store";

const EMPTY_REPLY = "Send a word or phrase.";
const TOO_LONG_REPLY = "Send a word or phrase under 500 characters.";
const NOT_FOUND_REPLY = "I couldn't define that. Please try another word or phrase.";
const DEFINITION_ERROR_REPLY = "I couldn't define that. Please try again.";
const STORAGE_ERROR_REPLY = "I couldn't save that. Please try again.";
const REVIEW_ERROR_REPLY = "I couldn't load that review. Please try again.";
const STUDY_STORAGE_ERROR_REPLY = "I couldn't save that study step. Please try again.";
const NO_ACTIVE_REPLY = "There isn't a delivered study prompt waiting.";
const STALE_PROMPT_REPLY = "That study prompt is no longer current.";
const INVALID_ANSWER_REPLY = "Send a non-empty answer.";
const INVALID_RATING_REPLY = "Send one of the listed effort ratings.";
// The prompt stays answerable after a failed evaluation, so the next message
// is graded as the answer. Say so: a learner who replies with a question
// instead of re-sending their answer gets that question graded.
const EVALUATION_ERROR_REPLY =
  "I couldn't evaluate that answer, and nothing was recorded. " +
  "Send your answer again — the next message you send is graded as your answer.";
const EVALUATION_RATE_LIMIT_REPLY =
  "OpenCode's rate or usage limit was reached. Nothing was recorded. " +
  "Try again after the limit resets or usage is restored — the next message you send is graded as your answer.";
const REVIEW_USAGE = "Usage: /review";
const ENDSTUDY_USAGE = "Usage: /endstudy";
const PAUSE_USAGE = "Usage: /pause";
const UNPAUSE_USAGE = "Usage: /unpause";
const REPLAY_USAGE =
  "Usage: /replay\n" +
  "Forgive wrong answers in your latest session that were reverse-card misspellings " +
  "or effort ratings sent to the next prompt.";
const TEST_USAGE =
  "Usage: /test forward|reverse\n" +
  "Forward: recall each saved meaning from its word.\n" +
  "Reverse: recall the saved word from one exact definition.";
const COMMAND_USAGE: Readonly<Record<StudyCommandName, string>> = {
  review: REVIEW_USAGE,
  test: TEST_USAGE,
  endstudy: ENDSTUDY_USAGE,
  pause: PAUSE_USAGE,
  unpause: UNPAUSE_USAGE,
  replay: REPLAY_USAGE,
};
const PAUSED_REPLY =
  "Automatic reviews paused. Your unfinished review is preserved. " +
  "The pause ends 10 minutes after your last vocabulary request. " +
  "Use /unpause to resume sooner.";
const UNPAUSED_REPLY = "Automatic reviews resumed.";
const ALREADY_UNPAUSED_REPLY = "Automatic reviews were already active.";
const SHOW_ANSWER = "show answer";
const IDK_FEEDBACK = "You said you don't know the answer.";
const REVERSE_CORRECT_FEEDBACK = "Exact match to the saved entry.";
const REVERSE_INCORRECT_FEEDBACK = "That does not exactly match the saved entry.";
const DEFAULT_REVIEW_HOUR = 12;
const SEND_RETRY_DELAYS_SECONDS = [2, 4, 8, 16, 32, 60, 120, 300, 300, 300] as const;
const ACTIONABLE_ALARM_DELAY_MS = 150;
const NEXT_REVIEW_PROMPT_DELAY_MS = 250;

interface StudyControls {
  readonly eventId: number;
  readonly messageId: number;
  readonly promptId: number;
  readonly actions: readonly string[];
}

type InboxStatus = "pending" | "waiting" | "ready" | "completed" | "failed";
type InboxKind = "telegram" | "daily_review";
type Routed = "enqueued" | "duplicate";

type LanePayload =
  | {
      readonly lane: "capture";
      readonly displayText: string;
      readonly normalizedText: string;
    }
  | {
      readonly lane: "study" | "rating";
      readonly promptId: number;
      readonly answerText: string;
    };

interface InboxRow extends Record<string, SqlStorageValue> {
  id: number;
  dedupe_key: string;
  kind: InboxKind;
  status: InboxStatus;
  /**
   * Lane input while pending; once ready it carries the Telegram message ids of
   * the chunks already sent, so the delivery attempt can record every one.
   */
  payload: string | null;
  prepared_target_id: number | null;
  normalized_key: string | null;
  coalesced_to_event_id: number | null;
  response_text: string | null;
  visual_intent: string | null;
  photo_entry_id: number | null;
  photo_sense_id: number | null;
  study_phase: "question" | "evaluation" | null;
  next_chunk_index: number;
  attempt_count: number;
  created_at: string;
  updated_at: string;
  last_error: string | null;
}

export interface AdmittedTelegramMessage {
  readonly updateId: number;
  readonly messageId: number;
  readonly chatId: string;
  readonly senderId: string;
  readonly text: string;
  readonly receivedAt: string;
}

interface PhotoDeliveryRequest {
  readonly eventId: number;
  readonly senseId: number;
  readonly entryId: number;
  readonly fileId: string | null;
  readonly candidate: PhotoCandidate | null;
  readonly lookup: ImageLookupRequest;
}

interface StudyPreparation {
  readonly text: string;
  readonly promptId: number | null;
  readonly photo?: { readonly entryId: number; readonly senseId: number };
}

function timestamp(now = new Date()): string {
  return now.toISOString().replace(/\.000Z$/u, "Z");
}

function rows<T extends Record<string, SqlStorageValue>>(cursor: SqlStorageCursor<T>): T[] {
  return Array.from(cursor);
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The outstanding question replayed verbatim alongside the message that could
 * not be an answer, so nothing the learner sent is graded, captured, or lost.
 */
function interruption(label: string, promptText: string, userText: string, exit: string): string {
  return (
    `${label} Answer this delivered question first:\n\n` +
    `${promptText}\n\n` +
    "Your original message was:\n" +
    `${userText}\n\n` +
    `Complete or exit the ${exit}, then resubmit it.`
  );
}


export class VocabularyCompanion extends DurableObject<Env> {
  private readonly store: VocabularyStore;
  private readonly provider: OpenCodeAdapter;
  private readonly telegram: TelegramAdapter;
  private readonly images: ImageSearchAdapter;
  private readonly reviewHour: number;
  private readonly timeZone: string;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keep the default in step with VocabularyStore's, so a missing
    // HERMES_TIMEZONE renders due times in the same zone the scheduler uses.
    this.timeZone = env.HERMES_TIMEZONE || "Asia/Kuala_Lumpur";
    this.store = new VocabularyStore(ctx.storage, this.timeZone);
    this.provider = new OpenCodeAdapter({
      apiKey: env.OPENCODE_API_KEY,
      baseUrl: env.OPENCODE_BASE_URL,
      model: env.OPENCODE_MODEL,
    });
    this.telegram = new TelegramAdapter({
      botToken: env.TELEGRAM_BOT_TOKEN,
      chatId: env.TELEGRAM_ALLOWED_CHAT_ID,
    });
    this.images = new ImageSearchAdapter(this.provider);
    const hour = Number(env.HERMES_REVIEW_HOUR);
    this.reviewHour =
      Number.isSafeInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_REVIEW_HOUR;
    void this.ctx.blockConcurrencyWhile(async () => {
      initializeSchema(this.ctx.storage.sql);
      migrateInboxVisualIntent(this.ctx.storage.sql);
      migrateInboxPhotoEntry(this.ctx.storage.sql);
      migrateInboxDelivery(this.ctx.storage.sql);
      migrateEntryApostrophes(this.ctx.storage.sql);
      this.store.runCardMaintenance();
    });
  }

  async enqueueTelegramCallback(input: AdmittedTelegramMessage): Promise<Routed | "stale"> {
    const dedupeKey = `telegram:${input.updateId}`;
    if (this.findByDedupeKey(dedupeKey) !== null) {
      await this.rescheduleIfActionable();
      return "duplicate";
    }
    const controls = this.ctx.storage.kv.get<StudyControls>("study-controls");
    if (!controls || controls.messageId !== input.messageId) return "stale";
    const action = controls.actions.find((value) => `study:${controls.eventId}:${value}` === input.text);
    if (!action) return "stale";
    const context = this.store.currentAnswerContext();
    if (context?.prompt.id !== controls.promptId || this.pendingStudyInput(controls.promptId)) return "stale";
    if (context.draft === null) {
      if (action !== "hint" && action !== SHOW_ANSWER) return "stale";
    } else if (parseRating(action, allowedRatings(context.draft.evaluation.grade)) === null) {
      return "stale";
    }
    const result = this.routeText(dedupeKey, { ...input, text: action }, new Date(input.receivedAt));
    await this.rescheduleIfActionable();
    return result;
  }

  async enqueueTelegramUpdate(input: AdmittedTelegramMessage): Promise<Routed> {
    const dedupeKey = `telegram:${input.updateId}`;
    if (this.findByDedupeKey(dedupeKey) !== null) {
      await this.rescheduleIfActionable();
      return "duplicate";
    }
    const now = new Date(input.receivedAt);
    const command = parseStudyCommand(input.text);
    // Routing is synchronous, so the dedupe check and the insert cannot
    // interleave with another update on this object.
    const routed =
      command === null
        ? this.routeText(dedupeKey, input, now)
        : this.routeCommand(dedupeKey, command, input.receivedAt, now);
    await this.recordDeliveryIntent(dedupeKey, now);
    await this.rescheduleIfActionable();
    return routed;
  }

  /**
   * One cron tick: at most one prompt, and silence whenever a prompt is already
   * in flight, answerable, awaiting a rating, or a test is running.
   */
  async enqueueDailyReview(input: {
    readonly dedupeKey: string;
    readonly nowUtc: string;
  }): Promise<Routed | "silent"> {
    if (this.findByDedupeKey(input.dedupeKey) !== null) {
      await this.rescheduleIfActionable();
      return "duplicate";
    }
    const now = new Date(input.nowUtc);
    if (this.store.reviewsPaused(now)) return "silent";
    const mode = this.store.activeMode();
    if (
      this.store.answerablePrompt() !== null ||
      this.store.awaitingRating() !== null ||
      mode === StudyMode.TEST_FORWARD ||
      mode === StudyMode.TEST_REVERSE ||
      this.store.inFlightDelivery()
    ) {
      return "silent";
    }
    if (
      mode !== StudyMode.REVIEW &&
      this.store.localHour(now) < this.reviewHour &&
      !this.store.overdueBacklog(now)
    ) {
      return "silent";
    }
    const started = this.store.startReview(now);
    if (
      started.status !== StudyStartStatus.STARTED &&
      started.status !== StudyStartStatus.RESUMED
    ) {
      return "silent";
    }
    const prompt = this.prepareStudyPrompt(now);
    if (prompt === null) return "silent";
    const routed = this.insertReadyEvent(
      input.dedupeKey,
      "daily_review",
      prompt.promptText,
      input.nowUtc,
      prompt.id,
    );
    await this.recordDeliveryIntent(input.dedupeKey, now);
    await this.rescheduleIfActionable();
    return routed;
  }

  async importSnapshot(snapshot: SnapshotImport): Promise<SnapshotSummary> {
    const parsed = parseSnapshot(snapshot);
    if (parsed === null) throw new TypeError("Invalid vocabulary snapshot");
    return restoreSnapshot(this.ctx.storage, parsed, () => this.store.normalizeImportedCards());
  }

  #restoring = false;

  async importSnapshotEnvelope(body: ReadableStream<Uint8Array>): Promise<
    SnapshotSummary | "invalid" | "too_large" | "conflict"
  > {
    if (this.#restoring) return "conflict";
    this.#restoring = true;
    try {
      let value: unknown;
      try {
        value = await readSnapshotEnvelope(body);
      } catch (error) {
        if (error instanceof RangeError) return "too_large";
        if (error instanceof SyntaxError || error instanceof TypeError) return "invalid";
        throw error;
      }
      const envelope = await parseVerifiedEnvelope(value);
      if (envelope === null) return "invalid";
      return await restoreSnapshot(this.ctx.storage, envelope.snapshot, () => this.store.normalizeImportedCards());
    } catch (error) {
      if (error instanceof SnapshotConflict) return "conflict";
      throw error;
    } finally {
      this.#restoring = false;
    }
  }

  async exportSnapshot(): Promise<SnapshotV3 | null> {
    const unfinished = this.ctx.storage.sql.exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM inbox_events WHERE status IN ('pending', 'waiting', 'ready')",
    ).one().count;
    return unfinished === 0 ? readSnapshot(this.ctx.storage) : null;
  }

  async exportSnapshotEnvelope(): Promise<ReadableStream<Uint8Array> | null> {
    const snapshot = await this.exportSnapshot();
    return snapshot === null ? null : streamSnapshotEnvelope(snapshot);
  }

  async inspectorData(): Promise<InspectorData> {
    return readInspectorData(this.ctx.storage, new Date().toISOString(), this.timeZone);
  }

  async summary(): Promise<SnapshotSummary & { pendingInbox: number; failedInbox: number }> {
    const snapshot = readSnapshot(this.ctx.storage);
    const counts = this.ctx.storage.sql.exec<{ pending: number; failed: number }>(
      `SELECT
         COALESCE(SUM(CASE WHEN status IN ('pending', 'waiting', 'ready') THEN 1 ELSE 0 END), 0) AS pending,
         COALESCE(SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END), 0) AS failed
       FROM inbox_events`,
    ).one();
    return {
      ...summarizeSnapshot(snapshot, await sha256Snapshot(snapshot)),
      pendingInbox: counts.pending,
      failedInbox: counts.failed,
    };
  }

  async providerSmoke(displayText: string): Promise<{ status: "found" | "not_found" | "error" }> {
    const result = await this.provider.defineEntry(displayText);
    if (result.status === DefinitionStatus.FOUND) return { status: "found" };
    if (result.status === DefinitionStatus.NOT_FOUND) return { status: "not_found" };
    return { status: "error" };
  }

  async backfillImages(input: {
    readonly limit: number;
    readonly retryFailures: boolean;
  }): Promise<{
    readonly processed: number;
    readonly associated: number;
    readonly failed: number;
    readonly status: ImageBackfillSummary;
  }> {
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 10) {
      throw new RangeError("image backfill limit must be an integer from 1 through 10");
    }
    if (typeof input.retryFailures !== "boolean") {
      throw new TypeError("retryFailures must be a boolean");
    }

    const entries = this.store.imageBackfillEntries(input.limit, input.retryFailures);
    let associated = 0;
    for (const entry of entries) {
      let selected;
      try {
        selected = await this.provider.selectVisual(entry);
      } catch {
        this.store.recordImageBackfillAttempt(
          entry.id,
          ImageBackfillStatus.PROVIDER_ERROR,
          "provider_error",
        );
        continue;
      }
      if (
        selected.status !== VisualSelectionStatus.FOUND ||
        selected.visualIntent === null
      ) {
        const status =
          selected.status === VisualSelectionStatus.NO_VISUAL
            ? ImageBackfillStatus.NO_VISUAL
            : selected.status === VisualSelectionStatus.RATE_LIMITED
              ? ImageBackfillStatus.RATE_LIMITED
              : selected.status === VisualSelectionStatus.INVALID_RESPONSE
                ? ImageBackfillStatus.INVALID_RESPONSE
                : ImageBackfillStatus.PROVIDER_ERROR;
        this.store.recordImageBackfillAttempt(
          entry.id,
          status,
          status === ImageBackfillStatus.NO_VISUAL ? null : status,
        );
        continue;
      }

      const sense = entry.senses[selected.visualIntent.senseIndex];
      if (sense === undefined) {
        this.store.recordImageBackfillAttempt(
          entry.id,
          ImageBackfillStatus.INVALID_RESPONSE,
          "invalid_response",
        );
        continue;
      }
      let candidate: PhotoCandidate | null;
      try {
        candidate = await this.images.findPhoto({
          displayText: entry.displayText,
          sense,
          intent: selected.visualIntent,
        });
      } catch {
        candidate = null;
      }
      if (candidate === null) {
        this.store.recordImageBackfillAttempt(
          entry.id,
          ImageBackfillStatus.IMAGE_UNAVAILABLE,
          "image_unavailable",
        );
        continue;
      }

      const image = this.store.saveEntryImageIntent(
        entry.id,
        sense.id,
        selected.visualIntent,
        EntryImageOrigin.BACKFILL,
      );
      if (image === null) {
        this.store.recordImageBackfillAttempt(
          entry.id,
          ImageBackfillStatus.INVALID_RESPONSE,
          "storage_error",
        );
        continue;
      }
      if (image.photoUrl === null) {
        this.store.saveEntryImageCandidate(entry.id, candidate);
      }
      const persistedImage = this.store.getEntryImage(entry.id);
      if (persistedImage !== null && persistedImage.photoUrl !== null) associated += 1;
    }

    return {
      processed: entries.length,
      associated,
      failed: entries.length - associated,
      status: this.store.imageBackfillSummary(),
    };
  }

  async imageBackfillStatus(): Promise<ImageBackfillSummary> {
    return this.store.imageBackfillSummary();
  }

  /** Cursor advances across failures as well as successes; no entry can starve the pass. */
  async refreshImages(input: { readonly afterId: number; readonly limit: number }) {
    if (!Number.isSafeInteger(input.afterId) || input.afterId < 0 ||
        !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 3) {
      throw new RangeError("afterId must be nonnegative and limit must be 1 through 3");
    }
    const entries = this.store.imageRefreshEntries(input.afterId, input.limit + 1);
    const results: { entryId: number; status: string }[] = [];
    for (const entry of entries.slice(0, input.limit)) {
      try {
        const selected = await this.provider.selectVisual(entry);
        if (selected.status === VisualSelectionStatus.NO_VISUAL) {
          this.store.replaceEntryImage(entry.id, null);
          results.push({ entryId: entry.id, status: "no_literal_image" });
          continue;
        }
        if (selected.status !== VisualSelectionStatus.FOUND || selected.visualIntent === null) {
          results.push({ entryId: entry.id, status: selected.status });
          continue;
        }
        const sense = entry.senses[selected.visualIntent.senseIndex];
        if (sense === undefined) {
          results.push({ entryId: entry.id, status: "invalid_response" });
          continue;
        }
        const candidate = await this.images.findPhoto({
          displayText: entry.displayText, sense, intent: selected.visualIntent,
        });
        if (candidate === null) {
          // Search/vision failures are not evidence that an existing image is wrong.
          results.push({ entryId: entry.id, status: "unavailable_unchanged" });
          continue;
        }
        this.store.replaceEntryImage(entry.id, {
          senseId: sense.id, intent: selected.visualIntent, candidate,
        });
        results.push({ entryId: entry.id, status: "refreshed" });
      } catch {
        results.push({ entryId: entry.id, status: "provider_or_storage_error" });
      }
    }
    return {
      results,
      nextAfterId: results.at(-1)?.entryId ?? input.afterId,
      done: entries.length <= input.limit,
    };
  }

  /** Reassess the stored meaning, not another sense that could excuse a bad image. */
  async auditImages(input: { readonly afterId: number; readonly limit: number }) {
    if (!Number.isSafeInteger(input.afterId) || input.afterId < 0 ||
        !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 10) {
      throw new RangeError("afterId must be nonnegative and limit must be 1 through 10");
    }
    const entries = this.store.imageAuditEntries(input.afterId, input.limit + 1);
    const results: { entryId: number; status: string }[] = [];
    for (const entry of entries.slice(0, input.limit)) {
      const image = this.store.getEntryImage(entry.id);
      const sense = entry.senses.find(sense => sense.id === image?.senseId);
      if (image === null || sense === undefined) {
        results.push({ entryId: entry.id, status: "missing_image_or_sense" });
        continue;
      }
      if (!isTangibleVisualSense(sense)) {
        this.store.replaceEntryImage(entry.id, null);
        results.push({ entryId: entry.id, status: "removed_ineligible" });
        continue;
      }
      try {
        const selected = await this.provider.selectVisual({ ...entry, senses: [sense] });
        if (selected.status === VisualSelectionStatus.NO_VISUAL) {
          this.store.replaceEntryImage(entry.id, null);
          results.push({ entryId: entry.id, status: "removed_ineligible" });
        } else {
          results.push({
            entryId: entry.id,
            status: selected.status === VisualSelectionStatus.FOUND ? "kept_tangible" : selected.status,
          });
        }
      } catch {
        results.push({ entryId: entry.id, status: "provider_error" });
      }
    }
    return {
      results,
      nextAfterId: results.at(-1)?.entryId ?? input.afterId,
      done: entries.length <= input.limit,
    };
  }

  /**
   * Admin repair for a mis-entered entry: replace its display and normalized
   * text with the canonical normalization of the corrected text, without
   * touching senses, cards, or any audit history.
   */
  async fixEntry(input: {
    readonly id: number;
    readonly displayText: string;
  }): Promise<
    | { readonly status: "updated"; readonly displayText: string; readonly normalizedText: string }
    | { readonly status: "not_found" }
    | { readonly status: "conflict" }
  > {
    const normalized = normalizeEntryText(input.displayText);
    if (normalized.status !== EntryTextStatus.VALID) {
      throw new TypeError("invalid display text");
    }
    const existing = rows(
      this.ctx.storage.sql.exec<{ id: number }>(
        "SELECT id FROM vocabulary_entries WHERE id = ?",
        input.id,
      ),
    )[0];
    if (existing === undefined) return { status: "not_found" };
    const taken = rows(
      this.ctx.storage.sql.exec<{ id: number }>(
        "SELECT id FROM vocabulary_entries WHERE normalized_text = ? AND id != ?",
        normalized.normalizedText,
        input.id,
      ),
    )[0];
    if (taken !== undefined) return { status: "conflict" };
    this.ctx.storage.sql.exec(
      "UPDATE vocabulary_entries SET display_text = ?, normalized_text = ? WHERE id = ?",
      normalized.displayText,
      normalized.normalizedText,
      input.id,
    );
    return {
      status: "updated",
      displayText: normalized.displayText,
      normalizedText: normalized.normalizedText,
    };
  }

  async deleteEntryById(id: number, displayText: string, dateAdded: string) {
    return this.store.deleteEntryById(id, displayText, dateAdded);
  }

  /** Permanently remove complete vocabulary aggregates through the admin RPC. */
  async deleteEntries(input: {
    readonly normalizedTexts: readonly string[];
  }) {
    if (input.normalizedTexts.length < 1 || input.normalizedTexts.length > 100) {
      throw new TypeError("invalid normalized texts");
    }
    for (const normalizedText of input.normalizedTexts) {
      const normalized = normalizeEntryText(normalizedText);
      if (
        normalized.status !== EntryTextStatus.VALID ||
        normalized.normalizedText !== normalizedText
      ) {
        throw new TypeError("invalid normalized text");
      }
    }
    return this.store.deleteEntries(input.normalizedTexts);
  }

  async alarm(): Promise<void> {
    const event = rows(
      this.ctx.storage.sql.exec<InboxRow>(
        `SELECT * FROM inbox_events
         WHERE status IN ('pending', 'ready')
         ORDER BY id LIMIT 1`,
      ),
    )[0];
    if (event === undefined) return;
    if (event.status === "pending") await this.prepareEvent(event);
    await this.deliverEvent(event.id);
    await this.rescheduleIfActionable();
  }

  // ------------------------------------------------------------ inbound routing

  private routeCommand(
    dedupeKey: string,
    command: StudyCommand,
    createdAt: string,
    now: Date,
  ): Routed {
    if (command.kind === "usage") {
      return this.insertReadyEvent(
        dedupeKey,
        "telegram",
        COMMAND_USAGE[command.command],
        createdAt,
        null,
      );
    }
    if (command.kind === "pause") {
      try {
        this.store.pauseReviews(now);
        // A queued send must not reappear with stale text after a quick resume.
        const suspended = rows(this.ctx.storage.sql.exec<{ id: number }>(
          `SELECT e.id FROM inbox_events e
           JOIN study_prompts p ON p.id = e.prepared_target_id
           JOIN study_sessions s ON s.id = p.session_id
           WHERE e.status = 'ready' AND s.status = 'interrupted'`,
        ));
        for (const event of suspended) this.completeDelivery(event.id);
      } catch {
        return this.insertReadyEvent(
          dedupeKey,
          "telegram",
          "I couldn't pause automatic reviews. Please try again.",
          createdAt,
          null,
        );
      }
      return this.insertReadyEvent(dedupeKey, "telegram", PAUSED_REPLY, createdAt, null);
    }
    if (command.kind === "unpause") {
      const response = this.store.unpauseReviews(now) ? UNPAUSED_REPLY : ALREADY_UNPAUSED_REPLY;
      if (this.store.activeMode() === StudyMode.REVIEW) {
        const started = this.store.startReview(now);
        const prompt = started.status === StudyStartStatus.RESUMED
          ? this.prepareStudyPrompt(now)
          : null;
        return this.insertReadyEvent(
          dedupeKey,
          "telegram",
          prompt === null ? REVIEW_ERROR_REPLY : `${response}\n\n${prompt.promptText}`,
          createdAt,
          prompt?.id ?? null,
        );
      }
      return this.insertReadyEvent(dedupeKey, "telegram", response, createdAt, null);
    }
    if (command.kind === "replay") {
      const result = this.store.replayWrongAnswers(now);
      if (result === null) {
        return this.insertReadyEvent(
          dedupeKey,
          "telegram",
          "I couldn't replay your wrong answers. Please try again.",
          createdAt,
          null,
        );
      }
      const text = formatReplay(result);
      if (!result.currentPromptCancelled) {
        return this.insertReadyEvent(dedupeKey, "telegram", text, createdAt, null);
      }
      // The delivered question was a corrected card's retry: move on to the next.
      const snapshot = this.store.snapshot(now);
      if (snapshot === null) {
        // A finished test's results already announce completion.
        const done = result.testResults === null ? `${text}\n\nSession complete.` : text;
        return this.insertReadyEvent(dedupeKey, "telegram", done, createdAt, null);
      }
      const prompt =
        snapshot.status === StudySessionStatus.ACTIVE ? this.prepareStudyPrompt(now) : null;
      return this.insertReadyEvent(
        dedupeKey,
        "telegram",
        prompt === null ? text : `${text}\n\n${prompt.promptText}`,
        createdAt,
        prompt?.id ?? null,
      );
    }
    if (command.kind === "endstudy") {
      const text =
        this.store.activeMode() === null
          ? "There is no active vocabulary study session."
          : this.store.exitStudy(now) === StudyMutationStatus.COMPLETED
            ? "Review exited. Unfinished cards are still due."
            : "I couldn't exit that session. Please try again.";
      return this.insertReadyEvent(dedupeKey, "telegram", text, createdAt, null);
    }
    const started =
      command.kind === "review"
        ? this.store.startReview(now)
        : this.store.startTest(command.direction, now);
    if (
      started.status === StudyStartStatus.STARTED ||
      started.status === StudyStartStatus.RESUMED
    ) {
      const prompt = this.prepareStudyPrompt(now);
      if (prompt === null) {
        const failure =
          command.kind === "review"
            ? "I couldn't prepare the review. Please try again."
            : "I couldn't prepare the test. Please try again.";
        return this.insertReadyEvent(dedupeKey, "telegram", failure, createdAt, null);
      }
      return this.insertReadyEvent(dedupeKey, "telegram", prompt.promptText, createdAt, prompt.id);
    }
    if (started.status === StudyStartStatus.EMPTY) {
      if (command.kind === "review") {
        return this.insertReadyEvent(
          dedupeKey,
          "telegram",
          "There are no eligible vocabulary cards to review.",
          createdAt,
          null,
        );
      }
      const available = started.availableCount ?? 0;
      return this.insertReadyEvent(
        dedupeKey,
        "telegram",
        `You have ${available} eligible distinct ${command.direction} entries. ` +
          `Add or unbury ${Math.max(TEST_REQUIRED_CARDS - available, 0)} more to start.`,
        createdAt,
        null,
      );
    }
    if (started.status === StudyStartStatus.CONFLICT) {
      if (command.kind === "review") {
        return this.insertReadyEvent(
          dedupeKey,
          "telegram",
          "Finish or exit your active test first.",
          createdAt,
          null,
        );
      }
      const active = this.store.activeMode();
      const activeText =
        active === StudyMode.REVIEW
          ? "review"
          : active === null
            ? "study session"
            : `${active.replace("test_", "")} test`;
      return this.insertReadyEvent(
        dedupeKey,
        "telegram",
        `Finish or exit your active ${activeText} first.`,
        createdAt,
        null,
      );
    }
    const failure =
      command.kind === "review"
        ? "I couldn't start the review. Please try again."
        : "I couldn't start the test. Please try again.";
    return this.insertReadyEvent(dedupeKey, "telegram", failure, createdAt, null);
  }

  /**
   * Plain-text precedence: settle a rating, then answer the delivered prompt,
   * then surface study work that is due but unanswerable, then capture.
   */
  private routeText(dedupeKey: string, input: AdmittedTelegramMessage, now: Date): Routed {
    const awaiting = this.store.awaitingRating();
    if (awaiting !== null) {
      const context = this.store.currentAnswerContext();
      if (context === null || context.draft === null) {
        return this.insertReadyEvent(
          dedupeKey,
          "telegram",
          REVIEW_ERROR_REPLY,
          input.receivedAt,
          null,
        );
      }
      const choices = allowedRatings(context.draft.evaluation.grade);
      const feedback = this.latestTarget(awaiting.id);
      if (feedback?.status === "completed" || (feedback?.status === "ready" && feedback.next_chunk_index > 0)) {
        if (feedback.status === "ready" && feedback.photo_sense_id !== null &&
            !this.pendingStudyInput(awaiting.id) && parseRating(input.text, choices) !== null &&
            feedback.response_text !== null) {
          const suffix = `\n\n${formatStudyEffortChoices(choices)}`;
          if (feedback.response_text.endsWith(suffix) &&
              splitTelegramMessage(feedback.response_text.slice(0, -suffix.length)).length === feedback.next_chunk_index) {
            this.completeDelivery(feedback.id);
          }
        }
        return this.insertStudyAnswer(dedupeKey, awaiting.id, input, "rating");
      }
      const evaluation = formatStudyEvaluation(context, choices);
      const response =
        "Your previous evaluation was not delivered, so this message was not used as a rating.\n\n" +
        `${evaluation}\n\n` +
        "Your original message was:\n" +
        `${input.text}\n\n` +
        "Choose one of the listed effort ratings, or /endstudy, then resubmit it.";
      return this.insertReadyEvent(
        dedupeKey,
        "telegram",
        response,
        input.receivedAt,
        awaiting.id,
      );
    }
    const answerable = this.store.answerablePrompt();
    if (answerable !== null) {
      if (!isHintRequest(input.text)) {
        return this.insertStudyAnswer(dedupeKey, answerable.id, input, "study");
      }
      const context = this.store.currentAnswerContext();
      return this.insertReadyEvent(
        dedupeKey,
        "telegram",
        context === null ? REVIEW_ERROR_REPLY : formatHint(context),
        input.receivedAt,
        null,
      );
    }

    const snapshot = this.store.snapshot(now);
    if (snapshot?.status === StudySessionStatus.INTERRUPTED) {
      return this.routeCapture(dedupeKey, input);
    }
    const prompt = snapshot?.currentPrompt ?? null;
    if (snapshot !== null && prompt !== null && prompt.status === StudyPromptStatus.PREPARED) {
      const label = snapshot.mode === StudyMode.REVIEW ? "Review due." : "Test in progress.";
      return this.insertReadyEvent(
        dedupeKey,
        "telegram",
        interruption(label, prompt.promptText, input.text, "study session"),
        input.receivedAt,
        prompt.id,
      );
    }
    // A review session whose prepared prompt was cancelled by a day rollover
    // is active but has no live prompt; it needs surfacing just like the
    // no-session case.
    const rolloverGap =
      snapshot !== null &&
      prompt === null &&
      snapshot.mode === StudyMode.REVIEW &&
      snapshot.status === StudySessionStatus.ACTIVE;
    if (
      !this.store.reviewsPaused(now) &&
      (
        rolloverGap ||
        (snapshot === null && this.store.dueButNotAnswerable(now) && !this.store.studyWasExited())
      )
    ) {
      // Due work exists but no prompt is outstanding (for example the machine
      // was off, or the day rolled over). Ordinary text must surface that work
      // instead of being graded or captured.
      const started = rolloverGap
        ? { status: StudyStartStatus.RESUMED }
        : this.store.startReview(now);
      if (
        started.status === StudyStartStatus.STARTED ||
        started.status === StudyStartStatus.RESUMED
      ) {
        const prepared = this.prepareStudyPrompt(now);
        if (prepared !== null) {
          return this.insertReadyEvent(
            dedupeKey,
            "telegram",
            interruption("Review due.", prepared.promptText, input.text, "review"),
            input.receivedAt,
            prepared.id,
          );
        }
      }
      return this.insertReadyEvent(dedupeKey, "telegram", REVIEW_ERROR_REPLY, input.receivedAt, null);
    }

    return this.routeCapture(dedupeKey, input);
  }

  private pendingStudyInput(promptId: number): boolean {
    return this.ctx.storage.sql.exec(
      "SELECT 1 FROM inbox_events WHERE status = 'pending' AND prepared_target_id = ? LIMIT 1",
      promptId,
    ).next().done === false;
  }

  private insertStudyAnswer(
    dedupeKey: string,
    promptId: number,
    input: AdmittedTelegramMessage,
    lane: "study" | "rating",
  ): Routed {
    if (this.pendingStudyInput(promptId)) {
      return this.insertReadyEvent(dedupeKey, "telegram",
        "I'm still processing your previous reply. This message wasn't graded or saved.", input.receivedAt, null);
    }
    const payload: LanePayload = { lane, promptId, answerText: input.text };
    this.insertEvent(dedupeKey, "telegram", "pending", payload, null, promptId, null, input.receivedAt);
    return "enqueued";
  }

  private routeCapture(dedupeKey: string, input: AdmittedTelegramMessage): Routed {
    const normalized = normalizeEntryText(input.text);
    if (normalized.status === EntryTextStatus.EMPTY) {
      return this.insertReadyEvent(dedupeKey, "telegram", EMPTY_REPLY, input.receivedAt, null);
    }
    if (normalized.status === EntryTextStatus.TOO_LONG) {
      return this.insertReadyEvent(dedupeKey, "telegram", TOO_LONG_REPLY, input.receivedAt, null);
    }
    if (normalized.status !== EntryTextStatus.VALID) {
      throw new Error("unreachable entry normalization status");
    }
    this.store.extendReviewPause(new Date(input.receivedAt));
    const existing = this.store.getEntry(normalized.normalizedText);
    if (existing !== null) {
      return this.insertReadyEvent(
        dedupeKey,
        "telegram",
        formatEntry(existing, "Already saved."),
        input.receivedAt,
        null,
        normalized.normalizedText,
      );
    }
    const leader = rows(
      this.ctx.storage.sql.exec<InboxRow>(
        `SELECT * FROM inbox_events
         WHERE normalized_key = ? AND coalesced_to_event_id IS NULL
           AND status IN ('pending', 'ready')
         ORDER BY id LIMIT 1`,
        normalized.normalizedText,
      ),
    )[0];
    if (leader?.status === "ready") {
      if (leader.response_text === null) throw new Error("ready capture leader has no response");
      this.insertEvent(
        dedupeKey,
        "telegram",
        "ready",
        null,
        leader.response_text,
        null,
        normalized.normalizedText,
        input.receivedAt,
      );
    } else if (leader !== undefined) {
      this.insertEvent(
        dedupeKey,
        "telegram",
        "waiting",
        null,
        null,
        null,
        normalized.normalizedText,
        input.receivedAt,
        leader.id,
      );
    } else {
      const payload: LanePayload = {
        lane: "capture",
        displayText: normalized.displayText,
        normalizedText: normalized.normalizedText,
      };
      this.insertEvent(
        dedupeKey,
        "telegram",
        "pending",
        payload,
        null,
        null,
        normalized.normalizedText,
        input.receivedAt,
      );
    }
    return "enqueued";
  }

  // ------------------------------------------------------------- preparation

  private async prepareEvent(event: InboxRow): Promise<void> {
    if (event.payload === null) {
      this.markFailed(event.id, "missing_payload");
      return;
    }
    let payload: LanePayload;
    try {
      payload = JSON.parse(event.payload) as LanePayload;
    } catch {
      this.markFailed(event.id, "invalid_payload");
      return;
    }
    if (payload.lane === "capture") {
      await this.prepareCapture(event, payload.displayText);
      return;
    }
    const now = new Date(event.created_at);
    const prepared = await this.prepareStudyAnswer(event.id, payload, now);
    this.readyEvent(event.id, prepared.text, prepared.promptId, prepared.photo);
    await this.recordDeliveryIntent(event.dedupe_key, now);
  }

  private async prepareCapture(event: InboxRow, displayText: string): Promise<void> {
    const definition = await this.provider.defineEntry(displayText);
    let photo: StudyPreparation["photo"];
    let response: string;
    if (definition.status === DefinitionStatus.NOT_FOUND) {
      response = NOT_FOUND_REPLY;
    } else if (definition.status !== DefinitionStatus.FOUND) {
      response = DEFINITION_ERROR_REPLY;
    } else {
      const result = this.store.captureEntry(displayText, definition.cards);
      if (result.status === CaptureStatus.STORAGE_ERROR) response = STORAGE_ERROR_REPLY;
      else if (result.entry === null || result.status === CaptureStatus.INVALID) {
        response = DEFINITION_ERROR_REPLY;
      } else {
        response = formatEntry(
          result.entry,
          result.status === CaptureStatus.SAVED ? "✓ Saved." : "Already saved.",
        );
        if (result.status === CaptureStatus.SAVED && definition.visualIntent !== null) {
          const sense = result.entry.senses[definition.visualIntent.senseIndex];
          if (sense !== undefined) {
            const image = this.store.saveEntryImageIntent(
              result.entry.id,
              sense.id,
              definition.visualIntent,
              EntryImageOrigin.CAPTURE,
            );
            if (image !== null) photo = image;
          }
        }
      }
    }
    this.ctx.storage.transactionSync(() => {
      this.readyEvent(event.id, response, null, photo);
      const followers = rows(
        this.ctx.storage.sql.exec<{ id: number }>(
          "SELECT id FROM inbox_events WHERE status = 'waiting' AND coalesced_to_event_id = ? ORDER BY id",
          event.id,
        ),
      );
      for (const follower of followers) this.readyEvent(follower.id, response, null);
    });
  }

  /**
   * One study step, mirroring the plugin's continue-study contract: evaluate a
   * fresh answer, or settle an evaluated one with an effort rating.
   */
  private async prepareStudyAnswer(
    eventId: number,
    { promptId, answerText, lane }: Exclude<LanePayload, { lane: "capture" }>,
    now: Date,
  ): Promise<StudyPreparation> {
    const context = this.store.currentAnswerContext();
    if (context === null) {
      return { text: NO_ACTIVE_REPLY, promptId: null };
    }
    if (context.prompt.id !== promptId || (lane === "rating") !== (context.draft !== null)) {
      return { text: STALE_PROMPT_REPLY, promptId: null };
    }

    if (context.draft !== null) {
      const choices = allowedRatings(context.draft.evaluation.grade);
      if (context.draft.evaluation.grade === EvaluationGrade.INCORRECT) {
        return this.settleStudyStep(context, "again", now);
      }
      const rating = parseRating(answerText, choices);
      if (rating === null) {
        return { text: INVALID_RATING_REPLY, promptId: null };
      }
      return this.settleStudyStep(context, rating, now);
    }
    if (trimPythonWhitespace(answerText).length === 0) {
      return { text: INVALID_ANSWER_REPLY, promptId: null };
    }

    const evaluated = await this.evaluateAnswer(context, answerText);
    if (evaluated.status === EvaluationStatus.RATE_LIMITED) {
      return { text: EVALUATION_RATE_LIMIT_REPLY, promptId: null };
    }
    if (evaluated.status !== EvaluationStatus.VALID || evaluated.evaluation === null) {
      return { text: EVALUATION_ERROR_REPLY, promptId: null };
    }
    if (this.inboxById(eventId)?.status !== "pending") {
      return { text: STALE_PROMPT_REPLY, promptId: null };
    }
    if (this.store.recordAnswer(context.prompt.id, answerText, evaluated.evaluation, now) === null) {
      return { text: STUDY_STORAGE_ERROR_REPLY, promptId: null };
    }
    const persisted = this.store.currentAnswerContext();
    if (persisted === null || persisted.draft === null) {
      return { text: STALE_PROMPT_REPLY, promptId: null };
    }
    const choices = allowedRatings(persisted.draft.evaluation.grade);
    const image = this.store.getEntryImage(persisted.entry.id);
    const photo = image && (persisted.sense === null || persisted.sense.id === image.senseId)
      ? image
      : undefined;
    if (persisted.draft.evaluation.grade === EvaluationGrade.INCORRECT) {
      return {
        ...this.settleStudyStep(persisted, "again", now),
        photo,
      };
    }
    return {
      text: formatStudyEvaluation(persisted, choices),
      promptId: persisted.prompt.id,
      photo,
    };
  }

  private async evaluateAnswer(
    context: StudyAnswerContext,
    answerText: string,
  ): Promise<EvaluationResult> {
    if (answerText !== SHOW_ANSWER && caseFold(trimPythonWhitespace(answerText)) === "idk") {
      return {
        status: EvaluationStatus.VALID,
        evaluation: { grade: EvaluationGrade.INCORRECT, feedback: IDK_FEEDBACK },
      };
    }
    if (
      answerText !== SHOW_ANSWER &&
      context.queueItem.card.direction === CardDirection.REVERSE
    ) {
      // A reverse card asks for the saved entry itself, so it is graded by exact
      // match rather than by the evaluator.
      return {
        status: EvaluationStatus.VALID,
        evaluation:
          normalizeReverseAnswer(answerText) === normalizeReverseAnswer(context.entry.displayText)
            ? { grade: EvaluationGrade.CORRECT, feedback: REVERSE_CORRECT_FEEDBACK }
            : { grade: EvaluationGrade.INCORRECT, feedback: REVERSE_INCORRECT_FEEDBACK },
      };
    }
    return this.provider.evaluateAnswer(context.entry, answerText);
  }

  /** Finalize the rated step and hand back the next prompt, if any. */
  private settleStudyStep(
    context: StudyAnswerContext,
    rating: ReviewRating,
    now: Date,
  ): { text: string; promptId: number | null } {
    const finalized = this.store.finalize(context.prompt.id, rating, now);
    if (finalized.status !== FinalizeStatus.COMPLETED) {
      return {
        text:
          finalized.status === FinalizeStatus.STORAGE_ERROR
            ? STUDY_STORAGE_ERROR_REPLY
            : STALE_PROMPT_REPLY,
        promptId: null,
      };
    }
    const snapshot = finalized.snapshot!;
    const transition = finalized.transition!;
    const next =
      snapshot.status === StudySessionStatus.ACTIVE ? this.prepareStudyPrompt(now) : null;

    if (snapshot.status === StudySessionStatus.COMPLETED && snapshot.mode !== StudyMode.REVIEW) {
      const totals = this.store.summary(snapshot.sessionId);
      if (totals !== null) {
        const direction =
          snapshot.mode === StudyMode.TEST_FORWARD ? CardDirection.FORWARD : CardDirection.REVERSE;
        return {
          text: this.withEvaluation(context, formatDirectionalTotals(direction, totals)),
          promptId: null,
        };
      }
    }
    const schedule = formatStudySchedule(rating, transition.effectiveDue, snapshot.progress, {
      retryQueued: transition.retrySameSession,
      timeZone: this.timeZone,
      nextPrompt: next?.promptText ?? null,
    });
    return { text: this.withEvaluation(context, schedule), promptId: next?.id ?? null };
  }

  /** An incorrect answer reveals the canonical entry before the continuation. */
  private withEvaluation(context: StudyAnswerContext, continuation: string): string {
    return context.draft?.evaluation.grade === EvaluationGrade.INCORRECT
      ? `${formatStudyEvaluationResult(context)}\n\n${continuation}`
      : continuation;
  }

  private prepareStudyPrompt(now: Date): StudyPromptSnapshot | null {
    const plan = this.store.currentPromptPlan(now);
    if (plan === null) return null;
    if (plan.snapshot.currentPrompt?.status === StudyPromptStatus.ANSWERED) {
      const context = this.store.currentAnswerContext();
      if (context === null || context.draft === null) return null;
      return {
        ...plan.snapshot.currentPrompt,
        promptText: formatStudyEvaluation(context, allowedRatings(context.draft.evaluation.grade)),
      };
    }
    const text = formatStudyPrompt(plan.context, plan.snapshot, {
      dueBacklog: Math.max(plan.snapshot.progress.total - plan.snapshot.progress.completed, 0),
    });
    // Keep the immutable prompt and retry identity; refresh only its outbound progress.
    if (plan.snapshot.currentPrompt !== null) {
      return { ...plan.snapshot.currentPrompt, promptText: text };
    }
    return this.store.prepareCurrentPrompt(plan.promptKey, text, now);
  }

  // -------------------------------------------------------------- delivery

  /**
   * Claim the outbound send before it happens: until a receipt or a failure
   * lands, the ticker treats this prompt as in flight and stays quiet.
   */
  private async recordDeliveryIntent(dedupeKey: string, now: Date): Promise<void> {
    const event = this.findByDedupeKey(dedupeKey);
    if (event === null || event.status !== "ready") return;
    if (event.study_phase !== "question" || event.prepared_target_id === null || event.response_text === null) return;
    const contentFingerprint = await sha256Hex(event.response_text);
    if (!this.deliveryPrompt(event)) return;
    this.store.recordDeliveryIntent(event.prepared_target_id, {
      deliveryId: event.dedupe_key,
      contentFingerprint,
      now,
    });
  }

  private deliveryPrompt(event: InboxRow) {
    const row = this.ctx.storage.sql.exec<{
      id: number;
      status: StudyPromptStatus;
      prompt_text: string;
      evaluator_grade: EvaluationGrade | null;
    }>(
      `SELECT p.id, p.status, p.prompt_text, d.evaluator_grade FROM inbox_events e
       JOIN study_prompts p ON p.id = e.prepared_target_id
       JOIN study_sessions s ON s.id = p.session_id
       LEFT JOIN answer_drafts d ON d.prompt_id = p.id
       WHERE e.id = ? AND e.status = 'ready' AND p.id = ? AND s.status = 'active'
         AND ((e.study_phase = 'question' AND p.status IN ('prepared', 'delivered'))
           OR (e.study_phase = 'evaluation' AND p.status = 'answered'))`,
      event.id,
      event.prepared_target_id,
    ).next();
    return row.done ? undefined : row.value;
  }

  private async deliverEvent(eventId: number): Promise<void> {
    const event = this.inboxById(eventId);
    if (event === null || event.status !== "ready" || event.response_text === null) return;
    const prompt = event.prepared_target_id === null ? undefined : this.deliveryPrompt(event);
    if ((event.prepared_target_id !== null && !prompt) || event.response_text === "") {
      this.completeDelivery(event.id);
      return;
    }
    const actions = !prompt ? [] : prompt.evaluator_grade === null
      ? ["hint", SHOW_ANSWER]
      : allowedRatings(prompt.evaluator_grade);
    let chunks: string[] | undefined;
    let photoAfterChunk: number | null = null;
    if (event.photo_sense_id !== null && prompt) {
      const continuation = prompt.evaluator_grade === null
        ? prompt.prompt_text
        : formatStudyEffortChoices(allowedRatings(prompt.evaluator_grade));
      if (continuation !== "" && event.response_text.endsWith(`\n\n${continuation}`)) {
        chunks = splitTelegramMessage(event.response_text.slice(0, -(continuation.length + 2)));
        photoAfterChunk = chunks.length;
        chunks.push(...splitTelegramMessage(continuation));
      }
    }
    chunks ??= splitTelegramMessage(event.response_text);
    const messageIds = this.deliveredMessageIds(event);
    if (event.next_chunk_index < chunks.length) {
      if ((this.ctx.storage.kv.get<number>("telegram-retry-at") ?? 0) > Date.now()) return;
      const buttons = event.next_chunk_index === chunks.length - 1
        ? actions.map((action) => ({
            text: action[0]!.toUpperCase() + action.slice(1),
            callback_data: `study:${event.id}:${action}`,
          }))
        : undefined;
      try {
        messageIds.push(await this.telegram.sendChunk(chunks[event.next_chunk_index]!, buttons));
      } catch (error) {
        this.recordRateLimit(error);
        if (prompt && !this.deliveryPrompt(event)) {
          this.completeDelivery(event.id);
          return;
        }
        return this.failSend(event, error);
      }
      if (prompt && !this.deliveryPrompt(event)) {
        this.completeDelivery(event.id);
        return;
      }
      if (messageIds.length < chunks.length || prompt?.status === StudyPromptStatus.PREPARED) {
        this.ctx.storage.sql.exec(
          `UPDATE inbox_events SET next_chunk_index = ?, attempt_count = 0,
             payload = ?, updated_at = ?, last_error = NULL WHERE id = ? AND status = 'ready'`,
          messageIds.length, JSON.stringify(messageIds), timestamp(), event.id,
        );
      }
      if (messageIds.length < chunks.length) {
        if (messageIds.length === photoAfterChunk) {
          await this.deliverEventPhoto(event);
          this.ctx.storage.sql.exec(
            "UPDATE inbox_events SET updated_at = ? WHERE id = ? AND status = 'ready'",
            timestamp(), event.id,
          );
        }
        return;
      }
    }
    if (prompt?.status === StudyPromptStatus.PREPARED) {
      const contentFingerprint = await sha256Hex(event.response_text);
      if (!this.deliveryPrompt(event)) {
        this.completeDelivery(event.id);
        return;
      }
      if (!this.store.recordDelivery(prompt.id, {
        deliveryId: messageIds.join(","),
        contentFingerprint,
      })) {
        this.ctx.storage.sql.exec(
          `UPDATE inbox_events SET attempt_count = MIN(attempt_count + 1, ?),
             updated_at = ?, last_error = 'receipt_pending' WHERE id = ? AND status = 'ready'`,
          SEND_RETRY_DELAYS_SECONDS.length, timestamp(), event.id,
        );
        return;
      }
    }
    if (prompt && actions.length) {
      this.ctx.storage.kv.put<StudyControls>("study-controls", {
        eventId: event.id, messageId: messageIds[messageIds.length - 1]!, promptId: prompt.id, actions,
      });
    }
    this.completeDelivery(event.id);
    if (photoAfterChunk === null && event.photo_entry_id !== null) {
      this.ctx.waitUntil(this.deliverEventPhoto(event));
    }
  }

  private failSend(event: InboxRow, error: unknown): void {
    const attempts = event.attempt_count + 1;
    if (attempts < SEND_RETRY_DELAYS_SECONDS.length &&
        !(error instanceof TelegramSendError && error.permanent)) {
      this.ctx.storage.sql.exec(
        `UPDATE inbox_events
         SET attempt_count = ?, updated_at = ?, last_error = 'telegram_delivery_failed'
         WHERE id = ? AND status = 'ready'`,
        attempts, timestamp(), event.id,
      );
      return;
    }
    if (event.prepared_target_id !== null) {
      this.store.recordDeliveryFailure(event.prepared_target_id, {
        error: "telegram_delivery_failed",
        deliveryId: event.dedupe_key,
      });
    }
    this.ctx.storage.sql.exec(
      `UPDATE inbox_events
       SET status = 'failed', attempt_count = ?, updated_at = ?,
           last_error = 'telegram_delivery_failed', payload = NULL,
           visual_intent = NULL, photo_entry_id = NULL, photo_sense_id = NULL
       WHERE id = ? AND status = 'ready'`,
      attempts, timestamp(), event.id,
    );
    console.error(JSON.stringify({
      event: "inbox_delivery_failed",
      eventId: event.id,
      kind: event.kind,
      attemptCount: attempts,
    }));
  }

  private recordRateLimit(error: unknown): boolean {
    if (!(error instanceof TelegramSendError) || (error.status !== 429 && !error.retryAfter)) return false;
    const until = Date.now() + (error.retryAfter || SEND_RETRY_DELAYS_SECONDS[0]) * 1_000;
    const previous = this.ctx.storage.kv.get<number>("telegram-retry-at") ?? 0;
    this.ctx.storage.kv.put("telegram-retry-at", Math.max(previous, until));
    return true;
  }

  private async deliverEventPhoto(event: InboxRow): Promise<void> {
    let photoRequest: PhotoDeliveryRequest | null;
    try {
      photoRequest = this.photoDeliveryRequest(event);
    } catch {
      this.logOptionalPhotoFailure(event.id, "intent", "invalid");
      return;
    }
    if (photoRequest !== null) {
      try {
        await this.deliverOptionalPhoto(photoRequest);
      } catch {
        this.logOptionalPhotoFailure(event.id, "lifecycle", "rejected");
      }
    }
  }

  private photoDeliveryRequest(event: InboxRow): PhotoDeliveryRequest | null {
    if (event.photo_entry_id === null) return null;
    const entry = this.store.getEntryById(event.photo_entry_id);
    const image = this.store.getEntryImage(event.photo_entry_id);
    if (entry === null || image === null) {
      this.logOptionalPhotoFailure(event.id, "intent", "invalid");
      return null;
    }
    if (image.senseId !== event.photo_sense_id) return null;
    const senseIndex = entry.senses.findIndex((sense) => sense.id === image.senseId);
    const sense = entry.senses[senseIndex];
    if (sense === undefined) {
      this.logOptionalPhotoFailure(event.id, "intent", "invalid");
      return null;
    }
    // Old saved images must obey the current policy before a cached file ID can bypass lookup.
    if (validateVisualIntent(entry.displayText, entry.senses, {
      sense_index: senseIndex, category: image.category,
      query: image.query, description: image.description,
    }) === null) return null;
    const candidate =
      image.photoUrl === null && image.caption === null && image.sourceUrl === null
        ? null
        : image.photoUrl !== null && image.caption !== null && image.sourceUrl !== null
          ? {
              photoUrl: image.photoUrl,
              caption: image.caption,
              sourceUrl: image.sourceUrl,
            }
          : null;
    if (
      candidate === null &&
      (image.photoUrl !== null || image.caption !== null || image.sourceUrl !== null)
    ) {
      this.logOptionalPhotoFailure(event.id, "intent", "invalid");
      return null;
    }
    return {
      eventId: event.id,
      senseId: image.senseId,
      entryId: entry.id,
      fileId: image.telegramFileId,
      candidate,
      lookup: {
        displayText: entry.displayText,
        sense,
        intent: {
          senseIndex,
          category: image.category,
          query: image.query,
          description: image.description,
        },
      },
    };
  }

  private async deliverOptionalPhoto(request: PhotoDeliveryRequest): Promise<void> {
    let candidate = request.candidate;
    let fileId = request.fileId;
    if (candidate === null) {
      try {
        candidate = await this.images.findPhoto(request.lookup);
      } catch {
        this.logOptionalPhotoFailure(request.eventId, "image_search", "unavailable");
        return;
      }
      if (candidate === null) {
        this.logOptionalPhotoFailure(request.eventId, "image_search", "unavailable");
        return;
      }
      const current = this.store.getEntryImage(request.entryId);
      if (!current || current.senseId !== request.senseId ||
          current.query !== request.lookup.intent.query || current.category !== request.lookup.intent.category ||
          current.description !== request.lookup.intent.description) return;
      if (current.photoUrl !== null && current.caption !== null && current.sourceUrl !== null) {
        candidate = { photoUrl: current.photoUrl, caption: current.caption, sourceUrl: current.sourceUrl };
        fileId = current.telegramFileId;
      } else if (!this.store.saveEntryImageCandidate(request.entryId, candidate)) {
        return;
      }
    }
    if ((this.ctx.storage.kv.get<number>("telegram-retry-at") ?? 0) > Date.now()) return;
    try {
      const receipt = await this.telegram.sendPhoto(
        fileId ?? candidate.photoUrl,
        candidate.caption,
      );
      if (fileId === null) {
        this.store.attachEntryImageReceipt(request.entryId, {
          telegramFileId: receipt.fileId,
          telegramFileUniqueId: receipt.fileUniqueId,
        }, candidate.photoUrl);
      }
      return;
    } catch (error) {
      if (this.recordRateLimit(error)) {
        await this.rescheduleIfActionable();
        return;
      }
      if (fileId === null) {
        this.logOptionalPhotoFailure(request.eventId, "telegram", "rejected");
        return;
      }
    }

    // Telegram file IDs are durable but can become unusable. Fall back to the
    // persisted source URL once, then replace the cached receipt on success.
    const current = this.store.getEntryImage(request.entryId);
    if (current?.photoUrl !== candidate.photoUrl || current.senseId !== request.senseId) return;
    this.store.clearEntryImageReceipt(request.entryId, candidate.photoUrl);
    try {
      const receipt = await this.telegram.sendPhoto(candidate.photoUrl, candidate.caption);
      this.store.attachEntryImageReceipt(request.entryId, {
        telegramFileId: receipt.fileId,
        telegramFileUniqueId: receipt.fileUniqueId,
      }, candidate.photoUrl);
    } catch (error) {
      if (this.recordRateLimit(error)) await this.rescheduleIfActionable();
      this.logOptionalPhotoFailure(request.eventId, "telegram", "rejected");
    }
  }

  private logOptionalPhotoFailure(
    eventId: number,
    stage: "intent" | "lifecycle" | "image_search" | "telegram",
    kind: "invalid" | "rejected" | "unavailable",
  ): void {
    console.error(JSON.stringify({
      event: "optional_photo_failed",
      eventId,
      stage,
      kind,
    }));
  }

  private deliveredMessageIds(event: InboxRow): number[] {
    if (event.payload === null) return [];
    try {
      const parsed: unknown = JSON.parse(event.payload);
      return Array.isArray(parsed) ? parsed.filter((value) => Number.isSafeInteger(value)) : [];
    } catch {
      return [];
    }
  }

  private studyPhase(promptId: number | null): InboxRow["study_phase"] {
    if (promptId === null) return null;
    return this.ctx.storage.sql.exec(
      "SELECT 1 FROM answer_drafts WHERE prompt_id = ?", promptId,
    ).next().done ? "question" : "evaluation";
  }

  private insertReadyEvent(
    dedupeKey: string,
    kind: InboxKind,
    response: string,
    createdAt: string,
    preparedTargetId: number | null,
    normalizedKey: string | null = null,
  ): Routed {
    if (this.findByDedupeKey(dedupeKey) !== null) return "duplicate";
    this.insertEvent(
      dedupeKey,
      kind,
      "ready",
      null,
      response,
      preparedTargetId,
      normalizedKey,
      createdAt,
    );
    return "enqueued";
  }

  private insertEvent(
    dedupeKey: string,
    kind: InboxKind,
    status: InboxStatus,
    payload: LanePayload | null,
    responseText: string | null,
    preparedTargetId: number | null,
    normalizedKey: string | null,
    createdAt: string,
    coalescedToEventId: number | null = null,
  ): void {
    rows(this.ctx.storage.sql.exec(
      `INSERT INTO inbox_events
        (dedupe_key, kind, status, payload, prepared_target_id, normalized_key,
         coalesced_to_event_id, response_text, created_at, updated_at, study_phase)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      dedupeKey,
      kind,
      status,
      payload === null ? null : JSON.stringify(payload),
      preparedTargetId,
      normalizedKey,
      coalescedToEventId,
      responseText,
      createdAt,
      createdAt,
      status === "ready" ? this.studyPhase(preparedTargetId) : null,
    ));
  }

  private readyEvent(
    id: number,
    response: string,
    preparedTargetId: number | null,
    photo?: StudyPreparation["photo"],
  ): void {
    rows(this.ctx.storage.sql.exec(
      `UPDATE inbox_events
       SET status = 'ready', response_text = ?, visual_intent = NULL,
           photo_entry_id = ?, photo_sense_id = ?, payload = NULL, prepared_target_id = ?, study_phase = ?,
           next_chunk_index = 0, attempt_count = 0, updated_at = ?, last_error = NULL
       WHERE id = ? AND status IN ('pending', 'waiting')`,
      response,
      photo?.entryId ?? null,
      photo?.senseId ?? null,
      preparedTargetId,
      this.studyPhase(preparedTargetId),
      timestamp(),
      id,
    ));
  }

  private completeDelivery(id: number): void {
    rows(this.ctx.storage.sql.exec(
      `UPDATE inbox_events
       SET status = 'completed', payload = NULL, response_text = NULL,
           visual_intent = NULL, photo_entry_id = NULL, photo_sense_id = NULL,
           updated_at = ?, last_error = NULL
       WHERE id = ? AND status = 'ready'`,
      timestamp(),
      id,
    ));
  }

  private markFailed(id: number, reason: string): void {
    rows(this.ctx.storage.sql.exec(
      `UPDATE inbox_events
       SET status = 'failed', payload = NULL, response_text = NULL,
           visual_intent = NULL, photo_entry_id = NULL, photo_sense_id = NULL, updated_at = ?, last_error = ?
       WHERE id = ?`,
      timestamp(),
      reason,
      id,
    ));
  }

  private inboxById(id: number): InboxRow | null {
    return rows(this.ctx.storage.sql.exec<InboxRow>("SELECT * FROM inbox_events WHERE id = ?", id))[0] ?? null;
  }

  private findByDedupeKey(key: string): InboxRow | null {
    return rows(
      this.ctx.storage.sql.exec<InboxRow>("SELECT * FROM inbox_events WHERE dedupe_key = ?", key),
    )[0] ?? null;
  }

  /**
   * The first text chunk carries the grade and feedback; once it is sent the
   * user has seen the evaluation, even while its image and effort choices are
   * still in flight.
   */
  private latestTarget(promptId: number): InboxRow | undefined {
    return rows(this.ctx.storage.sql.exec<InboxRow>(
      `SELECT * FROM inbox_events WHERE prepared_target_id = ? AND study_phase = 'evaluation'
       ORDER BY id DESC LIMIT 1`,
      promptId,
    ))[0];
  }

  private async rescheduleIfActionable(): Promise<void> {
    const event = rows(
      this.ctx.storage.sql.exec<Pick<InboxRow,
        "status" | "attempt_count" | "updated_at" | "photo_entry_id" |
        "prepared_target_id" | "next_chunk_index"
      >>(
        `SELECT status, attempt_count, updated_at, photo_entry_id,
                prepared_target_id, next_chunk_index FROM inbox_events
         WHERE status IN ('pending', 'ready')
         ORDER BY id LIMIT 1`,
      ),
    )[0];
    if (event === undefined) return;

    let scheduledAt = Date.now() + ACTIONABLE_ALARM_DELAY_MS;
    if (
      event.status === "ready" &&
      event.photo_entry_id !== null &&
      event.prepared_target_id !== null &&
      event.next_chunk_index > 0
    ) {
      scheduledAt = Math.max(
        scheduledAt,
        Date.parse(event.updated_at) + NEXT_REVIEW_PROMPT_DELAY_MS,
      );
    }
    if (event.status === "ready" && event.attempt_count > 0) {
      const delay = SEND_RETRY_DELAYS_SECONDS[event.attempt_count - 1];
      const retryAt = Date.parse(event.updated_at) + (delay ?? 0) * 1_000;
      if (Number.isFinite(retryAt) && retryAt > Date.now()) scheduledAt = retryAt;
    }
    const retryAt = this.ctx.storage.kv.get<number>("telegram-retry-at");
    if (retryAt !== undefined) {
      if (retryAt > Date.now()) scheduledAt = Math.max(scheduledAt, retryAt);
      else this.ctx.storage.kv.delete("telegram-retry-at");
    }
    await this.ctx.storage.setAlarm(scheduledAt);
  }
}

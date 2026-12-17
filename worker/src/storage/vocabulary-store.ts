import {
  EntryImageOrigin,
  ImageBackfillStatus,
  CaptureStatus,
  CardDirection,
  CardScheduleState,
  EntryTextStatus,
  EvaluationGrade,
  FinalizeStatus,
  StudyMode,
  StudyMutationStatus,
  StudyPromptStatus,
  StudyQueueStatus,
  StudySessionStatus,
  StudyStartStatus,
} from "../domain/models";
import type {
  EntryCaptureResult,
  EntryImageOrigin as EntryImageOriginValue,
  Evaluation,
  EvaluationGrade as EvaluationGradeValue,
  FinalizeResult,
  ImageBackfillStatus as ImageBackfillStatusValue,
  ReviewRating,
  SenseCard,
  StudyAnswerContext,
  StudyCardSnapshot,
  StudyDraftSnapshot,
  StudyPromptPlan,
  StudyPromptSnapshot,
  StudyQueueItemSnapshot,
  StudySnapshot,
  StudyStartResult,
  TestSummary,
  VisualIntent,
  VocabularyEntry,
  VocabularyEntryImage,
  VocabularySense,
} from "../domain/models";
import {
  caseFold,
  normalizeEntryText,
  trimPythonWhitespace,
  validateSenseCards,
} from "../domain/normalization";
import { classifyWrongAnswer, ReplayCorrectionKind } from "../domain/replay";
import type { ReplayResult } from "../domain/replay";
import { normalizeReverseAnswer } from "../domain/routing";
import {
  DESIRED_RETENTION,
  PARAMETERS_VERSION,
  PARAMETER_FINGERPRINT,
  SCHEDULER_KIND,
  SCHEDULER_VERSION,
  createCardSchedule,
  retrievability,
  transition,
} from "../domain/scheduling";
import type { CardSchedule, ScheduleTransition } from "../domain/scheduling";
import { initializeSchema } from "./schema";

const REVIEW_PAUSE_TIMEOUT_MS = 10 * 60 * 1_000;
/** Unseen cards admitted per local day by daily review. */
const DAILY_INTRODUCTION_LIMIT = 10;
/** Preferred share of introductions reserved for genuinely untouched entries. */
const DAILY_UNTOUCHED_ENTRY_LIMIT = 7;
/** Preferred share reserved for unseen cards of entries with review history. */
const DAILY_SIBLING_CARD_LIMIT = 3;
/** Additional reverse definitions wait this many local days after the previous introduction. */
const REVERSE_INTRODUCTION_GAP_DAYS = 7;
/** A directional test always runs exactly five cards from five distinct entries. */
export const TEST_REQUIRED_CARDS = 5;
/** Temporary retirement offset used before rollover compacts queue positions. */
const RETIRED_OFFSET = 200_000;
const MAX_REVERSE_CARDS_PER_ENTRY = 3;
const SEMANTIC_TOKEN_PATTERN = /[\p{Letter}\p{Number}]+/gu;
const NO_PROTECTED_REVERSE_SENSES: ReadonlySet<number> = new Set();
const REVERSE_CARD_CAP_MIGRATION = "reverse-card-cap-v1";
const INTRODUCTION_MIGRATION = "stranded-introductions-v1";

// Only unanswered original occurrences carry over from an exited review.
// A skipped retry after /replay is not a carryover.
const EXIT_CARRYOVER = `q.status = 'skipped'
  AND q.retry_of_queue_item_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM study_queue completed
    WHERE completed.session_id = q.session_id
      AND completed.card_id = q.card_id
      AND completed.status = 'completed'
  )`;

const IMMUTABLE_HISTORY_DELETE_TRIGGERS = [
  "prompt_delivery_attempts_immutable_delete",
  "answer_drafts_immutable_delete",
  "review_attempts_immutable_delete",
] as const;

export interface DeletedEntry {
  readonly id: number;
  readonly displayText: string;
  readonly normalizedText: string;
}

export interface DeleteEntriesResult {
  readonly deleted: readonly DeletedEntry[];
  readonly notFound: readonly string[];
}

const VALID_GRADES: Record<EvaluationGradeValue, true> = {
  [EvaluationGrade.CORRECT]: true,
  [EvaluationGrade.PARTIAL]: true,
  [EvaluationGrade.INCORRECT]: true,
};

/** Thrown when a compare-and-set loses; unwinds the surrounding transaction. */
class StaleWrite extends Error {}

type SqlRow = Record<string, SqlStorageValue>;

function all<T extends SqlRow>(cursor: SqlStorageCursor<T>): T[] {
  return Array.from(cursor);
}

function oneOrNull<T extends SqlRow>(cursor: SqlStorageCursor<T>): T | null {
  return all(cursor)[0] ?? null;
}

function isoTimestamp(now: Date): string {
  return now.toISOString().replace(/\.000Z$/u, "Z");
}

function optionalTimestamp(value: string | null): Date | null {
  return value === null ? null : new Date(value);
}

interface ZonedFields {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const ZONED_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function zonedFields(at: Date, timeZone: string): ZonedFields {
  let formatter = ZONED_FORMATTERS.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    ZONED_FORMATTERS.set(timeZone, formatter);
  }
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(at)) parts[part.type] = part.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  };
}

function localDate(at: Date, timeZone: string): string {
  const { year, month, day } = zonedFields(at, timeZone);
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addLocalDays(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

/**
 * The UTC instant of local midnight starting `date`. The offset is sampled at
 * the naive instant and then re-sampled at the candidate so a DST shift that
 * straddles midnight resolves to the offset actually in force.
 */
export function localMidnightUtc(date: string, timeZone: string): Date {
  const naive = Date.parse(`${date}T00:00:00Z`);
  const offsetAt = (instant: number): number => {
    const { year, month, day, hour, minute, second } = zonedFields(new Date(instant), timeZone);
    // Whole-second wall-clock reconstruction keeps fractional-offset zones
    // (UTC+05:30, UTC+05:45, UTC-03:30) exact, matching Python's ZoneInfo.
    return Date.UTC(year, month - 1, day, hour, minute, second) - Math.floor(instant / 1000) * 1000;
  };
  const first = offsetAt(naive);
  const candidate = naive - first;
  const second = offsetAt(candidate);
  return new Date(second === first ? candidate : naive - second);
}

interface EntryRow extends SqlRow {
  id: number;
  display_text: string;
  normalized_text: string;
  date_added: string;
  last_reviewed: string | null;
  review_status: "new" | "reviewed";
}

interface SenseRow extends SqlRow {
  id: number;
  entry_id: number;
  definition: string;
  part_of_speech: string;
  example_sentence: string;
  source_context: string | null;
  date_added: string;
}

interface EntryImageRow extends SqlRow {
  id: number;
  entry_id: number;
  sense_id: number;
  category: VocabularyEntryImage["category"];
  query: string;
  description: string;
  photo_url: string | null;
  caption: string | null;
  source_url: string | null;
  telegram_file_id: string | null;
  telegram_file_unique_id: string | null;
  origin: EntryImageOriginValue;
  created_at: string;
  updated_at: string;
}

export interface EntryImageCandidate {
  readonly photoUrl: string;
  readonly caption: string;
  readonly sourceUrl: string;
}

export interface EntryImageReceipt {
  readonly telegramFileId: string;
  readonly telegramFileUniqueId: string;
}

export interface ImageBackfillSummary {
  readonly totalEntries: number;
  readonly associatedEntries: number;
  readonly neverAttemptedEntries: number;
  readonly attempts: Readonly<Record<ImageBackfillStatusValue, number>>;
}

function entryImageFromRow(row: EntryImageRow): VocabularyEntryImage {
  return {
    id: row.id,
    entryId: row.entry_id,
    senseId: row.sense_id,
    category: row.category,
    query: row.query,
    description: row.description,
    telegramFileId: row.telegram_file_id,
    photoUrl: row.photo_url,
    telegramFileUniqueId: row.telegram_file_unique_id,
    caption: row.caption,
    sourceUrl: row.source_url,
    origin: row.origin,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

interface ReverseCardRetentionRow extends SqlRow {
  id: number;
  sense_id: number;
  untouched: number;
}

function addSemanticTokens(target: Set<string>, value: string, prefix: string): void {
  const tokens = caseFold(value.normalize("NFKC")).match(SEMANTIC_TOKEN_PATTERN);
  if (tokens === null) return;
  for (const token of tokens) target.add(`${prefix}${token}`);
}

function semanticTokens(sense: SenseRow): ReadonlySet<string> {
  const tokens = new Set<string>();
  addSemanticTokens(tokens, sense.definition, "");
  addSemanticTokens(tokens, sense.part_of_speech, "pos:");
  return tokens;
}

function semanticSimilarity(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  let smaller = left;
  let larger = right;
  if (left.size > right.size) {
    smaller = right;
    larger = left;
  }
  let intersection = 0;
  for (const token of smaller) {
    if (larger.has(token)) intersection += 1;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

/**
 * Retain protected senses, then the primary sense, then greedily choose the
 * meanings least similar to anything already selected. Input order breaks ties.
 */
function selectReverseSenseIds(
  senses: readonly SenseRow[],
  protectedIds: ReadonlySet<number> = NO_PROTECTED_REVERSE_SENSES,
): ReadonlySet<number> {
  const selectedIds = new Set<number>();
  const selected: SenseRow[] = [];
  for (const sense of senses) {
    if (protectedIds.has(sense.id)) {
      selectedIds.add(sense.id);
      selected.push(sense);
    }
  }
  if (selected.length >= MAX_REVERSE_CARDS_PER_ENTRY) return selectedIds;

  const primary = senses[0];
  if (primary !== undefined && !selectedIds.has(primary.id)) {
    selectedIds.add(primary.id);
    selected.push(primary);
  }

  const tokens = new Map<number, ReadonlySet<string>>();
  for (const sense of senses) tokens.set(sense.id, semanticTokens(sense));
  while (selected.length < MAX_REVERSE_CARDS_PER_ENTRY && selected.length < senses.length) {
    let best: SenseRow | null = null;
    let bestMaximumSimilarity = Number.POSITIVE_INFINITY;
    for (const candidate of senses) {
      if (selectedIds.has(candidate.id)) continue;
      let maximumSimilarity = 0;
      for (const current of selected) {
        maximumSimilarity = Math.max(
          maximumSimilarity,
          semanticSimilarity(tokens.get(candidate.id)!, tokens.get(current.id)!),
        );
      }
      if (maximumSimilarity < bestMaximumSimilarity) {
        best = candidate;
        bestMaximumSimilarity = maximumSimilarity;
      }
    }
    if (best === null) break;
    selectedIds.add(best.id);
    selected.push(best);
  }
  return selectedIds;
}

interface CardRow extends SqlRow {
  id: number;
  entry_id: number;
  sense_id: number | null;
  direction: CardDirection;
  state: CardScheduleState;
  stability: number | null;
  difficulty: number | null;
  due_at: string;
  effective_due_at: string;
  last_review_at: string | null;
  repetitions: number;
  lapses: number;
  scheduler_kind: string;
  scheduler_version: string;
  parameters_version: string;
  parameter_fingerprint: string;
  desired_retention: number;
  introduced_local_date: string | null;
  buried_until_local_date: string | null;
  created_at: string;
}

interface StudySessionRow extends SqlRow {
  id: number;
  mode: StudyMode;
  status: StudySessionStatus;
  started_at: string;
  completed_at: string | null;
  local_date: string;
}

/** A queue row joined to its card, with the card columns kept unprefixed. */
type QueueCardRow = CardRow & {
  queue_id: number;
  queue_position: number;
  queue_status: StudyQueueStatus;
  retry_of_queue_item_id: number | null;
};

interface PromptRow extends SqlRow {
  id: number;
  session_id: number;
  queue_item_id: number;
  prompt_key: string;
  prompt_text: string;
  status: StudyPromptStatus;
  prepared_at: string;
  delivered_at: string | null;
  answered_at: string | null;
}

interface DraftRow extends SqlRow {
  id: number;
  prompt_id: number;
  submitted_answer: string;
  evaluator_grade: EvaluationGradeValue;
  evaluation_feedback: string;
  answered_at: string;
  created_at: string;
}

const QUEUE_CARD_COLUMNS = `q.id AS queue_id, q.position AS queue_position,
       q.status AS queue_status, q.retry_of_queue_item_id, c.*`;

function senseFromRow(row: SenseRow): VocabularySense {
  return {
    id: row.id,
    entryId: row.entry_id,
    definition: row.definition,
    partOfSpeech: row.part_of_speech,
    exampleSentence: row.example_sentence,
    sourceContext: row.source_context,
    dateAdded: row.date_added,
  };
}

function cardSnapshot(row: CardRow): StudyCardSnapshot {
  return {
    id: row.id,
    entryId: row.entry_id,
    senseId: row.sense_id,
    direction: row.direction,
    state: row.state,
    stability: row.stability,
    difficulty: row.difficulty,
    due: new Date(row.due_at),
    effectiveDue: new Date(row.effective_due_at),
    lastReview: optionalTimestamp(row.last_review_at),
    repetitions: row.repetitions,
    lapses: row.lapses,
    createdAt: new Date(row.created_at),
  };
}

function queueItemSnapshot(row: QueueCardRow): StudyQueueItemSnapshot {
  return {
    id: row.queue_id,
    card: cardSnapshot(row),
    position: row.queue_position,
    status: row.queue_status,
    retryOfQueueItemId: row.retry_of_queue_item_id,
  };
}

function promptSnapshot(row: PromptRow): StudyPromptSnapshot {
  return {
    id: row.id,
    sessionId: row.session_id,
    queueItemId: row.queue_item_id,
    promptKey: row.prompt_key,
    promptText: row.prompt_text,
    status: row.status,
    preparedAt: new Date(row.prepared_at),
    deliveredAt: optionalTimestamp(row.delivered_at),
    answeredAt: optionalTimestamp(row.answered_at),
  };
}

function scheduleFromRow(row: CardRow): CardSchedule {
  return createCardSchedule({
    state: row.state,
    stability: row.stability,
    difficulty: row.difficulty,
    due: new Date(row.due_at),
    lastReview: optionalTimestamp(row.last_review_at),
    repetitions: row.repetitions,
    lapses: row.lapses,
    schedulerKind: row.scheduler_kind,
    schedulerVersion: row.scheduler_version,
    parametersVersion: row.parameters_version,
    parameterFingerprint: row.parameter_fingerprint,
    desiredRetention: row.desired_retention,
  });
}

function isEvaluation(value: Evaluation | null): value is Evaluation {
  return (
    value !== null &&
    Object.hasOwn(VALID_GRADES, value.grade) &&
    typeof value.feedback === "string" &&
    trimPythonWhitespace(value.feedback).length > 0
  );
}

/** Ascending lexicographic order over equal-length numeric sort keys. */
function byKey<T>(left: readonly [readonly number[], T], right: readonly [readonly number[], T]): number {
  for (let index = 0; index < left[0].length; index += 1) {
    const difference = left[0][index]! - right[0][index]!;
    if (difference !== 0) return difference;
  }
  return 0;
}

interface ReverseIntroductionProgress {
  count: number;
  nextLocalDate: string;
}

interface SelectOptions {
  readonly maximumCount?: number;
  readonly direction?: CardDirection;
  readonly distinctEntries?: boolean;
  readonly onlyUnseen?: boolean;
  readonly excludedIds?: ReadonlySet<number>;
  readonly excludedEntryIds?: ReadonlySet<number>;
  readonly reverseIntroductions?: ReadonlyMap<number, ReverseIntroductionProgress>;
}

interface DeliveryRecord {
  readonly deliveryId: string;
  readonly contentFingerprint: string;
  readonly now?: Date;
}

interface DeliveryFailure {
  readonly error: string;
  readonly deliveryId?: string | null;
  readonly now?: Date;
}

/**
 * The persisted v5 study queue: capture, card projection, FSRS-6 scheduling,
 * and the prepared/delivered/answered prompt lifecycle that keeps a prompt
 * unanswerable until its text has provably reached the learner.
 */
export class VocabularyStore {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly timeZone = "Asia/Kuala_Lumpur",
    private readonly random: () => number = Math.random,
  ) {}

  /** Fisher–Yates in place; selection decides *which* cards, never their order. */
  private shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.random() * (i + 1));
      [items[i], items[j]] = [items[j]!, items[i]!];
    }
    return items;
  }

  private get sql(): SqlStorage {
    return this.storage.sql;
  }

  // ---------------------------------------------------------------- capture

  getEntry(text: string): VocabularyEntry | null {
    const normalized = normalizeEntryText(text);
    return normalized.status === EntryTextStatus.VALID
      ? this.loadEntryByNormalized(normalized.normalizedText)
      : null;
  }

  captureEntry(
    displayText: string,
    cards: readonly SenseCard[],
    now = new Date(),
  ): EntryCaptureResult {
    const normalized = normalizeEntryText(displayText);
    const validation = validateSenseCards(cards);
    if (normalized.status !== EntryTextStatus.VALID || !validation.valid) {
      return { status: CaptureStatus.INVALID, entry: null };
    }
    try {
      return this.storage.transactionSync(() => {
        const existing = this.loadEntryByNormalized(normalized.normalizedText);
        if (existing !== null) {
          return { status: CaptureStatus.ALREADY_EXISTS, entry: existing };
        }
        const timestamp = isoTimestamp(now);
        all(
          this.sql.exec(
            `INSERT INTO vocabulary_entries
              (display_text, normalized_text, date_added, review_status)
             VALUES (?, ?, ?, 'new')`,
            normalized.displayText,
            normalized.normalizedText,
            timestamp,
          ),
        );
        const entryId = this.lastInsertId();
        for (const card of validation.cards) {
          all(
            this.sql.exec(
              `INSERT INTO vocabulary_senses
                (entry_id, definition, part_of_speech, example_sentence, source_context, date_added)
               VALUES (?, ?, ?, ?, NULL, ?)`,
              entryId,
              card.definition,
              card.partOfSpeech,
              card.exampleSentence,
              timestamp,
            ),
          );
        }
        // Cards must exist the moment the entry does: projecting them later
        // would leave a freshly captured word permanently unreviewable.
        this.insertCards(entryId, now);
        const entry = this.loadEntryById(entryId);
        if (entry === null || entry.senses.length !== validation.cards.length) {
          throw new Error("incomplete capture aggregate");
        }
        return { status: CaptureStatus.SAVED, entry };
      });
    } catch {
      return { status: CaptureStatus.STORAGE_ERROR, entry: null };
    }
  }

  getEntryById(id: number): VocabularyEntry | null {
    return Number.isSafeInteger(id) && id > 0 ? this.loadEntryById(id) : null;
  }

  getEntryImage(entryId: number): VocabularyEntryImage | null {
    const row = oneOrNull(
      this.sql.exec<EntryImageRow>(
        "SELECT * FROM vocabulary_entry_images WHERE entry_id = ?",
        entryId,
      ),
    );
    return row === null ? null : entryImageFromRow(row);
  }

  imageRefreshEntries(afterId: number, limit: number): VocabularyEntry[] {
    return all(this.sql.exec<EntryRow>(
      "SELECT * FROM vocabulary_entries WHERE id > ? ORDER BY id LIMIT ?",
      afterId, limit,
    )).map((row) => this.entryFromRow(row));
  }

  imageAuditEntries(afterId: number, limit: number): VocabularyEntry[] {
    return all(this.sql.exec<EntryRow>(
      `SELECT e.* FROM vocabulary_entries e
       JOIN vocabulary_entry_images i ON i.entry_id = e.id
       WHERE e.id > ? ORDER BY e.id LIMIT ?`,
      afterId, limit,
    )).map((row) => this.entryFromRow(row));
  }

  /** Commit a complete replacement, never a half-written intent or stale file ID. */
  replaceEntryImage(
    entryId: number,
    replacement: { senseId: number; intent: VisualIntent; candidate: EntryImageCandidate } | null,
  ): void {
    this.storage.transactionSync(() => {
      all(this.sql.exec("DELETE FROM vocabulary_entry_images WHERE entry_id = ?", entryId));
      all(this.sql.exec("DELETE FROM image_backfill_attempts WHERE entry_id = ?", entryId));
      if (replacement === null) {
        this.recordImageBackfillAttempt(entryId, ImageBackfillStatus.NO_VISUAL, null);
        return;
      }
      this.saveEntryImageIntent(
        entryId, replacement.senseId, replacement.intent, EntryImageOrigin.BACKFILL,
      );
      if (!this.saveEntryImageCandidate(entryId, replacement.candidate)) {
        throw new Error("image replacement did not persist");
      }
    });
  }

  saveEntryImageIntent(
    entryId: number,
    senseId: number,
    intent: VisualIntent,
    origin: EntryImageOriginValue,
    now = new Date(),
  ): VocabularyEntryImage | null {
    return this.storage.transactionSync(() => {
      const existing = this.getEntryImage(entryId);
      if (existing !== null) return existing;
      const timestamp = isoTimestamp(now);
      all(
        this.sql.exec(
          `INSERT OR IGNORE INTO vocabulary_entry_images
            (entry_id, sense_id, category, query, description, origin, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          entryId,
          senseId,
          intent.category,
          intent.query,
          intent.description,
          origin,
          timestamp,
          timestamp,
        ),
      );
      all(this.sql.exec("DELETE FROM image_backfill_attempts WHERE entry_id = ?", entryId));
      return this.getEntryImage(entryId);
    });
  }


  saveEntryImageCandidate(
    entryId: number,
    candidate: EntryImageCandidate,
    now = new Date(),
  ): boolean {
    all(
      this.sql.exec(
        `UPDATE vocabulary_entry_images
         SET photo_url = ?, caption = ?, source_url = ?, updated_at = ?
         WHERE entry_id = ? AND photo_url IS NULL`,
        candidate.photoUrl,
        candidate.caption,
        candidate.sourceUrl,
        isoTimestamp(now),
        entryId,
      ),
    );
    return (
      oneOrNull(this.sql.exec<{ count: number }>("SELECT changes() AS count"))?.count ?? 0
    ) === 1;
  }
  attachEntryImageReceipt(
    entryId: number,
    receipt: EntryImageReceipt,
    expectedPhotoUrl: string,
    now = new Date(),
  ): boolean {
    all(
      this.sql.exec(
        `UPDATE vocabulary_entry_images
         SET telegram_file_id = ?, telegram_file_unique_id = ?, updated_at = ?
         WHERE entry_id = ? AND photo_url = ? AND telegram_file_id IS NULL`,
        receipt.telegramFileId,
        receipt.telegramFileUniqueId,
        isoTimestamp(now),
        entryId,
        expectedPhotoUrl,
      ),
    );
    return (
      oneOrNull(this.sql.exec<{ count: number }>("SELECT changes() AS count"))?.count ?? 0
    ) === 1;
  }

  clearEntryImageReceipt(entryId: number, expectedPhotoUrl: string, now = new Date()): void {
    all(
      this.sql.exec(
        `UPDATE vocabulary_entry_images
         SET telegram_file_id = NULL, telegram_file_unique_id = NULL, updated_at = ?
         WHERE entry_id = ? AND photo_url = ? AND telegram_file_id IS NOT NULL`,
        isoTimestamp(now),
        entryId,
        expectedPhotoUrl,
      ),
    );
  }


  imageBackfillEntries(limit: number, retryFailures: boolean): VocabularyEntry[] {
    return all(
      this.sql.exec<EntryRow>(
        `SELECT e.*
         FROM vocabulary_entries e
         LEFT JOIN vocabulary_entry_images i ON i.entry_id = e.id
         LEFT JOIN image_backfill_attempts a ON a.entry_id = e.id
         WHERE i.id IS NULL AND (? = 1 OR a.id IS NULL)
         ORDER BY e.id
         LIMIT ?`,
        retryFailures ? 1 : 0,
        limit,
      ),
    ).map((row) => this.entryFromRow(row));
  }

  recordImageBackfillAttempt(
    entryId: number,
    status: ImageBackfillStatusValue,
    error: string | null,
    now = new Date(),
  ): void {
    all(
      this.sql.exec(
        `INSERT INTO image_backfill_attempts
          (entry_id, status, attempt_count, last_error, attempted_at)
         SELECT ?, ?, 1, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM vocabulary_entry_images WHERE entry_id = ?
         )
         ON CONFLICT(entry_id) DO UPDATE SET
           status = excluded.status,
           attempt_count = image_backfill_attempts.attempt_count + 1,
           last_error = excluded.last_error,
           attempted_at = excluded.attempted_at`,
        entryId,
        status,
        error,
        isoTimestamp(now),
        entryId,
      ),
    );
  }

  imageBackfillSummary(): ImageBackfillSummary {
    const totalEntries =
      oneOrNull(this.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM vocabulary_entries",
      ))?.count ?? 0;
    const associatedEntries =
      oneOrNull(this.sql.exec<{ count: number }>(
        "SELECT COUNT(*) AS count FROM vocabulary_entry_images",
      ))?.count ?? 0;
    const neverAttemptedEntries =
      oneOrNull(this.sql.exec<{ count: number }>(
        `SELECT COUNT(*) AS count
         FROM vocabulary_entries e
         LEFT JOIN vocabulary_entry_images i ON i.entry_id = e.id
         LEFT JOIN image_backfill_attempts a ON a.entry_id = e.id
         WHERE i.id IS NULL AND a.id IS NULL`,
      ))?.count ?? 0;
    const attempts: Record<ImageBackfillStatusValue, number> = {
      [ImageBackfillStatus.NO_VISUAL]: 0,
      [ImageBackfillStatus.PROVIDER_ERROR]: 0,
      [ImageBackfillStatus.RATE_LIMITED]: 0,
      [ImageBackfillStatus.INVALID_RESPONSE]: 0,
      [ImageBackfillStatus.IMAGE_UNAVAILABLE]: 0,
    };
    for (const row of all(
      this.sql.exec<{ status: ImageBackfillStatusValue; count: number }>(
        "SELECT status, COUNT(*) AS count FROM image_backfill_attempts GROUP BY status",
      ),
    )) {
      attempts[row.status] = row.count;
    }
    return { totalEntries, associatedEntries, neverAttemptedEntries, attempts };
  }

  /** Match the literal displayed row, not a folded equivalent or a reused id. */
  deleteEntryById(id: number, expectedDisplayText: string): DeleteEntriesResult {
    return this.storage.transactionSync(() => {
      const row = oneOrNull(this.sql.exec<{ normalized_text: string }>(
        "SELECT normalized_text FROM vocabulary_entries WHERE id = ? AND display_text = ?",
        id,
        expectedDisplayText,
      ));
      if (row === null) return { deleted: [], notFound: [expectedDisplayText] };
      return this.deleteEntries([row.normalized_text]);
    });
  }

  /**
   * Permanently delete complete entry aggregates by exact normalized text.
   *
   * Audit rows are normally immutable. This explicit admin operation removes
   * their whole aggregate in one deferred-foreign-key transaction, restores the
   * deletion guards before commit, and advances any affected open session.
   */
  deleteEntries(
    normalizedTexts: readonly string[],
    now = new Date(),
  ): DeleteEntriesResult {
    const requested = [...new Set(normalizedTexts)];
    if (requested.length === 0) return { deleted: [], notFound: [] };
    const placeholders = requested.map(() => "?").join(", ");
    return this.storage.transactionSync(() => {
      const deleted = all(
        this.sql.exec<{
          id: number;
          display_text: string;
          normalized_text: string;
        }>(
          `SELECT id, display_text, normalized_text
           FROM vocabulary_entries
           WHERE normalized_text IN (${placeholders})
           ORDER BY id`,
          ...requested,
        ),
      ).map((entry) => ({
        id: entry.id,
        displayText: entry.display_text,
        normalizedText: entry.normalized_text,
      }));
      const found = new Set(deleted.map(({ normalizedText }) => normalizedText));
      const notFound = requested.filter((normalizedText) => !found.has(normalizedText));
      if (deleted.length === 0) return { deleted, notFound };

      const entryIds = deleted.map(({ id }) => id);
      const entryPlaceholders = entryIds.map(() => "?").join(", ");
      const deletedNormalizedPlaceholders = deleted.map(() => "?").join(", ");
      const affectedSessions = all(
        this.sql.exec<{ session_id: number }>(
          `SELECT DISTINCT queue.session_id
           FROM study_queue queue
           JOIN vocabulary_cards card ON card.id = queue.card_id
           WHERE card.entry_id IN (${entryPlaceholders})`,
          ...entryIds,
        ),
      ).map(({ session_id: sessionId }) => sessionId);

      all(this.sql.exec("PRAGMA defer_foreign_keys = ON"));
      all(this.sql.exec(
        `UPDATE inbox_events SET photo_entry_id = NULL
         WHERE photo_entry_id IN (${entryPlaceholders})`,
        ...entryIds,
      ));
      all(
        this.sql.exec(
          `UPDATE inbox_events
           SET visual_intent = NULL
           WHERE normalized_key IN (${deletedNormalizedPlaceholders})`,
          ...deleted.map(({ normalizedText }) => normalizedText),
        ),
      );
      for (const trigger of IMMUTABLE_HISTORY_DELETE_TRIGGERS) {
        all(this.sql.exec(`DROP TRIGGER ${trigger}`));
      }
      all(
        this.sql.exec(
          `UPDATE inbox_events
           SET status = 'completed', payload = NULL, prepared_target_id = NULL,
               normalized_key = NULL, coalesced_to_event_id = NULL,
               response_text = NULL, visual_intent = NULL, next_chunk_index = 0,
               updated_at = ?, last_error = 'entry_deleted'
           WHERE prepared_target_id IN (
             SELECT prompt.id
             FROM study_prompts prompt
             JOIN study_queue queue ON queue.id = prompt.queue_item_id
             JOIN vocabulary_cards card ON card.id = queue.card_id
             WHERE card.entry_id IN (${entryPlaceholders})
           )`,
          isoTimestamp(now),
          ...entryIds,
        ),
      );
      for (const table of ["prompt_delivery_attempts", "answer_drafts"] as const) {
        all(
          this.sql.exec(
            `DELETE FROM ${table}
             WHERE prompt_id IN (
               SELECT prompt.id
               FROM study_prompts prompt
               JOIN study_queue queue ON queue.id = prompt.queue_item_id
               JOIN vocabulary_cards card ON card.id = queue.card_id
               WHERE card.entry_id IN (${entryPlaceholders})
             )`,
            ...entryIds,
          ),
        );
      }
      all(
        this.sql.exec(
          `DELETE FROM review_attempts
           WHERE card_id IN (
             SELECT id FROM vocabulary_cards
             WHERE entry_id IN (${entryPlaceholders})
           )`,
          ...entryIds,
        ),
      );
      all(
        this.sql.exec(
          `DELETE FROM study_prompts
           WHERE queue_item_id IN (
             SELECT queue.id
             FROM study_queue queue
             JOIN vocabulary_cards card ON card.id = queue.card_id
             WHERE card.entry_id IN (${entryPlaceholders})
           )`,
          ...entryIds,
        ),
      );
      all(
        this.sql.exec(
          `DELETE FROM study_queue
           WHERE card_id IN (
             SELECT id FROM vocabulary_cards
             WHERE entry_id IN (${entryPlaceholders})
           )`,
          ...entryIds,
        ),
      );
      for (const [table, column] of [
        ["review_events", "entry_id"],
        ["test_questions", "entry_id"],
        ["vocabulary_entries", "id"],
      ] as const) {
        all(
          this.sql.exec(
            `DELETE FROM ${table} WHERE ${column} IN (${entryPlaceholders})`,
            ...entryIds,
          ),
        );
      }

      initializeSchema(this.sql);
      for (const sessionId of affectedSessions) {
        const session = oneOrNull(
          this.sql.exec<{ status: StudySessionStatus }>(
            "SELECT status FROM study_sessions WHERE id = ?",
            sessionId,
          ),
        );
        if (
          session === null ||
          (session.status !== StudySessionStatus.ACTIVE &&
            session.status !== StudySessionStatus.INTERRUPTED)
        ) continue;
        const current = oneOrNull(
          this.sql.exec<{ id: number }>(
            "SELECT id FROM study_queue WHERE session_id = ? AND status = 'current'",
            sessionId,
          ),
        );
        if (current === null && this.promoteFirstQueued(sessionId) === null) {
          all(
            this.sql.exec(
              `UPDATE study_sessions
               SET status = 'completed', completed_at = ?
               WHERE id = ? AND status IN ('active', 'interrupted')`,
              isoTimestamp(now),
              sessionId,
            ),
          );
        }
      }
      return { deleted, notFound };
    });
  }

  /** Project the missing forward card and at most three diverse reverse cards. */
  createCards(entryId: number, now = new Date()): void {
    this.storage.transactionSync(() => this.insertCards(entryId, now));
  }

  /** Repair historical introductions only when no practice or live work exists. */
  repairUnqueuedIntroductions(): number {
    return this.storage.transactionSync(() => this.releaseIntroductions());
  }

  /**
   * During maintenance, only touch cards with no attempts and either no queue
   * history or exclusively skipped occurrences. On a session transition we
   * also know which skipped cards replay restored to new despite an audit row.
   */
  private releaseIntroductions(sessionId?: number): number {
    const scope = sessionId === undefined
      ? `NOT EXISTS (SELECT 1 FROM review_attempts a WHERE a.card_id = c.id)
         AND NOT EXISTS (
           SELECT 1 FROM study_queue q WHERE q.card_id = c.id AND q.status = 'completed'
         )`
      : `c.id IN (SELECT card_id FROM study_queue WHERE session_id = ? AND status = 'skipped')`;
    all(this.sql.exec(
      `UPDATE vocabulary_cards AS c
       SET introduced_local_date = NULL
       WHERE c.state = 'new' AND c.repetitions = 0 AND c.introduced_local_date IS NOT NULL
         AND ${scope}
         AND NOT EXISTS (
           SELECT 1 FROM study_queue q WHERE q.card_id = c.id AND (
             q.status IN ('current', 'queued') OR (
               q.session_id = (
                 SELECT id FROM (
                   SELECT id, status FROM study_sessions WHERE mode = 'review' ORDER BY id DESC LIMIT 1
                 ) WHERE status = 'exited'
               ) AND ${EXIT_CARRYOVER}
             )
           )
         )`,
      ...(sessionId === undefined ? [] : [sessionId]),
    ));
    return this.sql.exec<{ count: number }>("SELECT changes() AS count").one().count;
  }

  runIntroductionMaintenance(): number {
    return this.storage.transactionSync(() => {
      const pending = oneOrNull(this.sql.exec<{ pending: number }>(
        `SELECT 1 AS pending WHERE NOT EXISTS (
           SELECT 1 FROM maintenance_migrations WHERE name = ?
         ) AND EXISTS (SELECT 1 FROM vocabulary_cards)`,
        INTRODUCTION_MIGRATION,
      ));
      if (pending === null) return 0;
      const repaired = this.releaseIntroductions();
      this.recordMaintenance(INTRODUCTION_MIGRATION);
      return repaired;
    });
  }

  /** Run the reverse-card migration once for a populated Durable Object. */
  runReverseCardCapMaintenance(): number {
    const applied = oneOrNull(
      this.sql.exec<{ present: number }>(
        "SELECT 1 AS present FROM maintenance_migrations WHERE name = ?",
        REVERSE_CARD_CAP_MIGRATION,
      ),
    );
    if (applied !== null) return 0;
    const hasCards = oneOrNull(
      this.sql.exec<{ id: number }>("SELECT id FROM vocabulary_cards LIMIT 1"),
    );
    if (hasCards === null) return 0;
    const deleted = this.pruneUntouchedReverseCards();
    this.recordMaintenance(REVERSE_CARD_CAP_MIGRATION);
    return deleted;
  }

  /** Normalize imported card state even when this database was migrated before. */
  normalizeImportedCards(): void {
    this.storage.transactionSync(() => {
      this.releaseIntroductions();
      this.pruneUntouchedReverseCards();
      this.recordMaintenance(INTRODUCTION_MIGRATION);
      this.recordMaintenance(REVERSE_CARD_CAP_MIGRATION);
    });
  }

  private recordMaintenance(name: string): void {
    all(
      this.sql.exec(
        `INSERT OR IGNORE INTO maintenance_migrations (name, applied_at)
         VALUES (?, ?)`,
        name,
        isoTimestamp(new Date()),
      ),
    );
  }

  /**
   * Remove only surplus reverse cards that have never entered the learning
   * lifecycle. Queue membership or review history always wins over the cap.
   */
  pruneUntouchedReverseCards(): number {
    return this.storage.transactionSync(() => {
      const entryIds = all(
        this.sql.exec<{ entry_id: number }>(
          `SELECT entry_id
           FROM vocabulary_cards
           WHERE direction = 'reverse'
           GROUP BY entry_id
           HAVING COUNT(*) > ?`,
          MAX_REVERSE_CARDS_PER_ENTRY,
        ),
      );
      let deleted = 0;
      for (const { entry_id: entryId } of entryIds) {
        const senses = all(
          this.sql.exec<SenseRow>(
            "SELECT * FROM vocabulary_senses WHERE entry_id = ? ORDER BY id",
            entryId,
          ),
        );
        const reverseCards = all(
          this.sql.exec<ReverseCardRetentionRow>(
            `SELECT c.id, c.sense_id,
                    CASE WHEN c.state = 'new'
                              AND c.repetitions = 0
                              AND c.introduced_local_date IS NULL
                              AND NOT EXISTS (
                                SELECT 1 FROM study_queue q WHERE q.card_id = c.id
                              )
                              AND NOT EXISTS (
                                SELECT 1 FROM review_attempts a WHERE a.card_id = c.id
                              )
                         THEN 1 ELSE 0 END AS untouched
             FROM vocabulary_cards c
             WHERE c.entry_id = ? AND c.direction = 'reverse'
             ORDER BY c.id`,
            entryId,
          ),
        );
        const protectedIds = new Set<number>();
        for (const card of reverseCards) {
          if (card.untouched !== 1) protectedIds.add(card.sense_id);
        }
        const retainedIds = selectReverseSenseIds(senses, protectedIds);
        for (const card of reverseCards) {
          if (card.untouched !== 1 || retainedIds.has(card.sense_id)) continue;
          all(this.sql.exec("DELETE FROM vocabulary_cards WHERE id = ?", card.id));
          deleted += 1;
        }
      }
      return deleted;
    });
  }

  private insertCards(entryId: number, now: Date): void {
    const timestamp = isoTimestamp(now);
    const insert = (senseId: number | null, direction: CardDirection): void => {
      all(
        this.sql.exec(
          `INSERT INTO vocabulary_cards (
             entry_id, sense_id, direction, state, due_at, effective_due_at,
             repetitions, lapses, scheduler_kind, scheduler_version,
             parameters_version, parameter_fingerprint, desired_retention, created_at
           ) VALUES (?, ?, ?, 'new', ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)`,
          entryId,
          senseId,
          direction,
          timestamp,
          timestamp,
          SCHEDULER_KIND,
          SCHEDULER_VERSION,
          PARAMETERS_VERSION,
          PARAMETER_FINGERPRINT,
          DESIRED_RETENTION,
          timestamp,
        ),
      );
    };
    const forward = oneOrNull(
      this.sql.exec<{ id: number }>(
        "SELECT id FROM vocabulary_cards WHERE entry_id = ? AND direction = 'forward'",
        entryId,
      ),
    );
    if (forward === null) insert(null, CardDirection.FORWARD);

    const senses = all(
      this.sql.exec<SenseRow>(
        "SELECT * FROM vocabulary_senses WHERE entry_id = ? ORDER BY id",
        entryId,
      ),
    );
    const existingReverseIds = new Set(
      all(
        this.sql.exec<{ sense_id: number }>(
          `SELECT sense_id FROM vocabulary_cards
           WHERE entry_id = ? AND direction = 'reverse'
           ORDER BY id`,
          entryId,
        ),
      ).map(({ sense_id }) => sense_id),
    );
    const selectedIds = selectReverseSenseIds(senses, existingReverseIds);
    for (const sense of senses) {
      if (selectedIds.has(sense.id) && !existingReverseIds.has(sense.id)) {
        insert(sense.id, CardDirection.REVERSE);
      }
    }
  }

  // ------------------------------------------------------- session lifecycle

  startReview(now = new Date()): StudyStartResult {
    const today = localDate(now, this.timeZone);
    try {
      return this.storage.transactionSync<StudyStartResult>(() => {
        const open = this.openSession();
        if (open !== null) {
          if (open.mode !== StudyMode.REVIEW) {
            return { status: StudyStartStatus.CONFLICT, snapshot: null, availableCount: null };
          }
          this.reconcileRollover(open, now);
          all(this.sql.exec(
            "UPDATE study_sessions SET status = 'active' WHERE id = ? AND status = 'interrupted'",
            open.id,
          ));
          return {
            status: StudyStartStatus.RESUMED,
            snapshot: this.buildSnapshot(open.id),
            availableCount: null,
          };
        }
        const carryover = this.carryoverCards(today);
        const excludedIds = new Set(carryover.cards.map((card) => card.id));
        const excludedEntryIds = new Set(carryover.cards.map((card) => card.entryId));
        const cards = this.shuffle([
          ...carryover.cards,
          ...this.selectCards(now, { excludedIds, excludedEntryIds, distinctEntries: true }),
        ]);
        if (cards.length === 0) {
          return { status: StudyStartStatus.EMPTY, snapshot: null, availableCount: 0 };
        }
        const sessionId = this.insertSession(StudyMode.REVIEW, now, today);
        this.enqueueCards(sessionId, cards, today, carryover.introductionDates);
        // Buried carryovers not admitted this time lose their last route back.
        if (carryover.sessionId !== null) this.releaseIntroductions(carryover.sessionId);
        this.promoteFirstQueued(sessionId);
        return {
          status: StudyStartStatus.STARTED,
          snapshot: this.buildSnapshot(sessionId),
          availableCount: null,
        };
      });
    } catch {
      return { status: StudyStartStatus.STORAGE_ERROR, snapshot: null, availableCount: null };
    }
  }

  startTest(direction: CardDirection, now = new Date()): StudyStartResult {
    const mode =
      direction === CardDirection.FORWARD ? StudyMode.TEST_FORWARD : StudyMode.TEST_REVERSE;
    const today = localDate(now, this.timeZone);
    try {
      return this.storage.transactionSync<StudyStartResult>(() => {
        const open = this.openSession();
        if (open !== null) {
          if (open.mode !== mode) {
            return { status: StudyStartStatus.CONFLICT, snapshot: null, availableCount: null };
          }
          if (open.status === StudySessionStatus.INTERRUPTED) {
            // Imported pre-card tests have queued questions but no current one.
            if (oneOrNull(this.sql.exec<{ id: number }>(
              "SELECT id FROM study_queue WHERE session_id = ? AND status = 'current'",
              open.id,
            )) === null) this.promoteFirstQueued(open.id);
            all(this.sql.exec("UPDATE study_sessions SET status = 'active' WHERE id = ?", open.id));
          }
          return {
            status: StudyStartStatus.RESUMED,
            snapshot: this.buildSnapshot(open.id),
            availableCount: null,
          };
        }
        const cards = this.selectCards(now, {
          maximumCount: TEST_REQUIRED_CARDS,
          onlyUnseen: true,
          direction,
          distinctEntries: true,
        });
        if (cards.length !== TEST_REQUIRED_CARDS) {
          return {
            status: StudyStartStatus.EMPTY,
            snapshot: null,
            availableCount: cards.length,
          };
        }
        const sessionId = this.insertSession(mode, now, today);
        this.enqueueCards(sessionId, cards, today, undefined, false);
        this.promoteFirstQueued(sessionId);
        return {
          status: StudyStartStatus.STARTED,
          snapshot: this.buildSnapshot(sessionId),
          availableCount: null,
        };
      });
    } catch {
      return { status: StudyStartStatus.STORAGE_ERROR, snapshot: null, availableCount: null };
    }
  }

  snapshot(now = new Date()): StudySnapshot | null {
    try {
      return this.storage.transactionSync<StudySnapshot | null>(() => {
        const session = this.openSession();
        if (session === null) return null;
        if (session.mode === StudyMode.REVIEW && session.status === StudySessionStatus.ACTIVE) {
          this.reconcileRollover(session, now);
        }
        return this.buildSnapshot(session.id);
      });
    } catch {
      return null;
    }
  }

  activeMode(): StudyMode | null {
    try {
      return this.openSession()?.mode ?? null;
    } catch {
      return null;
    }
  }

  exitStudy(now = new Date()): StudyMutationStatus {
    try {
      return this.storage.transactionSync<StudyMutationStatus>(() => {
        const session = this.openSession();
        if (session === null) return StudyMutationStatus.STALE;
        all(
          this.sql.exec(
            `UPDATE study_prompts SET status = 'cancelled'
             WHERE session_id = ? AND status IN ('prepared', 'delivered', 'answered')`,
            session.id,
          ),
        );
        all(
          this.sql.exec(
            `UPDATE study_queue SET status = 'skipped'
             WHERE session_id = ? AND status IN ('current', 'queued')`,
            session.id,
          ),
        );
        all(
          this.sql.exec(
            "UPDATE study_sessions SET status = 'exited', completed_at = ? WHERE id = ?",
            isoTimestamp(now),
            session.id,
          ),
        );
        this.releaseIntroductions(session.id);
        return StudyMutationStatus.COMPLETED;
      });
    } catch {
      return StudyMutationStatus.STORAGE_ERROR;
    }
  }

  /** Correctness over the five original questions of a directional test. */
  summary(sessionId: number): TestSummary | null {
    try {
      const session = oneOrNull(
        this.sql.exec<{ mode: StudyMode }>(
          "SELECT mode FROM study_sessions WHERE id = ?",
          sessionId,
        ),
      );
      if (session === null || session.mode === StudyMode.REVIEW) return null;
      const rows = all(
        this.sql.exec<{ evaluator_grade: EvaluationGradeValue | null }>(
          `SELECT attempt.evaluator_grade
           FROM study_queue queue
           JOIN review_attempts attempt ON attempt.id = queue.completed_attempt_id
           WHERE queue.session_id = ? AND queue.retry_of_queue_item_id IS NULL`,
          sessionId,
        ),
      );
      const totals = { correct: 0, partial: 0, incorrect: 0 };
      for (const row of rows) {
        if (row.evaluator_grade !== null) totals[row.evaluator_grade] += 1;
      }
      return totals;
    } catch {
      return null;
    }
  }

  // -------------------------------------------------------- prompt lifecycle

  /** The card and session state needed to render the current prompt. */
  currentPromptPlan(now = new Date()): StudyPromptPlan | null {
    try {
      return this.storage.transactionSync<StudyPromptPlan | null>(() => {
        const session = this.openSession();
        if (session === null || session.status !== StudySessionStatus.ACTIVE) return null;
        if (session.mode === StudyMode.REVIEW) this.reconcileRollover(session, now);
        const snapshot = this.buildSnapshot(session.id);
        const row = oneOrNull(
          this.sql.exec<QueueCardRow>(
            `SELECT ${QUEUE_CARD_COLUMNS}
             FROM study_queue q JOIN vocabulary_cards c ON c.id = q.card_id
             WHERE q.session_id = ? AND q.status = 'current'`,
            session.id,
          ),
        );
        if (row === null) return null;
        const context = this.cardContext(row);
        if (context === null) return null;
        const promptKey =
          snapshot.mode === StudyMode.REVIEW
            ? `review:${session.id}:${row.queue_id}`
            : `test:${snapshot.mode}:${session.id}:${row.queue_id}`;
        return { snapshot, context, promptKey };
      });
    } catch {
      return null;
    }
  }

  /** Persist the current prompt as `prepared`; it is never delivered here. */
  prepareCurrentPrompt(
    promptKey: string,
    promptText: string,
    now = new Date(),
  ): StudyPromptSnapshot | null {
    if (promptKey.length === 0 || trimPythonWhitespace(promptText).length === 0) return null;
    try {
      return this.storage.transactionSync<StudyPromptSnapshot | null>(() => {
        const session = this.openSession();
        if (session === null) return null;
        if (session.mode === StudyMode.REVIEW) this.reconcileRollover(session, now);
        const queue = oneOrNull(
          this.sql.exec<{ id: number }>(
            "SELECT id FROM study_queue WHERE session_id = ? AND status = 'current'",
            session.id,
          ),
        );
        if (queue === null) return null;
        const existing = oneOrNull(
          this.sql.exec<PromptRow>(
            "SELECT * FROM study_prompts WHERE queue_item_id = ?",
            queue.id,
          ),
        );
        if (existing !== null) return promptSnapshot(existing);
        all(
          this.sql.exec(
            `INSERT INTO study_prompts
              (session_id, queue_item_id, prompt_key, prompt_text, status, prepared_at)
             VALUES (?, ?, ?, ?, 'prepared', ?)`,
            session.id,
            queue.id,
            promptKey,
            promptText,
            isoTimestamp(now),
          ),
        );
        return this.promptById(this.lastInsertId());
      });
    } catch {
      return null;
    }
  }

  /**
   * Audit a send intent. Only the ready inbox event owns the outbound work;
   * an intent without a receipt can outlive a restore or a terminal failure.
   */
  recordDeliveryIntent(promptId: number, record: DeliveryRecord): boolean {
    if (record.deliveryId.length === 0 || record.contentFingerprint.length === 0) return false;
    const timestamp = isoTimestamp(record.now ?? new Date());
    try {
      return this.storage.transactionSync<boolean>(() => {
        const prompt = this.promptById(promptId);
        if (prompt === null || prompt.status !== StudyPromptStatus.PREPARED) return false;
        const existing = oneOrNull(
          this.sql.exec<{ present: number }>(
            `SELECT 1 AS present FROM prompt_delivery_attempts
             WHERE prompt_id = ? AND outbound_delivery_id = ? AND content_fingerprint = ?`,
            promptId,
            record.deliveryId,
            record.contentFingerprint,
          ),
        );
        if (existing !== null) return true;
        this.insertDeliveryAttempt(promptId, {
          status: "unknown",
          attemptedAt: timestamp,
          receiptAt: null,
          deliveryId: record.deliveryId,
          contentFingerprint: record.contentFingerprint,
          errorText: null,
        });
        return true;
      });
    } catch {
      return false;
    }
  }

  /** Promote a prepared prompt to answerable after its text provably landed. */
  recordDelivery(promptId: number, record: DeliveryRecord): StudyPromptSnapshot | null {
    if (record.deliveryId.length === 0 || record.contentFingerprint.length === 0) return null;
    const timestamp = isoTimestamp(record.now ?? new Date());
    try {
      return this.storage.transactionSync<StudyPromptSnapshot | null>(() => {
        const prompt = this.promptById(promptId);
        if (prompt === null) return null;
        if (prompt.status === StudyPromptStatus.DELIVERED) return prompt;
        if (prompt.status !== StudyPromptStatus.PREPARED) return null;
        this.insertDeliveryAttempt(promptId, {
          status: "delivered",
          attemptedAt: timestamp,
          receiptAt: timestamp,
          deliveryId: record.deliveryId,
          contentFingerprint: record.contentFingerprint,
          errorText: null,
        });
        all(
          this.sql.exec(
            `UPDATE study_prompts SET status = 'delivered', delivered_at = ?
             WHERE id = ? AND status = 'prepared'`,
            timestamp,
            promptId,
          ),
        );
        return this.promptById(promptId);
      });
    } catch {
      return null;
    }
  }

  /** Record a terminal send failure; the prompt stays prepared and retryable. */
  recordDeliveryFailure(promptId: number, failure: DeliveryFailure): StudyPromptSnapshot | null {
    const timestamp = isoTimestamp(failure.now ?? new Date());
    try {
      return this.storage.transactionSync<StudyPromptSnapshot | null>(() => {
        const prompt = this.promptById(promptId);
        if (prompt === null || prompt.status !== StudyPromptStatus.PREPARED) return null;
        this.insertDeliveryAttempt(promptId, {
          status: "failed",
          attemptedAt: timestamp,
          receiptAt: timestamp,
          deliveryId: failure.deliveryId ?? null,
          contentFingerprint: null,
          errorText: failure.error,
        });
        return prompt;
      });
    } catch {
      return null;
    }
  }

  answerablePrompt(): StudyPromptSnapshot | null {
    return this.queryPrompt(StudyPromptStatus.DELIVERED);
  }

  awaitingRating(): StudyPromptSnapshot | null {
    return this.queryPrompt(StudyPromptStatus.ANSWERED);
  }

  /** Suspend review work intact and pause automatic prompts until inactivity expires. */
  pauseReviews(now = new Date()): Date {
    return this.storage.transactionSync(() => {
      const expiresAt = new Date(now.getTime() + REVIEW_PAUSE_TIMEOUT_MS);
      all(this.sql.exec(
        "UPDATE study_sessions SET status = 'interrupted' WHERE mode = 'review' AND status = 'active'",
      ));
      all(
        this.sql.exec(
          `INSERT INTO companion_state (id, review_pause_expires_at)
           VALUES (1, ?)
           ON CONFLICT(id) DO UPDATE SET review_pause_expires_at = excluded.review_pause_expires_at`,
          isoTimestamp(expiresAt),
        ),
      );
      return expiresAt;
    });
  }

  /** Clear an active pause; expired pauses are already logically inactive. */
  unpauseReviews(now = new Date()): boolean {
    const wasPaused = this.reviewsPaused(now);
    all(this.sql.exec("DELETE FROM companion_state WHERE id = 1"));
    return wasPaused;
  }

  /** Read and lazily clear the persisted inactivity deadline. */
  reviewsPaused(now = new Date()): boolean {
    const state = oneOrNull(
      this.sql.exec<{ review_pause_expires_at: string | null }>(
        "SELECT review_pause_expires_at FROM companion_state WHERE id = 1",
      ),
    );
    if (
      state !== null &&
      state.review_pause_expires_at !== null &&
      Date.parse(state.review_pause_expires_at) > now.getTime()
    ) {
      return true;
    }
    if (state !== null) all(this.sql.exec("DELETE FROM companion_state WHERE id = 1"));
    return false;
  }

  /** Extend only a pause that is still active at this request instant. */
  extendReviewPause(now = new Date()): Date | null {
    return this.reviewsPaused(now) ? this.pauseReviews(now) : null;
  }

  /** Work is due but no prompt is answerable, so ordinary text is not an answer. */
  dueButNotAnswerable(now = new Date()): boolean {
    if (this.answerablePrompt() !== null) return false;
    try {
      return (
        oneOrNull(
          this.sql.exec<{ present: number }>(
            `SELECT 1 AS present FROM vocabulary_cards
             WHERE state != 'new' AND effective_due_at <= ?
               AND (buried_until_local_date IS NULL OR buried_until_local_date < ?)
             LIMIT 1`,
            isoTimestamp(now),
            localDate(now, this.timeZone),
          ),
        ) !== null
      );
    } catch {
      return false;
    }
  }

  /**
   * True when the learner exited and nothing has restarted study since.
   *
   * An explicit exit is a decision. R4 promises a message resubmitted after
   * an exit is captured, so the branch that surfaces due work from ordinary
   * text must respect it; otherwise "exit, then resubmit" cannot be followed
   * and no word can be saved while anything is due. Any later session — from
   * the ticker or /review — replaces this row and re-arms the branch.
   */
  studyWasExited(): boolean {
    try {
      const row = oneOrNull(
        this.sql.exec<{ status: string }>(
          "SELECT status FROM study_sessions ORDER BY id DESC LIMIT 1",
        ),
      );
      return row !== null && row.status === StudySessionStatus.EXITED;
    } catch {
      return false;
    }
  }

  /** Only a ready inbox event can still deliver the active prepared prompt. */
  inFlightDelivery(): boolean {
    try {
      return (
        oneOrNull(
          this.sql.exec<{ present: number }>(
            `SELECT 1 AS present FROM study_prompts p
             JOIN study_sessions s ON s.id = p.session_id
             JOIN study_queue q ON q.id = p.queue_item_id
             JOIN inbox_events e ON e.prepared_target_id = p.id
             WHERE s.status = 'active' AND q.status = 'current'
               AND p.status = 'prepared' AND e.status = 'ready'
             LIMIT 1`,
          ),
        ) !== null
      );
    } catch {
      return false;
    }
  }

  /** Unburied seen cards whose effective due day is already in the past. */
  overdueBacklog(now = new Date()): boolean {
    const today = localDate(now, this.timeZone);
    try {
      return (
        oneOrNull(
          // A whole-second prefix excludes midnight itself at any stored
          // fractional precision while retaining the effective-due index.
          this.sql.exec<{ present: number }>(
            `SELECT 1 AS present FROM vocabulary_cards
             WHERE state != 'new' AND effective_due_at < ?
               AND (buried_until_local_date IS NULL OR buried_until_local_date < ?)
             LIMIT 1`,
            localMidnightUtc(today, this.timeZone).toISOString().slice(0, 19),
            today,
          ),
        ) !== null
      );
    } catch {
      return false;
    }
  }

  localHour(now = new Date()): number {
    return zonedFields(now, this.timeZone).hour;
  }

  // ------------------------------------------------------------ answer flow

  currentAnswerContext(): StudyAnswerContext | null {
    try {
      const prompt = oneOrNull(
        // Start from the single open session so only its prompts are read.
        this.sql.exec<PromptRow>(
          `SELECT p.* FROM study_prompts p
           JOIN study_sessions s ON s.id = p.session_id
           WHERE s.id = (SELECT id FROM study_sessions WHERE status IN ('active', 'interrupted'))
             AND s.status = 'active'
             AND p.status IN ('delivered', 'answered')
           ORDER BY p.id DESC LIMIT 1`,
        ),
      );
      if (prompt === null) return null;
      const queue = oneOrNull(
        this.sql.exec<QueueCardRow>(
          `SELECT ${QUEUE_CARD_COLUMNS}
           FROM study_queue q JOIN vocabulary_cards c ON c.id = q.card_id
           WHERE q.id = ?`,
          prompt.queue_item_id,
        ),
      );
      if (queue === null) return null;
      const context = this.cardContext(queue);
      if (context === null) return null;
      const draftRow = oneOrNull(
        this.sql.exec<DraftRow>("SELECT * FROM answer_drafts WHERE prompt_id = ?", prompt.id),
      );
      const draft: StudyDraftSnapshot | null =
        draftRow === null
          ? null
          : {
              id: draftRow.id,
              submittedAnswer: draftRow.submitted_answer,
              evaluation: {
                grade: draftRow.evaluator_grade,
                feedback: draftRow.evaluation_feedback,
              },
              answeredAt: new Date(draftRow.answered_at),
            };
      return { ...context, prompt: promptSnapshot(prompt), draft };
    } catch {
      return null;
    }
  }

  /** Persist the learner's answer and its grade as an immutable draft. */
  recordAnswer(
    promptId: number,
    answerText: string,
    evaluation: Evaluation | null,
    now = new Date(),
  ): StudyPromptSnapshot | null {
    if (trimPythonWhitespace(answerText).length === 0 || !isEvaluation(evaluation)) return null;
    const timestamp = isoTimestamp(now);
    try {
      return this.storage.transactionSync<StudyPromptSnapshot | null>(() => {
        const prompt = this.promptById(promptId);
        if (prompt === null) return null;
        if (prompt.status === StudyPromptStatus.ANSWERED) return prompt;
        if (prompt.status !== StudyPromptStatus.DELIVERED) return null;
        all(
          this.sql.exec(
            `INSERT INTO answer_drafts
              (prompt_id, submitted_answer, evaluator_grade, evaluation_feedback, answered_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            promptId,
            answerText,
            evaluation.grade,
            evaluation.feedback,
            timestamp,
            timestamp,
          ),
        );
        all(
          this.sql.exec(
            `UPDATE study_prompts SET status = 'answered', answered_at = ?
             WHERE id = ? AND status = 'delivered'`,
            timestamp,
            promptId,
          ),
        );
        return this.promptById(promptId);
      });
    } catch {
      return null;
    }
  }

  /**
   * Apply one FSRS transition: write the attempt, advance the card, bury the
   * entry's other cards for the local day, and move the queue forward.
   */
  finalize(promptId: number, rating: ReviewRating, now = new Date()): FinalizeResult {
    try {
      return this.storage.transactionSync<FinalizeResult>(() => {
        const row = oneOrNull(
          this.sql.exec<FinalizeRow>(
            `SELECT p.id AS prompt_id, p.status AS prompt_status, p.session_id AS session_id,
                    q.id AS queue_id, q.card_id AS card_id,
                    s.mode AS session_mode,
                    q.retry_of_queue_item_id AS retry_of_queue_item_id,
                    original.completed_attempt_id AS retry_of_attempt_id,
                    d.id AS draft_id, d.submitted_answer AS submitted_answer,
                    d.evaluator_grade AS evaluator_grade,
                    d.evaluation_feedback AS evaluation_feedback,
                    c.id, c.entry_id, c.sense_id, c.direction, c.state, c.stability,
                    c.difficulty, c.due_at, c.effective_due_at, c.last_review_at,
                    c.repetitions, c.lapses, c.scheduler_kind, c.scheduler_version,
                    c.parameters_version, c.parameter_fingerprint, c.desired_retention,
                    c.introduced_local_date, c.buried_until_local_date, c.created_at
             FROM study_prompts p
             JOIN study_sessions s ON s.id = p.session_id
             JOIN study_queue q ON q.id = p.queue_item_id
             LEFT JOIN study_queue original ON original.id = q.retry_of_queue_item_id
             JOIN vocabulary_cards c ON c.id = q.card_id
             LEFT JOIN answer_drafts d ON d.prompt_id = p.id
             WHERE p.id = ?`,
            promptId,
          ),
        );
        if (row === null || row.prompt_status === StudyPromptStatus.COMPLETED) {
          return { status: FinalizeStatus.STALE, transition: null, snapshot: null };
        }
        if (row.prompt_status !== StudyPromptStatus.ANSWERED || row.draft_id === null) {
          return { status: FinalizeStatus.NO_ANSWER, transition: null, snapshot: null };
        }

        if (row.session_mode === StudyMode.REVIEW) {
          const session = oneOrNull(
            this.sql.exec<StudySessionRow>(
              `SELECT * FROM study_sessions
               WHERE id = ? AND status IN ('active', 'interrupted')`,
              row.session_id,
            ),
          );
          // A delivered question can remain open across a local-day boundary.
          // Refresh the queue before settling it so this response's progress
          // and next-prompt due count include work that became due meanwhile.
          if (session !== null) this.reconcileRollover(session, now);
        }


        const before = scheduleFromRow(row);
        const isSameSessionRetry = row.retry_of_attempt_id !== null;
        const retryAgain = rating === "again" && isSameSessionRetry;
        const result = transition(before, rating, now, {
          sameSessionRetry: retryAgain,
          dueFloorUtc: retryAgain ? this.nextLocalMidnight(now) : null,
        });
        const attemptId = this.insertAttempt(row, result, rating, isSameSessionRetry);
        const updated = this.sql.exec(
          `UPDATE vocabulary_cards
           SET state = ?, stability = ?, difficulty = ?, due_at = ?, effective_due_at = ?,
               last_review_at = ?, repetitions = ?, lapses = ?, scheduler_kind = ?,
               scheduler_version = ?, parameters_version = ?, parameter_fingerprint = ?,
               desired_retention = ?
           WHERE id = ? AND repetitions = ?`,
          result.after.state,
          result.after.stability,
          result.after.difficulty,
          isoTimestamp(result.rawDue),
          isoTimestamp(result.effectiveDue),
          isoTimestamp(now),
          result.after.repetitions,
          result.after.lapses,
          result.after.schedulerKind,
          result.after.schedulerVersion,
          result.after.parametersVersion,
          result.after.parameterFingerprint,
          result.after.desiredRetention,
          row.card_id,
          before.repetitions,
        );
        all(updated);
        // `rowsWritten` also counts index rows, so the guard reads the card
        // back instead: the repetition counter must have advanced exactly once.
        const persisted = oneOrNull(
          this.sql.exec<{ repetitions: number }>(
            "SELECT repetitions FROM vocabulary_cards WHERE id = ?",
            row.card_id,
          ),
        );
        if (persisted === null || persisted.repetitions !== result.after.repetitions) {
          throw new StaleWrite();
        }

        this.refreshEntryReview(row.entry_id);
        const today = localDate(now, this.timeZone);
        // One answer settles the whole entry for today: its siblings are buried
        // without touching their due times.
        all(
          this.sql.exec(
            `UPDATE vocabulary_cards
             SET buried_until_local_date = ?,
                 introduced_local_date = CASE WHEN state = 'new' AND EXISTS (
                   SELECT 1 FROM study_queue q WHERE q.card_id = vocabulary_cards.id
                     AND q.session_id = ? AND q.status = 'queued'
                 ) THEN NULL ELSE introduced_local_date END
             WHERE entry_id = ? AND id != ?`,
            today,
            row.session_id,
            row.entry_id,
            row.card_id,
          ),
        );
        all(
          this.sql.exec(
            `UPDATE study_queue SET status = 'skipped'
             WHERE session_id = ? AND status = 'queued' AND card_id IN (
               SELECT id FROM vocabulary_cards WHERE entry_id = ? AND id != ?
             )`,
            row.session_id,
            row.entry_id,
            row.card_id,
          ),
        );
        all(
          this.sql.exec(
            "UPDATE study_prompts SET status = 'completed' WHERE id = ? AND status = 'answered'",
            promptId,
          ),
        );
        all(
          this.sql.exec(
            `UPDATE study_queue SET status = 'completed', completed_attempt_id = ?
             WHERE id = ? AND status = 'current'`,
            attemptId,
            row.queue_id,
          ),
        );
        if (result.retrySameSession) {
          const nextPosition =
            oneOrNull(
              this.sql.exec<{ position: number }>(
                "SELECT COALESCE(MAX(position), 0) + 1 AS position FROM study_queue WHERE session_id = ?",
                row.session_id,
              ),
            )?.position ?? 1;
          all(
            this.sql.exec(
              `INSERT INTO study_queue
                (session_id, card_id, position, status, retry_of_queue_item_id)
               VALUES (?, ?, ?, 'queued', ?)`,
              row.session_id,
              row.card_id,
              nextPosition,
              row.queue_id,
            ),
          );
        }
        if (this.promoteFirstQueued(row.session_id) === null) {
          all(
            this.sql.exec(
              `UPDATE study_sessions SET status = 'completed', completed_at = ?
               WHERE id = ? AND status IN ('active', 'interrupted')`,
              isoTimestamp(now),
              row.session_id,
            ),
          );
        }
        return {
          status: FinalizeStatus.COMPLETED,
          transition: result,
          snapshot: this.buildSnapshot(row.session_id),
        };
      });
    } catch (error) {
      return {
        status: error instanceof StaleWrite ? FinalizeStatus.STALE : FinalizeStatus.STORAGE_ERROR,
        transition: null,
        snapshot: null,
      };
    }
  }

  /**
   * Forgive the latest session's wrong answers that were reverse-card typos
   * (counted as Good) or effort ratings sent to the next prompt (no longer
   * counted). Each affected card is rebuilt from its attempt history, so a
   * repeated replay changes nothing. A corrected card's unanswered retry is
   * withdrawn, including a retry prompt that is current. A finished test also
   * reports its results with the corrections applied.
   */
  replayWrongAnswers(now = new Date()): ReplayResult | null {
    try {
      return this.storage.transactionSync<ReplayResult>(() => {
        const latest = oneOrNull(
          this.sql.exec<{ session_id: number; mode: StudyMode }>(
            `SELECT a.session_id, s.mode FROM review_attempts a
             JOIN study_sessions s ON s.id = a.session_id
             ORDER BY a.id DESC LIMIT 1`,
          ),
        );
        if (latest === null) {
          return { checked: 0, corrections: [], currentPromptCancelled: false, testResults: null };
        }
        const wrong = all(
          this.sql.exec<{
            id: number;
            card_id: number;
            queue_item_id: number | null;
            submitted_answer: string | null;
            direction: CardDirection;
            display_text: string;
          }>(
            `SELECT a.id, a.card_id, a.queue_item_id, a.submitted_answer, c.direction, e.display_text
             FROM review_attempts a
             JOIN vocabulary_cards c ON c.id = a.card_id
             JOIN vocabulary_entries e ON e.id = c.entry_id
             WHERE a.session_id = ? AND a.evaluator_grade = 'incorrect'
             ORDER BY a.id`,
            latest.session_id,
          ),
        );
        const savedAnswers = new Set(
          all(this.sql.exec<{ display_text: string }>("SELECT display_text FROM vocabulary_entries"))
            .map(({ display_text }) => normalizeReverseAnswer(display_text)),
        );
        const kinds = new Map<number, ReplayCorrectionKind>();
        const found = wrong.flatMap((row) => {
          if (row.submitted_answer === null) return [];
          const kind = classifyWrongAnswer({
            direction: row.direction,
            answer: row.submitted_answer,
            displayText: row.display_text,
            savedAnswers,
          });
          if (kind === null) return [];
          kinds.set(row.id, kind);
          return [{ ...row, kind, answer: row.submitted_answer }];
        });

        const changedCards = new Set<number>();
        const firstAttemptByCard = new Map<number, number>();
        for (const row of found) {
          if (!firstAttemptByCard.has(row.card_id)) firstAttemptByCard.set(row.card_id, row.id);
        }
        for (const [cardId, firstAttemptId] of firstAttemptByCard) {
          if (this.rebuildReplayedCard(cardId, firstAttemptId, kinds)) changedCards.add(cardId);
        }
        const withdrawnAttempts = new Set<number>();
        let currentPromptCancelled = false;
        for (const row of found) {
          if (row.kind !== ReplayCorrectionKind.MISSPELLING || row.queue_item_id === null) continue;
          const withdrawn = this.withdrawRetry(row.queue_item_id, now);
          if (withdrawn === null) continue;
          withdrawnAttempts.add(row.id);
          currentPromptCancelled ||= withdrawn === "current";
        }
        const finishedTest =
          latest.mode !== StudyMode.REVIEW &&
          found.length > 0 &&
          oneOrNull(
            this.sql.exec<{ status: StudySessionStatus }>(
              "SELECT status FROM study_sessions WHERE id = ?",
              latest.session_id,
            ),
          )?.status === StudySessionStatus.COMPLETED;
        return {
          checked: wrong.length,
          corrections: found.map((row) => ({
            kind: row.kind,
            answer: row.answer,
            displayText: row.display_text,
            applied: changedCards.has(row.card_id) || withdrawnAttempts.has(row.id),
          })),
          currentPromptCancelled,
          testResults: finishedTest
            ? {
                direction:
                  latest.mode === StudyMode.TEST_FORWARD ? CardDirection.FORWARD : CardDirection.REVERSE,
                totals: this.correctedTestTotals(latest.session_id, kinds),
              }
            : null,
        };
      });
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- internals

  /**
   * Test results over the original questions with replay corrections: a
   * forgiven typo is correct, and a misdirected rating defers to the grade of
   * the retry that re-asked the question.
   */
  private correctedTestTotals(
    sessionId: number,
    kinds: ReadonlyMap<number, ReplayCorrectionKind>,
  ): TestSummary {
    const items = all(
      this.sql.exec<{
        id: number;
        retry_of_queue_item_id: number | null;
        attempt_id: number | null;
        evaluator_grade: EvaluationGradeValue | null;
      }>(
        `SELECT q.id, q.retry_of_queue_item_id, a.id AS attempt_id, a.evaluator_grade
         FROM study_queue q LEFT JOIN review_attempts a ON a.id = q.completed_attempt_id
         WHERE q.session_id = ? ORDER BY q.position`,
        sessionId,
      ),
    );
    const retryOf = new Map(
      items.flatMap((item) =>
        item.retry_of_queue_item_id === null ? [] : [[item.retry_of_queue_item_id, item] as const],
      ),
    );
    const totals = { correct: 0, partial: 0, incorrect: 0 };
    for (const original of items) {
      if (original.retry_of_queue_item_id !== null) continue;
      let item: (typeof items)[number] | undefined = original;
      while (
        item !== undefined &&
        item.attempt_id !== null &&
        kinds.get(item.attempt_id) === ReplayCorrectionKind.MISDIRECTED_RATING
      ) {
        item = retryOf.get(item.id);
      }
      if (item === undefined || item.attempt_id === null || item.evaluator_grade === null) continue;
      totals[
        kinds.get(item.attempt_id) === ReplayCorrectionKind.MISSPELLING
          ? EvaluationGrade.CORRECT
          : item.evaluator_grade
      ] += 1;
    }
    return totals;
  }

  /**
   * Recompute a card from the state before its first corrected attempt,
   * replaying every later attempt with corrections applied. False when the
   * card already holds the replayed state.
   */
  private rebuildReplayedCard(
    cardId: number,
    firstAttemptId: number,
    kinds: ReadonlyMap<number, ReplayCorrectionKind>,
  ): boolean {
    const card = oneOrNull(
      this.sql.exec<CardRow>("SELECT * FROM vocabulary_cards WHERE id = ?", cardId),
    );
    const chain = all(
      this.sql.exec<ReplayAttemptRow>(
        "SELECT * FROM review_attempts WHERE card_id = ? AND id >= ? ORDER BY id",
        cardId,
        firstAttemptId,
      ),
    );
    const first = chain[0];
    if (card === null || first === undefined) return false;
    let schedule: CardSchedule = createCardSchedule({
      state: first.before_state,
      stability: first.before_stability,
      difficulty: first.before_difficulty,
      due: new Date(first.before_due_at),
      lastReview: optionalTimestamp(first.before_last_review_at),
      repetitions: first.before_repetitions,
      lapses: first.before_lapses,
      schedulerKind: card.scheduler_kind,
      schedulerVersion: card.scheduler_version,
      parametersVersion: card.parameters_version,
      parameterFingerprint: card.parameter_fingerprint,
      desiredRetention: card.desired_retention,
    });
    let dueAt = first.before_due_at;
    let effectiveDueAt = first.before_effective_due_at;
    let lastReviewAt = first.before_last_review_at;
    for (const attempt of chain) {
      const kind = kinds.get(attempt.id);
      if (kind === ReplayCorrectionKind.MISDIRECTED_RATING) continue;
      const rating: ReviewRating = kind === ReplayCorrectionKind.MISSPELLING ? "good" : attempt.rating;
      const reviewedAt = new Date(attempt.reviewed_at);
      // Mirror finalize: only an Again on a retry occurrence is floored to tomorrow.
      const retryAgain = rating === "again" && attempt.is_same_session_retry === 1;
      const result = transition(schedule, rating, reviewedAt, {
        sameSessionRetry: retryAgain,
        dueFloorUtc: retryAgain ? this.nextLocalMidnight(reviewedAt) : null,
      });
      schedule = result.after;
      dueAt = isoTimestamp(result.rawDue);
      effectiveDueAt = isoTimestamp(result.effectiveDue);
      lastReviewAt = isoTimestamp(reviewedAt);
    }
    // A card restored to new with no open queue occurrence must be
    // introducible again; selection never picks an introduced new card.
    const orphaned =
      schedule.state === CardScheduleState.NEW &&
      oneOrNull(
        this.sql.exec<{ present: number }>(
          `SELECT 1 AS present FROM study_queue q
           JOIN study_sessions s ON s.id = q.session_id
           WHERE q.card_id = ? AND q.status IN ('queued', 'current')
             AND s.status IN ('active', 'interrupted')`,
          cardId,
        ),
      ) === null;
    const introducedLocalDate = orphaned ? null : card.introduced_local_date;
    if (
      card.state === schedule.state &&
      card.stability === schedule.stability &&
      card.difficulty === schedule.difficulty &&
      card.due_at === dueAt &&
      card.effective_due_at === effectiveDueAt &&
      card.last_review_at === lastReviewAt &&
      card.repetitions === schedule.repetitions &&
      card.lapses === schedule.lapses &&
      card.introduced_local_date === introducedLocalDate
    ) {
      return false;
    }
    all(
      this.sql.exec(
        `UPDATE vocabulary_cards
         SET state = ?, stability = ?, difficulty = ?, due_at = ?, effective_due_at = ?,
             last_review_at = ?, repetitions = ?, lapses = ?, introduced_local_date = ?
         WHERE id = ?`,
        schedule.state,
        schedule.stability,
        schedule.difficulty,
        dueAt,
        effectiveDueAt,
        lastReviewAt,
        schedule.repetitions,
        schedule.lapses,
        introducedLocalDate,
        cardId,
      ),
    );
    this.refreshEntryReview(card.entry_id);
    return true;
  }

  /** Replay can roll back the latest practice or leave only a reviewed sibling. */
  private refreshEntryReview(entryId: number): void {
    all(this.sql.exec(
      `UPDATE vocabulary_entries
       SET (last_reviewed, review_status) = (
         SELECT last_review_at, CASE WHEN last_review_at IS NULL THEN 'new' ELSE 'reviewed' END
         FROM vocabulary_cards WHERE entry_id = ?
         ORDER BY julianday(last_review_at) DESC LIMIT 1
       )
       WHERE id = ?`,
      entryId,
      entryId,
    ));
  }

  /**
   * Skip the unanswered retry of a corrected queue item in an open session.
   * A current retry also loses its prompt and the queue advances.
   */
  private withdrawRetry(originalQueueItemId: number, now: Date): "queued" | "current" | null {
    const retry = oneOrNull(
      this.sql.exec<{ id: number; session_id: number; status: "queued" | "current" }>(
        `SELECT q.id, q.session_id, q.status FROM study_queue q
         JOIN study_sessions s ON s.id = q.session_id
         WHERE q.retry_of_queue_item_id = ? AND q.status IN ('queued', 'current')
           AND s.status IN ('active', 'interrupted')`,
        originalQueueItemId,
      ),
    );
    if (retry === null) return null;
    if (retry.status === "current") {
      // An answered retry is settled by its rating like any other answer.
      const answered = oneOrNull(
        this.sql.exec<{ present: number }>(
          "SELECT 1 AS present FROM study_prompts WHERE queue_item_id = ? AND status = 'answered'",
          retry.id,
        ),
      );
      if (answered !== null) return null;
      all(
        this.sql.exec(
          `UPDATE study_prompts SET status = 'cancelled'
           WHERE queue_item_id = ? AND status IN ('prepared', 'delivered')`,
          retry.id,
        ),
      );
    }
    all(this.sql.exec("UPDATE study_queue SET status = 'skipped' WHERE id = ?", retry.id));
    if (retry.status === "current" && this.promoteFirstQueued(retry.session_id) === null) {
      all(
        this.sql.exec(
          `UPDATE study_sessions SET status = 'completed', completed_at = ?
           WHERE id = ? AND status IN ('active', 'interrupted')`,
          isoTimestamp(now),
          retry.session_id,
        ),
      );
    }
    return retry.status;
  }

  private lastInsertId(): number {
    const row = oneOrNull(this.sql.exec<{ id: number }>("SELECT last_insert_rowid() AS id"));
    if (row === null) throw new Error("missing inserted row id");
    return row.id;
  }

  private loadEntryById(id: number): VocabularyEntry | null {
    const row = oneOrNull(
      this.sql.exec<EntryRow>("SELECT * FROM vocabulary_entries WHERE id = ?", id),
    );
    return row === null ? null : this.entryFromRow(row);
  }

  private loadEntryByNormalized(normalizedText: string): VocabularyEntry | null {
    const row = oneOrNull(
      this.sql.exec<EntryRow>(
        "SELECT * FROM vocabulary_entries WHERE normalized_text = ?",
        normalizedText,
      ),
    );
    return row === null ? null : this.entryFromRow(row);
  }

  private entryFromRow(row: EntryRow): VocabularyEntry {
    const senses = all(
      this.sql.exec<SenseRow>(
        "SELECT * FROM vocabulary_senses WHERE entry_id = ? ORDER BY id",
        row.id,
      ),
    ).map(senseFromRow);
    return {
      id: row.id,
      displayText: row.display_text,
      normalizedText: row.normalized_text,
      dateAdded: row.date_added,
      lastReviewed: row.last_reviewed,
      reviewStatus: row.review_status,
      senses,
    };
  }

  private cardContext(row: QueueCardRow): {
    queueItem: StudyQueueItemSnapshot;
    entry: VocabularyEntry;
    sense: VocabularySense | null;
  } | null {
    const entry = this.loadEntryById(row.entry_id);
    if (entry === null) return null;
    let sense: VocabularySense | null = null;
    if (row.sense_id !== null) {
      sense = entry.senses.find((candidate) => candidate.id === row.sense_id) ?? null;
      if (sense === null) return null;
    }
    return { queueItem: queueItemSnapshot(row), entry, sense };
  }

  private openSession(): StudySessionRow | null {
    return oneOrNull(
      this.sql.exec<StudySessionRow>(
        `SELECT * FROM study_sessions
         WHERE status IN ('active', 'interrupted') ORDER BY id LIMIT 1`,
      ),
    );
  }

  private promptById(id: number): StudyPromptSnapshot | null {
    const row = oneOrNull(
      this.sql.exec<PromptRow>("SELECT * FROM study_prompts WHERE id = ?", id),
    );
    return row === null ? null : promptSnapshot(row);
  }

  private queryPrompt(status: StudyPromptStatus): StudyPromptSnapshot | null {
    try {
      const row = oneOrNull(
        // Start from the single open session so only its prompts are read.
        this.sql.exec<PromptRow>(
          `SELECT p.* FROM study_prompts p
           JOIN study_sessions s ON s.id = p.session_id
           WHERE s.id = (SELECT id FROM study_sessions WHERE status IN ('active', 'interrupted'))
             AND s.status = 'active' AND p.status = ?
           ORDER BY p.id DESC LIMIT 1`,
          status,
        ),
      );
      return row === null ? null : promptSnapshot(row);
    } catch {
      return null;
    }
  }

  private insertSession(mode: StudyMode, now: Date, today: string): number {
    all(
      this.sql.exec(
        `INSERT INTO study_sessions (mode, status, started_at, local_date)
         VALUES (?, 'active', ?, ?)`,
        mode,
        isoTimestamp(now),
        today,
      ),
    );
    return this.lastInsertId();
  }

  private insertDeliveryAttempt(
    promptId: number,
    attempt: {
      readonly status: "unknown" | "failed" | "delivered";
      readonly attemptedAt: string;
      readonly receiptAt: string | null;
      readonly deliveryId: string | null;
      readonly contentFingerprint: string | null;
      readonly errorText: string | null;
    },
  ): void {
    const number =
      oneOrNull(
        this.sql.exec<{ next: number }>(
          `SELECT COALESCE(MAX(attempt_number), 0) + 1 AS next
           FROM prompt_delivery_attempts WHERE prompt_id = ?`,
          promptId,
        ),
      )?.next ?? 1;
    all(
      this.sql.exec(
        `INSERT INTO prompt_delivery_attempts
          (prompt_id, attempt_number, status, attempted_at, receipt_at,
           outbound_delivery_id, content_fingerprint, error_text)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        promptId,
        number,
        attempt.status,
        attempt.attemptedAt,
        attempt.receiptAt,
        attempt.deliveryId,
        attempt.contentFingerprint,
        attempt.errorText,
      ),
    );
  }

  /** Make the lowest queued item current; null when the queue is exhausted. */
  private promoteFirstQueued(sessionId: number): number | null {
    const next = oneOrNull(
      this.sql.exec<{ id: number }>(
        `SELECT id FROM study_queue WHERE session_id = ? AND status = 'queued'
         ORDER BY position LIMIT 1`,
        sessionId,
      ),
    );
    if (next === null) return null;
    all(this.sql.exec("UPDATE study_queue SET status = 'current' WHERE id = ?", next.id));
    return next.id;
  }

  private nextLocalMidnight(now: Date): Date {
    return localMidnightUtc(addLocalDays(localDate(now, this.timeZone), 1), this.timeZone);
  }

  /**
   * Per-entry reverse introduction count and next allowed local date.
   * `pendingOnly` limits the read to entries that still have a never-introduced
   * reverse card, the only entries card selection consults.
   */
  private reverseIntroductionProgress(
    pendingOnly = false,
  ): ReadonlyMap<number, ReverseIntroductionProgress> {
    const progress = new Map<number, ReverseIntroductionProgress>();
    const pendingFilter = pendingOnly
      ? `AND c.entry_id IN (
           SELECT entry_id FROM vocabulary_cards
           WHERE state = 'new' AND introduced_local_date IS NULL AND direction = 'reverse'
         )`
      : "";
    const introduced = this.sql.exec<{
      entry_id: number;
      introduced_local_date: string | null;
      first_review_at: string;
    }>(
      `SELECT c.entry_id, c.introduced_local_date,
              COALESCE(MIN(a.reviewed_at), c.last_review_at, c.created_at) AS first_review_at
       FROM vocabulary_cards c
       LEFT JOIN review_attempts a ON a.card_id = c.id
       WHERE c.direction = 'reverse' ${pendingFilter}
       GROUP BY c.id
       HAVING c.state != 'new' OR c.introduced_local_date IS NOT NULL`,
    );
    for (const row of introduced) {
      // Count each committed sense once, not each retry. Actual first practice
      // can be later than admission; later reviews never restart the gap.
      const firstReviewDate = localDate(new Date(row.first_review_at), this.timeZone);
      const introducedDate =
        row.introduced_local_date !== null && row.introduced_local_date > firstReviewDate
          ? row.introduced_local_date
          : firstReviewDate;
      const nextLocalDate = addLocalDays(introducedDate, REVERSE_INTRODUCTION_GAP_DAYS);
      const entry = progress.get(row.entry_id);
      if (entry === undefined) {
        progress.set(row.entry_id, { count: 1, nextLocalDate });
      } else {
        entry.count += 1;
        if (nextLocalDate > entry.nextLocalDate) entry.nextLocalDate = nextLocalDate;
      }
    }
    return progress;
  }

  /**
   * Due cards first, ordered by effective due then predicted recall then age;
   * then a preferred 7/3 split between untouched forward cards and unseen
   * siblings of attempted entries.
   * Either introduction lane borrows capacity the other cannot use. Explicit
   * unseen-only selection bypasses daily accounting. New reverse definitions
   * are breadth-first across entries and spaced by local introduction date.
   */
  private selectCards(now: Date, options: SelectOptions = {}): StudyCardSnapshot[] {
    const today = localDate(now, this.timeZone);
    const directionFilter = options.direction === undefined ? "" : "AND direction = ?";
    const directionArgs = options.direction === undefined ? [] : [options.direction];
    const introducedToday =
      options.onlyUnseen === true
        ? null
        : oneOrNull(
            this.sql.exec<{ total: number; untouched: number; siblings: number }>(
              `SELECT
                 COUNT(DISTINCT c.entry_id) AS total,
                 COUNT(DISTINCT CASE WHEN NOT EXISTS (
                   SELECT 1
                   FROM review_attempts prior
                   JOIN vocabulary_cards prior_card ON prior_card.id = prior.card_id
                   WHERE prior_card.entry_id = c.entry_id
                     AND prior.reviewed_at < s.started_at
                 ) THEN c.entry_id END) AS untouched,
                 COUNT(DISTINCT CASE WHEN EXISTS (
                   SELECT 1
                   FROM review_attempts prior
                   JOIN vocabulary_cards prior_card ON prior_card.id = prior.card_id
                   WHERE prior_card.entry_id = c.entry_id
                     AND prior.reviewed_at < s.started_at
                 ) THEN c.entry_id END) AS siblings
               FROM study_queue q
               JOIN study_sessions s ON s.id = q.session_id
               JOIN vocabulary_cards c ON c.id = q.card_id
               WHERE s.mode = 'review' AND q.introduced_local_date = ?`,
              today,
            ),
          );
    const introductionsLeft =
      options.onlyUnseen === true ||
      DAILY_INTRODUCTION_LIMIT - (introducedToday?.total ?? 0) > 0;
    // Seen cards are read through the due index; the second bound is a
    // superset of "due by now" for any timestamp precision, refined below.
    const dueBound = isoTimestamp(new Date(Math.floor(now.getTime() / 1_000) * 1_000 + 1_000));
    const seenRows =
      options.onlyUnseen === true
        ? []
        : all(
            this.sql.exec<CardRow>(
              `SELECT * FROM vocabulary_cards
               WHERE state != 'new' AND effective_due_at < ?
                 AND (buried_until_local_date IS NULL OR buried_until_local_date < ?)
                 ${directionFilter}`,
              dueBound,
              today,
              ...directionArgs,
            ),
          );
    // Only never-introduced new cards can be introduced, and only while the
    // daily quota has room; whether a sibling was attempted is probed per entry.
    const newRows = !introductionsLeft
      ? []
      : all(
          this.sql.exec<CardRow & { entry_attempted: number }>(
            `SELECT n.*, EXISTS (
               SELECT 1 FROM vocabulary_cards sibling
               JOIN review_attempts attempt ON attempt.card_id = sibling.id
               WHERE sibling.entry_id = n.entry_id
             ) AS entry_attempted
             FROM vocabulary_cards n
             WHERE n.state = 'new' AND n.introduced_local_date IS NULL
               AND (n.buried_until_local_date IS NULL OR n.buried_until_local_date < ?)
               ${directionFilter}`,
            today,
            ...directionArgs,
          ),
        );
    const reverseIntroductions =
      options.direction === CardDirection.FORWARD ||
      !newRows.some((row) => row.direction === CardDirection.REVERSE)
        ? null
        : options.reverseIntroductions ?? this.reverseIntroductionProgress(true);
    const excludedCardIds = options.excludedIds ?? new Set<number>();
    const excludedEntryIds = options.excludedEntryIds ?? new Set<number>();

    const due: [readonly number[], StudyCardSnapshot][] = [];
    const unseen: [readonly number[], StudyCardSnapshot][] = [];
    const untouched: [readonly number[], StudyCardSnapshot][] = [];
    const siblings: [readonly number[], StudyCardSnapshot][] = [];
    for (const row of newRows) {
      if (excludedCardIds.has(row.id) || excludedEntryIds.has(row.entry_id)) continue;
      const card = cardSnapshot(row);
      const reverseProgress = card.direction === CardDirection.REVERSE
        ? reverseIntroductions?.get(card.entryId)
        : undefined;
      if (reverseProgress !== undefined && reverseProgress.nextLocalDate > today) continue;
      const candidate: [readonly number[], StudyCardSnapshot] = [
        [reverseProgress?.count ?? 0, card.createdAt.getTime(), card.id],
        card,
      ];
      if (options.onlyUnseen === true) {
        unseen.push(candidate);
      } else if (row.entry_attempted === 1) {
        siblings.push(candidate);
      } else if (card.direction === CardDirection.FORWARD) {
        untouched.push(candidate);
      }
    }
    for (const row of seenRows) {
      if (excludedCardIds.has(row.id) || excludedEntryIds.has(row.entry_id)) continue;
      const card = cardSnapshot(row);
      if (card.effectiveDue.getTime() > now.getTime()) continue;
      const recall = retrievability(scheduleFromRow(row), now);
      due.push([[card.effectiveDue.getTime(), recall, card.createdAt.getTime(), card.id], card]);
    }
    due.sort(byKey);
    if (options.onlyUnseen === true) unseen.sort(byKey);
    else {
      untouched.sort(byKey);
      siblings.sort(byKey);
    }

    const selected: StudyCardSnapshot[] = [];
    const entries = new Set<number>();
    const atMaximum = (): boolean =>
      options.maximumCount !== undefined && selected.length >= options.maximumCount;
    const append = (
      candidates: readonly [readonly number[], StudyCardSnapshot][],
      limit: number,
    ): number => {
      let added = 0;
      for (const [, card] of candidates) {
        if (added >= limit || atMaximum()) break;
        if (options.distinctEntries === true && entries.has(card.entryId)) continue;
        entries.add(card.entryId);
        selected.push(card);
        added += 1;
      }
      return added;
    };

    if (options.onlyUnseen === true) {
      append(unseen, options.maximumCount ?? unseen.length);
      return selected;
    }

    append(due, due.length);
    let remaining = Math.max(
      DAILY_INTRODUCTION_LIMIT - (introducedToday?.total ?? 0),
      0,
    );
    const untouchedAllocation = Math.min(
      Math.max(DAILY_UNTOUCHED_ENTRY_LIMIT - (introducedToday?.untouched ?? 0), 0),
      remaining,
    );
    remaining -= append(untouched, untouchedAllocation);
    const siblingAllocation = Math.min(
      Math.max(DAILY_SIBLING_CARD_LIMIT - (introducedToday?.siblings ?? 0), 0),
      remaining,
    );
    remaining -= append(siblings, siblingAllocation);
    if (remaining > 0) remaining -= append(untouched, remaining);
    if (remaining > 0) append(siblings, remaining);
    return selected;
  }

  /**
   * Cards left unanswered by the last exited review, so exiting never drops
   * work: they return in the next session with their due times untouched.
   */
  private carryoverCards(today: string): {
    sessionId: number | null;
    cards: StudyCardSnapshot[];
    introductionDates: Map<number, string>;
  } {
    const session = oneOrNull(
      this.sql.exec<{ id: number; status: StudySessionStatus }>(
        "SELECT id, status FROM study_sessions WHERE mode = 'review' ORDER BY id DESC LIMIT 1",
      ),
    );
    if (session === null || session.status !== StudySessionStatus.EXITED) {
      return { sessionId: null, cards: [], introductionDates: new Map() };
    }
    const rows = all(
      this.sql.exec<CardRow & { position: number }>(
        `SELECT q.position, c.*
         FROM study_queue q JOIN vocabulary_cards c ON c.id = q.card_id
         WHERE q.session_id = ?
           AND ${EXIT_CARRYOVER}
           AND (c.state != 'new' OR c.introduced_local_date IS NOT NULL)
           AND (c.buried_until_local_date IS NULL OR c.buried_until_local_date < ?)
           AND q.id = (
             SELECT MAX(latest.id) FROM study_queue latest
             WHERE latest.session_id = q.session_id
               AND latest.card_id = q.card_id
               AND latest.status = 'skipped'
               AND latest.retry_of_queue_item_id IS NULL
           )
         ORDER BY q.position`,
        session.id,
        today,
      ),
    );
    const introductionDates = new Map<number, string>();
    for (const row of rows) {
      if (row.state === CardScheduleState.NEW && row.introduced_local_date !== null) {
        introductionDates.set(row.id, row.introduced_local_date);
      }
    }
    return { sessionId: session.id, cards: rows.map(cardSnapshot), introductionDates };
  }

  private enqueueCards(
    sessionId: number,
    cards: readonly StudyCardSnapshot[],
    today: string,
    introductionDates: ReadonlyMap<number, string> = new Map(),
    recordCardIntroduction = true,
  ): void {
    cards.forEach((card, index) => {
      const introduced =
        card.state === CardScheduleState.NEW ? introductionDates.get(card.id) ?? today : null;
      all(
        this.sql.exec(
          `INSERT INTO study_queue (session_id, card_id, position, status, introduced_local_date)
           VALUES (?, ?, ?, 'queued', ?)`,
          sessionId,
          card.id,
          index + 1,
          introduced,
        ),
      );
      if (introduced !== null && recordCardIntroduction) {
        all(
          this.sql.exec(
            `UPDATE vocabulary_cards
             SET introduced_local_date = COALESCE(introduced_local_date, ?)
             WHERE id = ?`,
            introduced,
            card.id,
          ),
        );
      }
    });
  }

  /**
   * Rebuild at local-day rollover or when resuming an interrupted review.
   * Resumption preserves the current occurrence, including an unsent retry;
   * ordinary rollover reselects merely prepared prompts as before.
   */
  private reconcileRollover(session: StudySessionRow, now: Date): void {
    const today = localDate(now, this.timeZone);
    const resuming = session.status === StudySessionStatus.INTERRUPTED;
    if (session.local_date === today && !resuming) return;

    let prompt = oneOrNull(
      this.sql.exec<{ queue_item_id: number; status: StudyPromptStatus }>(
        `SELECT queue_item_id, status FROM study_prompts
         WHERE session_id = ? AND status IN ('prepared', 'delivered', 'answered')
         ORDER BY id DESC LIMIT 1`,
        session.id,
      ),
    );
    let activeRows = all(
      this.sql.exec<QueueCardRow>(
        `SELECT ${QUEUE_CARD_COLUMNS}
         FROM study_queue q JOIN vocabulary_cards c ON c.id = q.card_id
         WHERE q.session_id = ? AND q.status IN ('current', 'queued')
         ORDER BY q.position`,
        session.id,
      ),
    );

    let replacement: StudyCardSnapshot | null = null;
    let replacementIntroduction: string | null = null;
    if (prompt !== null && prompt.status === StudyPromptStatus.PREPARED && !resuming) {
      const retired = activeRows.find((row) => row.queue_id === prompt!.queue_item_id);
      replacement = retired === undefined ? null : cardSnapshot(retired);
      replacementIntroduction = retired?.introduced_local_date ?? null;
      all(
        this.sql.exec(
          "UPDATE study_prompts SET status = 'cancelled' WHERE queue_item_id = ?",
          prompt.queue_item_id,
        ),
      );
      all(
        this.sql.exec(
          `UPDATE study_queue SET status = 'skipped', position = position + ${RETIRED_OFFSET}
           WHERE id = ?`,
          prompt.queue_item_id,
        ),
      );
      activeRows = activeRows.filter((row) => row.queue_id !== prompt!.queue_item_id);
      prompt = null;
    }
    const pinnedQueueId =
      prompt !== null &&
      (prompt.status === StudyPromptStatus.DELIVERED ||
        prompt.status === StudyPromptStatus.ANSWERED ||
        resuming)
        ? prompt.queue_item_id
        : null;

    const activeCardIds = new Set(activeRows.map((row) => row.id));
    const activeEntryIds = new Set(activeRows.map((row) => row.entry_id));
    if (replacement !== null) activeEntryIds.add(replacement.entryId);
    const reverseIntroductions = this.reverseIntroductionProgress();
    const selected = this.selectCards(now, {
      excludedIds: activeCardIds,
      excludedEntryIds: activeEntryIds,
      distinctEntries: true,
      reverseIntroductions,
    });
    if (replacement !== null && !selected.some((card) => card.id === replacement!.id)) {
      selected.push(replacement);
    }

    type Placement = { readonly queueId: number } | { readonly card: StudyCardSnapshot };
    const dueItems: [readonly number[], Placement][] = [];
    const newItems: [readonly number[], Placement][] = [];
    for (const row of activeRows) {
      if (row.queue_id === pinnedQueueId) continue;
      const placement: Placement = { queueId: row.queue_id };
      if (row.state === CardScheduleState.NEW) {
        const reverseDepth = row.direction === CardDirection.REVERSE
          ? (reverseIntroductions.get(row.entry_id)?.count ?? 0) -
            (row.introduced_local_date === null ? 0 : 1)
          : 0;
        newItems.push([[reverseDepth, new Date(row.created_at).getTime(), row.id], placement]);
      } else {
        dueItems.push([
          [
            new Date(row.effective_due_at).getTime(),
            new Date(row.created_at).getTime(),
            row.id,
          ],
          placement,
        ]);
      }
    }
    for (const card of selected) {
      const placement: Placement = { card };
      if (card.state === CardScheduleState.NEW) {
        const reverseDepth = card.direction === CardDirection.REVERSE
          ? (reverseIntroductions.get(card.entryId)?.count ?? 0) -
            (card.id === replacement?.id && replacementIntroduction !== null ? 1 : 0)
          : 0;
        newItems.push([[reverseDepth, card.createdAt.getTime(), card.id], placement]);
      } else {
        dueItems.push([
          [card.effectiveDue.getTime(), card.createdAt.getTime(), card.id],
          placement,
        ]);
      }
    }
    dueItems.sort(byKey);
    newItems.sort(byKey);

    const ordered: Placement[] = [];
    if (pinnedQueueId !== null) ordered.push({ queueId: pinnedQueueId });
    const unpinned: Placement[] = [];
    for (const [, placement] of dueItems) unpinned.push(placement);
    for (const [, placement] of newItems) unpinned.push(placement);
    ordered.push(...this.shuffle(unpinned));

    const completedQueueIds = all(
      this.sql.exec<{ id: number }>(
        `SELECT id FROM study_queue
         WHERE session_id = ? AND status = 'completed'
         ORDER BY position, id`,
        session.id,
      ),
    ).map(({ id }) => id);
    const skippedQueueIds = all(
      this.sql.exec<{ id: number }>(
        `SELECT id FROM study_queue
         WHERE session_id = ? AND status = 'skipped'
         ORDER BY position, id`,
        session.id,
      ),
    ).map(({ id }) => id);
    const maxPosition =
      oneOrNull(
        this.sql.exec<{ position: number }>(
          "SELECT COALESCE(MAX(position), 0) AS position FROM study_queue WHERE session_id = ?",
          session.id,
        ),
      )?.position ?? 0;
    const finalQueueLength = completedQueueIds.length + ordered.length + skippedQueueIds.length;
    const temporaryOffset = maxPosition + finalQueueLength;
    all(
      this.sql.exec(
        `UPDATE study_queue
         SET position = position + ?,
             status = CASE WHEN status = 'current' THEN 'queued' ELSE status END
         WHERE session_id = ?`,
        temporaryOffset,
        session.id,
      ),
    );

    let nextPosition = 1;
    for (const queueId of completedQueueIds) {
      all(this.sql.exec("UPDATE study_queue SET position = ? WHERE id = ?", nextPosition, queueId));
      nextPosition += 1;
    }
    ordered.forEach((placement, index) => {
      const position = nextPosition + index;
      const status = index === 0 ? StudyQueueStatus.CURRENT : StudyQueueStatus.QUEUED;
      if ("queueId" in placement) {
        all(
          this.sql.exec(
            "UPDATE study_queue SET position = ?, status = ? WHERE id = ?",
            position,
            status,
            placement.queueId,
          ),
        );
        return;
      }
      const introduced = placement.card.state !== CardScheduleState.NEW
        ? null
        : placement.card.id === replacement?.id ? replacementIntroduction ?? today : today;
      all(
        this.sql.exec(
          `INSERT INTO study_queue (session_id, card_id, position, status, introduced_local_date)
           VALUES (?, ?, ?, ?, ?)`,
          session.id,
          placement.card.id,
          position,
          status,
          introduced,
        ),
      );
      if (introduced !== null) {
        all(
          this.sql.exec(
            `UPDATE vocabulary_cards
             SET introduced_local_date = COALESCE(introduced_local_date, ?)
             WHERE id = ?`,
            introduced,
            placement.card.id,
          ),
        );
      }
    });
    nextPosition += ordered.length;
    for (const queueId of skippedQueueIds) {
      all(this.sql.exec("UPDATE study_queue SET position = ? WHERE id = ?", nextPosition, queueId));
      nextPosition += 1;
    }
    all(
      this.sql.exec(
        "UPDATE study_sessions SET local_date = ? WHERE id = ? AND local_date != ?",
        today,
        session.id,
        today,
      ),
    );
  }

  private buildSnapshot(sessionId: number): StudySnapshot {
    const session = oneOrNull(
      this.sql.exec<StudySessionRow>("SELECT * FROM study_sessions WHERE id = ?", sessionId),
    );
    if (session === null) throw new Error("missing study session");
    const queue = all(
      this.sql.exec<QueueCardRow>(
        `SELECT ${QUEUE_CARD_COLUMNS}
         FROM study_queue q JOIN vocabulary_cards c ON c.id = q.card_id
         WHERE q.session_id = ? ORDER BY q.position`,
        sessionId,
      ),
    ).map(queueItemSnapshot);
    const promptRow = oneOrNull(
      this.sql.exec<PromptRow>(
        `SELECT * FROM study_prompts
         WHERE session_id = ? AND status IN ('prepared', 'delivered', 'answered')
         ORDER BY id DESC LIMIT 1`,
        sessionId,
      ),
    );
    // A tail retry is extra practice, never a sixth test question.
    const counted =
      session.mode === StudyMode.REVIEW
        ? queue
        : queue.filter((item) => item.retryOfQueueItemId === null);
    return {
      sessionId: session.id,
      mode: session.mode,
      status: session.status,
      localDate: session.local_date,
      queue,
      currentPrompt: promptRow === null ? null : promptSnapshot(promptRow),
      progress: {
        completed: counted.filter((item) => item.status === StudyQueueStatus.COMPLETED).length,
        total: counted.filter((item) => item.status !== StudyQueueStatus.SKIPPED).length,
      },
    };
  }

  private insertAttempt(
    row: FinalizeRow,
    result: ScheduleTransition,
    rating: ReviewRating,
    isSameSessionRetry: boolean,
  ): number {
    const before = result.before;
    all(
      this.sql.exec(
        `INSERT INTO review_attempts (
           card_id, session_id, queue_item_id, prompt_id, answer_draft_id,
           source, rating, submitted_answer, evaluator_grade, evaluation_feedback, reviewed_at,
           before_state, before_stability, before_difficulty, before_due_at,
           before_effective_due_at, before_last_review_at, before_repetitions, before_lapses,
           after_state, after_stability, after_difficulty, after_raw_due_at,
           after_effective_due_at, after_last_review_at, after_repetitions, after_lapses,
           scheduler_kind, scheduler_version, parameters_version, parameter_fingerprint,
           desired_retention, is_same_session_retry, retry_of_attempt_id, created_at
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?
         )`,
        row.card_id,
        row.session_id,
        row.queue_id,
        row.prompt_id,
        row.draft_id,
        row.session_mode,
        rating,
        row.submitted_answer,
        row.evaluator_grade,
        row.evaluation_feedback,
        isoTimestamp(result.reviewedAt),
        before.state,
        before.stability,
        before.difficulty,
        isoTimestamp(before.due),
        row.effective_due_at,
        before.lastReview === null ? null : isoTimestamp(before.lastReview),
        before.repetitions,
        before.lapses,
        result.after.state,
        result.after.stability,
        result.after.difficulty,
        isoTimestamp(result.rawDue),
        isoTimestamp(result.effectiveDue),
        isoTimestamp(result.reviewedAt),
        result.after.repetitions,
        result.after.lapses,
        result.after.schedulerKind,
        result.after.schedulerVersion,
        result.after.parametersVersion,
        result.after.parameterFingerprint,
        result.after.desiredRetention,
        isSameSessionRetry ? 1 : 0,
        row.retry_of_attempt_id,
        isoTimestamp(result.reviewedAt),
      ),
    );
    return this.lastInsertId();
  }
}

type FinalizeRow = CardRow & {
  prompt_id: number;
  prompt_status: StudyPromptStatus;
  session_id: number;
  session_mode: StudyMode;
  queue_id: number;
  card_id: number;
  retry_of_queue_item_id: number | null;
  retry_of_attempt_id: number | null;
  draft_id: number | null;
  submitted_answer: string | null;
  evaluator_grade: EvaluationGradeValue | null;
  evaluation_feedback: string | null;
};

interface ReplayAttemptRow extends SqlRow {
  id: number;
  rating: ReviewRating;
  reviewed_at: string;
  is_same_session_retry: number;
  before_state: CardScheduleState;
  before_stability: number | null;
  before_difficulty: number | null;
  before_due_at: string;
  before_effective_due_at: string;
  before_last_review_at: string | null;
  before_repetitions: number;
  before_lapses: number;
}

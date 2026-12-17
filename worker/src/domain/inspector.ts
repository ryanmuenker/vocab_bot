import {
  ImageBackfillStatus,
  type ImageBackfillStatus as ImageBackfillStatusValue,
} from "./models";

export const MEMORIZED_STABILITY_DAYS = 30;

export type InspectorStatus = "unseen" | "learning" | "memorized";

export interface InspectorSense {
  readonly id: number;
  readonly definition: string;
  readonly partOfSpeech: string;
  readonly exampleSentence: string;
  readonly sourceContext: string | null;
}

export interface InspectorCard {
  readonly id: number;
  readonly senseId: number | null;
  readonly direction: "forward" | "reverse";
  readonly state: "new" | "review" | "relearning";
  readonly stability: number | null;
  readonly effectiveDueAt: string;
  readonly buried: boolean;
  readonly lastReviewAt: string | null;
  readonly repetitions: number;
  readonly lapses: number;
}

export interface InspectorAttempt {
  readonly id: number;
  readonly cardId: number;
  readonly direction: "forward" | "reverse";
  readonly source: "review" | "test_forward" | "test_reverse" | "migration";
  readonly rating: "again" | "hard" | "good" | "easy";
  readonly evaluatorGrade: "correct" | "partial" | "incorrect" | null;
  readonly reviewedAt: string;
}

export interface InspectorEntry {
  readonly id: number;
  readonly displayText: string;
  readonly normalizedText: string;
  readonly dateAdded: string;
  readonly lastReviewed: string | null;
  readonly status: InspectorStatus;
  readonly due: boolean;
  readonly nextDueAt: string | null;
  readonly weakestStability: number | null;
  readonly senses: readonly InspectorSense[];
  readonly cards: readonly InspectorCard[];
  readonly recentAttempts: readonly InspectorAttempt[];
}

export interface InspectorImageSummary {
  readonly associated: number;
  readonly telegramCached: number;
  readonly unresolvedCandidates: number;
  readonly backfillFailures: Readonly<Record<ImageBackfillStatusValue, number>>;
}

export interface InspectorData {
  readonly generatedAt: string;
  readonly timeZone: string;
  readonly memorizedStabilityDays: number;
  readonly summary: {
    readonly total: number;
    readonly unseen: number;
    readonly learning: number;
    readonly memorized: number;
    readonly due: number;
  };
  readonly images: InspectorImageSummary;
  readonly entries: readonly InspectorEntry[];
}

type SqlRow = Record<string, SqlStorageValue>;

interface EntryRow extends SqlRow {
  id: number;
  display_text: string;
  normalized_text: string;
  date_added: string;
  last_reviewed: string | null;
}

interface SenseRow extends SqlRow {
  id: number;
  entry_id: number;
  definition: string;
  part_of_speech: string;
  example_sentence: string;
  source_context: string | null;
}

interface CardRow extends SqlRow {
  id: number;
  entry_id: number;
  sense_id: number | null;
  direction: "forward" | "reverse";
  state: "new" | "review" | "relearning";
  stability: number | null;
  effective_due_at: string;
  buried_until_local_date: string | null;
  last_review_at: string | null;
  repetitions: number;
  lapses: number;
}

interface AttemptRow extends SqlRow {
  id: number;
  entry_id: number;
  card_id: number;
  direction: "forward" | "reverse";
  source: "review" | "test_forward" | "test_reverse" | "migration";
  rating: "again" | "hard" | "good" | "easy";
  evaluator_grade: "correct" | "partial" | "incorrect" | null;
  reviewed_at: string;
}

interface ImageAssociationSummaryRow extends SqlRow {
  associated: number;
  telegram_cached: number;
  unresolved_candidates: number;
}

interface ImageBackfillFailureRow extends SqlRow {
  status: ImageBackfillStatusValue;
  count: number;
}

function grouped<T extends { readonly entry_id: number }>(rows: Iterable<T>): Map<number, T[]> {
  const byEntry = new Map<number, T[]>();
  for (const row of rows) {
    const values = byEntry.get(row.entry_id);
    if (values === undefined) byEntry.set(row.entry_id, [row]);
    else values.push(row);
  }
  return byEntry;
}

export function readInspectorData(
  storage: DurableObjectStorage,
  nowUtc: string,
  timeZone = "Asia/Kuala_Lumpur",
): InspectorData {
  const nowTimestamp = Date.parse(nowUtc);
  const fields: Record<string, string> = {};
  const dateFormat = new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  });
  for (const part of dateFormat.formatToParts(nowTimestamp)) fields[part.type] = part.value;
  const today = `${fields.year}-${fields.month}-${fields.day}`;
  const entryRows = Array.from(storage.sql.exec<EntryRow>(
    `SELECT id, display_text, normalized_text, date_added, last_reviewed
       FROM vocabulary_entries
      ORDER BY id`,
  ));
  const senseRows = grouped(storage.sql.exec<SenseRow>(
    `SELECT id, entry_id, definition, part_of_speech, example_sentence, source_context
       FROM vocabulary_senses
      ORDER BY entry_id, id`,
  ));
  const cardRows = grouped(storage.sql.exec<CardRow>(
    `SELECT id, entry_id, sense_id, direction, state, stability, effective_due_at,
            buried_until_local_date, last_review_at, repetitions, lapses
       FROM vocabulary_cards
      ORDER BY entry_id, id`,
  ));
  const attemptRows = grouped(storage.sql.exec<AttemptRow>(
    `SELECT recent.id, entry_id, card_id, direction,
            CASE WHEN source = 'review' THEN COALESCE(s.mode, source) ELSE source END AS source,
            rating, evaluator_grade, reviewed_at
       FROM (
         SELECT a.id, c.entry_id, a.card_id, c.direction, a.source, a.session_id, a.rating,
                a.evaluator_grade, a.reviewed_at,
                ROW_NUMBER() OVER (
                  PARTITION BY c.entry_id
                  ORDER BY a.reviewed_at DESC, a.id DESC
                ) AS entry_rank
           FROM review_attempts a
           JOIN vocabulary_cards c ON c.id = a.card_id
       ) recent
       LEFT JOIN study_sessions s ON s.id = recent.session_id
      WHERE entry_rank <= 3
      ORDER BY entry_id, reviewed_at DESC, recent.id DESC`,
  ));
  const imageAssociationSummary = Array.from(
    storage.sql.exec<ImageAssociationSummaryRow>(
      `SELECT COUNT(*) AS associated,
              COUNT(telegram_file_id) AS telegram_cached,
              COUNT(CASE WHEN photo_url IS NULL THEN 1 END) AS unresolved_candidates
         FROM vocabulary_entry_images`,
    ),
  )[0]!;
  const backfillFailures: Record<ImageBackfillStatusValue, number> = {
    [ImageBackfillStatus.NO_VISUAL]: 0,
    [ImageBackfillStatus.PROVIDER_ERROR]: 0,
    [ImageBackfillStatus.RATE_LIMITED]: 0,
    [ImageBackfillStatus.INVALID_RESPONSE]: 0,
    [ImageBackfillStatus.IMAGE_UNAVAILABLE]: 0,
  };
  for (const row of storage.sql.exec<ImageBackfillFailureRow>(
    `SELECT status, COUNT(*) AS count
       FROM image_backfill_attempts
      GROUP BY status`,
  )) {
    backfillFailures[row.status] = row.count;
  }

  const summary = { total: entryRows.length, unseen: 0, learning: 0, memorized: 0, due: 0 };
  const entries = entryRows.map((entry): InspectorEntry => {
    const rawCards = cardRows.get(entry.id) ?? [];
    const cards = rawCards.map((card): InspectorCard => ({
      id: card.id,
      senseId: card.sense_id,
      direction: card.direction,
      state: card.state,
      stability: card.stability,
      effectiveDueAt: card.effective_due_at,
      buried: card.buried_until_local_date !== null && card.buried_until_local_date >= today,
      lastReviewAt: card.last_review_at,
      repetitions: card.repetitions,
      lapses: card.lapses,
    }));
    let nextDueAt: string | null = null;
    let nextDueTimestamp = Infinity;
    let lastReviewed: string | null = null;
    let lastReviewTimestamp = -Infinity;
    let weakestStability: number | null = null;
    let memorized = true;
    for (const card of cards) {
      if (card.state !== "review" || card.stability === null ||
          card.stability < MEMORIZED_STABILITY_DAYS) memorized = false;
      if (card.lastReviewAt !== null) {
        const timestamp = Date.parse(card.lastReviewAt);
        if (timestamp > lastReviewTimestamp) {
          lastReviewed = card.lastReviewAt;
          lastReviewTimestamp = timestamp;
        }
      }
      if (card.state !== "new" && !card.buried) {
        const timestamp = Date.parse(card.effectiveDueAt);
        if (timestamp < nextDueTimestamp) {
          nextDueAt = card.effectiveDueAt;
          nextDueTimestamp = timestamp;
        }
      }
      if (card.stability !== null &&
          (weakestStability === null || card.stability < weakestStability)) {
        weakestStability = card.stability;
      }
    }

    const status: InspectorStatus = lastReviewed === null ? "unseen" : memorized ? "memorized" : "learning";
    const due = nextDueTimestamp <= nowTimestamp;
    summary[status] += 1;
    if (due) summary.due += 1;

    return {
      id: entry.id,
      displayText: entry.display_text,
      normalizedText: entry.normalized_text,
      dateAdded: entry.date_added,
      lastReviewed: lastReviewed ?? entry.last_reviewed,
      status,
      due,
      nextDueAt,
      weakestStability,
      senses: (senseRows.get(entry.id) ?? []).map((sense): InspectorSense => ({
        id: sense.id,
        definition: sense.definition,
        partOfSpeech: sense.part_of_speech,
        exampleSentence: sense.example_sentence,
        sourceContext: sense.source_context,
      })),
      cards,
      recentAttempts: (attemptRows.get(entry.id) ?? []).map((attempt): InspectorAttempt => ({
        id: attempt.id,
        cardId: attempt.card_id,
        direction: attempt.direction,
        source: attempt.source,
        rating: attempt.rating,
        evaluatorGrade: attempt.evaluator_grade,
        reviewedAt: attempt.reviewed_at,
      })),
    };
  });

  return {
    generatedAt: nowUtc,
    timeZone,
    memorizedStabilityDays: MEMORIZED_STABILITY_DAYS,
    summary,
    images: {
      associated: imageAssociationSummary.associated,
      telegramCached: imageAssociationSummary.telegram_cached,
      unresolvedCandidates: imageAssociationSummary.unresolved_candidates,
      backfillFailures,
    },
    entries,
  };
}

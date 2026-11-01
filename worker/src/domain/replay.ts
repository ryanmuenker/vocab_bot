import { CardDirection, ReviewRating } from "./models";
import type { TestSummary } from "./models";
import { normalizeReverseAnswer, parseRating } from "./routing";

/** Why a wrong answer was forgiven by /replay. */
export const ReplayCorrectionKind = {
  /** A reverse answer within typo distance of its saved entry: counted as Good. */
  MISSPELLING: "misspelling",
  /** An effort rating sent to the next prompt: the answer no longer counts. */
  MISDIRECTED_RATING: "misdirected_rating",
} as const;
export type ReplayCorrectionKind = (typeof ReplayCorrectionKind)[keyof typeof ReplayCorrectionKind];

export interface ReplayCorrection {
  readonly kind: ReplayCorrectionKind;
  readonly answer: string;
  readonly displayText: string;
  /** False when an earlier /replay already applied this correction. */
  readonly applied: boolean;
}

export interface ReplayResult {
  /** Incorrect answers examined in the latest study session. */
  readonly checked: number;
  readonly corrections: readonly ReplayCorrection[];
  /** The current retry prompt was withdrawn because its card was corrected. */
  readonly currentPromptCancelled: boolean;
  /** Results of a finished test with the corrections applied. */
  readonly testResults: { readonly direction: CardDirection; readonly totals: TestSummary } | null;
}

const ALL_RATINGS = Object.values(ReviewRating);

/** Typos forgiven for a saved entry of `length` letters and digits. */
export function typoAllowance(length: number): number {
  if (length < 4) return 0;
  return length < 8 ? 1 : 2;
}

/** Optimal string alignment distance: insertions, deletions, substitutions, adjacent swaps. */
export function typoDistance(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const rows = Array.from({ length: a.length + 1 }, (_row, i) =>
    Array.from({ length: b.length + 1 }, (_column, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      }
      rows[i]![j] = best;
    }
  }
  return rows[a.length]![b.length]!;
}

/**
 * Classify one incorrect answer. `savedAnswers` holds every saved entry's
 * normalized reverse answer, so naming a different saved word is never
 * mistaken for a typo.
 */
export function classifyWrongAnswer(input: {
  readonly direction: CardDirection;
  readonly answer: string;
  readonly displayText: string;
  readonly savedAnswers: ReadonlySet<string>;
}): ReplayCorrectionKind | null {
  if (parseRating(input.answer, ALL_RATINGS) !== null) {
    return ReplayCorrectionKind.MISDIRECTED_RATING;
  }
  if (input.direction !== CardDirection.REVERSE) return null;
  const answer = normalizeReverseAnswer(input.answer);
  const target = normalizeReverseAnswer(input.displayText);
  if (answer !== target && input.savedAnswers.has(answer)) return null;
  return typoDistance(answer, target) <= typoAllowance(Array.from(target).length)
    ? ReplayCorrectionKind.MISSPELLING
    : null;
}

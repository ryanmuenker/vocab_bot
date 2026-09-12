import type { SenseCard, VisualIntent } from "../domain/models";

export interface ImageLookupRequest {
  readonly displayText: string;
  readonly sense: SenseCard;
  readonly intent: VisualIntent;
}

/** Persisted delivery fields; independent of the discovery provider. */
export interface PhotoCandidate {
  readonly photoUrl: string;
  readonly caption: string;
  readonly sourceUrl: string;
}

/** Bounded, sanitized evidence used to choose an instructional image. */
export interface ImageSearchCandidate extends PhotoCandidate {
  readonly title: string;
  readonly description: string;
}

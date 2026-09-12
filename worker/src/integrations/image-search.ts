import { isValidVisualQuery } from "../domain/visual-enrichment";
import type { ImageLookupRequest, ImageSearchCandidate, PhotoCandidate } from "./image-types";
import { OpenCodeAdapter } from "./opencode";
import { OpenverseAdapter } from "./openverse";
import { WikimediaAdapter } from "./wikimedia";

const MAX_CANDIDATES = 8;

/** Search both catalogues, then judge pixels against the selected dictionary sense. */
export class ImageSearchAdapter {
  private readonly commons = new WikimediaAdapter();
  private readonly openverse = new OpenverseAdapter();

  constructor(private readonly provider: OpenCodeAdapter) {}

  async findPhoto(request: ImageLookupRequest): Promise<PhotoCandidate | null> {
    const queries = [request.intent.query];
    // The generated phrase supplies common/scientific names; the entry itself
    // recovers precise technical names lost by an over-specific search phrase.
    if (isValidVisualQuery(request.displayText) &&
        request.displayText.toLocaleLowerCase("en") !== request.intent.query.toLocaleLowerCase("en")) {
      queries.push(request.displayText);
    }
    const seen = new Set<string>();
    for (const query of queries) {
      const lookup = { ...request, intent: { ...request.intent, query } };
      const results = await Promise.allSettled([
        this.commons.search(lookup),
        this.openverse.search(lookup),
      ]);
      const pools = results.map((result) => result.status === "fulfilled" ? result.value : []);
      const candidates: ImageSearchCandidate[] = [];
      // Interleave to prevent either provider from consuming the entire vision budget.
      for (let index = 0; index < MAX_CANDIDATES && candidates.length < MAX_CANDIDATES; index += 1) {
        for (const pool of pools) {
          const candidate = pool[index];
          if (candidate === undefined || seen.has(candidate.sourceUrl) || seen.has(candidate.photoUrl)) continue;
          seen.add(candidate.sourceUrl);
          seen.add(candidate.photoUrl);
          candidates.push(candidate);
          if (candidates.length === MAX_CANDIDATES) break;
        }
      }
      if (candidates.length === 0) continue;
      const selected = await this.provider.selectImage(request, candidates);
      if (selected !== null && Number.isInteger(selected) && selected >= 0 && selected < candidates.length) {
        return candidates[selected]!;
      }
    }
    return null;
  }
}

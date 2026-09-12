import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageSearchAdapter } from "../src/integrations/image-search";
import { OpenCodeAdapter } from "../src/integrations/opencode";
import { OpenverseAdapter } from "../src/integrations/openverse";
import { WikimediaAdapter } from "../src/integrations/wikimedia";
import type { ImageLookupRequest, ImageSearchCandidate } from "../src/integrations/image-types";

const REQUEST: ImageLookupRequest = {
  displayText: "rotunda",
  sense: { partOfSpeech: "noun", definition: "A round room or building, especially under a dome.", exampleSentence: "They stood inside the rotunda." },
  intent: { senseIndex: 0, category: "architecture", query: "round domed hall", description: "A circular hall under a dome." },
};
const CEILING: ImageSearchCandidate = { title: "Ceiling detail", description: "Ceiling of a rotunda", photoUrl: "https://upload.wikimedia.org/ceiling.jpg", sourceUrl: "https://commons.wikimedia.org/wiki/File:Ceiling.jpg", caption: "Ceiling attribution" };
const ROOM: ImageSearchCandidate = { title: "Round hall", description: "A full view of a round hall", photoUrl: "https://api.openverse.org/room.jpg", sourceUrl: "https://www.flickr.com/photos/room/1", caption: "Room attribution" };

function provider() {
  return new OpenCodeAdapter({ apiKey: "test", baseUrl: "https://model.test", model: "test" });
}

afterEach(() => vi.restoreAllMocks());

describe("ImageSearchAdapter", () => {
  it("can choose a clearer literal referent from the second catalogue instead of the first keyword hit", async () => {
    vi.spyOn(WikimediaAdapter.prototype, "search").mockResolvedValue([CEILING]);
    vi.spyOn(OpenverseAdapter.prototype, "search").mockResolvedValue([ROOM]);
    const model = provider();
    vi.spyOn(model, "selectImage").mockImplementation(async (_request, candidates) => candidates.findIndex(candidate => candidate.sourceUrl === ROOM.sourceUrl));
    expect(await new ImageSearchAdapter(model).findPhoto(REQUEST)).toEqual(ROOM);
  });

  it("still finds a literal image when Commons is unavailable", async () => {
    vi.spyOn(WikimediaAdapter.prototype, "search").mockRejectedValue(new Error("unavailable"));
    vi.spyOn(OpenverseAdapter.prototype, "search").mockResolvedValue([ROOM]);
    const model = provider();
    vi.spyOn(model, "selectImage").mockResolvedValue(0);
    expect(await new ImageSearchAdapter(model).findPhoto(REQUEST)).toEqual(ROOM);
  });

  it("tries the exact term when the descriptive phrase fails, without reconsidering rejected duplicates", async () => {
    vi.spyOn(WikimediaAdapter.prototype, "search").mockResolvedValue([CEILING]);
    vi.spyOn(OpenverseAdapter.prototype, "search").mockImplementation(async request => request.intent.query === "rotunda" ? [ROOM, CEILING] : []);
    const model = provider();
    const judged: string[] = [];
    vi.spyOn(model, "selectImage").mockImplementation(async (_request, candidates) => {
      judged.push(...candidates.map(candidate => candidate.photoUrl));
      const index = candidates.findIndex(candidate => candidate.sourceUrl === ROOM.sourceUrl);
      return index < 0 ? null : index;
    });
    expect(await new ImageSearchAdapter(model).findPhoto(REQUEST)).toEqual(ROOM);
    expect(judged.filter(url => url === CEILING.photoUrl)).toHaveLength(1);
  });

  it("sends no image when every candidate is rejected rather than falling back to an unapproved picture", async () => {
    vi.spyOn(WikimediaAdapter.prototype, "search").mockResolvedValue([CEILING]);
    vi.spyOn(OpenverseAdapter.prototype, "search").mockResolvedValue([ROOM]);
    const model = provider();
    vi.spyOn(model, "selectImage").mockResolvedValue(null);
    expect(await new ImageSearchAdapter(model).findPhoto(REQUEST)).toBeNull();
  });
});

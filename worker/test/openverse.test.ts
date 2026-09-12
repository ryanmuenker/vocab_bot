import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenverseAdapter } from "../src/integrations/openverse";
import type { ImageLookupRequest } from "../src/integrations/image-types";

const REQUEST: ImageLookupRequest = {
  displayText: "armillary",
  sense: { partOfSpeech: "adjective", definition: "Consisting of rings.", exampleSentence: "An armillary sphere stood on the desk." },
  intent: { senseIndex: 0, category: "instrument", query: "armillary sphere", description: "An astronomical instrument of intersecting rings." },
};
const IMAGE = {
  id: "3b6d770b-675b-40ca-8535-ba9c084bbb11",
  title: "Brass Armillary Sphere",
  creator: "Timitrius",
  source: "flickr",
  foreign_landing_url: "https://www.flickr.com/photos/34689432@N00/4128623555",
  url: "https://untrusted.invalid/arbitrary-image.jpg",
  license: "by-sa",
  license_version: "2.0",
  license_url: "https://creativecommons.org/licenses/by-sa/2.0/",
  mature: false,
  width: 1024,
  height: 768,
  tags: [{ name: "astronomy" }],
};

function respond(results: unknown[]) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ results }))));
}

afterEach(() => vi.unstubAllGlobals());

describe("OpenverseAdapter", () => {
  it("returns an attributed independent catalogue image without trusting its arbitrary media URL", async () => {
    respond([IMAGE]);
    const [candidate] = await new OpenverseAdapter().search(REQUEST);
    expect(candidate?.photoUrl).toBe("https://api.openverse.org/v1/images/3b6d770b-675b-40ca-8535-ba9c084bbb11/thumb/?full_size=true&compressed=true");
    expect(candidate?.caption).toContain("Timitrius");
    expect(candidate?.caption).toContain(IMAGE.license_url);
    expect(candidate?.caption).toContain(IMAGE.foreign_landing_url);
    expect(candidate?.caption).not.toContain("Wikimedia Commons");
  });

  it.each([
    { license: "by-nc" },
    { license_url: "https://example.com/fake-permission" },
    { license_version: "99.0" },
    { creator: null },
    { mature: true },
    { unstable__sensitivity: ["sensitive"] },
    { tags: [{ name: "nudity" }] },
    { width: 100, height: 100 },
    { width: 2000, height: 250 },
    { id: "../../private" },
    { foreign_landing_url: "https://127.0.0.1/private" },
  ])("rejects unsafe, unlicensed, or unusable catalogue evidence: %j", async (override) => {
    respond([{ ...IMAGE, ...override }]);
    expect(await new OpenverseAdapter().search(REQUEST)).toEqual([]);
  });

  it("accepts a public-domain work without inventing a creator", async () => {
    respond([{ ...IMAGE, creator: null, license: "cc0", license_version: "1.0", license_url: "https://creativecommons.org/publicdomain/zero/1.0/" }]);
    const [candidate] = await new OpenverseAdapter().search(REQUEST);
    expect(candidate?.caption).toContain("CC0 1.0");
    expect(candidate?.caption).not.toContain("Creator:");
  });

  it("omits unavailable or oversized responses rather than failing the vocabulary request", async () => {
    for (const response of [new Response(null, { status: 429 }), new Response("x".repeat(1_048_577))]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
      expect(await new OpenverseAdapter().search(REQUEST)).toEqual([]);
    }
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

import { VisualCategory, type SenseCard, type VisualIntent } from "../src/domain/models";
import {
  MAX_WIKIMEDIA_RESPONSE_BYTES,
  WikimediaAdapter,
  WIKIMEDIA_TIMEOUT_MS,
  canonicalizeWikimediaMetadata,
} from "../src/integrations/wikimedia";

const SENSE: SenseCard = {
  partOfSpeech: "adjective",
  definition: "Relating to the Greek architectural order with plain column capitals.",
  exampleSentence: "The temple has a Doric colonnade.",
};

const INTENT: VisualIntent = {
  senseIndex: 0,
  category: VisualCategory.ARCHITECTURE,
  query: "Doric order columns",
  description: "Plain columns of the Doric architectural order.",
};

const LOOKUP = { displayText: "Doric", sense: SENSE, intent: INTENT } as const;

type Metadata = Record<string, { value: string }>;

interface PageOptions {
  readonly index?: number;
  readonly title?: string;
  readonly photoUrl?: string;
  readonly sourceUrl?: string;
  readonly mime?: string;
  readonly width?: number;
  readonly height?: number;
  readonly metadata?: Partial<Record<string, string | null>>;
}

function page(options: PageOptions = {}): Record<string, unknown> {
  const metadata: Metadata = {
    Artist: { value: "<a href=\"https://example.test/profile\">Jane Smith</a>" },
    Credit: { value: "Own work" },
    ImageDescription: { value: "Doric order columns on a Greek temple." },
    LicenseShortName: { value: "CC BY-SA 4.0" },
    LicenseUrl: { value: "https://creativecommons.org/licenses/by-sa/4.0/" },
    UsageTerms: { value: "Creative Commons Attribution-Share Alike 4.0" },
    Copyrighted: { value: "True" },
    Restrictions: { value: "" },
  };
  for (const [key, value] of Object.entries(options.metadata ?? {})) {
    if (value === null) delete metadata[key];
    else if (value !== undefined) metadata[key] = { value };
  }
  return {
    pageid: options.index ?? 1,
    ns: 6,
    index: options.index ?? 1,
    title: options.title ?? "File:Doric columns.jpg",
    imageinfo: [{
      thumburl: options.photoUrl ??
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a2/Doric_columns.jpg/1280px-Doric_columns.jpg",
      thumbwidth: options.width ?? 1280,
      thumbheight: options.height ?? 853,
      mime: options.mime ?? "image/jpeg",
      descriptionurl: options.sourceUrl ??
        "https://commons.wikimedia.org/wiki/File:Doric_columns.jpg",
      extmetadata: metadata,
    }],
  };
}

function apiResponse(pages: readonly Record<string, unknown>[], status = 200): Response {
  return new Response(JSON.stringify({ batchcomplete: true, query: { pages } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("WikimediaAdapter", () => {
  it("returns reusable raster candidates with sanitized evidence and complete attribution", async () => {
    const fetchMock = vi.fn().mockResolvedValue(apiResponse([page()]));
    vi.stubGlobal("fetch", fetchMock);

    const candidates = await new WikimediaAdapter().search(LOOKUP);

    expect(candidates).toEqual([{
      title: "File:Doric columns.jpg",
      description: "Doric order columns on a Greek temple.",
      photoUrl:
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/a2/Doric_columns.jpg/1280px-Doric_columns.jpg",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Doric_columns.jpg",
      caption:
        "Plain columns of the Doric architectural order.\n\n" +
        "Creator: Jane Smith\n" +
        "Credit: Own work\n" +
        "License: CC BY-SA 4.0 — https://creativecommons.org/licenses/by-sa/4.0/\n" +
        "Source: Wikimedia Commons — https://commons.wikimedia.org/wiki/File:Doric_columns.jpg",
    }]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("accepts the official thumbnail host and strips Wikimedia tracking parameters", async () => {
    const fetchMock = vi.fn().mockResolvedValue(apiResponse([page({
      photoUrl:
        "https://thumb.wikimedia.org/wikipedia/commons/1/16/DoricParthenon.jpg" +
        "?utm_source=commons.wikimedia.org&utm_campaign=imageinfo&utm_content=thumbnail_unscaled",
    })]));
    vi.stubGlobal("fetch", fetchMock);

    const [candidate] = await new WikimediaAdapter().search(LOOKUP);

    expect(candidate?.photoUrl).toBe(
      "https://thumb.wikimedia.org/wikipedia/commons/1/16/DoricParthenon.jpg",
    );
  });

  it("rejects query syntax before any request can override Commons parameters", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = new WikimediaAdapter();

    for (const query of [
      "Doric & gsrlimit=50",
      "Doric # fragment",
      "\"Doric columns\"",
      "Doric\ncolumns",
      "File:Doric columns",
      "Doric OR columns",
      "intitle:Doric",
    ]) {
      expect(await adapter.search({
        ...LOOKUP,
        intent: { ...INTENT, query },
      })).toEqual([]);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("skips unrelated results and collects every later valid candidate in search order", async () => {
    const offSense = page({
      index: 1,
      title: "File:Ancient dialect inscription.jpg",
      photoUrl: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Ancient_dialect.jpg",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Ancient_dialect_inscription.jpg",
      metadata: { ImageDescription: "An inscription written in an ancient dialect." },
    });
    const relevant = page({ index: 2 });
    const later = page({
      index: 4,
      title: "File:Doric capital diagram.png",
      photoUrl: "https://upload.wikimedia.org/wikipedia/commons/a/a1/Doric_capital_diagram.png",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Doric_capital_diagram.png",
      mime: "image/png",
      metadata: {
        ImageDescription: "A drawing of a Doric capital.",
        Categories: "Architectural drawings|Diagrams",
      },
    });
    const invalid = page({ index: 3, metadata: { Restrictions: "Editorial use only" } });
    const fetchMock = vi.fn().mockResolvedValue(apiResponse([later, relevant, offSense, invalid]));
    vi.stubGlobal("fetch", fetchMock);

    const candidates = await new WikimediaAdapter().search(LOOKUP);

    expect(candidates.map((candidate) => candidate.sourceUrl)).toEqual([
      "https://commons.wikimedia.org/wiki/File:Doric_columns.jpg",
      "https://commons.wikimedia.org/wiki/File:Doric_capital_diagram.png",
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("keeps relevant artwork and object photos for final visual comparison", async () => {
    const sense: SenseCard = {
      partOfSpeech: "noun",
      definition:
        "A small ornamental table, usually with a round top supported by a central pedestal or column.",
      exampleSentence: "A marble gueridon stood beside the armchair, holding a vase of roses.",
    };
    const intent: VisualIntent = {
      senseIndex: 0,
      category: VisualCategory.OBJECT,
      query: "gueridon pedestal table",
      description: "A small ornamental pedestal table, typically round-topped and richly decorated.",
    };
    const artwork = page({
      index: 1,
      title: "File:Juan Gris - Le guéridon (The Pedestal Table) (1923).jpg",
      photoUrl:
        "https://upload.wikimedia.org/wikipedia/commons/2/21/Juan_Gris_-_Le_gu%C3%A9ridon.jpg",
      sourceUrl:
        "https://commons.wikimedia.org/wiki/File:Juan_Gris_-_Le_gu%C3%A9ridon_(The_Pedestal_Table)_(1923).jpg",
      metadata: {
        ImageDescription: null,
        Categories:
          "1923 paintings from France|Still life paintings by Juan Gris|" +
          "1923 oil on canvas paintings in Switzerland",
      },
    });
    const representative = page({
      index: 2,
      title: "File:Gueridon fontainebleau.JPG",
      photoUrl:
        "https://upload.wikimedia.org/wikipedia/commons/2/20/Gueridon_fontainebleau.JPG",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Gueridon_fontainebleau.JPG",
      metadata: {
        ImageDescription:
          "Pedestal table at the Château de Fontainebleau on which the treaty was signed.",
        Categories: "Guéridons|Empire furniture|Round wooden tables",
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([representative, artwork])));

    const candidates = await new WikimediaAdapter().search({
      displayText: "gueridon",
      sense,
      intent,
    });

    expect(candidates.map((candidate) => candidate.sourceUrl)).toEqual([
      "https://commons.wikimedia.org/wiki/File:Juan_Gris_-_Le_gu%C3%A9ridon_(The_Pedestal_Table)_(1923).jpg",
      "https://commons.wikimedia.org/wiki/File:Gueridon_fontainebleau.JPG",
    ]);
  });

  it("keeps 2D artwork when the artwork itself is the learning target", async () => {
    const artwork = page({
      title: "File:Cubist portrait painting.jpg",
      photoUrl:
        "https://upload.wikimedia.org/wikipedia/commons/a/a2/Cubist_portrait_painting.jpg",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Cubist_portrait_painting.jpg",
      metadata: {
        ImageDescription: "A Cubist portrait painting.",
        Categories: "Cubist paintings|Portrait paintings",
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([artwork])));

    const [candidate] = await new WikimediaAdapter().search({
      displayText: "Cubism",
      sense: {
        partOfSpeech: "noun",
        definition: "An early twentieth-century style using fragmented geometric forms.",
        exampleSentence: "The portrait demonstrates the influence of Cubism.",
      },
      intent: {
        senseIndex: 0,
        category: VisualCategory.VISUAL_STYLE,
        query: "Cubist portrait",
        description: "A Cubist portrait composed from fragmented geometric forms.",
      },
    });

    expect(candidate?.sourceUrl).toBe(
      "https://commons.wikimedia.org/wiki/File:Cubist_portrait_painting.jpg",
    );
  });

  it("accepts an obscure exact-name-only match without requiring descriptive metadata", async () => {
    const sense: SenseCard = {
      partOfSpeech: "noun",
      definition: "A small grove or ornamental wood in a formal garden.",
      exampleSentence: "The palace gardens featured a shaded bosquet.",
    };
    const intent: VisualIntent = {
      senseIndex: 0,
      category: VisualCategory.PLACE,
      query: "bosquet",
      description: "A shaded bosquet in a formal garden.",
    };
    const fetchMock = vi.fn().mockResolvedValue(apiResponse([page({
      title: "File:Bosquet.jpg",
      photoUrl: "https://upload.wikimedia.org/wikipedia/commons/a/a2/Bosquet.jpg",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Bosquet.jpg",
      metadata: { ImageDescription: null },
    })]));
    vi.stubGlobal("fetch", fetchMock);

    const [candidate] = await new WikimediaAdapter().search({
      displayText: "bosquet",
      sense,
      intent,
    });

    expect(candidate?.sourceUrl).toBe("https://commons.wikimedia.org/wiki/File:Bosquet.jpg");
  });

  it("does not treat incidental example-sentence subjects as visual evidence", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([page({
      title: "File:Armchair and roses.jpg",
      photoUrl: "https://upload.wikimedia.org/wikipedia/commons/a/a2/Armchair_and_roses.jpg",
      sourceUrl: "https://commons.wikimedia.org/wiki/File:Armchair_and_roses.jpg",
      metadata: { ImageDescription: "An armchair beside a vase of roses." },
    })])));

    expect(await new WikimediaAdapter().search({
      displayText: "gueridon",
      sense: {
        partOfSpeech: "noun",
        definition: "A small ornamental pedestal table.",
        exampleSentence: "The gueridon stood beside the armchair and a vase of roses.",
      },
      intent: {
        senseIndex: 0,
        category: VisualCategory.OBJECT,
        query: "gueridon pedestal table",
        description: "A small round ornamental pedestal table.",
      },
    })).toEqual([]);
  });

  it("returns up to eight candidates and rejects over-limit payloads", async () => {
    const pages = Array.from({ length: 8 }, (_, index) => page({
      index: index + 1,
      title: `File:Doric columns ${index + 1}.jpg`,
      sourceUrl: `https://commons.wikimedia.org/wiki/File:Doric_columns_${index + 1}.jpg`,
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse(pages)));
    const candidates = await new WikimediaAdapter().search(LOOKUP);
    expect(candidates.map((candidate) => candidate.title)).toEqual(
      pages.map((candidatePage) => candidatePage.title),
    );

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([...pages, page({ index: 9 })])));
    expect(await new WikimediaAdapter().search(LOOKUP)).toEqual([]);
  });

  it("rejects redirects rather than following an unapproved destination", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, {
      status: 302,
      headers: { Location: "https://example.test/redirected" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(new WikimediaAdapter().search(LOOKUP)).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect((fetchMock.mock.calls[0]![1] as RequestInit).redirect).toBe("manual");
  });

  it("rejects non-canonical derivative and source URLs", async () => {
    const invalid: readonly PageOptions[] = [
      { photoUrl: "http://upload.wikimedia.org/wikipedia/commons/a/a2/Doric.jpg" },
      { photoUrl: "https://evil.test/Doric.jpg" },
      {
        photoUrl:
          "https://thumb.wikimedia.org.evil.test/wikipedia/commons/a/a2/Doric.jpg",
      },
      { photoUrl: "https://user:pass@upload.wikimedia.org/wikipedia/commons/a/a2/Doric.jpg" },
      { photoUrl: "https://upload.wikimedia.org:8443/wikipedia/commons/a/a2/Doric.jpg" },
      { photoUrl: "https://192.0.2.1/Doric.jpg" },
      { photoUrl: "https://upload.wikimedia.org/not-commons/Doric.jpg" },
      {
        photoUrl:
          "https://thumb.wikimedia.org/wikipedia/commons/a/a2/Doric.jpg?download=1",
      },
      {
        photoUrl:
          "https://thumb.wikimedia.org/wikipedia/commons/a/a2/Doric.jpg#fragment",
      },
      { sourceUrl: "https://en.wikipedia.org/wiki/File:Doric_columns.jpg" },
      { sourceUrl: "https://commons.wikimedia.org:444/wiki/File:Doric_columns.jpg" },
      { sourceUrl: "http://commons.wikimedia.org/wiki/File:Doric_columns.jpg" },
      {
        sourceUrl:
          "https://user:pass@commons.wikimedia.org/wiki/File:Doric_columns.jpg",
      },
      { sourceUrl: "https://meta.wikimedia.org/wiki/File:Doric_columns.jpg" },
      {
        sourceUrl:
          "https://commons.wikimedia.org.evil.test/wiki/File:Doric_columns.jpg",
      },
      {
        sourceUrl:
          "https://commons.wikimedia.org/wiki/File:Doric_columns.jpg?oldid=1",
      },
      {
        sourceUrl:
          "https://commons.wikimedia.org/wiki/File:Doric_columns.jpg#section",
      },
      { sourceUrl: "https://commons.wikimedia.org/wiki/File:Different.jpg" },
      { sourceUrl: "not a URL" },
    ];

    for (const options of invalid) {
      const fetchMock = vi.fn().mockResolvedValue(apiResponse([page(options)]));
      vi.stubGlobal("fetch", fetchMock);
      expect(await new WikimediaAdapter().search(LOOKUP)).toEqual([]);
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  });

  it("accepts allowlisted Creative Commons and public-domain metadata only", async () => {
    const accepted = [
      page(),
      page({
        metadata: {
          Artist: null,
          Credit: null,
          LicenseShortName: "Public domain",
          LicenseUrl: null,
          UsageTerms: "Public domain",
          Copyrighted: "False",
        },
      }),
      page({
        metadata: {
          Artist: "Waldemar Jan",
          Credit: "Flower",
          LicenseShortName: "CC0",
          LicenseUrl: "http://creativecommons.org/publicdomain/zero/1.0/deed.en",
          UsageTerms: "Creative Commons Zero, Public Domain Dedication",
          Copyrighted: "True",
        },
      }),
      page({
        metadata: {
          LicenseShortName: "CC BY-SA 3.0",
          LicenseUrl: "http://creativecommons.org/licenses/by-sa/3.0/",
          UsageTerms: "Creative Commons Attribution-Share Alike 3.0",
          Copyrighted: "True",
        },
      }),
    ];
    for (const candidatePage of accepted) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([candidatePage])));
      expect((await new WikimediaAdapter().search(LOOKUP)).map((candidate) => candidate.sourceUrl))
        .toEqual(["https://commons.wikimedia.org/wiki/File:Doric_columns.jpg"]);
    }

    const rejected: readonly Partial<Record<string, string | null>>[] = [
      { LicenseShortName: "CC BY-NC 4.0", LicenseUrl: "https://creativecommons.org/licenses/by-nc/4.0/" },
      { LicenseShortName: "CC BY-ND 4.0", LicenseUrl: "https://creativecommons.org/licenses/by-nd/4.0/" },
      { LicenseShortName: "All rights reserved", LicenseUrl: null },
      { LicenseShortName: "CC BY 4.0", LicenseUrl: "https://example.test/license" },
      { LicenseShortName: "CC BY 4.0", LicenseUrl: "https://creativecommons.org/licenses/by-sa/4.0/" },
      {
        LicenseShortName: "CC BY-SA 3.0",
        LicenseUrl: "http://creativecommons.org/licenses/by-sa/3.0/deed.en",
        UsageTerms: "Creative Commons Attribution-Share Alike 3.0",
      },
      { Artist: null, Credit: null },
      { Restrictions: "Editorial use only" },
    ];
    for (const metadata of rejected) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([page({ metadata })])));
      expect(await new WikimediaAdapter().search(LOOKUP)).toEqual([]);
    }
  });

  it("canonicalizes metadata before sensitive-content and relevance decisions", async () => {
    const safeFetch = vi.fn().mockResolvedValue(apiResponse([page({
      metadata: {
        Artist:
          "<span><a href=\"https://evil.test/profile\">Jane&#32;Smith</a></span> https://evil.test/leak \u202e\u200b",
        ImageDescription: "<b>Doric</b> order &amp; columns.",
      },
    })]));
    vi.stubGlobal("fetch", safeFetch);
    const [safe] = await new WikimediaAdapter().search(LOOKUP);
    expect(safe?.caption).toContain("Creator: Jane Smith");
    expect(safe?.caption).not.toContain("evil.test");
    expect(safe?.caption).not.toContain("\u202e");
    expect(safe?.description).toBe("Doric order & columns.");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([page({
      metadata: { ImageDescription: "A blood&#x79; medical illustration of the column." },
    })])));
    expect(await new WikimediaAdapter().search(LOOKUP)).toEqual([]);
  });

  it("bounds decoded plain text while discarding markup, attributes, links, and format controls", () => {
    expect(canonicalizeWikimediaMetadata(
      "<b>A&amp;B</b> <a href=\"https://evil.test/path\">Named&#32;creator</a> " +
        "https://evil.test/raw \u0001\u0085\u202e\u200b X &bogus;",
      20,
    )).toBe("A&B Named creator X");
    expect(canonicalizeWikimediaMetadata("&#65;".repeat(100), 12)).toBe("AAAAAAAAAAAA");
    expect(canonicalizeWikimediaMetadata("&amp;lt;b&amp;gt;", 20)).toBe("&lt;b&gt;");
  });

  it("omits on timeout, fetch and API failures, malformed payloads, or no pages without retrying", async () => {
    vi.useFakeTimers();
    const timeoutFetch = vi.fn((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }));
    vi.stubGlobal("fetch", timeoutFetch);
    const timedLookup = new WikimediaAdapter().search(LOOKUP);
    await vi.advanceTimersByTimeAsync(WIKIMEDIA_TIMEOUT_MS);
    await expect(timedLookup).resolves.toEqual([]);
    expect(timeoutFetch).toHaveBeenCalledOnce();
    vi.useRealTimers();

    const failures: readonly (() => Promise<Response>)[] = [
      () => Promise.reject(new Error("offline")),
      () => Promise.resolve(apiResponse([], 503)),
      () => Promise.resolve(new Response("{", { status: 200 })),
      () => Promise.resolve(new Response(JSON.stringify({ error: { code: "badrequest" } }), { status: 200 })),
      () => Promise.resolve(new Response(JSON.stringify({ batchcomplete: true }), { status: 200 })),
      () => Promise.resolve(apiResponse([])),
    ];
    for (const failure of failures) {
      const fetchMock = vi.fn(failure);
      vi.stubGlobal("fetch", fetchMock);
      expect(await new WikimediaAdapter().search(LOOKUP)).toEqual([]);
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  });

  it("rejects oversized Commons responses before unbounded JSON parsing", async () => {
    for (const response of [
      new Response("{}", {
        headers: { "Content-Length": String(MAX_WIKIMEDIA_RESPONSE_BYTES + 1) },
      }),
      new Response("x".repeat(MAX_WIKIMEDIA_RESPONSE_BYTES + 1)),
    ]) {
      const fetchMock = vi.fn().mockResolvedValue(response);
      vi.stubGlobal("fetch", fetchMock);
      expect(await new WikimediaAdapter().search(LOOKUP)).toEqual([]);
      expect(fetchMock).toHaveBeenCalledOnce();
    }
  });

  it("rejects unsupported media, low resolution, and extreme crops", async () => {
    for (const options of [
      { mime: "image/gif" },
      { mime: "image/svg+xml" },
      { width: 0 },
      { width: 9000, height: 1001 },
      { width: 1280, height: 20 },
      { width: 400, height: 239 },
      { width: 240, height: 399 },
      { width: 399, height: 399 },
      { width: 961, height: 240 },
    ] satisfies readonly PageOptions[]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([page(options)])));
      expect(await new WikimediaAdapter().search(LOOKUP)).toEqual([]);
    }

    for (const options of [
      { width: 400, height: 240 },
      { width: 240, height: 400 },
      { width: 960, height: 240 },
    ] satisfies readonly PageOptions[]) {
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(apiResponse([page(options)])));
      expect((await new WikimediaAdapter().search(LOOKUP)).map((candidate) => candidate.sourceUrl))
        .toEqual(["https://commons.wikimedia.org/wiki/File:Doric_columns.jpg"]);
    }
  });
});

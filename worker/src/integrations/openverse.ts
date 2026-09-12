import { formatPhotoCaption } from "../domain/formatting";
import { isSensitiveVisualText, isValidVisualDescription, isValidVisualQuery } from "../domain/visual-enrichment";
import { readBoundedJson } from "./image-http";
import type { ImageLookupRequest, ImageSearchCandidate } from "./image-types";
import { canonicalizeWikimediaMetadata } from "./wikimedia";

const ENDPOINT = "https://api.openverse.org/v1/images/";
const RESULT_LIMIT = 8;
const TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 1_048_576;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CC_VERSIONS: Readonly<Record<string, true>> = {
  "1.0": true, "2.0": true, "2.5": true, "3.0": true, "4.0": true,
};

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown, limit: number): string | null {
  if (typeof value !== "string" || value.length > 20_000) return null;
  const cleaned = canonicalizeWikimediaMetadata(value, limit + 1);
  return cleaned.length > 0 && Array.from(cleaned).length <= limit ? cleaned : null;
}

/** Landing links are displayed only; media is always fetched through Openverse's fixed proxy. */
function landingUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 500) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/u.test(url.hostname) ||
        /(?:^|\.)(?:localhost|local|internal|test|invalid)$/u.test(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}

function license(value: Record<string, unknown>): { name: string; url: string } | null {
  const code = value.license;
  const version = value.license_version;
  let name: string;
  let url: string;
  if ((code === "by" || code === "by-sa") && typeof version === "string" && Object.hasOwn(CC_VERSIONS, version)) {
    name = `CC ${code.toUpperCase()} ${version}`;
    url = `https://creativecommons.org/licenses/${code}/${version}/`;
  } else if ((code === "cc0" || code === "pdm") && version === "1.0") {
    name = code === "cc0" ? "CC0 1.0" : "Public Domain Mark 1.0";
    url = `https://creativecommons.org/publicdomain/${code === "cc0" ? "zero" : "mark"}/1.0/`;
  } else {
    return null;
  }
  // Do not infer permission from a search filter or an unrecognized license URL.
  if (value.license_url !== url && value.license_url !== url.replace("https:", "http:")) return null;
  return { name, url };
}

function parseCandidate(value: unknown, request: ImageLookupRequest): ImageSearchCandidate | null {
  const item = object(value);
  if (item === null || typeof item.id !== "string" || !UUID.test(item.id) || item.mature !== false) return null;
  if (item.unstable__sensitivity !== undefined &&
      (!Array.isArray(item.unstable__sensitivity) || item.unstable__sensitivity.length !== 0)) return null;
  const width = item.width;
  const height = item.height;
  if (typeof width !== "number" || typeof height !== "number" ||
      !Number.isInteger(width) || !Number.isInteger(height) ||
      Math.min(width, height) < 240 || Math.max(width, height) < 400 ||
      width + height > 10_000 || Math.max(width, height) / Math.min(width, height) > 4) return null;
  const title = text(item.title, 240);
  const creator = text(item.creator, 240);
  const source = text(item.source, 80);
  const sourceUrl = landingUrl(item.foreign_landing_url);
  const permission = license(item);
  if (title === null || source === null || sourceUrl === null || permission === null ||
      ((item.license === "by" || item.license === "by-sa") && creator === null)) return null;
  if (!Array.isArray(item.tags) || item.tags.length > 100) return null;
  const tags: string[] = [];
  for (const tag of item.tags) {
    const name = text(object(tag)?.name, 120);
    if (name === null || isSensitiveVisualText(name)) return null;
    tags.push(name);
  }
  if (isSensitiveVisualText(title)) return null;
  const description = tags.join(", ").slice(0, 500);
  const caption = formatPhotoCaption({
    imageDescription: request.intent.description,
    creator,
    credit: title,
    licenseName: permission.name,
    licenseUrl: permission.url,
    sourceUrl,
    sourceName: `${source} (via Openverse)`,
  });
  if (caption === null) return null;
  return {
    // Never forward arbitrary catalogue URLs to the model or Telegram. This endpoint
    // serves the catalogued work itself, compressed, without redirecting to its host.
    photoUrl: `${ENDPOINT}${item.id}/thumb/?full_size=true&compressed=true`,
    sourceUrl,
    caption,
    title,
    description,
  };
}

/** Searches openly licensed photographs and illustrations across Openverse's catalogues. */
export class OpenverseAdapter {
  async search(request: ImageLookupRequest): Promise<ImageSearchCandidate[]> {
    if (!isValidVisualQuery(request.intent.query) || !isValidVisualDescription(request.intent.description) ||
        [request.displayText, request.sense.definition, request.sense.exampleSentence,
          request.intent.query, request.intent.description].some(isSensitiveVisualText)) return [];
    const url = new URL(ENDPOINT);
    url.searchParams.set("q", request.intent.query);
    url.searchParams.set("page_size", String(RESULT_LIMIT));
    url.searchParams.set("license", "by,by-sa,cc0,pdm");
    url.searchParams.set("mature", "false");
    url.searchParams.set("filter_dead", "true");
    // Commons is searched directly; reserve this pool for independent catalogues.
    url.searchParams.set("excluded_source", "wikimedia");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(url.href, {
        headers: { Accept: "application/json", "User-Agent": "HermesVocabularyCompanion/1.0 (https://vocab.ryanmuenker.com)" },
        redirect: "manual",
        signal: controller.signal,
      });
      if (!response.ok) return [];
      const payload = object(await readBoundedJson(response, MAX_RESPONSE_BYTES));
      if (!Array.isArray(payload?.results) || payload.results.length > RESULT_LIMIT) return [];
      const candidates: ImageSearchCandidate[] = [];
      for (const item of payload.results) {
        const candidate = parseCandidate(item, request);
        if (candidate !== null) candidates.push(candidate);
      }
      return candidates;
    } catch {
      return [];
    } finally {
      clearTimeout(timeout);
    }
  }
}

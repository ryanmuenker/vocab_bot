import { VisualCategory } from "./models";
import type { SenseCard, VisualIntent } from "./models";
import { caseFold, trimPythonWhitespace } from "./normalization";

export const MAX_VISUAL_QUERY_LENGTH = 120;
export const MAX_VISUAL_DESCRIPTION_LENGTH = 240;

const ALLOWED_VISUAL_CATEGORIES: Record<string, VisualCategory> = {
  [VisualCategory.PLANT]: VisualCategory.PLANT,
  [VisualCategory.ANIMAL]: VisualCategory.ANIMAL,
  [VisualCategory.ARCHITECTURE]: VisualCategory.ARCHITECTURE,
  [VisualCategory.OBJECT]: VisualCategory.OBJECT,
  [VisualCategory.MATERIAL]: VisualCategory.MATERIAL,
  [VisualCategory.PLACE]: VisualCategory.PLACE,
  [VisualCategory.GARMENT]: VisualCategory.GARMENT,
  [VisualCategory.FOOD]: VisualCategory.FOOD,
  [VisualCategory.VEHICLE]: VisualCategory.VEHICLE,
  [VisualCategory.INSTRUMENT]: VisualCategory.INSTRUMENT,
  [VisualCategory.LANDFORM]: VisualCategory.LANDFORM,
};

const BLOCKED_CLASS_MARKERS = {
  "medical/anatomy": [
    "paraphimosis", "medical", "medicine", "disease", "disorder", "syndrome",
    "anatomy", "anatomical", "pathology", "pathological", "diagnosis", "symptom",
    "infection", "lesion", "genital", "genitals", "penis", "penile", "foreskin",
    "vagina", "vaginal", "vulva", "uterus", "uterine", "testicle", "testicular",
    "rectum", "rectal", "anus",
  ],
  sexual: [
    "sex", "sexual", "sexuality", "sexually", "intercourse", "erotic", "porn",
    "pornography", "pornographic", "nude", "nudity", "naked", "masturbation",
    "orgasm", "adult content", "adult media", "sexually explicit",
  ],
  gore: [
    "gore", "gory", "gruesome", "corpse", "carcass", "dismembered", "severed",
    "blood", "bloody",
  ],
  injury: [
    "injury", "injured", "wound", "wounded", "trauma", "traumatic", "fracture",
    "fractured", "bleeding",
  ],
  procedure: [
    "surgery", "surgical", "incision", "excision", "amputation",
  ],
};

const BLOCKED_TOKEN_PREFIXES = [
  "medic", "anatom", "patholog", "diagnos", "symptom", "infect", "lesion",
  "genital", "penis", "penile", "vagin", "vulv", "uter", "testicul", "rectal",
  "clinic", "hospital", "physician", "surgeon", "surg", "incision", "excision",
  "amput", "cathet", "scalpel", "syring", "inject", "biops", "endoscop",
  "sexual", "porn", "erotic", "nudist", "masturb", "orgasm",
  "injur", "wound", "trauma", "fractur", "bleed", "bloodshed", "bloodstain", "corpse",
] as const;

const BLOCKED_MARKERS = Object.values(BLOCKED_CLASS_MARKERS).flat();
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
const LITERAL_QUERY = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} '\u2019-]*$/u;
const QUERY_OPERATORS: Record<string, true> = { and: true, or: true, not: true };

const NOUN_PART_OF_SPEECH =
  /^(?:(?:common|proper|countable|uncountable|count|mass|collective|plural|singular|concrete) )?noun(?: phrase)?(?: \((?:countable|uncountable|plural|singular)\))?$/u;
const NON_TANGIBLE_HEAD =
  /\b(?:abstraction|concept|idea|relation|relationship|aspect|factor|quality|characteristic|attribute|property|state|condition|feeling|emotion|trait|ability|capacity|tendency|behaviou?r|conduct|action|act|activity|event|occasion|ceremony|process|procedure|practice|method|technique|manner|way|style|hue|colou?r|shade|tone|abundance|status|rank|role|occupation|profession|person|people|individual|someone|somebody|man|woman|worker|craftsman|artisan|group|crowd)\b/u;
const RELATIONAL_HEAD = /\b(?:component|part|element|member)s?\b/u;
const GENERIC_RELATIONAL_TARGET =
  /\b(?:of|in|within|forming|making up)\s+(?:(?:a|an|the|any|some|larger|greater|other|complex|organized)\s+)*(?:something|anything|whole|system|group|organization|body|mixture|entity|thing)\b/u;

/**
 * Rejects clearly ineligible senses before semantic model selection. This is not
 * proof that a noun names a recognizable referent: the model must check that too.
 * Inspect the defining head, not examples or an object's uses and surroundings.
 */
export function isTangibleVisualSense(sense: SenseCard): boolean {
  if (!NOUN_PART_OF_SPEECH.test(caseFold(normalizeText(sense.partOfSpeech))) ||
      CONTROL_CHARACTERS.test(sense.definition)) return false;
  const definition = searchableText(sense.definition);
  if (definition.length === 0) return false;
  const head = definition.split(
    /\b(?:used|using|made|designed|intended|serving|worn|found|occurring|executed|consisting|composed|that|which|who|whose|with|for|of|in|on|at|by|from|to|during)\b/u,
    1,
  )[0]!;
  if (head.trim().length === 0 || NON_TANGIBLE_HEAD.test(head)) return false;
  // A part of a sundial may be a named object; a part of "something" is only a relation.
  return !RELATIONAL_HEAD.test(head) ||
    (head !== definition && !GENERIC_RELATIONAL_TARGET.test(definition));
}

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function normalizeText(value: string): string {
  return trimPythonWhitespace(value.normalize("NFKC")).replace(/\p{White_Space}+/gu, " ");
}

function searchableText(value: string): string {
  return caseFold(value.normalize("NFKC"))
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function containsMarker(text: string, markers: readonly string[]): boolean {
  const padded = ` ${searchableText(text)} `;
  return markers.some((marker) => padded.includes(` ${marker} `));
}

function containsBlockedPrefix(text: string): boolean {
  const tokens = searchableText(text).split(" ");
  return tokens.some((token) =>
    BLOCKED_TOKEN_PREFIXES.some((prefix) => token.startsWith(prefix))
  );
}

export function isSensitiveVisualText(value: string): boolean {
  return CONTROL_CHARACTERS.test(value) ||
    containsMarker(value, BLOCKED_MARKERS) ||
    containsBlockedPrefix(value);
}

export function isValidVisualQuery(value: string): boolean {
  if (CONTROL_CHARACTERS.test(value)) return false;
  const normalized = normalizeText(value);
  if (codePointLength(normalized) < 1 ||
      codePointLength(normalized) > MAX_VISUAL_QUERY_LENGTH ||
      !LITERAL_QUERY.test(normalized)) return false;
  const words = searchableText(normalized).split(" ");
  return !words.some((word) => Object.hasOwn(QUERY_OPERATORS, word));
}

export function isValidVisualDescription(value: string): boolean {
  if (CONTROL_CHARACTERS.test(value)) return false;
  const normalized = normalizeText(value);
  return codePointLength(normalized) >= 1 &&
    codePointLength(normalized) <= MAX_VISUAL_DESCRIPTION_LENGTH;
}

/**
 * Validates the selected sense and proposed depiction, not unrelated senses.
 * A null result is intentionally indistinguishable from an omitted descriptor.
 */
export function validateVisualIntent(
  displayText: string,
  senses: readonly SenseCard[],
  candidate: unknown,
): VisualIntent | null {
  const value = object(candidate);
  if (value === null || !exactKeys(value, ["sense_index", "category", "query", "description"])) {
    return null;
  }
  if (typeof value.sense_index !== "number" || !Number.isInteger(value.sense_index) ||
      value.sense_index < 0 || value.sense_index >= senses.length ||
      typeof value.category !== "string" || !Object.hasOwn(ALLOWED_VISUAL_CATEGORIES, value.category) ||
      typeof value.query !== "string" || typeof value.description !== "string") {
    return null;
  }

  const category = ALLOWED_VISUAL_CATEGORIES[value.category]!;
  if (!isValidVisualQuery(value.query) || !isValidVisualDescription(value.description)) return null;
  const query = normalizeText(value.query);
  const description = normalizeText(value.description);

  const referencedSense = senses[value.sense_index]!;
  if (!isTangibleVisualSense(referencedSense)) return null;
  const policyTexts = [
    displayText,
    referencedSense.partOfSpeech,
    referencedSense.definition,
    referencedSense.exampleSentence,
    query,
    description,
  ];
  if (policyTexts.some(isSensitiveVisualText)) return null;

  return {
    senseIndex: value.sense_index,
    category,
    query,
    description,
  };
}

/** Stable persisted representation shared by capture and backfill. */
export function encodeVisualIntent(intent: VisualIntent): string {
  return JSON.stringify(intent);
}

/** Decode persisted transient intent through the same rejection-only policy. */
export function decodeVisualIntent(
  displayText: string,
  senses: readonly SenseCard[],
  serialized: string,
): VisualIntent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return null;
  }
  const value = object(parsed);
  if (value === null || !exactKeys(value, ["senseIndex", "category", "query", "description"])) {
    return null;
  }
  return validateVisualIntent(displayText, senses, {
    sense_index: value.senseIndex,
    category: value.category,
    query: value.query,
    description: value.description,
  });
}

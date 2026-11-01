import { describe, expect, it } from "vitest";

import { CaptureOperation, EntryTextStatus, VisualCategory } from "../src/domain/models";
import type { CaptureCommand, SenseCard } from "../src/domain/models";
import {
  MAX_ENTRY_TEXT_LENGTH,
  MAX_PART_OF_SPEECH_LENGTH,
  MAX_SENSE_COUNT,
  MAX_SENSE_TEXT_LENGTH,
  MAX_SOURCE_CONTEXT_LENGTH,
  caseFold,
  normalizeEntryText,
  normalizeSenseIdentity,
  parseCaptureMessage,
  prepareCaptureCommand,
  validateSenseCards,
} from "../src/domain/normalization";
import {
  MAX_VISUAL_DESCRIPTION_LENGTH,
  MAX_VISUAL_QUERY_LENGTH,
  decodeVisualIntent,
  encodeVisualIntent,
  isTangibleVisualSense,
  validateVisualIntent,
} from "../src/domain/visual-enrichment";
import { classifyWrongAnswer, ReplayCorrectionKind } from "../src/domain/replay";

const ASTER_SENSES: readonly SenseCard[] = [{
  partOfSpeech: "noun",
  definition: "A flowering plant with daisy-like blossoms.",
  exampleSentence: "Purple asters flowered beside the path.",
}];

const OBJECT_SENSES: readonly SenseCard[] = [{
  partOfSpeech: "noun",
  definition: "A small carved object.",
  exampleSentence: "The object was displayed.",
}];

describe("visual enrichment policy", () => {
  it("accepts the dominant plant sense of aster", () => {
    expect(validateVisualIntent("aster", ASTER_SENSES, {
      sense_index: 0,
      category: "plant",
      query: "aster flowering plant",
      description: "Purple flowers on an aster plant.",
    })).toMatchObject({
      senseIndex: 0,
      category: VisualCategory.PLANT,
    });
  });

  it("allows physical artwork but rejects style categories and technique senses", () => {
    const senses: readonly SenseCard[] = [
      {
        partOfSpeech: "noun",
        definition:
          "A painting or drawing executed mainly in shades of gray to imitate sculpture or create a monochromatic effect.",
        exampleSentence: "The museum displayed a delicate grisaille of classical figures.",
      },
      {
        partOfSpeech: "noun",
        definition:
          "A decorative technique using monochrome tones, especially in mural, stained-glass, or architectural painting.",
        exampleSentence:
          "The chapel windows use grisaille to suggest stone tracery and sculpted relief.",
      },
    ];

    const candidate = {
      sense_index: 0,
      category: "object",
      query: "grisaille painting",
      description: "A monochromatic grisaille painting executed in shades of gray.",
    };
    expect(validateVisualIntent("grisaille", senses, candidate)).toMatchObject({
      senseIndex: 0,
      category: VisualCategory.OBJECT,
    });
    expect(validateVisualIntent("grisaille", senses, {
      ...candidate, category: "visual style",
    })).toBeNull();
    expect(validateVisualIntent("grisaille", senses, {
      ...candidate, sense_index: 1,
    })).toBeNull();
  });

  it("accepts a selected referent even when another sense depicts something unrelated", () => {
    const craneSenses: readonly SenseCard[] = [
      {
        partOfSpeech: "noun",
        definition: "A tall wading bird with a long neck.",
        exampleSentence: "A crane stood in the marsh.",
      },
      {
        partOfSpeech: "noun",
        definition: "A large machine used for lifting heavy objects.",
        exampleSentence: "The crane lifted the beam.",
      },
    ];
    const candidate = {
      sense_index: 0,
      category: "animal",
      query: "crane bird",
      description: "A tall crane bird standing in water.",
    };
    expect(validateVisualIntent("crane", craneSenses, candidate)).toMatchObject({
      senseIndex: 0,
      category: VisualCategory.ANIMAL,
      query: "crane bird",
    });
  });

  it("keeps medical, explicit, and graphic selected content text-only", () => {
    const neutralObjectSense = OBJECT_SENSES;
    expect(validateVisualIntent("paraphimosis", neutralObjectSense, {
      sense_index: 0,
      category: "object",
      query: "carved object",
      description: "A small carved object.",
    })).toBeNull();
    expect(validateVisualIntent("token", [{
      ...neutralObjectSense[0]!,
      definition: "An object used during a surgical procedure.",
    }], {
      sense_index: 0,
      category: "object",
      query: "carved object",
      description: "A small carved object.",
    })).toBeNull();
    expect(validateVisualIntent("scalpel", [{
      ...neutralObjectSense[0]!,
      definition: "A small sharp knife used by a surgeon.",
    }], {
      sense_index: 0,
      category: "object",
      query: "scalpel tool",
      description: "A scalpel object tool.",
    })).toBeNull();
    expect(validateVisualIntent("porn", neutralObjectSense, {
      sense_index: 0,
      category: "object",
      query: "adult visual media",
      description: "A sexually explicit visual object.",
    })).toBeNull();
    expect(validateVisualIntent("token", neutralObjectSense, {
      sense_index: 0,
      category: "object",
      query: "medical object",
      description: "A small carved object.",
    })).toBeNull();
    expect(validateVisualIntent("token", neutralObjectSense, {
      sense_index: 0,
      category: "object",
      query: "carved object",
      description: "An object beside an injured body.",
    })).toBeNull();
  });

  it("checks safety only within the selected sense and its proposed depiction", () => {
    const senses: readonly SenseCard[] = [
      {
        partOfSpeech: "noun",
        definition: "A shoot joined to another growing stem so that the two grow together.",
        exampleSentence: "The graft produced fruit the following year.",
      },
      {
        partOfSpeech: "noun",
        definition: "Living tissue moved in a surgical procedure.",
        exampleSentence: "The surgeon examined the graft.",
      },
    ];
    const visual = {
      sense_index: 0,
      category: "plant",
      query: "grafted fruit tree",
      description: "A joined shoot on a fruit tree illustrates the botanical sense of graft.",
    };
    expect(validateVisualIntent("graft", senses, visual)).toMatchObject({
      senseIndex: 0,
      category: VisualCategory.PLANT,
    });
    expect(validateVisualIntent("graft", senses, { ...visual, sense_index: 1 })).toBeNull();
  });

  it.each([
    ["constituent", "noun", "A component or part of something."],
    ["constituent", "noun", "An element forming a larger whole."],
    ["sumptuous", "adjective", "Splendid and expensive-looking."],
    ["impetuous", "adjective", "Acting quickly without thought."],
    ["nudge", "verb", "To push someone or something gently."],
    ["nudge", "noun", "The action of pushing someone or something gently."],
    ["blacksmith", "noun", "A person whose occupation is forging objects from iron."],
    ["procession", "noun", "An organized group of people moving together during an event."],
    ["wealth", "noun", "An abundance of valuable possessions or money."],
    ["ochre", "noun", "A yellowish-brown color."],
  ])("rejects %s (%s) even when an object image is proposed", (term, partOfSpeech, definition) => {
    const sense = { partOfSpeech, definition, exampleSentence: "An object was visible." };
    expect(isTangibleVisualSense(sense)).toBe(false);
    expect(validateVisualIntent(term, [sense], {
      sense_index: 0,
      category: "object",
      query: "bicycle gear",
      description: "A metal gear from a bicycle.",
    })).toBeNull();
  });

  it.each([
    ["gnomon", "noun", "The raised part of a sundial that casts a shadow.", "instrument"],
    ["rotunda", "noun", "A circular room or building, often covered by a dome.", "architecture"],
    ["sanicle", "noun", "A woodland plant with small flowers in compact heads.", "plant"],
    ["armillary sphere", "noun phrase", "An astronomical instrument made of graduated rings.", "instrument"],
    ["ochre", "noun", "An earthy pigment used to impart a yellowish-brown color.", "material"],
    ["sextant", "noun", "An instrument for measuring angles between distant objects.", "instrument"],
    ["retort", "noun", "A glass device used in a process of distillation.", "object"],
  ])("allows the tangible %s sense without vetoing incidental uses", (term, partOfSpeech, definition, category) => {
    const sense = {
      partOfSpeech,
      definition,
      exampleSentence: "The worker used it during a ceremony and described its style.",
    };
    expect(isTangibleVisualSense(sense)).toBe(true);
    expect(validateVisualIntent(term, [sense], {
      sense_index: 0,
      category,
      query: term,
      description: definition,
    })).toMatchObject({ senseIndex: 0, query: term });
  });

  it("rejects malformed, unbounded, and search-operator metadata", () => {
    const valid = {
      sense_index: 0,
      category: "plant",
      query: "aster flowering plant",
      description: "Purple flowers on an aster plant.",
    };
    expect(validateVisualIntent("aster", ASTER_SENSES, valid)).not.toBeNull();
    for (const invalid of [
      { ...valid, extra: true },
      { ...valid, sense_index: [0, 1] },
      { ...valid, query: "incategory:Plants aster" },
      { ...valid, query: "aster OR daisy" },
      { ...valid, query: "aster\nflowers" },
      { ...valid, query: "a".repeat(MAX_VISUAL_QUERY_LENGTH + 1) },
      { ...valid, description: "a".repeat(MAX_VISUAL_DESCRIPTION_LENGTH + 1) },
    ]) {
      expect(validateVisualIntent("aster", ASTER_SENSES, invalid)).toBeNull();
    }
    expect(validateVisualIntent("aster", [{
      ...ASTER_SENSES[0]!,
      definition: "A\u0000 flowering plant.",
    }], valid)).toBeNull();
  });

  it("round-trips transient intent through the domain-owned persisted representation", () => {
    const intent = validateVisualIntent("aster", ASTER_SENSES, {
      sense_index: 0,
      category: "plant",
      query: "aster flowering plant",
      description: "Purple flowers on an aster plant.",
    })!;
    const serialized = encodeVisualIntent(intent);

    expect(decodeVisualIntent("aster", ASTER_SENSES, serialized)).toEqual(intent);
    expect(decodeVisualIntent("aster", ASTER_SENSES, "{")).toBeNull();
    expect(decodeVisualIntent(
      "aster",
      ASTER_SENSES,
      JSON.stringify({ ...intent, extra: true }),
    )).toBeNull();
  });
});

describe("Python-compatible vocabulary identity", () => {
  it("performs full Unicode case folding", () => {
    expect(caseFold("Straße")).toBe("strasse");
    expect(caseFold("Σίσυφος")).toBe(caseFold("σίσυφοσ"));
    expect(caseFold("ς")).toBe(caseFold("σ"));
  });

  it("applies NFKC, preserves inner display whitespace, and collapses identity whitespace", () => {
    expect(normalizeEntryText("  Ｐｒｏ\t  Forma  ")).toEqual({
      status: EntryTextStatus.VALID,
      displayText: "Pro\t  Forma",
      normalizedText: "pro forma",
    });
    expect(normalizeEntryText("  re\u0301sume\u0301  ")).toEqual({
      status: EntryTextStatus.VALID,
      displayText: "résumé",
      normalizedText: "résumé",
    });
    expect(normalizeSenseIdentity(" NOUN\t", " same   definition ")).toEqual([
      "noun",
      "same definition",
    ]);
  });

  it("uses Python whitespace semantics for outer trim and identity collapse", () => {
    expect(normalizeEntryText("\u001c Pro\u001dForma \u001f")).toEqual({
      status: EntryTextStatus.VALID,
      displayText: "Pro\u001dForma",
      normalizedText: "pro forma",
    });
  });

  it("enforces the 500-code-point display limit, including astral characters", () => {
    const astral = "🧠";
    expect(MAX_ENTRY_TEXT_LENGTH).toBe(500);
    expect(normalizeEntryText(astral.repeat(500)).status).toBe(EntryTextStatus.VALID);
    expect(normalizeEntryText(astral.repeat(501))).toEqual({
      status: EntryTextStatus.TOO_LONG,
    });
    expect(normalizeEntryText(" \t ")).toEqual({ status: EntryTextStatus.EMPTY });
  });
});

describe("capture parsing and sense validation", () => {
  it("parses the first line as display text and preserves trimmed multiline context", () => {
    expect(parseCaptureMessage("  Pro Forma  \n  Used in finance.\nSecond line.  ")).toEqual({
      displayText: "Pro Forma",
      context: "Used in finance.\nSecond line.",
    });
    expect(parseCaptureMessage("/test")).toBeNull();
    expect(parseCaptureMessage("   ")).toBeNull();
  });

  it("accepts 1 and 20 senses in input order and trims stored fields", () => {
    const one = validateSenseCards([
      { partOfSpeech: " noun ", definition: " meaning ", exampleSentence: " example " },
    ]);
    expect(one).toEqual({
      valid: true,
      cards: [{ partOfSpeech: "noun", definition: "meaning", exampleSentence: "example" }],
    });

    const twenty = validateSenseCards(
      Array.from({ length: MAX_SENSE_COUNT }, (_, index) => ({
        partOfSpeech: "noun",
        definition: `definition ${index}`,
        exampleSentence: `example ${index}`,
      })),
    );
    expect(twenty.valid).toBe(true);
    if (twenty.valid) {
      expect(twenty.cards.map((card) => card.definition)).toEqual(
        Array.from({ length: MAX_SENSE_COUNT }, (_, index) => `definition ${index}`),
      );
    }
  });

  it("rejects zero and 21 senses", () => {
    expect(validateSenseCards([])).toEqual({ valid: false, reason: "count" });
    expect(
      validateSenseCards(
        Array.from({ length: MAX_SENSE_COUNT + 1 }, (_, index) => ({
          partOfSpeech: "noun",
          definition: `definition ${index}`,
          exampleSentence: "example",
        })),
      ),
    ).toEqual({ valid: false, reason: "count" });
  });

  it("enforces code-point boundaries for all sense fields", () => {
    expect(MAX_PART_OF_SPEECH_LENGTH).toBe(50);
    expect(MAX_SENSE_TEXT_LENGTH).toBe(500);
    expect(
      validateSenseCards([
        {
          partOfSpeech: "🧠".repeat(50),
          definition: "🧠".repeat(500),
          exampleSentence: "🧠".repeat(500),
        },
      ]).valid,
    ).toBe(true);

    for (const card of [
      { partOfSpeech: "x".repeat(51), definition: "definition", exampleSentence: "example" },
      { partOfSpeech: "noun", definition: "x".repeat(501), exampleSentence: "example" },
      { partOfSpeech: "noun", definition: "definition", exampleSentence: "x".repeat(501) },
      { partOfSpeech: "", definition: "definition", exampleSentence: "example" },
    ]) {
      expect(validateSenseCards([card])).toEqual({ valid: false, reason: "card" });
    }
  });

  it("rejects duplicate normalized part-of-speech and definition independent of example", () => {
    expect(
      validateSenseCards([
        { partOfSpeech: " noun ", definition: " Same definition ", exampleSentence: "first" },
        { partOfSpeech: "NOUN", definition: "same   definition", exampleSentence: "second" },
      ]),
    ).toEqual({ valid: false, reason: "duplicate" });
  });

  it("validates every card before checking duplicate identities", () => {
    expect(
      validateSenseCards([
        { partOfSpeech: "noun", definition: "same", exampleSentence: "first" },
        { partOfSpeech: "NOUN", definition: "same", exampleSentence: "second" },
        { partOfSpeech: "noun", definition: "valid", exampleSentence: "" },
      ]),
    ).toEqual({ valid: false, reason: "card" });
  });
  it("prepares commands with trimmed context and enforces operation shape", () => {
    expect(MAX_SOURCE_CONTEXT_LENGTH).toBe(2_000);
    expect(
      prepareCaptureCommand({
        displayText: " Pro Forma ",
        operation: CaptureOperation.NEW_ENTRY,
        card: {
          partOfSpeech: " noun ",
          definition: " definition ",
          exampleSentence: " example ",
        },
        sourceContext: ` ${"c".repeat(MAX_SOURCE_CONTEXT_LENGTH)} `,
        matchingSenseId: null,
      }),
    ).toEqual({
      displayText: "Pro Forma",
      normalizedText: "pro forma",
      operation: CaptureOperation.NEW_ENTRY,
      card: {
        partOfSpeech: "noun",
        definition: "definition",
        exampleSentence: "example",
      },
      sourceContext: "c".repeat(MAX_SOURCE_CONTEXT_LENGTH),
      matchingSenseId: null,
    });
    expect(
      prepareCaptureCommand({
        displayText: "bank",
        operation: CaptureOperation.EXISTING_SENSE,
        card: null,
        sourceContext: null,
        matchingSenseId: 4,
      }),
    ).toEqual({
      displayText: "bank",
      normalizedText: "bank",
      operation: CaptureOperation.EXISTING_SENSE,
      card: null,
      sourceContext: null,
      matchingSenseId: 4,
    });
    expect(
      prepareCaptureCommand({
        displayText: "bank",
        operation: CaptureOperation.NEW_ENTRY,
        card: { partOfSpeech: "noun", definition: "definition", exampleSentence: "example" },
        sourceContext: "x".repeat(MAX_SOURCE_CONTEXT_LENGTH + 1),
        matchingSenseId: null,
      }),
    ).toBeNull();
    expect(
      prepareCaptureCommand({
        displayText: "bank",
        operation: CaptureOperation.EXISTING_SENSE,
        card: null,
        sourceContext: null,
        matchingSenseId: null,
      }),
    ).toBeNull();
  });

  it("exports exact serializable values as nominal operation instances", () => {
    expect([
      CaptureOperation.NEW_ENTRY.value,
      CaptureOperation.NEW_SENSE.value,
      CaptureOperation.EXISTING_SENSE.value,
    ]).toEqual(["new_entry", "new_sense", "existing_sense"]);
    expect(CaptureOperation.NEW_ENTRY.toString()).toBe("new_entry");
    expect(CaptureOperation.NEW_ENTRY).not.toBe(CaptureOperation.NEW_SENSE);
  });

  it("rejects raw string operations from untyped input", () => {
    const rawCommand = {
      displayText: "bank",
      operation: "new_entry",
      card: { partOfSpeech: "noun", definition: "definition", exampleSentence: "example" },
      sourceContext: null,
      matchingSenseId: null,
    } as unknown as CaptureCommand;

    expect(prepareCaptureCommand(rawCommand)).toBeNull();
  });

});

describe("classifyWrongAnswer", () => {
  const classify = (answer: string, displayText: string, direction: "forward" | "reverse" = "reverse") =>
    classifyWrongAnswer({
      direction,
      answer,
      displayText,
      savedAnswers: new Set(["accommodate", "affect", "effect", "cat"]),
    });

  it("scales forgiven typos with the saved entry's length", () => {
    expect(classify("cot", "cat")).toBeNull();
    expect(classify("efect", "effect")).toBe(ReplayCorrectionKind.MISSPELLING);
    expect(classify("eefcct", "effect")).toBeNull();
    expect(classify("acomodate", "accommodate")).toBe(ReplayCorrectionKind.MISSPELLING);
    expect(classify("acomodat", "accommodate")).toBeNull();
    // Adjacent swaps are one typo, and punctuation and case are ignored.
    expect(classify("Acocmmodate!", "accommodate")).toBe(ReplayCorrectionKind.MISSPELLING);
  });

  it("never forgives naming another saved entry or a forward-card answer", () => {
    expect(classify("affect", "effect")).toBeNull();
    expect(classify("efect", "effect", "forward")).toBeNull();
  });

  it("recognizes an effort rating sent as an answer in either direction", () => {
    expect(classify(" Hard ", "effect")).toBe(ReplayCorrectionKind.MISDIRECTED_RATING);
    expect(classify("good", "effect", "forward")).toBe(ReplayCorrectionKind.MISDIRECTED_RATING);
    expect(classify("pretty good", "effect", "forward")).toBeNull();
  });
});

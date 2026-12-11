import { describe, expect, it } from "vitest";
import { normalizeAonarrCustomFormat, normalizeArrCustomFormat } from "./format-normalizer.js";
import { evaluateFormat } from "./formats.js";
import { parseRelease } from "./parser.js";

describe("Aonarr fixed raw-title flag predicates", () => {
  const predicates = {
    proper: /\bproper\b/i,
    repack: /\brepack\b/i,
    extended: /\bextended\b/i,
    unrated: /\bunrated\b/i,
    imax: /\bimax\b/i,
    directorscut: /\bdirectors?[\s.]?cut\b/i,
  };
  for (const [flag, predicate] of Object.entries(predicates)) {
    it(`preserves ${flag} raw boundaries, case and absence under negation`, () => {
      const titles = [
        "",
        "Film",
        flag,
        flag.toUpperCase(),
        `Film.${flag}-GROUP`,
        `Film_${flag}`,
        `${flag}_Film`,
        `x${flag}`,
        `${flag}x`,
        `é${flag}é`,
        "REPACK",
        "DIRECTORſCUT",
        "DIRECTORSCUT",
        "Director.Cut",
        "Directors Cut",
        "Director\u00a0Cut",
        "Director\u2028Cut",
        "Director\ufeffCut",
        "Director\u0085Cut",
        "Director  Cut",
        "Directors-Cut",
      ];
      for (const negate of [false, true]) {
        const normalized = normalizeAonarrCustomFormat([
          { type: "releaseFlags", flags: [flag], negate },
        ]);
        expect(normalized.unsupported).toEqual([]);
        for (const raw of titles) {
          expect(
            evaluateFormat(normalized.spec!, parseRelease(raw), raw, null),
            `${flag}: ${JSON.stringify(raw)} negate=${negate}`
          ).toMatchObject({ valid: true, matched: negate !== predicate.test(raw) });
        }
      }
    });
  }
  it("negates the whole any-flag group, rejects empty and unknown flags without partial mappings", () => {
    const result = normalizeAonarrCustomFormat([
      { type: "releaseFlags", flags: ["proper", "extended"], negate: true },
    ]);
    for (const [raw, matched] of [
      ["Film", true],
      ["Film.PROPER", false],
      ["Film.EXTENDED", false],
    ] as const)
      expect(evaluateFormat(result.spec!, parseRelease(raw), raw, null)).toMatchObject({
        valid: true,
        matched,
      });
    for (const flags of [[], ["proper", "unknown"], ["toString"]])
      expect(normalizeAonarrCustomFormat([{ type: "releaseFlags", flags }]).spec).toBeNull();
  });
});

describe("unsupported donor facts remain explicit", () => {
  it.each(["radarr", "sonarr"])("preserves the surround repack exception for %s", (sourceApp) => {
    const donorPattern = /(?<!repac)[^0-9][1-4][ .][0-1]|\b(Stereo|Mono)\b/i;
    const normalized = normalizeArrCustomFormat({
      sourceApp,
      specifications: [
        {
          implementation: "ReleaseTitleSpecification",
          negate: true,
          required: true,
          fields: { value: donorPattern.source },
        },
      ],
    });
    expect(normalized.unsupported).toEqual([]);
    for (const title of [
      "a2.0",
      "repacK2.0",
      "REPAC.2.0",
      "Film.repack2.0",
      "Film.repeat2.0",
      "Film.Stereo",
      "Film.Mono",
      "Film.Stereophonic",
      "Film.5.1",
      "Film.repack2.0.x3.1",
      "A\nX4.0",
    ]) {
      expect(evaluateFormat(normalized.spec!, parseRelease(title), title, null)).toMatchObject({
        valid: true,
        matched: !donorPattern.test(title),
      });
    }
  });
  it("maps only the reviewed positive Sonarr English membership condition", () => {
    const condition = { implementation: "LanguageSpecification", required: true };
    const normalize = (fields: object, negate = false) =>
      normalizeArrCustomFormat({
        sourceApp: "sonarr",
        specifications: [{ ...condition, fields, negate }],
      });
    const { spec, unsupported } = normalize({ value: 1, exceptLanguage: false });
    expect(unsupported).toEqual([]);
    for (const [languages, matched] of [
      [["english", "french"], true],
      [["french"], false],
      [[], false],
    ] as const) {
      expect(
        evaluateFormat(spec!, { ...parseRelease("Film"), languages: [...languages] }, "Film", null)
          .matched
      ).toBe(matched);
    }
    for (const fields of [
      { value: 1, exceptLanguage: true },
      { value: -2 },
      { value: 1, exceptLanguage: null },
    ])
      expect(normalize(fields).spec).toBeNull();
    expect(normalize({ value: 1 }, true).spec).toBeNull();
  });
  for (const implementation of [
    "YearSpecification",
    "EditionSpecification",
    "LanguageSpecification",
    "ReleaseTypeSpecification",
    "QualityModifierSpecification",
  ])
    it(`does not approximate ${implementation} including negation`, () => {
      for (const negate of [false, true]) {
        const result = normalizeArrCustomFormat({
          sourceApp: "radarr",
          specifications: [{ implementation, negate, fields: { value: 1 } }],
        });
        expect(result.spec).toBeNull();
        expect(result.unsupported[0]).toMatch(/requires/);
      }
    });
  it("never falls back to an unbounded engine for unsupported donor regex", () => {
    for (const value of ["(?<=Film)PROPER", "(Film)\\1", "(?=Film)Film"])
      expect(
        normalizeArrCustomFormat({
          specifications: [
            { implementation: "ReleaseTitleSpecification", fields: { value }, negate: true },
          ],
        }).spec
      ).toBeNull();
  });
});

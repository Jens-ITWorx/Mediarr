import {
  validateCustomFormatSpec,
  type CFCondition,
  type CFExpression,
  type CustomFormatSpec,
} from "./formats.js";

const surroundRepackException = "(?<!repac)[^0-9][1-4][ .][0-1]|\\b(Stereo|Mono)\\b";
// The prefix is either shorter than "repac", or differs at one of the five
// suffix positions. Keep evaluation on RE2 for this exact donor expression.
const boundedSurroundRepackException =
  "(?:^[\\s\\S]{0,4}|[^r]epac|[^e]pac|[^p]ac|[^a]c|[^c])[^0-9][1-4][ .][0-1]|\\b(Stereo|Mono)\\b";

// Independently implemented behavioral mapping, verified against pinned official sources:
// Radarr 0220f0daa9f68ffa40e5f0fe1ce4f909858ceba4 / Sonarr 70df99d51d45d98c40c9beeabf79724051d881e5
// CustomFormatCalculationService and SpecificationMatchesGroup: AND across implementation types;
// every required member must match, plus at least one member of that type (required counts too).
export function normalizeArrCustomFormat(input: unknown): {
  spec: CustomFormatSpec | null;
  unsupported: string[];
} {
  const unsupported: string[] = [];
  const record = (value: unknown): Record<string, unknown> | null =>
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  const raw = record(input);
  if (!raw || !Array.isArray(raw.specifications) || !raw.specifications.length)
    return { spec: null, unsupported: ["A nonempty specifications array is required"] };
  const groups = new Map<string, { node: CFExpression; required: boolean }[]>();
  for (const [index, entry] of raw.specifications.entries()) {
    const item = record(entry);
    const label = item && typeof item.name === "string" ? item.name : `condition ${index + 1}`;
    try {
      if (!item || typeof item.implementation !== "string") throw Error("missing implementation");
      if (
        [item.required, item.negate].some(
          (value) => value !== undefined && typeof value !== "boolean"
        )
      )
        throw Error("required/negate must be booleans");
      const values = new Map<string, unknown>();
      if (Array.isArray(item.fields))
        for (const field of item.fields) {
          const f = record(field);
          if (!f || typeof f.name !== "string" || values.has(f.name))
            throw Error("malformed or duplicate fields");
          values.set(f.name, f.value);
        }
      else {
        const fields = record(item.fields);
        if (!fields) throw Error("missing fields");
        for (const [key, value] of Object.entries(fields)) values.set(key, value);
      }
      const value = values.get("value");
      let condition: CFCondition;
      let allowedFields = ["value"];
      switch (item.implementation) {
        case "ReleaseTitleSpecification":
        case "ReleaseGroupSpecification":
          if (typeof value !== "string" || !value) throw Error("missing regex");
          condition = {
            type: item.implementation === "ReleaseTitleSpecification" ? "title" : "releaseGroup",
            patterns: [
              item.implementation === "ReleaseTitleSpecification" &&
              (raw.sourceApp === "radarr" || raw.sourceApp === "sonarr") &&
              value === surroundRepackException
                ? boundedSurroundRepackException
                : value,
            ],
          };
          break;
        case "ResolutionSpecification":
          if (typeof value !== "number" || ![480, 576, 720, 1080, 2160].includes(value))
            throw Error("resolution is not supported by the parser");
          condition = { type: "resolution", resolutions: [value] };
          break;
        case "SourceSpecification": {
          const sources =
            raw.sourceApp === "radarr"
              ? ({
                  1: ["cam"],
                  2: ["telesync"],
                  5: ["dvd"],
                  6: ["hdtv", "sdtv"],
                  7: ["webdl"],
                  8: ["webrip"],
                  9: ["bluray", "remux"],
                } as Record<number, string[]>)
              : raw.sourceApp === "sonarr"
                ? ({
                    1: ["hdtv", "sdtv"],
                    3: ["webdl"],
                    4: ["webrip"],
                    5: ["dvd"],
                    6: ["bluray"],
                    7: ["remux"],
                  } as Record<number, string[]>)
                : null;
          if (!sources || typeof value !== "number" || !sources[value])
            throw Error(
              "source enum requires a known donor app and an exactly representable source"
            );
          condition = { type: "source", sources: sources[value]! };
          break;
        }
        case "SizeSpecification": {
          if (raw.sourceApp !== "radarr")
            throw Error("size units require verified donor app context");
          allowedFields = ["min", "max"];
          const min = values.get("min"),
            max = values.get("max");
          if (
            typeof min !== "number" ||
            typeof max !== "number" ||
            min < 0 ||
            max <= min ||
            !Number.isSafeInteger(min * 1024 ** 3) ||
            !Number.isSafeInteger(max * 1024 ** 3) ||
            !Number.isSafeInteger(min * 1024 ** 3 + 1)
          )
            throw Error("size needs ordered bounds with exactly representable integer bytes");
          condition = { type: "size", minBytes: min * 1024 ** 3 + 1, maxBytes: max * 1024 ** 3 };
          break;
        }
        case "YearSpecification":
          throw Error(
            "year matching requires the donor movie-metadata fallback, not only the parsed release year"
          );
        case "EditionSpecification":
          throw Error(
            "edition regex requires the donor parsed edition string; matching the whole title or normalized edition tokens is not equivalent"
          );
        case "LanguageSpecification":
          if (
            raw.sourceApp !== "sonarr" ||
            value !== 1 ||
            item.negate === true ||
            (values.has("exceptLanguage") && values.get("exceptLanguage") !== false)
          )
            throw Error(
              "language matching requires verified donor language IDs, Original-language metadata and ExceptLanguage/null semantics"
            );
          allowedFields = ["value", "exceptLanguage"];
          condition = { type: "language", languages: ["english"] };
          break;
        case "ReleaseTypeSpecification":
          throw Error(
            "release type requires the donor single/multi-episode/season-pack enum as an explicit evaluator fact"
          );
        case "QualityModifierSpecification":
          throw Error(
            "quality modifier requires the donor modifier enum and its missing-quality default; source strings are not substitutes"
          );
        default:
          throw Error(
            `implementation ${item.implementation} is not yet mapped with proven semantics`
          );
      }
      if ([...values.keys()].some((key) => !allowedFields.includes(key)))
        throw Error("additional specification fields are not mapped");
      const leaf: CFExpression = { op: "condition", condition };
      const node: CFExpression = item.negate === true ? { op: "not", node: leaf } : leaf;
      validateCustomFormatSpec({ version: 2, conditions: [], expression: node });
      const group = groups.get(item.implementation) ?? [];
      group.push({ node, required: item.required === true });
      groups.set(item.implementation, group);
    } catch (error) {
      unsupported.push(`${label}: ${(error as Error).message}`);
    }
  }
  if (unsupported.length) return { spec: null, unsupported };
  const nodes: CFExpression[] = [...groups.values()].map((group) => {
    const required = group.filter((item) => item.required);
    return {
      op: required.length ? "all" : "any",
      nodes: (required.length ? required : group).map((item) => item.node),
    };
  });
  try {
    return {
      spec: validateCustomFormatSpec({
        version: 2,
        conditions: [],
        expression: { op: "all", nodes },
      }),
      unsupported,
    };
  } catch (error) {
    return { spec: null, unsupported: [(error as Error).message] };
  }
}

/** Typed Aonarr groups, based on the immutable customFormatScoring.ts, never filtered to title-only. */
export function normalizeAonarrCustomFormat(input: unknown): {
  spec: CustomFormatSpec | null;
  unsupported: string[];
} {
  if (!Array.isArray(input) || !input.length)
    return { spec: null, unsupported: ["nonempty donor condition groups required"] };
  const unsupported: string[] = [];
  const nodes: CFExpression[] = [];
  for (const [index, raw] of input.entries())
    try {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error("malformed group");
      const item = raw as Record<string, unknown>;
      if (item.negate !== undefined && typeof item.negate !== "boolean")
        throw Error("negate must be boolean");
      const type = item.type ?? "title";
      if (typeof type !== "string") throw Error("type must be a string");
      if (item.negate === true && type !== "title" && type !== "size" && type !== "releaseFlags")
        throw Error("negated typed missing-value behavior requires manual review");
      const strings = (key: string) => {
        const value = item[key];
        if (
          !Array.isArray(value) ||
          !value.length ||
          value.some((v) => typeof v !== "string" || !v.trim())
        )
          throw Error(`invalid ${key}`);
        return value as string[];
      };
      let condition: CFCondition;
      let allowed: string[];
      switch (type) {
        case "title":
        case "releaseGroup":
          condition = { type, patterns: strings("patterns") };
          allowed = ["patterns"];
          break;
        case "language":
          condition = { type, languages: strings("languages").map((v) => v.toLowerCase()) };
          allowed = ["languages"];
          break;
        case "source": {
          const sources = strings("sources").map((v) => v.toLowerCase());
          if (
            sources.some((v) => !["remux", "bluray", "webdl", "webrip", "hdtv", "dvd"].includes(v))
          )
            throw Error("unsupported source token");
          condition = { type, sources };
          allowed = ["sources"];
          break;
        }
        case "resolution": {
          const resolutions = strings("resolutions").map((v) =>
            /^\d+p$/.test(v) ? Number(v.slice(0, -1)) : NaN
          );
          if (resolutions.some((v) => ![480, 576, 720, 1080, 2160].includes(v)))
            throw Error("unsupported resolution");
          condition = { type, resolutions };
          allowed = ["resolutions"];
          break;
        }
        case "year":
          condition = {
            type,
            minYear: item.minYear as number | null,
            maxYear: item.maxYear as number | null,
          };
          allowed = ["minYear", "maxYear"];
          break;
        case "size": {
          const bound = (key: string, lower: boolean) => {
            const value = item[key];
            if (value == null) return null;
            if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
              throw Error("invalid decimal MB bound");
            const bytes = lower ? Math.ceil(value * 1_000_000) : Math.floor(value * 1_000_000);
            if (!Number.isSafeInteger(bytes)) throw Error("size bound exceeds safe byte range");
            return bytes;
          };
          condition = { type, minBytes: bound("minMb", true), maxBytes: bound("maxMb", false) };
          allowed = ["minMb", "maxMb"];
          break;
        }
        case "releaseFlags": {
          const flags = strings("flags");
          // Aonarr releaseParser.detectFlags inspects raw title text, not normalized parser
          // booleans/edition arrays. These explicit fixed predicates retain known absence and
          // underscore boundaries, including when the group is negated.
          // Disable RE2 Unicode case folding: JS /i without /u does not fold Kelvin K
          // or long S into ASCII. Spell out ECMAScript whitespace rather than RE2 \s.
          const ascii = (word: string) => [...word].map((c) => `[${c}${c.toUpperCase()}]`).join("");
          const whitespace =
            "[.\\x09-\\x0d\\x20\\x{a0}\\x{1680}\\x{2000}-\\x{200a}\\x{2028}\\x{2029}\\x{202f}\\x{205f}\\x{3000}\\x{feff}]";
          const markerPatterns: Record<string, string> = Object.fromEntries(
            ["proper", "repack", "extended", "unrated", "imax"].map((flag) => [
              flag,
              `(?-i:\\b${ascii(flag)}\\b)`,
            ])
          );
          markerPatterns.directorscut = `(?-i:\\b${ascii("director")}[sS]?${whitespace}?${ascii("cut")}\\b)`;
          const members: CFExpression[] = flags.map((flag) => {
            if (!Object.hasOwn(markerPatterns, flag))
              throw Error(`unsupported release flag ${flag}`);
            return {
              op: "condition",
              condition: { type: "title", patterns: [markerPatterns[flag]!] },
            };
          });
          if (Object.keys(item).some((k) => !["type", "negate", "flags"].includes(k)))
            throw Error("unmapped donor fields");
          const group: CFExpression = { op: "any", nodes: members };
          nodes.push(item.negate === true ? { op: "not", node: group } : group);
          continue;
        }
        default:
          throw Error(`unsupported typed condition ${String(type)}`);
      }
      if (Object.keys(item).some((key) => !["type", "negate", ...allowed].includes(key)))
        throw Error("unmapped donor fields");
      const node: CFExpression = { op: "condition", condition };
      nodes.push(item.negate === true ? { op: "not", node } : node);
    } catch (error) {
      unsupported.push(`group ${index + 1}: ${(error as Error).message}`);
    }
  if (unsupported.length) return { spec: null, unsupported };
  try {
    return {
      spec: validateCustomFormatSpec({
        version: 2,
        conditions: [],
        expression: { op: "all", nodes },
      }),
      unsupported,
    };
  } catch (error) {
    return { spec: null, unsupported: [(error as Error).message] };
  }
}

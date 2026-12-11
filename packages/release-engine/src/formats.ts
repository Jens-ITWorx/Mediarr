import type { ParsedRelease } from "./parser.js";
import { boundedRegexTestResult } from "@mediarr/indexers";

/**
 * Custom format engine v2. Donor semantics preserved (fixtures/donor/custom-format-matching.json):
 * OR within a condition's values, AND across conditions, per-condition negate, empty spec never
 * matches. Conditions now evaluate against the NEW parser's typed fields plus raw-title regex.
 */

export type CFCondition =
  | { type: "title"; patterns: string[]; negate?: boolean }
  | { type: "releaseGroup"; patterns: string[]; negate?: boolean }
  | { type: "source"; sources: string[]; negate?: boolean }
  | { type: "resolution"; resolutions: number[]; negate?: boolean }
  | { type: "language"; languages: string[]; negate?: boolean }
  | { type: "size"; minBytes?: number | null; maxBytes?: number | null; negate?: boolean }
  | { type: "year"; minYear?: number | null; maxYear?: number | null; negate?: boolean }
  | { type: "edition"; editions: string[]; negate?: boolean }
  | { type: "videoCodec"; codecs: string[]; negate?: boolean }
  | { type: "audioCodec"; codecs: string[]; negate?: boolean }
  | { type: "hdr"; formats: string[]; negate?: boolean }
  | { type: "revision"; proper?: boolean; repack?: boolean; real?: boolean; negate?: boolean };

export interface CustomFormatSpec {
  conditions: CFCondition[];
  version?: 2;
  expression?: CFExpression;
  /** self-tests evaluated by the Policy Lab API */
  tests?: { title: string; sizeBytes?: number; shouldMatch: boolean }[];
}
export type CFExpression =
  | { op: "all" | "any"; nodes: CFExpression[] }
  | { op: "not"; node: CFExpression }
  | { op: "condition"; condition: CFCondition };
export interface CFExplanation {
  op: CFExpression["op"];
  status: "matched" | "not-matched" | "unknown-evidence" | "invalid";
  reason?: string;
  children?: CFExplanation[];
}

export interface FormatEvaluation {
  matched: boolean;
  valid: boolean;
  tree?: CFExplanation;
  /** per-condition breakdown for the Policy Lab UI */
  conditions: { condition: CFCondition; passed: boolean; status: CFExplanation["status"] }[];
}

/** Bounded validation shared by persistence, migration and evaluation boundaries. */
export function validateCustomFormatSpec(value: unknown): CustomFormatSpec {
  const record = (v: unknown): Record<string, unknown> => {
    if (!v || typeof v !== "object" || Array.isArray(v))
      throw Error("Custom format requires an object");
    return v as Record<string, unknown>;
  };
  const keys = (v: Record<string, unknown>, allowed: string[]) => {
    if (Object.keys(v).some((k) => !allowed.includes(k)))
      throw Error("Custom format contains unsupported fields");
  };
  const condition = (raw: unknown, typedVocabulary = false) => {
    const c = record(raw);
    if (c.negate !== undefined && typeof c.negate !== "boolean")
      throw Error("Condition negate must be boolean");
    const arrays: Record<string, string> = {
      title: "patterns",
      releaseGroup: "patterns",
      source: "sources",
      resolution: "resolutions",
      language: "languages",
      edition: "editions",
      videoCodec: "codecs",
      audioCodec: "codecs",
      hdr: "formats",
    };
    const field = typeof c.type === "string" ? arrays[c.type] : undefined;
    if (field) {
      keys(c, ["type", "negate", field]);
      const entries = c[field];
      if (!Array.isArray(entries) || entries.length === 0 || entries.length > 64)
        throw Error("Condition values must contain 1 to 64 entries");
      for (const entry of entries) {
        if (field === "resolutions") {
          if (typeof entry !== "number" || !Number.isInteger(entry) || entry <= 0 || entry > 16384)
            throw Error("Resolution must be a positive bounded integer");
        } else {
          if (
            typeof entry !== "string" ||
            !entry.trim() ||
            entry.length > (field === "patterns" ? 512 : 200)
          )
            throw Error(
              "Condition values must be nonempty bounded strings (patterns at most 512 characters)"
            );
          if (field === "patterns" && safeRegexTest(entry, "") === null)
            throw Error(
              "Custom format pattern is invalid or unsupported by bounded regex evaluation"
            );
        }
      }
      if (typedVocabulary) {
        // Canonical outputs of parser.ts. Legacy definitions keep their historical string semantics.
        const vocabulary: Record<string, readonly (string | number)[]> = {
          source: ["remux", "bluray", "webdl", "webrip", "hdtv", "dvd", "sdtv", "cam", "telesync"],
          resolution: [2160, 1080, 720, 576, 480],
          videoCodec: ["x265", "x264", "av1", "xvid", "mpeg2"],
          audioCodec: [
            "truehd-atmos",
            "atmos",
            "truehd",
            "dts-hd-ma",
            "dts-x",
            "dts",
            "eac3",
            "ac3",
            "flac",
            "aac",
            "opus",
            "mp3",
          ],
          hdr: ["DV", "HDR10+", "HDR10", "HDR", "HLG"],
          edition: [
            "directors-cut",
            "extended",
            "theatrical",
            "unrated",
            "uncut",
            "imax",
            "remastered",
            "criterion",
            "special-edition",
            "ultimate",
          ],
          language: [
            "multi",
            "vostfr",
            "french",
            "german",
            "italian",
            "spanish",
            "dutch",
            "russian",
            "korean",
            "japanese",
            "chinese",
            "hindi",
            "danish",
            "swedish",
            "norwegian",
            "finnish",
            "polish",
            "portuguese",
            "english",
            "dual-audio",
            "dubbed",
          ],
        };
        const supported = vocabulary[String(c.type)];
        if (
          supported &&
          entries.some(
            (entry) =>
              !supported.includes(
                (c.type === "source" || c.type === "language") && typeof entry === "string"
                  ? entry.toLowerCase()
                  : entry
              )
          )
        )
          throw Error(`Unsupported ${String(c.type)} value; use canonical parsed vocabulary`);
      }
    } else if (c.type === "size" || c.type === "year") {
      const min = c.type === "size" ? "minBytes" : "minYear";
      const max = c.type === "size" ? "maxBytes" : "maxYear";
      keys(c, ["type", "negate", min, max]);
      for (const field of [min, max])
        if (
          c[field] != null &&
          (typeof c[field] !== "number" ||
            !Number.isSafeInteger(c[field]) ||
            (c[field] as number) < 0)
        )
          throw Error("Condition range requires nonnegative safe integers");
      if (c[min] != null && c[max] != null && (c[min] as number) > (c[max] as number))
        throw Error("Condition minimum exceeds maximum");
    } else if (c.type === "revision") {
      keys(c, ["type", "negate", "proper", "repack", "real"]);
      if (!["proper", "repack", "real"].some((k) => c[k] !== undefined))
        throw Error("Revision condition needs at least one flag");
      for (const flag of ["proper", "repack", "real"])
        if (c[flag] !== undefined && typeof c[flag] !== "boolean")
          throw Error("Revision flag must be boolean");
    } else throw Error("Unsupported custom format condition type");
  };
  const spec = record(value);
  keys(spec, ["conditions", "tests", "version", "expression"]);
  if (!Array.isArray(spec.conditions) || spec.conditions.length > 128)
    throw Error("Custom format conditions must be an array of at most 128 entries");
  if (spec.version !== undefined || spec.expression !== undefined) {
    if (spec.version !== 2 || spec.expression === undefined || spec.conditions.length !== 0)
      throw Error("Version 2 requires an expression and empty legacy conditions");
    let count = 0;
    const visit = (raw: unknown, depth: number) => {
      if (++count > 128 || depth > 12)
        throw Error("Custom format expression exceeds 128 nodes or depth 12");
      const node = record(raw);
      if (node.op === "condition") {
        keys(node, ["op", "condition"]);
        condition(node.condition, true);
      } else if (node.op === "not") {
        keys(node, ["op", "node"]);
        visit(node.node, depth + 1);
      } else if (node.op === "all" || node.op === "any") {
        keys(node, ["op", "nodes"]);
        if (!Array.isArray(node.nodes) || !node.nodes.length || node.nodes.length > 128)
          throw Error("Expression groups need 1 to 128 nodes");
        for (const child of node.nodes) visit(child, depth + 1);
      } else throw Error("Unsupported custom format expression operator");
    };
    visit(spec.expression, 1);
  } else spec.conditions.forEach((value) => condition(value));
  if (spec.tests !== undefined) {
    if (!Array.isArray(spec.tests) || spec.tests.length > 128)
      throw Error("Custom format supports at most 128 test cases");
    for (const raw of spec.tests) {
      const t = record(raw);
      keys(t, ["title", "sizeBytes", "shouldMatch"]);
      if (
        typeof t.title !== "string" ||
        t.title.length > 4096 ||
        typeof t.shouldMatch !== "boolean" ||
        (t.sizeBytes !== undefined &&
          (typeof t.sizeBytes !== "number" ||
            !Number.isSafeInteger(t.sizeBytes) ||
            t.sizeBytes < 0))
      )
        throw Error("Invalid custom format test case");
    }
  }
  return value as CustomFormatSpec;
}

function safeRegexTest(pattern: string, text: string): boolean | null {
  return boundedRegexTestResult(pattern, text, "i");
}

function conditionPasses(
  condition: CFCondition,
  parsed: ParsedRelease,
  rawTitle: string,
  sizeBytes: number | null,
  preserveInvalid = false
): boolean | null {
  const result = ((): boolean | null => {
    switch (condition.type) {
      case "title": {
        let anyMatched = false;
        for (const pattern of condition.patterns) {
          const matched = safeRegexTest(pattern, rawTitle);
          if (matched === null) return null;
          anyMatched ||= matched;
        }
        return anyMatched;
      }
      case "releaseGroup": {
        if (parsed.releaseGroup == null) return false;
        let anyMatched = false;
        for (const pattern of condition.patterns) {
          const matched = safeRegexTest(pattern, parsed.releaseGroup);
          if (matched === null) return null;
          anyMatched ||= matched;
        }
        return anyMatched;
      }
      case "source":
        return condition.sources.some((s) => s.toLowerCase() === parsed.quality.source);
      case "resolution":
        return (
          parsed.quality.resolution != null &&
          condition.resolutions.includes(parsed.quality.resolution)
        );
      case "language":
        return condition.languages.some((l) => parsed.languages.includes(l.toLowerCase()));
      case "size": {
        if (sizeBytes == null) return false; // unknown size never passes (donor semantics)
        if (condition.minBytes != null && sizeBytes < condition.minBytes) return false;
        if (condition.maxBytes != null && sizeBytes > condition.maxBytes) return false;
        return true;
      }
      case "year": {
        if (parsed.year == null) return false;
        if (condition.minYear != null && parsed.year < condition.minYear) return false;
        if (condition.maxYear != null && parsed.year > condition.maxYear) return false;
        return true;
      }
      case "edition":
        return condition.editions.some((e) => parsed.editions.includes(e));
      case "videoCodec":
        return parsed.videoCodec != null && condition.codecs.includes(parsed.videoCodec);
      case "audioCodec":
        return condition.codecs.some((c) => parsed.audioCodecs.includes(c));
      case "hdr":
        return condition.formats.some((f) => parsed.hdr.includes(f));
      case "revision": {
        const wants: boolean[] = [];
        if (condition.proper !== undefined) wants.push(parsed.proper === condition.proper);
        if (condition.repack !== undefined) wants.push(parsed.repack === condition.repack);
        if (condition.real !== undefined) wants.push(parsed.real === condition.real);
        return wants.length > 0 && wants.every(Boolean);
      }
    }
  })();
  if (result === null) return preserveInvalid ? null : false;
  return condition.negate ? !result : result;
}

export function evaluateFormat(
  spec: CustomFormatSpec,
  parsed: ParsedRelease,
  rawTitle: string,
  sizeBytes: number | null
): FormatEvaluation {
  try {
    validateCustomFormatSpec(spec);
  } catch (error) {
    return {
      matched: false,
      valid: false,
      conditions: [],
      tree: { op: "all", status: "invalid", reason: (error as Error).message },
    };
  }
  if (spec.version === 2 && spec.expression) {
    const conditions: FormatEvaluation["conditions"] = [];
    const visit = (node: CFExpression): CFExplanation => {
      if (node.op === "condition") {
        const c = node.condition;
        const missing =
          c.type === "size"
            ? sizeBytes == null || !Number.isFinite(sizeBytes)
            : c.type === "year"
              ? parsed.year == null
              : c.type === "source"
                ? parsed.quality.source === "unknown"
                : c.type === "resolution"
                  ? parsed.quality.resolution == null
                  : c.type === "releaseGroup"
                    ? parsed.releaseGroup == null
                    : c.type === "videoCodec"
                      ? parsed.videoCodec == null
                      : false;
        // Tag lists are complete parser results: no matching tag means known-empty,
        // not unknown metadata. A negative HDR/language/edition/audio-tag score must
        // not reject every ordinary release lacking that optional title tag.
        const result = missing ? null : conditionPasses(c, parsed, rawTitle, sizeBytes, true);
        const invalid = !missing && result === null;
        const passed = result === true;
        const status: CFExplanation["status"] = invalid
          ? "invalid"
          : missing
            ? "unknown-evidence"
            : passed
              ? "matched"
              : "not-matched";
        conditions.push({ condition: c, passed, status });
        return {
          op: "condition",
          status,
          ...(invalid || missing
            ? { reason: missing ? `Missing ${c.type} evidence` : `Invalid ${c.type} evaluation` }
            : {}),
        };
      }
      const children = (node.op === "not" ? [node.node] : node.nodes).map(visit);
      if (children.some((child) => child.status === "invalid"))
        return {
          op: node.op,
          status: "invalid",
          reason: "Expression contains an invalid condition",
          children,
        };
      const status: CFExplanation["status"] =
        node.op === "not"
          ? children[0]!.status === "unknown-evidence"
            ? "unknown-evidence"
            : children[0]!.status === "matched"
              ? "not-matched"
              : "matched"
          : node.op === "all"
            ? children.some((child) => child.status === "not-matched")
              ? "not-matched"
              : children.some((child) => child.status === "unknown-evidence")
                ? "unknown-evidence"
                : "matched"
            : children.some((child) => child.status === "matched")
              ? "matched"
              : children.some((child) => child.status === "unknown-evidence")
                ? "unknown-evidence"
                : "not-matched";
      return { op: node.op, status, children };
    };
    const tree = visit(spec.expression);
    return {
      matched: tree.status === "matched",
      valid: tree.status !== "invalid",
      conditions,
      tree,
    };
  }
  if (spec.conditions.length === 0) {
    return { matched: false, valid: true, conditions: [] };
  }
  const conditions = spec.conditions.map((condition) => {
    const passed = conditionPasses(condition, parsed, rawTitle, sizeBytes) === true;
    return { condition, passed, status: passed ? "matched" as const : "not-matched" as const };
  });
  return { matched: conditions.every((c) => c.passed), valid: true, conditions };
}

export interface ScoredFormats {
  totalScore: number;
  matches: { id: string; name: string; score: number }[];
  invalidFormats: string[];
}

export function scoreFormats(
  formats: { id: string; name: string; spec: CustomFormatSpec; mediaDomains?: string[] | null }[],
  formatScores: Record<string, number>,
  parsed: ParsedRelease,
  rawTitle: string,
  sizeBytes: number | null,
  domain?: string
): ScoredFormats {
  const matches: ScoredFormats["matches"] = [];
  const invalidFormats: string[] = [];
  for (const [id, score] of Object.entries(formatScores))
    if (score !== 0 && !formats.some((format) => format.id === id))
      invalidFormats.push(`Scored custom format ${id} is missing`);
  for (const format of formats) {
    const score = formatScores[format.id] ?? 0;
    if (!Number.isFinite(score)) {
      invalidFormats.push(`Custom format ${format.name} has an invalid score`);
      continue;
    }
    if (format.mediaDomains != null) {
      if (
        !Array.isArray(format.mediaDomains) ||
        !format.mediaDomains.length ||
        format.mediaDomains.some(
          (value) =>
            !["movie", "series", "anime", "music", "book", "audiobook", "comic", "adult", "other"].includes(value)
        )
      ) {
        if (score !== 0)
          invalidFormats.push(`Custom format ${format.name} has invalid media scope`);
        continue;
      }
      if (!domain) {
        if (score !== 0)
          invalidFormats.push(`Custom format ${format.name} requires a media domain`);
        continue;
      }
      if (!format.mediaDomains.includes(domain)) continue;
    }
    const evaluation = evaluateFormat(format.spec, parsed, rawTitle, sizeBytes);
    if (evaluation.tree?.status === "unknown-evidence" && score < 0) {
      invalidFormats.push(`Custom format ${format.name} has unknown evidence for a negative score`);
      continue;
    }
    if (!evaluation.valid && score !== 0)
      invalidFormats.push(
        `Custom format ${format.name} is invalid: ${evaluation.tree?.reason ?? "invalid conditions"}`
      );
    if (evaluation.matched) {
      matches.push({ id: format.id, name: format.name, score });
    }
  }
  return { totalScore: matches.reduce((sum, m) => sum + m.score, 0), matches, invalidFormats };
}

/** Runs a format's embedded test cases (Policy Lab). */
export function runFormatTests(
  spec: CustomFormatSpec,
  parse: (title: string) => ParsedRelease
): { title: string; expected: boolean; actual: boolean; passed: boolean }[] {
  return (spec.tests ?? []).map((test) => {
    const actual = evaluateFormat(
      spec,
      parse(test.title),
      test.title,
      test.sizeBytes ?? null
    ).matched;
    return {
      title: test.title,
      expected: test.shouldMatch,
      actual,
      passed: actual === test.shouldMatch,
    };
  });
}

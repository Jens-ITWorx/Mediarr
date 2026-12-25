import type { DecisionTarget, DomainMatcher, ParsedRelease } from "@mediarr/release-engine";
import { sameIssue } from "./issue-identifier.js";
import { comicArchiveClaim } from "@mediarr/release-engine";
const archivePolicy: NonNullable<DomainMatcher["evaluateDomainPolicy"]> = (
  group,
  _target,
  policy
) => {
  const claim =
    policy.comicPolicy == null ? null : comicArchiveClaim(policy.comicPolicy, group.title);
  return {
    domain: "comic",
    qualityRank: claim?.status === "matches" ? 1 : 0,
    revisionRank: 0,
    sizeEvaluation: { rejections: [], preference: 0 },
    rejections:
      claim && claim.status !== "matches"
        ? [
            claim.status === "unknown"
              ? "Comic archive format claim is unknown; review is required"
              : "Comic archive format claim does not match the selected profile",
          ]
        : [],
    ...(claim ? { evidence: { archiveFormat: claim } } : {}),
  };
};

/**
 * Comic release matching — the DOMAIN-SPECIFIC identity/coverage semantics the Comics domain
 * supplies to the SHARED Release Intelligence (DecisionEngine). It never builds a parallel scoring
 * engine: it parses a comic release title, matches it to a wanted issue OR evaluates a
 * volume/pack's coverage of the wanted set, and returns a `DomainMatcher` the DecisionEngine uses
 * in place of its video title/season/episode logic (marked nonVideo so the video quality ladder is
 * bypassed). Raw issue identifiers (1.5, -1, ½, Annual 1) are matched by their semantics — never
 * coerced to integers; the sort key is only for ordering elsewhere.
 */

export interface ParsedComicRelease {
  series: string;
  year: number | null;
  /** single-issue identifier (raw), when the release is one issue */
  issueIdentifier: string | null;
  /** true when the release is a collection/pack (issue range, TPB/HC/Omnibus, "complete") */
  isPack: boolean;
  /** the concrete issue identifiers a pack spans, when derivable from an issue range */
  packIssues: string[];
  editionType: "single" | "annual" | "one-shot" | "tpb" | "hardcover" | "omnibus";
  language: string | null;
}

const PACK_TOKENS =
  /\b(tpb|hc|hardcover|omnibus|collection|collected|complete|vol(?:ume)?\s*\d+)\b/i;
const RANGE_RE = /(?:^|\s|#\s*)(\d{1,4})\s*[-–]\s*#?\s*(\d{1,4})(?=\s|$)/;
const COLLECTION_TAG = /[([{]\s*(tpb|hc|hardcover|omnibus)\s*[)\]}]/i;
const COLLECTION_LABEL = /\b(?:vol(?:ume)?\s*\d+|(?:tpb|hc|hardcover|omnibus)\b(?:\s*\d+)?|collection|collected|complete)\b/gi;

function collectionSeries(text: string): string {
  return text.replace(COLLECTION_LABEL, " ").replace(/[\s#-]+$/, "").replace(/\s+/g, " ").trim();
}
// Consume the limited-series count with its issue so "2 of 6" never supplies
// a second candidate when we take the last issue token after a numeric title.
const ISSUE_RE = /(?:^|\s|#\s*)(?:issue\s+)?(-?\d+(?:\.\d+)?)(?:\s+of\s+\d+)?(?=\s|$)/gi;
const LANG_RE = /\b(fr|de|es|it|pt|jp|ja|kr|cn|nl|ru)\b/i;

/** Parses a comic release title into series + issue/pack + edition semantics (best effort). */
export function parseComicRelease(rawTitle: string): ParsedComicRelease {
  // dotted/underscored release names -> spaces, but PRESERVE a decimal point in issue numbers
  // (a dot is a decimal only when flanked by digits on both sides, e.g. "1.5").
  const cleaned = rawTitle
    .replace(/\.(cbz|cbr|pdf|epub)$/i, "")
    .replace(/_/g, " ")
    .replace(/\.(?![0-9])|(?<![0-9])\./g, " ")
    .trim();
  // A bare year belongs at the end of the identity portion, never inside a
  // numeric series name such as "2000 AD" or "Marvel 1602".
  const taggedYear = /\((\d{4})\)/.exec(cleaned);
  const yearMatch = taggedYear ?? /\b(?:19|20)\d{2}\b(?=\s*(?:$|[\[({]))/.exec(cleaned);
  const year = yearMatch ? Number(yearMatch[0].replace(/[()]/g, "")) : null;
  const langMatch = LANG_RE.exec(cleaned);
  // strip trailing parenthetical/bracket groups so the series+issue portion is clean
  const withoutYear =
    !taggedYear && yearMatch
      ? cleaned.slice(0, yearMatch.index) + cleaned.slice(yearMatch.index + yearMatch[0].length)
      : cleaned;
  const withoutTags = withoutYear
    .replace(/[([{][^)\]}]*[)\]}]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const annual = /\bannual\b/i.test(withoutTags);
  const oneShot = /\bone[- ]?shot\b/i.test(withoutTags);
  const taggedEdition = COLLECTION_TAG.exec(cleaned)?.[1];
  const isCollected = !!taggedEdition || PACK_TOKENS.test(withoutTags);
  const editionLabel = `${withoutTags} ${taggedEdition ?? ""}`;
  const editionType = /\bomnibus\b/i.test(editionLabel) ? "omnibus"
    : /\b(?:hc|hardcover)\b/i.test(editionLabel) ? "hardcover"
    : isCollected ? "tpb" : "single";

  // issue range -> pack
  const range = RANGE_RE.exec(withoutTags);
  if (range && !annual) {
    const lo = Number(range[1]);
    const hi = Number(range[2]);
    const series = collectionSeries(withoutTags.slice(0, range.index));
    const looksLikeYears = lo >= 1900 && hi <= 2099 && !range[0].includes("#");
    const packIssues =
      !looksLikeYears && hi >= lo && hi - lo < 1000
        ? Array.from({ length: hi - lo + 1 }, (_, i) => String(lo + i))
        : [];
    return {
      series,
      year,
      issueIdentifier: null,
      isPack: true,
      packIssues,
      editionType,
      language: langMatch?.[0] ?? null,
    };
  }

  if (isCollected) {
    // a collected edition (TPB/HC/Omnibus/"complete") — pack with unknown concrete issue list
    const series = collectionSeries(withoutTags);
    return {
      series,
      year,
      issueIdentifier: null,
      isPack: true,
      packIssues: [],
      editionType,
      language: langMatch?.[0] ?? null,
    };
  }

  // annual / one-shot / single issue
  if (annual) {
    const num = /\bannual\s+(-?\d+(?:\.\d+)?)/i.exec(withoutTags);
    const series = withoutTags.slice(0, withoutTags.toLowerCase().indexOf("annual")).trim();
    return {
      series,
      year,
      issueIdentifier: num ? `Annual ${num[1]}` : "Annual",
      isPack: false,
      packIssues: [],
      editionType: "annual",
      language: langMatch?.[0] ?? null,
    };
  }

  // The issue follows the series name. Taking the first number confuses "100
  // Bullets 045" with issue 100 and "X-23 005" with issue -23.
  const issue = [...withoutTags.matchAll(ISSUE_RE)].at(-1);
  if (issue) {
    const idx = issue.index;
    const series = withoutTags
      .slice(0, idx)
      .replace(/[\s#]+$/, "")
      .trim();
    // strip zero padding from a plain integer issue ("012" -> "12"); keep decimals/negatives
    const raw = issue[1]!;
    const issueIdentifier = /^-?\d+$/.test(raw) ? String(Number(raw)) : raw;
    return {
      series: series || withoutTags,
      year,
      issueIdentifier: series ? issueIdentifier : null,
      isPack: false,
      packIssues: [],
      editionType: oneShot ? "one-shot" : "single",
      language: langMatch?.[0] ?? null,
    };
  }

  // no issue token — treat as a one-shot / whole title
  return {
    series: withoutTags,
    year,
    issueIdentifier: oneShot ? "" : null,
    isPack: false,
    packIssues: [],
    editionType: oneShot ? "one-shot" : "single",
    language: langMatch?.[0] ?? null,
  };
}

const normalizeSeries = (s: string): string =>
  s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();

/** Series-title equivalence (normalized, prefix-tolerant like the shared title matcher). */
export function seriesMatches(candidate: string, wanted: string, aliases: string[] = []): boolean {
  const c = normalizeSeries(candidate);
  return [wanted, ...aliases].some((t) => {
    const w = normalizeSeries(t);
    return w.length > 0 && (c === w || c.startsWith(w + " ") || w.startsWith(c + " "));
  });
}

export interface PackCoverage {
  covered: string[];
  missing: string[];
  extras: number;
  wantedCoverage: string; // "3/4"
  automationEligible: boolean;
  reason: string;
}

/** Coverage of a pack against the still-wanted issue set (used for automation eligibility). */
export function evaluatePackCoverage(
  parsed: ParsedComicRelease,
  wantedIssues: string[]
): PackCoverage {
  const packSet = parsed.packIssues;
  const covered = wantedIssues.filter((w) => packSet.some((p) => sameIssue(p, w)));
  const missing = wantedIssues.filter((w) => !covered.includes(w));
  const extras = packSet.filter((p) => !wantedIssues.some((w) => sameIssue(p, w))).length;
  // a collected edition with no derivable issue list can't be proven complete -> not auto-eligible
  const unknownContents = packSet.length === 0;
  const automationEligible = !unknownContents && missing.length === 0 && covered.length > 0;
  const reason = unknownContents
    ? "collected edition contents not enumerable — needs review"
    : automationEligible
      ? "pack covers all wanted issues"
      : `incomplete required volume (missing ${missing.join(", ") || "none"})`;
  return {
    covered,
    missing,
    extras,
    wantedCoverage: `${covered.length}/${wantedIssues.length}`,
    automationEligible,
    reason,
  };
}

/** A DomainMatcher for a single wanted issue (series + raw issue identifier). */
export function comicIssueMatcher(opts: {
  series: string;
  issueIdentifier: string;
  aliases?: string[];
}): DomainMatcher {
  return {
    nonVideo: true,
    evaluateDomainPolicy: archivePolicy,
    matchIdentity(_parsed: ParsedRelease, rawTitle: string, _target: DecisionTarget) {
      const parsed = parseComicRelease(rawTitle);
      if (!seriesMatches(parsed.series, opts.series, opts.aliases)) {
        return { ok: false, reason: `series "${parsed.series}" does not match "${opts.series}"` };
      }
      // a pack covering this issue also satisfies a single-issue want
      if (parsed.isPack) {
        const covers = parsed.packIssues.some((p) => sameIssue(p, opts.issueIdentifier));
        return covers
          ? { ok: true, evidence: { matchedVia: "pack", issue: opts.issueIdentifier } }
          : { ok: false, reason: `pack does not include issue ${opts.issueIdentifier}` };
      }
      if (parsed.issueIdentifier == null)
        return { ok: false, reason: "no issue identifier in release" };
      return sameIssue(parsed.issueIdentifier, opts.issueIdentifier)
        ? { ok: true, evidence: { matchedVia: "issue", issue: opts.issueIdentifier } }
        : {
            ok: false,
            reason: `issue "${parsed.issueIdentifier}" does not match "${opts.issueIdentifier}"`,
          };
    },
  };
}

/** A DomainMatcher for a volume/pack target — matches series + evaluates coverage of the wanted set. */
export function comicPackMatcher(opts: {
  series: string;
  wantedIssues: string[];
  aliases?: string[];
}): DomainMatcher {
  return {
    nonVideo: true,
    evaluateDomainPolicy: archivePolicy,
    matchIdentity(_parsed: ParsedRelease, rawTitle: string, _target: DecisionTarget) {
      const parsed = parseComicRelease(rawTitle);
      if (!seriesMatches(parsed.series, opts.series, opts.aliases)) {
        return { ok: false, reason: `series "${parsed.series}" does not match "${opts.series}"` };
      }
      if (!parsed.isPack) return { ok: false, reason: "not a volume/pack release" };
      const coverage = evaluatePackCoverage(parsed, opts.wantedIssues);
      return {
        ok: coverage.automationEligible,
        ...(coverage.automationEligible ? {} : { reason: coverage.reason }),
        evidence: { coverage },
      };
    },
  };
}

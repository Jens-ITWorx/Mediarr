/**
 * Comic issue identifier parsing + ordering. Comic issue "numbers" are NOT integers: they are
 * free-form identifiers that include decimals (1.5), zero and negatives (-1, 0 for prequels/
 * lead-ins), fractions (½), Greek letters (α, ∞), and named/prefixed forms (Annual 1, Special,
 * one-shots, TPB/collected). Coercing them to an integer loses information and mis-sorts a library.
 *
 * This module keeps the RAW identifier as the source of truth, derives a stable display form, and
 * produces a lexicographically-sortable key so a series lists in the natural reading order:
 *   -1  <  0  <  ½(0.5)  <  1  <  1.5  <  2  <  …  < Annuals < Specials < Collected < Named
 * Regular numbered issues sort by numeric value; annuals/specials/collected/named form later
 * buckets ordered among themselves by number then suffix. Nothing is ever discarded.
 */

export type IssueKind = "numbered" | "annual" | "special" | "one-shot" | "collected" | "named";

export interface ParsedIssue {
  /** the original identifier, preserved verbatim */
  raw: string;
  /** normalized display form (trimmed, canonical fraction, canonical prefix casing) */
  display: string;
  /** numeric value when the identifier has one (may be decimal/negative), else null */
  number: number | null;
  /** trailing non-numeric marker kept for tie-break/variant ordering (e.g. "AU" in "23.AU") */
  suffix: string | null;
  kind: IssueKind;
  /** lexicographically sortable key encoding bucket + numeric value + suffix */
  sortKey: string;
}

const KIND_BUCKET: Record<IssueKind, string> = {
  numbered: "1",
  "one-shot": "1", // a one-shot reads as a lone regular issue
  annual: "5",
  special: "6",
  collected: "7",
  named: "8",
};

// Common fraction glyphs comics actually use.
const FRACTIONS: Record<string, number> = { "½": 0.5, "¼": 0.25, "¾": 0.75, "⅓": 1 / 3 };

// Named prefixes that denote a distinct issue kind (case-insensitive).
const PREFIX_KINDS: { re: RegExp; kind: IssueKind }[] = [
  { re: /^annual\b/i, kind: "annual" },
  { re: /^(special|holiday special|giant[- ]?size|one[- ]?shot)\b/i, kind: "special" },
  { re: /^(tpb|hc|hardcover|omnibus|volume|vol\.?|collected|trade)\b/i, kind: "collected" },
];

/** Parses a raw comic issue identifier into an ordered, non-lossy structure. */
export function parseIssueIdentifier(raw: string): ParsedIssue {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") {
    // an untitled/one-shot with no number
    return { raw, display: raw ?? "", number: null, suffix: null, kind: "one-shot", sortKey: bucketKey("1", 1, "") };
  }

  // prefixed/named kinds (Annual 2, Special, Omnibus 1, ...)
  for (const { re, kind } of PREFIX_KINDS) {
    if (re.test(trimmed)) {
      const rest = trimmed.replace(re, "").trim();
      const num = firstNumber(rest);
      return {
        raw,
        display: canonicalPrefix(trimmed),
        number: num,
        suffix: null,
        kind,
        sortKey: bucketKey(KIND_BUCKET[kind], num ?? 0, rest.toLowerCase()),
      };
    }
  }

  // bare fraction glyph (½)
  if (FRACTIONS[trimmed] !== undefined) {
    const n = FRACTIONS[trimmed]!;
    return { raw, display: trimmed, number: n, suffix: null, kind: "numbered", sortKey: bucketKey("1", n, "") };
  }

  // numeric core with optional fraction glyph and/or trailing suffix: "-1", "1.5", "0", "23.AU", "1½", "7a"
  const m = /^(-?\d+(?:\.\d+)?)\s*([½¼¾⅓])?\s*[.\-]?\s*([A-Za-z][A-Za-z0-9]*)?$/.exec(trimmed);
  if (m) {
    let n = Number(m[1]);
    if (m[2]) n += FRACTIONS[m[2]] ?? 0;
    const suffix = m[3] ? m[3].toUpperCase() : null;
    const display = m[2] ? trimmed : normalizeNumber(m[1]!) + (suffix ? `.${suffix}` : "");
    return { raw, display, number: n, suffix, kind: "numbered", sortKey: bucketKey("1", n, suffix?.toLowerCase() ?? "") };
  }

  // anything else (α, ∞, "Director's Cut", localized text): a named issue, ordered by its text
  return { raw, display: trimmed, number: null, suffix: null, kind: "named", sortKey: bucketKey("8", 0, trimmed.toLowerCase()) };
}

/** Comparator for sorting parsed issues into natural reading order. */
export function compareIssues(a: ParsedIssue, b: ParsedIssue): number {
  return a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0;
}

/** True when two identifiers denote the same issue (kind + numeric/suffix equality). */
export function sameIssue(a: string, b: string): boolean {
  const pa = parseIssueIdentifier(a);
  const pb = parseIssueIdentifier(b);
  return pa.sortKey === pb.sortKey;
}

// -- helpers -----------------------------------------------------------------

/**
 * Builds a lexicographically sortable key: `<bucket>|<offsetNumber>|<suffix>`. The number is
 * offset (+1e6) and scaled (×1000) so negatives and one decimal place order correctly as a fixed
 * width zero-padded integer.
 */
function bucketKey(bucket: string, num: number, suffix: string): string {
  const scaled = Math.round((num + 1_000_000) * 1000); // -1e6..+1e6 with 3 decimal places
  return `${bucket}|${String(scaled).padStart(12, "0")}|${suffix}`;
}

function firstNumber(s: string): number | null {
  const m = /-?\d+(?:\.\d+)?/.exec(s);
  return m ? Number(m[0]) : null;
}

function normalizeNumber(s: string): string {
  // keep as-authored but drop a redundant leading "+" and trailing ".0"
  const n = Number(s);
  return Number.isInteger(n) ? String(n) : String(n);
}

function canonicalPrefix(s: string): string {
  // Title-case the leading word (Annual/Special/Omnibus/...) and keep the remainder.
  return s.replace(/^([a-z]+)/i, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

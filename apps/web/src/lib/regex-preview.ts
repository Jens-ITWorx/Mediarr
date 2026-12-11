/**
 * ST026: regular-expression feedback while typing. A pattern is checked at once (the same
 * case-insensitive flags the policy engine compiles with), and the sample title is split into
 * matched and unmatched parts so the hit can be underlined.
 */
export interface RegexSegment {
  text: string;
  match: boolean;
}

export interface RegexPreview {
  valid: boolean;
  matched: boolean;
  segments: RegexSegment[];
}

export function regexIsValid(pattern: string): boolean {
  try {
    new RegExp(pattern, "i");
    return true;
  } catch {
    return false;
  }
}

/** At most this many hits are marked, so a pattern that matches everywhere stays cheap. */
const MAX_HITS = 50;

export function regexPreview(pattern: string, sample: string): RegexPreview {
  if (!pattern || !regexIsValid(pattern)) return { valid: pattern.length > 0 ? false : true, matched: false, segments: [{ text: sample, match: false }] };
  const expression = new RegExp(pattern, "gi");
  const segments: RegexSegment[] = [];
  let last = 0;
  let hits = 0;
  for (const found of sample.matchAll(expression)) {
    const start = found.index;
    const text = found[0];
    if (text.length === 0) continue; // an empty match marks nothing
    if (start > last) segments.push({ text: sample.slice(last, start), match: false });
    segments.push({ text, match: true });
    last = start + text.length;
    if (++hits >= MAX_HITS) break;
  }
  if (last < sample.length) segments.push({ text: sample.slice(last), match: false });
  return { valid: true, matched: hits > 0, segments };
}

/** Every title/release-group pattern in a format spec, including nested AND/OR expressions. */
export function specPatterns(spec: unknown): { type: string; pattern: string }[] {
  const out: { type: string; pattern: string }[] = [];
  const visit = (node: unknown, depth: number): void => {
    if (depth > 20 || !node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, depth + 1);
      return;
    }
    const record = node as Record<string, unknown>;
    if ((record.type === "title" || record.type === "releaseGroup") && Array.isArray(record.patterns)) {
      for (const pattern of record.patterns)
        if (typeof pattern === "string" && pattern.length > 0) out.push({ type: record.type, pattern });
    }
    for (const value of Object.values(record)) if (value && typeof value === "object") visit(value, depth + 1);
  };
  visit(spec, 0);
  return out;
}

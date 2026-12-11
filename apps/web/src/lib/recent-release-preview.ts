import { regexIsValid, specPatterns, type RegexSegment } from "./regex-preview.js";

/**
 * VI071: the title patterns of a custom format against a few real release names from this
 * library's own download history, while you type. Every hit of every valid title pattern is marked
 * in the name; a name with no hit says so. This is a preview in the browser's regex dialect; the
 * saved test and the policy engine stay the authority.
 */
export interface RecentReleaseMatch {
  name: string;
  matched: boolean;
  segments: RegexSegment[];
}

const MAX_HITS_PER_PATTERN = 20;

export function recentReleaseMatches(spec: unknown, names: readonly string[]): RecentReleaseMatch[] {
  const patterns = specPatterns(spec)
    .filter((entry) => entry.type === "title" && regexIsValid(entry.pattern))
    .map((entry) => entry.pattern);
  return names.map((name) => {
    const marked = new Array<boolean>(name.length).fill(false);
    let matched = false;
    for (const pattern of patterns) {
      let hits = 0;
      for (const found of name.matchAll(new RegExp(pattern, "gi"))) {
        if (found[0].length === 0) continue;
        matched = true;
        for (let at = found.index; at < found.index + found[0].length; at += 1) marked[at] = true;
        if (++hits >= MAX_HITS_PER_PATTERN) break;
      }
    }
    const segments: RegexSegment[] = [];
    for (let at = 0; at < name.length; at += 1) {
      const last = segments.at(-1);
      if (last && last.match === marked[at]) last.text += name[at];
      else segments.push({ text: name[at]!, match: marked[at]! });
    }
    return { name, matched, segments: segments.length ? segments : [{ text: name, match: false }] };
  });
}

/** Distinct, non-empty names, newest first, at most `limit`. */
export function recentReleaseNames(rows: readonly { title: string }[], limit = 5): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of rows) {
    const name = row.title.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * VI072 — the changed middle of a rename. Two paths share a prefix and a suffix; only what lies
 * between differs. Both sides snap outward to a word boundary (separator, space, dot, dash,
 * bracket) so a highlight reads "2019" → "2020", never "9" → "20".
 */
export interface PathDiff {
  prefix: string;
  removed: string;
  added: string;
  suffix: string;
}

const BOUNDARY = /[\\/ ._\-()[\]{}]/;

export function pathDiff(before: string, after: string): PathDiff {
  if (before === after) return { prefix: before, removed: "", added: "", suffix: "" };
  let start = 0;
  const max = Math.min(before.length, after.length);
  while (start < max && before[start] === after[start]) start++;
  let end = 0;
  while (
    end < max - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  // snap the shared prefix back to just after a boundary, and the suffix forward to one
  while (start > 0 && !BOUNDARY.test(before[start - 1]!)) start--;
  while (end > 0 && !BOUNDARY.test(before[before.length - end]!)) end--;
  return {
    prefix: before.slice(0, start),
    removed: before.slice(start, before.length - end),
    added: after.slice(start, after.length - end),
    suffix: before.slice(before.length - end),
  };
}

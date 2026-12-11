/**
 * ST077 — Flemish (nl-BE) next to Dutch (nl / nl-NL) in a language profile, each accepting the
 * other when the first is not found. Adds the missing equivalence rows (both directions) to an
 * editor draft and merges into rows that already exist; it never removes anything.
 */
export interface EquivalenceRow {
  language: string;
  alternatives: string;
}

const PAIRS: readonly [string, string[]][] = [
  ["nl-be", ["nl", "nl-nl"]],
  ["nl", ["nl-be"]],
  ["nl-nl", ["nl-be", "nl"]],
];

const split = (value: string) => value.split(/[\s,]+/).map((part) => part.trim().toLowerCase()).filter(Boolean);

export function withFlemishFallback(rows: readonly EquivalenceRow[]): EquivalenceRow[] {
  const out = rows.map((row) => ({ ...row }));
  for (const [language, alternatives] of PAIRS) {
    const existing = out.find((row) => row.language.trim().toLowerCase() === language);
    if (existing) {
      const merged = [...new Set([...split(existing.alternatives), ...alternatives])];
      existing.alternatives = merged.join(", ");
    } else {
      out.push({ language, alternatives: alternatives.join(", ") });
    }
  }
  return out;
}

export function hasFlemishFallback(rows: readonly EquivalenceRow[]): boolean {
  return PAIRS.every(([language, alternatives]) => {
    const row = rows.find((entry) => entry.language.trim().toLowerCase() === language);
    return !!row && alternatives.every((alternative) => split(row.alternatives).includes(alternative));
  });
}

/** Explicit draft recipe; no scores, flags or conflicting requirements are merged or discarded. */
export function withFlemishPreference<T extends { language: string; forced: string; hearingImpaired: string }>(requirements: readonly T[], rows: readonly EquivalenceRow[]):
  | { state: "ready"; requirements: T[]; equivalences: EquivalenceRow[]; changed: boolean }
  | { state: "no-dutch" | "conflict" | "equivalence-conflict" | "limit" } {
  const tag = (value: string) => value.trim().toLowerCase();
  if (!requirements.some(row => ["nl", "nl-nl", "nl-be"].includes(tag(row.language)))) return { state: "no-dutch" };
  const next = requirements.map(row => ["nl", "nl-nl"].includes(tag(row.language)) ? { ...row, language: "nl-be" } : { ...row });
  const identities = next.map(row => JSON.stringify([tag(row.language), row.forced, row.hearingImpaired]));
  if (new Set(identities).size !== identities.length) return { state: "conflict" };
  if (new Set(rows.map(row => tag(row.language))).size !== rows.length) return { state: "equivalence-conflict" };
  const equivalences = withFlemishFallback(rows);
  if (next.length > 64 || equivalences.length > 64 || equivalences.some(row => split(row.alternatives).length > 64)) return { state: "limit" };
  const changed = requirements.some(row => ["nl", "nl-nl"].includes(tag(row.language))) || !hasFlemishFallback(rows);
  return { state: "ready", requirements: next, equivalences, changed };
}

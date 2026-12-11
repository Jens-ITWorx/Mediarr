/**
 * ST028 — a custom format no quality profile scores is "unused": it can never change a decision.
 * Only formats the server counted are judged; a new draft format (no count yet) is not labelled.
 */
export function readScoreCounts(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isInteger(entry[1]) && entry[1] >= 0
    )
  );
}

export function isUnusedFormat(counts: Record<string, number>, formatId: string): boolean {
  return counts[formatId] === 0;
}

/** ST030 — server diff of one custom-format version versus the version before it. */
export interface FormatVersionChanges {
  formatsAdded: string[];
  formatsRemoved: string[];
  conditions: { format: string; added: string[]; removed: string[] }[];
}

/** Flat +/- lines in a stable order: formats first, then conditions per format. */
export function formatChangeLines(changes: FormatVersionChanges): { sign: "+" | "-"; text: string }[] {
  return [
    ...changes.formatsAdded.map((name) => ({ sign: "+" as const, text: name })),
    ...changes.formatsRemoved.map((name) => ({ sign: "-" as const, text: name })),
    ...changes.conditions.flatMap((entry) => [
      ...entry.added.map((condition) => ({ sign: "+" as const, text: `${entry.format} — ${condition}` })),
      ...entry.removed.map((condition) => ({ sign: "-" as const, text: `${entry.format} — ${condition}` })),
    ]),
  ];
}

export function visibleFormats<T extends { id: string }>(formats: readonly T[], counts: Record<string, number>, onlyUnused: boolean): T[] {
  return onlyUnused ? formats.filter((format) => isUnusedFormat(counts, format.id)) : [...formats];
}

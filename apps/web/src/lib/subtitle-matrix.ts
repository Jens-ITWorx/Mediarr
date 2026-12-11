/**
 * VI058 — the wanted subtitle targets as a title × language matrix: one row per media file, one
 * column per wanted language. A cell is "missing" (no subtitle yet), "upgrade" (one exists below
 * the cutoff) or "ok" (no target: the file already meets its profile for that language).
 */
export type SubtitleCell = "missing" | "upgrade" | "ok";

export interface SubtitleMatrixRow {
  mediaFileAssetId: string;
  title: string;
  cells: Record<string, SubtitleCell>;
}

export interface SubtitleMatrix {
  languages: string[];
  rows: SubtitleMatrixRow[];
}

export function subtitleMatrix(
  targets: readonly {
    mediaFileAssetId: string;
    mediaTitle: string;
    mediaPath: string;
    language: string;
    existingScore: number | null;
  }[]
): SubtitleMatrix {
  const languages = [...new Set(targets.map((target) => target.language))].sort((a, b) =>
    a === "nl" ? -1 : b === "nl" ? 1 : a.localeCompare(b)
  );
  const rows = new Map<string, SubtitleMatrixRow>();
  for (const target of targets) {
    let row = rows.get(target.mediaFileAssetId);
    if (!row) {
      row = {
        mediaFileAssetId: target.mediaFileAssetId,
        title: target.mediaTitle || (target.mediaPath.split(/[\\/]/).pop() ?? target.mediaPath),
        cells: Object.fromEntries(languages.map((language) => [language, "ok" as SubtitleCell])),
      };
      rows.set(target.mediaFileAssetId, row);
    }
    const cell: SubtitleCell = target.existingScore === null ? "missing" : "upgrade";
    // a language wanted twice (forced and full) shows its worst state
    if (row.cells[target.language] !== "missing") row.cells[target.language] = cell;
  }
  return {
    languages,
    rows: [...rows.values()].sort((a, b) => a.title.localeCompare(b.title)),
  };
}

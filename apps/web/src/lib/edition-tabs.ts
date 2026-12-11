/**
 * FS035: a movie with more than one edition (Theatrical, Extended, Director's Cut) shows its files
 * per edition as tabs, each saying whether the edition is followed. A single edition keeps the plain
 * file list. `followed` is null when the server sent no answer: that reads as unknown, never followed.
 */
export interface EditionTab<F> {
  id: string;
  name: string | null;
  isDefault: boolean;
  followed: boolean | null;
  files: F[];
  /** files that are present (not missing) */
  presentCount: number;
}

export function editionTabs<F extends { missing_since?: string | null }>(
  editions: readonly { id: string; name: string | null; isDefault: boolean; monitored?: unknown; files: F[] }[]
): EditionTab<F>[] {
  if (editions.length < 2) return [];
  return [...editions]
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    .map((edition) => ({
      id: edition.id,
      name: typeof edition.name === "string" && edition.name.trim() ? edition.name.trim() : null,
      isDefault: edition.isDefault,
      followed: typeof edition.monitored === "boolean" ? edition.monitored : null,
      files: edition.files,
      presentCount: edition.files.filter((file) => !file.missing_since).length,
    }));
}

/** The tab to open: the remembered one when it still exists, else the default edition. */
export function initialEditionTab(tabs: readonly { id: string }[], remembered: string | null): string | null {
  if (!tabs.length) return null;
  return remembered && tabs.some((tab) => tab.id === remembered) ? remembered : tabs[0]!.id;
}

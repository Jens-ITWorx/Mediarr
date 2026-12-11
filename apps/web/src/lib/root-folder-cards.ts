import { diskSpace } from "./disk-space.js";

/** One row of GET /root-folders (VI061 free space, VI069 title count). */
export interface RootFolderRow {
  id: string;
  path: string;
  label: string | null;
  domain: string;
  freeBytes: number | null;
  totalBytes: number | null;
  titleCount?: number;
}

export interface RootFolderCard {
  id: string;
  label: string;
  path: string;
  freeBytes: number | null;
  totalBytes: number | null;
  titleCount: number;
  /** the server could not read free space: the root is missing or unreadable */
  unreadable: boolean;
  low: boolean;
}

/**
 * VI069: root folders as disk cards. Roots on low space come first so the one that needs
 * attention is on top; the rest keep a stable alphabetical order by label.
 */
export function rootFolderCards(rows: readonly RootFolderRow[]): RootFolderCard[] {
  return rows
    .map((row) => {
      const space = diskSpace(row.freeBytes, row.totalBytes);
      return {
        id: row.id,
        label: row.label?.trim() || row.path,
        path: row.path,
        freeBytes: row.freeBytes,
        totalBytes: row.totalBytes,
        titleCount: typeof row.titleCount === "number" && row.titleCount >= 0 ? row.titleCount : 0,
        unreadable: space === null,
        low: space?.low ?? false,
      };
    })
    .sort(
      (a, b) =>
        Number(b.low) - Number(a.low) ||
        Number(b.unreadable) - Number(a.unreadable) ||
        a.label.localeCompare(b.label)
    );
}

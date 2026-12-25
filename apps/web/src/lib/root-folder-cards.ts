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
  domain: string;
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
        domain: row.domain,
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

/** The library kinds a root folder can serve (the domains placement and import resolve against). */
export const ROOT_FOLDER_DOMAINS = ["movie", "series", "music", "book", "audiobook", "comic", "periodical"] as const;
export type RootFolderDomain = (typeof ROOT_FOLDER_DOMAINS)[number];

/** A label suggestion from the last path segment, within the server's 64-character limit. */
export function suggestRootFolderLabel(path: string): string {
  const parts = path.trim().replace(/[\\/]+$/, "").split(/[\\/]/);
  return (parts.at(-1) || path.trim()).slice(0, 64);
}

/** Path-probe facts the add form needs (a subset of GET /storage/probe). */
export interface RootFolderProbe {
  exists: boolean;
  writable: boolean;
}

/**
 * A root that does not exist is never added (a typo would silently become a placement target);
 * one Mediarr cannot write to is added only after an explicit confirmation.
 */
export function rootFolderAddCheck(probe: RootFolderProbe): "missing" | "not_writable" | "ok" {
  if (!probe.exists) return "missing";
  if (!probe.writable) return "not_writable";
  return "ok";
}

/** Input the add form sends to POST /root-folders, or null when it is incomplete. */
export function rootFolderCreateBody(input: { domain: string; path: string; label: string }): { domain: string; path: string; label: string } | null {
  const path = input.path.trim();
  const label = (input.label.trim() || suggestRootFolderLabel(path)).slice(0, 64);
  if (!path || !label || !(ROOT_FOLDER_DOMAINS as readonly string[]).includes(input.domain)) return null;
  return { domain: input.domain, path, label };
}

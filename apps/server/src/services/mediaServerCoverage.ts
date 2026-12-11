import type { MediaLibraryInfo, MediaServerLiveSession } from "@mediarr/integrations";
import { toMediarrPath, type MediaServerPathMapping } from "./mediaServerDrift.js";

const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "");
const under = (target: string, root: string) => target === root || target.startsWith(`${root}/`);

/** Server library kinds that fit a Mediarr domain; a domain without an entry is never judged. */
const EXPECTED_KINDS: Record<string, string[]> = {
  movie: ["movie", "movies"],
  series: ["show", "tvshows"],
  anime: ["show", "tvshows", "movie", "movies"],
  music: ["artist", "music"],
};

export interface CoverageRoot {
  path: string;
  domain: string | null;
  label: string | null;
}

export interface RootCoverage {
  path: string;
  domain: string | null;
  label: string | null;
  /** covered: a library path is this root or above it; partial: only folders inside it are */
  state: "covered" | "partial" | "unlinked";
  libraries: { id: string; name: string; kind: string | null; kindMismatch: boolean }[];
}

export interface MediaServerCoverageReport {
  roots: RootCoverage[];
  /** server libraries none of whose folders fall in or above a Mediarr root */
  otherLibraries: { id: string; name: string; kind: string | null }[];
  /** true when no library path could be related to any root — usually a missing path mapping */
  noOverlap: boolean;
}

/**
 * ST078 — which Plex/Jellyfin/Emby library covers each Mediarr root folder, read from the
 * server's library list. Server folders are translated with the integration's path mappings.
 * Pure: it only compares paths.
 */
export function mediaServerRootCoverage(
  roots: readonly CoverageRoot[],
  libraries: readonly MediaLibraryInfo[],
  mappings: MediaServerPathMapping[]
): MediaServerCoverageReport {
  const local = libraries.map((library) => ({
    library,
    paths: library.paths.map((path) => norm(toMediarrPath(path, mappings))),
  }));
  const related = new Set<string>();
  const result = roots.map((root): RootCoverage => {
    const rootPath = norm(root.path);
    let state: RootCoverage["state"] = "unlinked";
    const matched: RootCoverage["libraries"] = [];
    for (const { library, paths } of local) {
      const covers = paths.some((path) => under(rootPath, path));
      const inside = paths.some((path) => under(path, rootPath));
      if (!covers && !inside) continue;
      related.add(library.id);
      if (covers) state = "covered";
      else if (state === "unlinked") state = "partial";
      const expected = root.domain ? EXPECTED_KINDS[root.domain] : undefined;
      matched.push({
        id: library.id,
        name: library.name,
        kind: library.kind,
        kindMismatch: Boolean(expected && library.kind && !expected.includes(library.kind.toLowerCase())),
      });
    }
    return { path: root.path, domain: root.domain, label: root.label, state, libraries: matched };
  });
  return {
    roots: result,
    otherLibraries: libraries
      .filter((library) => !related.has(library.id))
      .map(({ id, name, kind }) => ({ id, name, kind })),
    noOverlap: roots.length > 0 && libraries.length > 0 && related.size === 0,
  };
}

export interface MappingSuggestion {
  serverPath: string;
  mediarrPath: string;
  /** the Mediarr roots this mapping would link */
  roots: string[];
  /** folder names both sides share at the end, e.g. "Media/Films" */
  sharedTail: string;
}

/**
 * FE081 — path mappings to propose for roots no server library relates to: a server folder and a
 * Mediarr root that end in the same folder name(s) differ only in their prefix, so that prefix pair
 * is the mapping. Only roots without coverage are considered and a suggestion is never applied here;
 * the operator confirms it through the integration's guarded settings. Pure.
 */
export function suggestPathMappings(
  report: Pick<MediaServerCoverageReport, "roots">,
  libraries: readonly MediaLibraryInfo[]
): MappingSuggestion[] {
  const out = new Map<string, MappingSuggestion>();
  const split = (value: string) => norm(value).split("/").filter(Boolean);
  for (const root of report.roots.filter((entry) => entry.state === "unlinked")) {
    const rootParts = split(root.path);
    let best: { server: string[]; shared: number } | null = null;
    for (const library of libraries)
      for (const path of library.paths) {
        const serverParts = split(path);
        let shared = 0;
        while (
          shared < rootParts.length &&
          shared < serverParts.length &&
          rootParts[rootParts.length - 1 - shared]!.toLowerCase() === serverParts[serverParts.length - 1 - shared]!.toLowerCase()
        )
          shared++;
        // the prefixes must differ, otherwise the paths already match and no mapping is needed
        if (shared === 0 || shared === rootParts.length || shared === serverParts.length) continue;
        if (!best || shared > best.shared) best = { server: serverParts, shared };
      }
    if (!best) continue;
    const serverPath = `/${best.server.slice(0, best.server.length - best.shared).join("/")}`;
    const mediarrPath = `/${rootParts.slice(0, rootParts.length - best.shared).join("/")}`;
    const key = `${serverPath}|${mediarrPath}`;
    const entry = out.get(key) ?? { serverPath, mediarrPath, roots: [], sharedTail: rootParts.slice(rootParts.length - best.shared).join("/") };
    entry.roots.push(root.path);
    out.set(key, entry);
  }
  return [...out.values()].sort((a, b) => b.roots.length - a.roots.length).slice(0, 5);
}

/**
 * FE049 — what may leave the server about a live session. Outside the adult privacy scope a
 * session whose file is under the adult root, or whose file the server did not report, keeps
 * its playback facts but loses its title.
 */
export function scopeLiveSession(
  session: MediaServerLiveSession,
  options: { adultInScope: boolean; adultRoots: string[]; mappings: MediaServerPathMapping[] }
): Omit<MediaServerLiveSession, "path"> & { titleHidden: boolean } {
  const { path, ...rest } = session;
  if (options.adultInScope) return { ...rest, titleHidden: false };
  const localPath = path ? norm(toMediarrPath(path, options.mappings)) : null;
  const hide = !localPath || options.adultRoots.some((root) => under(localPath, norm(root)));
  return hide ? { ...rest, title: null, grandparentTitle: null, titleHidden: true } : { ...rest, titleHidden: false };
}

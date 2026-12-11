import type { Db } from "@mediarr/database";
import type { MediaServerMovieItem } from "@mediarr/integrations";
import { titleMediaServerFiles, toServerPath, type MediaServerPathMapping, type MediaServerReadOptions } from "./mediaServerDrift.js";

export interface TitleServerEvidence {
  status: "present" | "unknown";
  reason: "exact" | "no-assets" | "budget" | "mapping" | "ambiguous" | "incomplete" | "not-matched" | "unavailable" | "changed";
  checkedAt: string;
  matchedFiles: number;
  totalFiles: number | null;
  /** Only a single exact item may offer a deep link; never pick one of several items. */
  href: string | null;
}
const norm = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "");

/** Live, read-only evidence. No title/provider-name guessing and no inferred absence. */
export async function mediaServerTitleEvidence(
  db: Db, kind: "movie" | "series", identityId: string,
  source: {
    itemsPage(cursor: string | null): Promise<{ items: MediaServerMovieItem[]; next: string | null }>;
    itemWebLink(id: string): Promise<string | null>;
  },
  mappings: MediaServerPathMapping[] = [], options: MediaServerReadOptions = {}
): Promise<TitleServerEvidence> {
  const result: TitleServerEvidence = { status: "unknown", reason: "no-assets", checkedAt: new Date().toISOString(), matchedFiles: 0, totalFiles: 0, href: null };
  const snapshot = await titleMediaServerFiles(db, kind, identityId, options), files = snapshot.files;
  result.totalFiles = files.length;
  if (snapshot.limited) return { ...result, reason: "budget", totalFiles: null };
  if (!files.length) return result;
  if (files.length > 250) return { ...result, reason: "budget", totalFiles: null };
  try {
    result.reason = "mapping";
    const targets = files.map(file => norm(toServerPath(file.path, mappings)));
    // Multiple canonical assets with the same path cannot establish a unique binding.
    if (new Set(targets).size !== targets.length) return { ...result, reason: "ambiguous" };
    const matches = targets.map(() => new Set<string>());
    let cursor: string | null = null;
    const visited = new Set<string>();
    let count = 0;
    result.reason = "unavailable";
    do {
      const page = await source.itemsPage(cursor);
      count += page.items.length;
      if (count > 20_000) return { ...result, reason: "incomplete" };
      for (const item of page.items) {
        if (!/^[A-Za-z0-9-]{1,128}$/.test(item.id)) continue;
        targets.forEach((target, index) => {
          if (item.paths.some(path => norm(path) === target)) matches[index]!.add(item.id);
        });
      }
      cursor = page.next;
      if (cursor !== null) {
        if (visited.has(cursor) || visited.size >= 100) return { ...result, reason: "incomplete" };
        visited.add(cursor);
      }
    } while (cursor !== null);
    if (JSON.stringify(await titleMediaServerFiles(db, kind, identityId, options)) !== JSON.stringify(snapshot))
      return { ...result, reason: "changed", matchedFiles: 0, href: null };
    // A conflicting item for even one asset invalidates the whole title's evidence.
    result.matchedFiles = matches.filter(match => match.size === 1).length;
    if (matches.some(match => match.size !== 1)) return { ...result, reason: matches.some(match => match.size > 1) ? "ambiguous" : "not-matched" };
    result.status = "present";
    result.reason = "exact";
    result.matchedFiles = files.length;
    const ids = new Set(matches.flatMap(match => [...match]));
    if (kind === "movie" && ids.size === 1) {
      result.href = await source.itemWebLink([...ids][0]!);
    }
    // A canonical reassignment while the remote read was in flight invalidates the snapshot.
    if (JSON.stringify(await titleMediaServerFiles(db, kind, identityId, options)) !== JSON.stringify(snapshot))
      return { ...result, status: "unknown", reason: "changed", matchedFiles: 0, href: null };
    return result;
  } catch {
    // Offline, role refusal and invalid/ambiguous mappings all remain unknown.
    return { ...result, status: "unknown", reason: result.reason === "mapping" ? "mapping" : "unavailable", matchedFiles: 0, href: null };
  }
}

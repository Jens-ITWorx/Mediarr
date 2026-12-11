import type { Db } from "@mediarr/database";
import type { ReleaseGroup } from "@mediarr/indexers";
import { hidePrivateCorrelation, isAdultRef } from "./adultScope.js";

/**
 * ST015 — the recent REAL releases recorded for one title, rebuilt as release groups so a profile
 * (saved or unsaved draft) can be evaluated against them read-only. Source: the title's own decision
 * snapshots (newest first). Only recorded, already-sanitized candidate fields are used — title,
 * size, seeders, protocol and safe provenance; never download URLs, GUIDs or hashes. Nothing is
 * written, searched or grabbed.
 */

export interface RecentReleaseHistory {
  groups: ReleaseGroup[];
  snapshotsRead: number;
  candidatesSeen: number;
  /** more distinct releases were recorded than the preview evaluates */
  truncated: boolean;
}

const SNAPSHOT_LIMIT = 15;

type Recorded = {
  title?: unknown;
  sizeBytes?: unknown;
  seeders?: unknown;
  protocol?: unknown;
  provenance?: unknown;
};

function protocolOf(candidate: Recorded): "torrent" | "usenet" | null {
  const sources = Array.isArray(candidate.provenance) ? (candidate.provenance as Record<string, unknown>[]) : [];
  const declared = sources.map((source) => source?.protocol).filter((value) => value === "torrent" || value === "usenet");
  if (declared.length > 0 && declared.every((value) => value === declared[0])) return declared[0] as "torrent" | "usenet";
  if (candidate.protocol === "torrent" || candidate.protocol === "usenet") return candidate.protocol;
  return null;
}

const finiteOrNull = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

export async function recentReleaseHistory(
  db: Db,
  resourceRef: string,
  scope: { adult: boolean },
  limit = 20
): Promise<RecentReleaseHistory | null> {
  if (isAdultRef(resourceRef) && !scope.adult) return null;
  let query = db
    .selectFrom("decision_snapshots")
    .select(["id", "candidates", "decided_at"])
    .where("resource_ref", "=", resourceRef);
  if (!scope.adult) query = query.where(hidePrivateCorrelation("decision_snapshots.correlation_id"));
  const snapshots = await query.orderBy("decided_at", "desc").orderBy("id", "desc").limit(SNAPSHOT_LIMIT).execute();
  const seen = new Set<string>();
  const groups: ReleaseGroup[] = [];
  let candidatesSeen = 0;
  let truncated = false;
  for (const snapshot of snapshots) {
    let candidates: unknown;
    try {
      candidates = JSON.parse(snapshot.candidates);
    } catch {
      continue;
    }
    if (!Array.isArray(candidates)) continue;
    for (const raw of candidates as Recorded[]) {
      if (!raw || typeof raw !== "object" || typeof raw.title !== "string") continue;
      const title = raw.title.trim();
      if (!title || title.length > 1000) continue;
      candidatesSeen++;
      const protocol = protocolOf(raw);
      if (!protocol) continue;
      const key = `${protocol}:${title.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (groups.length >= limit) {
        truncated = true;
        continue;
      }
      const sizeBytes = finiteOrNull(raw.sizeBytes);
      const seeders = protocol === "torrent" ? finiteOrNull(raw.seeders) : null;
      const sources = (Array.isArray(raw.provenance) ? (raw.provenance as Record<string, unknown>[]) : []).slice(0, 8);
      const index = groups.length;
      groups.push({
        key: `release-preview:${index}`,
        title,
        sizeBytes,
        infohash: null,
        bestSeeders: seeders,
        sources: (sources.length ? sources : [{}]).map((source, sourceIndex) => ({
          protocol,
          indexerId: typeof source.indexerId === "string" ? source.indexerId : "release-preview",
          indexerName: typeof source.indexerName === "string" ? source.indexerName : "Recorded release",
          title,
          guid: `release-preview:${index}:${sourceIndex}`,
          downloadUrl: null,
          magnetUrl: protocol === "torrent" ? "magnet:release-preview" : null,
          infohash: null,
          sizeBytes,
          publishDate: typeof source.publishDate === "string" ? source.publishDate : null,
          seeders: protocol === "torrent" ? (finiteOrNull(source.seeders) ?? seeders) : null,
          leechers: null,
          categories: Array.isArray(source.categories)
            ? (source.categories as unknown[]).filter((value): value is number => typeof value === "number").slice(0, 32)
            : [],
          flags: Array.isArray(source.flags)
            ? (source.flags as unknown[]).filter((value): value is string => typeof value === "string").slice(0, 16)
            : [],
        })),
      });
    }
  }
  return { groups, snapshotsRead: snapshots.length, candidatesSeen, truncated };
}

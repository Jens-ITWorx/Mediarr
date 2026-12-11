import type { Db } from "@mediarr/database";
import { ACTIVE_GRAB_STATUSES } from "@mediarr/contracts/list-responses";

/** The newest still-moving grab for a resource, as a page row shows it ("Downloading 45%"). */
export interface ActiveTransfer {
  status: string;
  /** 0..1 as last reported by the download client, or null when unknown. */
  progress: number | null;
}

const CHUNK = 400;

/**
 * Newest active grab per resource ref (episode:…, season:…, movie:…). Refs without an active grab
 * are absent. Read-only; bounded to the refs a page already shows.
 */
export async function activeTransfersByRef(
  db: Db,
  refs: readonly string[]
): Promise<Map<string, ActiveTransfer>> {
  const out = new Map<string, ActiveTransfer & { at: string }>();
  const unique = [...new Set(refs)];
  for (let i = 0; i < unique.length; i += CHUNK) {
    const rows = await db
      .selectFrom("grabs")
      .select(["resource_ref", "status", "last_progress", "grabbed_at"])
      .where("resource_ref", "in", unique.slice(i, i + CHUNK))
      .where("status", "in", [...ACTIVE_GRAB_STATUSES])
      .execute();
    for (const row of rows) {
      if (!row.resource_ref) continue;
      const prev = out.get(row.resource_ref);
      if (prev && prev.at >= row.grabbed_at) continue;
      out.set(row.resource_ref, {
        status: row.status,
        progress: row.last_progress,
        at: row.grabbed_at,
      });
    }
  }
  return new Map([...out].map(([ref, { status, progress }]) => [ref, { status, progress }]));
}

/**
 * Per-episode active transfer for a series page: an episode's own grab wins; otherwise a season
 * pack grab covers every episode of that season.
 */
export async function episodeActiveTransfers(
  db: Db,
  seriesId: string,
  seasons: readonly { seasonNumber: number; episodes: readonly { identityId: string }[] }[]
): Promise<Map<string, ActiveTransfer>> {
  const episodeRef = (id: string) => `episode:${id}`;
  const seasonRef = (n: number) => `season:${seriesId}:${n}`;
  const refs = seasons.flatMap((season) => [
    seasonRef(season.seasonNumber),
    ...season.episodes.map((episode) => episodeRef(episode.identityId)),
  ]);
  const byRef = await activeTransfersByRef(db, refs);
  const out = new Map<string, ActiveTransfer>();
  for (const season of seasons) {
    const pack = byRef.get(seasonRef(season.seasonNumber));
    for (const episode of season.episodes) {
      const own = byRef.get(episodeRef(episode.identityId)) ?? pack;
      if (own) out.set(episode.identityId, own);
    }
  }
  return out;
}

import type { Db } from "@mediarr/database";
import type { DownloadClientAdapter } from "@mediarr/download-clients";

const INFOHASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

/**
 * The torrent behind an imported grab, when cross-seed can use it: the grab went to a real
 * seeding torrent client (not a debrid service or blackhole) and the client job id is the
 * infohash. Anything else answers null, so no cross-seed step is planned.
 */
export async function completedTorrentOf(
  db: Db,
  registry: { get(kind: string): DownloadClientAdapter },
  grabId: string
): Promise<{ infoHash: string } | null> {
  const row = await db
    .selectFrom("grabs")
    .innerJoin("download_clients", "download_clients.id", "grabs.download_client_id")
    .select(["grabs.external_client_job_id as externalId", "download_clients.kind as kind"])
    .where("grabs.id", "=", grabId)
    .executeTakeFirst();
  if (!row?.externalId || !INFOHASH.test(row.externalId)) return null;
  let adapter: DownloadClientAdapter;
  try {
    adapter = registry.get(row.kind);
  } catch {
    return null;
  }
  if (adapter.capabilities.protocol !== "torrent" || !adapter.capabilities.supportsSeedingState) return null;
  return { infoHash: row.externalId.toLowerCase() };
}

export interface CrossSeedNotificationRecord {
  at: string;
  outcome: string;
  infoHash: string;
}

/** The most recent cross-seed notification outcomes of one connection (its detail panel). */
export async function recentCrossSeedNotifications(
  db: Db,
  integrationId: string,
  limit = 10
): Promise<CrossSeedNotificationRecord[]> {
  const rows = await db
    .selectFrom("events")
    .select(["payload", "occurred_at"])
    .where("type", "=", "crossseed.notified")
    .where("resource_ref", "=", `integration:${integrationId}`)
    .orderBy("occurred_at", "desc")
    .limit(limit)
    .execute();
  return rows.flatMap((row) => {
    try {
      const payload = JSON.parse(row.payload ?? "null") as { outcome?: unknown; infoHash?: unknown } | null;
      if (typeof payload?.outcome !== "string" || typeof payload.infoHash !== "string") return [];
      return [{ at: row.occurred_at, outcome: payload.outcome, infoHash: payload.infoHash }];
    } catch {
      return [];
    }
  });
}

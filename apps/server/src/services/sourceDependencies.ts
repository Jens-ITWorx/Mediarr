import type { Db, DownloadClientsTable, IndexersTable } from "@mediarr/database";
import { sql } from "@mediarr/database";
import { LIVE_GRAB_STATES } from "./duplicateGrabs.js";

/**
 * ST005: what depends on a download client or indexer before it is disabled or deleted. Read-only
 * and bounded; the answer goes into the confirmation, it never blocks the operator's choice.
 */
export interface SourceDependencies {
  enabled: boolean;
  /** Grabs still in flight through this source. */
  liveGrabs: number;
  /** Grabs through this source in the last 30 days. */
  recentGrabs: number;
  /** True when no other ENABLED source can take over its protocol; null when unknown. */
  lastOfItsKind: boolean | null;
}

const RECENT_MS = 30 * 24 * 60 * 60 * 1000;

async function grabCounts(db: Db, column: "indexer_id" | "download_client_id", id: string) {
  const since = new Date(Date.now() - RECENT_MS).toISOString();
  const row = await db
    .selectFrom("grabs")
    .select([
      sql<number>`sum(case when status in (${sql.join(LIVE_GRAB_STATES.map((s) => sql`${s}`))}) then 1 else 0 end)`.as("live"),
      sql<number>`sum(case when grabbed_at >= ${since} then 1 else 0 end)`.as("recent"),
    ])
    .where(column, "=", id)
    .executeTakeFirst();
  return { liveGrabs: Number(row?.live ?? 0), recentGrabs: Number(row?.recent ?? 0) };
}

export async function clientDependencies(
  db: Db,
  id: string,
  protocolOf: (kind: string, client: DownloadClientsTable) => string | null
): Promise<SourceDependencies | null> {
  const client = await db.selectFrom("download_clients").selectAll().where("id", "=", id).executeTakeFirst();
  if (!client) return null;
  const protocol = protocolOf(client.kind, client);
  let lastOfItsKind: boolean | null = null;
  if (protocol) {
    const others = await db
      .selectFrom("download_clients")
      .selectAll()
      .where("enabled", "=", 1)
      .where("id", "!=", id)
      .execute();
    const protocols = others.map((other) => protocolOf(other.kind, other));
    lastOfItsKind = protocols.includes(protocol) ? false : protocols.includes(null) ? null : true;
  }
  return { enabled: client.enabled === 1, ...(await grabCounts(db, "download_client_id", id)), lastOfItsKind };
}

/** Use the same transport as the search listing, including RSS settings and imported definitions. */
export async function indexerDependencies(
  db: Db,
  id: string,
  protocolOf: (row: IndexersTable) => Promise<"torrent" | "usenet" | "direct" | "unknown">
): Promise<SourceDependencies | null> {
  const indexer = await db.selectFrom("indexers").selectAll().where("id", "=", id).executeTakeFirst();
  if (!indexer) return null;
  const resolve = (row: IndexersTable) => protocolOf(row).catch(() => null);
  const protocol = await resolve(indexer);
  let lastOfItsKind: boolean | null = null;
  if (protocol && protocol !== "unknown") {
    const others = await db.selectFrom("indexers").selectAll().where("enabled", "=", 1).where("id", "!=", id).execute();
    lastOfItsKind = true;
    for (const other of others) {
      const replacement = await resolve(other);
      // Undeclared transports are review-only. A read failure leaves the answer uncertain.
      if (replacement === null) lastOfItsKind = null;
      if (replacement === protocol) {
        lastOfItsKind = false;
        break;
      }
    }
  }
  return { enabled: indexer.enabled === 1, ...(await grabCounts(db, "indexer_id", id)), lastOfItsKind };
}

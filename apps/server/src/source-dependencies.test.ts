import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, type Db, type DownloadClientsTable } from "@mediarr/database";
import { clientDependencies, indexerDependencies } from "./services/sourceDependencies.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function client(db: Db, id: string, kind: string, enabled = 1, settings: Record<string, unknown> = {}) {
  const now = nowIso();
  await db.insertInto("download_clients").values({
    id, name: id, kind, enabled, priority: 1, host: "h", port: 1, use_ssl: 0, url_base: null, username: null,
    password: null, api_key: null, category: null, settings: JSON.stringify(settings), created_at: now, updated_at: now,
  } as never).execute();
}

async function grab(db: Db, id: string, clientId: string, status: string) {
  await db.insertInto("grabs").values({
    id, release_title: id, resource_ref: "movie:1", indexer_id: null, download_client_id: clientId,
    external_client_job_id: null, status, grabbed_at: nowIso(), completed_at: null, import_plan_id: null,
    correlation_id: `corr-${String(Math.random()).slice(2)}`, stall_strikes: 0, last_progress: null, last_progress_at: null, failure_reason: null,
    output_path: null, representation_slot: null, representation_slot_id: null, representation_slot_key: null, idempotency_key: id,
  } as never).execute();
}

describe("source dependencies (ST005)", () => {
  it("resolves each configured protocol rather than grouping all blackhole instances together", async () => {
    const ctx = await createSqliteTestDb(); cleanups.push(ctx.cleanup);
    const db = ctx.handle.db;
    await client(db, "usenet-watch", "blackhole", 1, { protocol: "usenet" });
    await client(db, "torrent-watch", "blackhole", 1, { protocol: "torrent" });
    const protocolOf = (kind: string, row: DownloadClientsTable) => kind === "blackhole"
      ? JSON.parse(row.settings).protocol as string : kind === "sabnzbd" ? "usenet" : null;
    expect((await clientDependencies(db, "usenet-watch", protocolOf))!.lastOfItsKind).toBe(true);
    await client(db, "sab", "sabnzbd");
    expect((await clientDependencies(db, "usenet-watch", protocolOf))!.lastOfItsKind).toBe(false);
    await client(db, "unknown", "unsupported");
    expect((await clientDependencies(db, "torrent-watch", protocolOf))!.lastOfItsKind).toBeNull();
  });

  it("counts live and recent grabs and knows when a client is the last of its protocol", async () => {
    const ctx = await createSqliteTestDb();
    cleanups.push(() => ctx.cleanup());
    const db = ctx.handle.db;
    await client(db, "qbit", "qbittorrent");
    await client(db, "sab", "sabnzbd");
    await client(db, "deluge", "deluge", 0);
    await grab(db, "g1", "qbit", "downloading");
    await grab(db, "g2", "qbit", "imported");
    const protocolOf = (kind: string) => (kind === "sabnzbd" ? "usenet" : "torrent");
    expect(await clientDependencies(db, "qbit", protocolOf)).toEqual({ enabled: true, liveGrabs: 1, recentGrabs: 2, lastOfItsKind: true });
    await client(db, "transmission", "transmission");
    expect((await clientDependencies(db, "qbit", protocolOf))!.lastOfItsKind).toBe(false);
    expect((await clientDependencies(db, "qbit", () => null))!.lastOfItsKind).toBeNull();
    expect(await clientDependencies(db, "missing", protocolOf)).toBeNull();
    expect(await indexerDependencies(db, "missing", async () => "unknown")).toBeNull();
  });
});

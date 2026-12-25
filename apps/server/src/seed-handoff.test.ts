import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import {
  capabilityTable,
  type DownloadClientAdapter,
  type SeedGoal,
} from "@mediarr/download-clients";
import {
  readSeedHandoffReceipt,
  runSeedHandoff,
  SEED_HANDOFF_REASSERT_MS,
  type SeedHandoffDeps,
} from "./services/seedHandoff.js";

/**
 * Prowlarr row "Seedgedrag bij de ingestelde clients": the handoff job pushes every open seed
 * contract into its client, survives a Mediarr restart (goals re-read from the database and
 * re-applied by the new process) and a client restart (periodic re-assertion), stays inside the
 * effect gate and never touches donor-adopted or satisfied contracts.
 */

let ctx: TestDbContext;
let db: Db;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});
afterEach(async () => ctx.cleanup());

/** A torrent client that keeps per-torrent goals in memory; `restart(true)` loses them. */
function fakeClient(kind: string, supported = true) {
  const state = new Map<string, SeedGoal>();
  const calls: { externalId: string; goal: SeedGoal }[] = [];
  let failing = false;
  const adapter = {
    kind,
    capabilities: capabilityTable("torrent", { supportsSeedPolicy: supported, supportsSeedingState: true }),
    ...(supported
      ? {
          applySeedGoal: async (_cap: unknown, _config: unknown, externalId: string, goal: SeedGoal) => {
            if (failing) throw new Error("client unreachable");
            calls.push({ externalId, goal });
            state.set(externalId, goal);
            return { enforcement: "stops-at-goal" as const, native: { ratioLimit: goal.minRatio ?? -1 } };
          },
        }
      : {}),
  } as unknown as DownloadClientAdapter;
  return {
    adapter, calls, state,
    restart: (losesLimits: boolean) => { if (losesLimits) state.clear(); },
    fail: (value: boolean) => { failing = value; },
  };
}

async function seedGrab(options: {
  clientKind?: string; clientId?: string; status?: string; source?: string; ratio?: number | null;
  seconds?: number | null; satisfied?: boolean; externalId?: string;
}) {
  const clientId = options.clientId ?? "client-1";
  if (!(await db.selectFrom("download_clients").select("id").where("id", "=", clientId).executeTakeFirst()))
    await db.insertInto("download_clients").values({
      id: clientId, name: clientId, kind: options.clientKind ?? "qbittorrent", enabled: 1, priority: 0,
      host: "fixture.invalid", port: 1, use_ssl: 0, url_base: null, username: null, password: null,
      api_key: null, category: null, settings: "{}", created_at: nowIso(), updated_at: nowIso(),
    }).execute();
  const grabId = randomUUID(), at = nowIso();
  const externalId = options.externalId ?? randomUUID().replace(/-/g, "").padEnd(40, "0");
  await db.insertInto("grabs").values({
    id: grabId, actor_user_id: null, release_title: "Synthetic.Release", resource_ref: `movie:${randomUUID()}`,
    indexer_id: null, download_client_id: clientId, external_client_job_id: externalId,
    status: (options.status ?? "downloading") as "downloading", grabbed_at: at, completed_at: null,
    import_plan_id: null, correlation_id: grabId, stall_strikes: null, last_progress: 0.5,
    last_progress_at: at, failure_reason: null, output_path: null, representation_slot: null,
    representation_slot_id: null, representation_slot_key: null, idempotency_key: null,
  }).execute();
  const contractId = randomUUID();
  await db.insertInto("seed_contracts").values({
    id: contractId, grab_id: grabId, min_ratio: options.ratio === undefined ? 2 : options.ratio,
    min_seed_time_seconds: options.seconds ?? null, pack_min_seed_time_seconds: null,
    source: options.source ?? "merged", created_at: at, satisfied_at: options.satisfied ? at : null,
  }).execute();
  return { grabId, contractId, externalId };
}

function deps(adapters: Record<string, DownloadClientAdapter>, overrides: Partial<SeedHandoffDeps> = {}): SeedHandoffDeps {
  return {
    db,
    bootId: "boot-1",
    adapterFor: (kind) => adapters[kind] ?? null,
    configFor: (client) => ({
      id: client.id, name: client.name, kind: client.kind, host: client.host, port: client.port, useSsl: false,
      urlBase: null, username: null, password: null, apiKey: null, category: null, settings: {},
    }),
    authorizeExternal: () => mintTestCapability("EXTERNAL_MUTATION", "download.setSeedPolicy"),
    authorizeRecord: () => mintTestCapability("DB_MUTATE", "download.seed-handoff.record"),
    ...overrides,
  };
}

describe("seed handoff", () => {
  it("hands every open goal to its client once and records a receipt", async () => {
    const qbt = fakeClient("qbittorrent");
    const a = await seedGrab({ ratio: 2 });
    const b = await seedGrab({ ratio: null, seconds: 7200, status: "imported" });
    const first = await runSeedHandoff(deps({ qbittorrent: qbt.adapter }));
    expect(first).toMatchObject({ applied: 2, failed: 0 });
    expect(qbt.state.get(a.externalId)).toEqual({ minRatio: 2, minSeedTimeSeconds: null });
    expect(qbt.state.get(b.externalId)).toEqual({ minRatio: null, minSeedTimeSeconds: 7200 });
    expect(await readSeedHandoffReceipt(db, a.contractId)).toMatchObject({ status: "applied", enforcement: "stops-at-goal" });
    // same process, nothing changed: no second client call
    expect(await runSeedHandoff(deps({ qbittorrent: qbt.adapter }))).toMatchObject({ applied: 0, unchanged: 2 });
    expect(qbt.calls).toHaveLength(2);
  });

  it("re-reads goals from the database and re-applies them after a Mediarr restart", async () => {
    const qbt = fakeClient("qbittorrent");
    const a = await seedGrab({ ratio: 3 });
    await runSeedHandoff(deps({ qbittorrent: qbt.adapter }, { bootId: "before-restart" }));
    // new process: only the database survives; the client may have restarted meanwhile too
    qbt.restart(true);
    const after = await runSeedHandoff(deps({ qbittorrent: qbt.adapter }, { bootId: "after-restart" }));
    expect(after).toMatchObject({ reasserted: 1, applied: 0 });
    expect(qbt.state.get(a.externalId)).toEqual({ minRatio: 3, minSeedTimeSeconds: null });
    expect(await runSeedHandoff(deps({ qbittorrent: qbt.adapter }, { bootId: "after-restart" }))).toMatchObject({ unchanged: 1 });
  });

  it("re-asserts goals a restarted client lost, within the re-assertion window", async () => {
    const qbt = fakeClient("qbittorrent");
    const a = await seedGrab({ ratio: 1.5 });
    const start = Date.now();
    await runSeedHandoff(deps({ qbittorrent: qbt.adapter }, { now: () => new Date(start) }));
    qbt.restart(true);
    expect(await runSeedHandoff(deps({ qbittorrent: qbt.adapter }, { now: () => new Date(start + 60_000) })))
      .toMatchObject({ unchanged: 1 });
    const later = await runSeedHandoff(deps({ qbittorrent: qbt.adapter }, {
      now: () => new Date(start + SEED_HANDOFF_REASSERT_MS),
    }));
    expect(later).toMatchObject({ reasserted: 1 });
    expect(qbt.state.get(a.externalId)).toEqual({ minRatio: 1.5, minSeedTimeSeconds: null });
  });

  it("re-applies when the goal changes and retries a failed handoff", async () => {
    const qbt = fakeClient("qbittorrent");
    const a = await seedGrab({ ratio: 1 });
    qbt.fail(true);
    expect(await runSeedHandoff(deps({ qbittorrent: qbt.adapter }))).toMatchObject({ failed: 1 });
    expect(await readSeedHandoffReceipt(db, a.contractId)).toMatchObject({ status: "failed", detail: "client unreachable" });
    qbt.fail(false);
    expect(await runSeedHandoff(deps({ qbittorrent: qbt.adapter }))).toMatchObject({ applied: 1 });
    await db.updateTable("seed_contracts").set({ min_ratio: 2.5 }).where("id", "=", a.contractId).execute();
    expect(await runSeedHandoff(deps({ qbittorrent: qbt.adapter }))).toMatchObject({ applied: 1 });
    expect(qbt.state.get(a.externalId)?.minRatio).toBe(2.5);
  });

  it("records clients without a per-torrent seed API visibly and never calls them", async () => {
    const rt = fakeClient("rtorrent", false), aria = fakeClient("aria2", false);
    const r = await seedGrab({ clientKind: "rtorrent", clientId: "rt" });
    const x = await seedGrab({ clientKind: "aria2", clientId: "aria" });
    const result = await runSeedHandoff(deps({ rtorrent: rt.adapter, aria2: aria.adapter }));
    expect(result).toMatchObject({ unsupported: 2, applied: 0 });
    expect(await readSeedHandoffReceipt(db, r.contractId)).toMatchObject({ status: "unsupported" });
    expect(await readSeedHandoffReceipt(db, x.contractId)).toMatchObject({ status: "at-add" });
  });

  it("leaves donor-adopted, satisfied, goal-less and failed grabs alone and drops their receipts", async () => {
    const qbt = fakeClient("qbittorrent");
    await seedGrab({ source: "migration-adoption" });
    await seedGrab({ satisfied: true });
    await seedGrab({ ratio: null, seconds: null });
    await seedGrab({ status: "failed" });
    const open = await seedGrab({ ratio: 2 });
    await runSeedHandoff(deps({ qbittorrent: qbt.adapter }));
    expect(qbt.calls.map((call) => call.externalId)).toEqual([open.externalId]);
    await db.updateTable("seed_contracts").set({ satisfied_at: nowIso() }).where("id", "=", open.contractId).execute();
    await runSeedHandoff(deps({ qbittorrent: qbt.adapter }));
    expect(await readSeedHandoffReceipt(db, open.contractId)).toBeNull();
  });

  it("stays inside the effect gate: nothing is sent or recorded while external changes are denied", async () => {
    const qbt = fakeClient("qbittorrent");
    const a = await seedGrab({ ratio: 2 });
    const denied = await runSeedHandoff(deps({ qbittorrent: qbt.adapter }, { authorizeExternal: async () => null }));
    expect(denied).toMatchObject({ skipped: "external changes are suppressed", applied: 0 });
    expect(qbt.calls).toEqual([]);
    expect(await readSeedHandoffReceipt(db, a.contractId)).toBeNull();
    // a denied receipt write after an allowed client call leaves no receipt; the next pass retries
    await runSeedHandoff(deps({ qbittorrent: qbt.adapter }, { authorizeRecord: async () => null }));
    expect(await readSeedHandoffReceipt(db, a.contractId)).toBeNull();
  });
});

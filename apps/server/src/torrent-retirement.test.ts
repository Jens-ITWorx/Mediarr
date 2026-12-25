import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, link, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  AdapterRegistry,
  SeedContractStore,
  capabilityTable,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { EffectBroker, assertCapability } from "@mediarr/effects";
import { JobEngine, registerPrivacyCorrelation } from "@mediarr/jobs";
import { OwnershipGraph } from "@mediarr/storage";
import { TorrentRetirementService } from "./services/torrentRetirement.js";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { hashPassword } from "./services/passwords.js";
import { createUser } from "./services/users.js";

const A = "a".repeat(40),
  B = "b".repeat(40);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
async function fixture() {
  const ctx = await createSqliteTestDb(),
    db = ctx.handle.db;
  const root = await mkdtemp(path.join(tmpdir(), "mediarr-retire-128-"));
  const payload = path.join(root, "payload.bin"),
    sibling = path.join(root, "crossseed.bin");
  await writeFile(payload, "original immutable public fixture bytes");
  await link(payload, sibling);
  const now = nowIso(),
    actor = randomUUID(),
    clientId = randomUUID(),
    grabId = randomUUID(),
    planId = randomUUID();
  await db
    .insertInto("users")
    .values({
      id: actor,
      username: "admin",
      password_hash: "fixture-not-used",
      role: "admin",
      created_at: now,
      updated_at: now,
      disabled_at: null,
    })
    .execute();
  await db
    .insertInto("download_clients")
    .values({
      id: clientId,
      name: "Owned client",
      kind: "retire-fixture",
      enabled: 1,
      priority: 0,
      host: "fixture.invalid",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: "private-client-secret",
      api_key: null,
      category: null,
      settings: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("import_plans")
    .values({
      id: planId,
      status: "completed",
      plan: "{}",
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: now,
      error: null,
      op_count: 0,
    })
    .execute();
  await db
    .insertInto("grabs")
    .values({
      id: grabId,
      release_title: "Owned imported payload",
      resource_ref: `movie:${randomUUID()}`,
      indexer_id: null,
      download_client_id: clientId,
      external_client_job_id: A,
      status: "imported",
      grabbed_at: now,
      completed_at: now,
      import_plan_id: planId,
      correlation_id: randomUUID(),
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: payload,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: null,
    })
    .execute();
  await new SeedContractStore(db).create(
    grabId,
    { minRatio: 1, minSeedTimeSeconds: 100, packMinSeedTimeSeconds: null },
    "explicit-fixture"
  );
  const graph = new OwnershipGraph(db),
    torrentId = `${clientId}:${A}`;
  for (const [hash, file] of [
    [A, payload],
    [B, sibling],
  ])
    await graph.ingestTorrent({
      clientId,
      hash: hash!,
      name: "Owned payload",
      state: hash === A ? "unregistered" : "completed",
      savePath: root,
      category: null,
      tags: [],
      content: [{ relPath: path.basename(file!), absPath: file!, sizeBytes: 39 }],
    });
  let jobs: ClientJob[] = [A, B].map((externalId) => ({
    externalId,
    name: "Owned payload",
    state: "completed",
    progress: 1,
    sizeBytes: 39,
    uploadedBytes: 78,
    ratio: 2,
    seedingTimeSeconds: 200,
    etaSeconds: null,
    category: null,
    savePath: root,
    contentPath: payload,
    seeding: true,
    errorMessage: null,
  }));
  let trackers = [
    {
      url: "https://tracker.invalid/announce?passkey=private-tracker-secret",
      status: "Unregistered torrent",
      tier: 0,
      peers: 0,
    },
  ];
  let throwList = false,
    throwRemove = false,
    keepTarget = false,
    denied = false,
    removeCalls = 0;
  const adapter: DownloadClientAdapter = {
    kind: "retire-fixture",
    capabilities: capabilityTable("torrent", {
      supportsRemove: true,
      reportsFiles: true,
      reportsTrackers: true,
    }),
    testConnection: async () => ({ ok: true }),
    add: async () => ({ externalId: null }),
    getJobs: async () => {
      if (throwList) throw Error("private-client-secret");
      return structuredClone(jobs);
    },
    getJobsSnapshot: async () => {
      if (throwList) throw Error("private-client-secret");
      return {
        jobs: structuredClone(jobs),
        complete: true,
        authenticated: true,
        observedAt: new Date().toISOString(),
      };
    },
    getFiles: async () => [
      { index: 0, path: "payload.bin", sizeBytes: 39, progress: 1, priority: "normal" },
    ],
    getTrackers: async () => structuredClone(trackers),
    remove: async (cap, _config, externalId, options) => {
      assertCapability(cap, "EXTERNAL_MUTATION");
      expect(externalId).toBe(A);
      expect(options).toEqual({ deleteData: false });
      expect(
        (
          await db
            .selectFrom("torrent_retirements")
            .selectAll()
            .where("is_current", "=", 1)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("dispatching");
      removeCalls++;
      if (!keepTarget) jobs = jobs.filter((j) => j.externalId !== A);
      if (throwRemove) throw Error("lost response private-tracker-secret");
    },
  };
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const broker = new EffectBroker({
    authorize: async () => ({
      allowed: !denied,
      planOnly: denied,
      reason: denied ? "Observe" : "normal",
      mode: denied ? "observe" : "normal",
    }),
  });
  let engine: JobEngine, service: TorrentRetirementService;
  const remembered: string[] = [];
  const wire = () => {
    engine = new JobEngine(db, { pollMs: 10 });
    service = new TorrentRetirementService({
      db,
      engine,
      registry,
      brokerFor: () => broker,
      ownership: graph,
      privateCorrelations: { remember: (id) => remembered.push(id) },
    });
    engine.registerHandler("torrent.retire", (c) => service.execute(c));
    engine.registerHandler("torrent.retire-reconcile", (c) => service.reconcile(c));
  };
  wire();
  cleanups.push(async () => {
    await engine.stop();
    await ctx.cleanup();
    expect(path.basename(root)).toMatch(/^mediarr-retire-128-/);
    await rm(root, { recursive: true, force: true });
  });
  const review = () => service.review(torrentId, actor);
  const apply = async () => {
    const r = await review();
    expect(r.canApply).toBe(true);
    return service.apply(torrentId, r.revision!, actor, randomUUID());
  };
  const finish = async (id: string | null) => {
    expect(id).toBeTruthy();
    await engine.start();
    const deadline = Date.now() + 5000;
    for (;;) {
      const row = await engine.get(id!);
      if (row && ["failed", "succeeded", "cancelled"].includes(row.status)) {
        await engine.stop();
        return row;
      }
      if (Date.now() > deadline) throw Error("retirement job did not terminate");
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return {
    db,
    handle: ctx.handle,
    remembered,
    actor,
    clientId,
    grabId,
    torrentId,
    root,
    payload,
    sibling,
    adapter,
    review,
    apply,
    finish,
    get service() {
      return service;
    },
    get engine() {
      return engine;
    },
    get removeCalls() {
      return removeCalls;
    },
    get jobs() {
      return jobs;
    },
    set jobs(v: ClientJob[]) {
      jobs = v;
    },
    set trackers(v: typeof trackers) {
      trackers = v;
    },
    set throwList(v: boolean) {
      throwList = v;
    },
    set throwRemove(v: boolean) {
      throwRemove = v;
    },
    set keepTarget(v: boolean) {
      keepTarget = v;
    },
    set denied(v: boolean) {
      denied = v;
    },
    restart: async () => {
      await engine.stop();
      wire();
    },
  };
}

describe("finding-bound unregistered torrent retirement", () => {
  it.each([
    ["comic-volume", "Saga Complete"],
    ["comic-issue", "Saga #001-#006 (2012)"],
    ["season", "Show S01"],
    ["seasons", "Show S01-S02"],
  ])("holds %s through its full pack obligation without touching client data", async (kind, title) => {
    const f = await fixture();
    await f.db.updateTable("grabs").set({ resource_ref: `${kind}:${randomUUID()}`, release_title: title }).execute();
    await f.db.updateTable("seed_contracts").set({ pack_min_seed_time_seconds: 300 }).execute();
    expect(await f.review()).toMatchObject({ canApply: false, reason: "seed_obligations_held" });
    f.jobs = f.jobs.map(job => ({ ...job, seedingTimeSeconds: 300 }));
    expect(await f.review()).toMatchObject({ canApply: true, deleteData: false });
    expect(f.removeCalls).toBe(0);
  });
  it("pure review does not satisfy seeding; actual durable intent removes exact hash without data and preserves crossseed bytes/claims", async () => {
    const f = await fixture();
    const original = await readFile(f.payload);
    const before = await f.db.selectFrom("seed_contracts").selectAll().executeTakeFirstOrThrow();
    const r = await f.review();
    expect(r).toMatchObject({ canApply: true, deleteData: false, receipt: null });
    expect(JSON.stringify(r)).not.toMatch(/private-|passkey|payload.bin/);
    expect(await f.db.selectFrom("seed_contracts").selectAll().executeTakeFirstOrThrow()).toEqual(
      before
    );
    const intent = await f.apply();
    expect((await f.finish(intent.jobId)).status).toBe("succeeded");
    expect(f.removeCalls).toBe(1);
    expect(await readFile(f.payload)).toEqual(original);
    expect(await readFile(f.sibling)).toEqual(original);
    const claims = await f.db
      .selectFrom("ownership_claims")
      .select(["owner_ref", "active"])
      .execute();
    expect(claims.find((c) => c.owner_ref === f.torrentId)?.active).toBe(0);
    expect(claims.find((c) => c.owner_ref === `${f.clientId}:${B}`)?.active).toBe(1);
    expect(await f.review()).toMatchObject({ receipt: { status: "retired", deleteData: false } });
    const receipt = await f.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(receipt.evidence_json).not.toMatch(/private-client-secret|private-tracker-secret/);
    const { retiredTorrentSource } = await import("./services/retiredTorrentSource.js");
    const ownClaim = await f.db
      .selectFrom("ownership_claims")
      .select("id")
      .where("owner_ref", "=", f.torrentId)
      .executeTakeFirstOrThrow();
    expect(await retiredTorrentSource(f.db, ownClaim.id)).toMatchObject({
      torrentId: f.torrentId,
      authorityHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(await f.service.apply(f.torrentId, r.revision!, f.actor, randomUUID())).toMatchObject({
      id: intent.id,
      status: "retired",
    });
    expect(f.removeCalls).toBe(1);
    const migration =
      await import("../../../packages/database/src/migrations/0143_torrent_retirements.js");
    await expect(
      migration.down(f.db as unknown as Parameters<typeof migration.down>[0])
    ).rejects.toThrow("Cannot discard durable torrent retirement receipts");
    expect(await f.db.selectFrom("torrent_retirements").selectAll().execute()).toHaveLength(1);
  });
  it.each(["not-imported", "no-contract", "adopted", "outstanding", "no-claims"])(
    "holds %s without RPC",
    async (mode) => {
      const f = await fixture();
      if (mode === "not-imported")
        await f.db.updateTable("grabs").set({ status: "completed" }).execute();
      if (mode === "no-contract") await f.db.deleteFrom("seed_contracts").execute();
      if (mode === "adopted")
        await f.db
          .updateTable("seed_contracts")
          .set({ source: "migration-adoption", satisfied_at: nowIso() })
          .execute();
      if (mode === "outstanding")
        f.jobs = f.jobs.map((j) => ({ ...j, ratio: 0, seedingTimeSeconds: 0 }));
      if (mode === "no-claims")
        await f.db
          .updateTable("ownership_claims")
          .set({ active: 0 })
          .where("owner_ref", "=", f.torrentId)
          .execute();
      if (["not-imported", "no-claims"].includes(mode))
        await expect(f.review()).rejects.toMatchObject({ statusCode: 409 });
      else
        expect(await f.review()).toMatchObject({
          canApply: false,
          reason: "seed_obligations_held",
        });
      expect(f.removeCalls).toBe(0);
      expect(await f.db.selectFrom("torrent_retirements").selectAll().execute()).toEqual([]);
    }
  );
  it.each(["tracker", "config", "key", "pathmapping", "files", "claim"])(
    "refuses stale reviewed %s evidence",
    async (kind) => {
      const f = await fixture(),
        r = await f.review();
      if (kind === "tracker")
        f.trackers = [{ url: "https://tracker.invalid", status: "Working", tier: 0, peers: 1 }];
      if (kind === "config")
        await f.db.updateTable("download_clients").set({ host: "other.invalid" }).execute();
      if (kind === "key")
        await f.db.updateTable("download_clients").set({ api_key: "new-private-key" }).execute();
      if (kind === "pathmapping")
        await f.db
          .updateTable("download_clients")
          .set({
            settings: JSON.stringify({
              pathMappings: [{ remotePrefix: "/old", localPrefix: "/new" }],
            }),
          })
          .execute();
      if (kind === "files")
        f.adapter.getFiles = async () => [
          { index: 0, path: "other.bin", sizeBytes: 39, progress: 1, priority: "normal" },
        ];
      if (kind === "claim")
        await f.db
          .updateTable("ownership_claims")
          .set({ active: 0 })
          .where("owner_ref", "=", f.torrentId)
          .execute();
      await expect(
        f.service.apply(f.torrentId, r.revision!, f.actor, randomUUID())
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(f.removeCalls).toBe(0);
    }
  );
  it("Observe refuses apply and execution even for an existing reviewed intent", async () => {
    const f = await fixture(),
      r = await f.review();
    f.denied = true;
    await expect(
      f.service.apply(f.torrentId, r.revision!, f.actor, randomUUID())
    ).rejects.toMatchObject({ statusCode: 503 });
    f.denied = false;
    const i = await f.apply();
    f.denied = true;
    expect((await f.finish(i.jobId)).status).toBe("failed");
    expect(f.removeCalls).toBe(0);
  });
  it("health-only timestamps and growing seeding telemetry do not invalidate effective client review", async () => {
    const f = await fixture(),
      r = await f.review();
    await f.db
      .updateTable("download_clients")
      .set({ updated_at: "2099-01-01T00:00:00.000Z" })
      .execute();
    f.jobs = f.jobs.map((j) => ({
      ...j,
      ratio: 10,
      seedingTimeSeconds: 1000,
      uploadedBytes: 10000,
    }));
    const intent = await f.service.apply(f.torrentId, r.revision!, f.actor, randomUUID());
    await f.db.updateTable("download_clients").set({ updated_at: nowIso() }).execute();
    await f.finish(intent.jobId);
    expect(f.removeCalls).toBe(1);
    expect((await f.review()).receipt?.status).toBe("retired");
  });
  it("missing historical dispatch proof cannot authorize claim release", async () => {
    const f = await fixture();
    await f.apply();
    await f.db.updateTable("torrent_retirements").set({ status: "dispatching" }).execute();
    await f.db.updateTable("jobs").set({ status: "failed", finished_at: nowIso() }).execute();
    f.jobs = f.jobs.filter((j) => j.externalId !== A);
    const rec = await f.service.enqueueReconcile(f.torrentId, f.actor, randomUUID());
    await f.finish(rec.jobId);
    expect((await f.review()).receipt?.status).toBe("uncertain");
    expect(f.removeCalls).toBe(0);
    expect(
      (
        await f.db
          .selectFrom("ownership_claims")
          .select("active")
          .where("owner_ref", "=", f.torrentId)
          .executeTakeFirstOrThrow()
      ).active
    ).toBe(1);
  });
  it("deduplicates concurrent apply before the engine starts", async () => {
    const f = await fixture(),
      r = await f.review();
    const results = await Promise.allSettled(
      [1, 2].map(() => f.service.apply(f.torrentId, r.revision!, f.actor, randomUUID()))
    );
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    expect(await f.db.selectFrom("torrent_retirements").selectAll().execute()).toHaveLength(1);
    expect(await f.db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
  });
  it("lost remove response never retransmits; restart and explicit reconciliation proves absence", async () => {
    const f = await fixture();
    f.throwRemove = true;
    const i = await f.apply();
    expect((await f.finish(i.jobId)).status).toBe("succeeded");
    expect(await f.review()).toMatchObject({
      receipt: { status: "uncertain", canReconcile: true },
    });
    expect(f.removeCalls).toBe(1);
    await f.restart();
    const rec = await f.service.enqueueReconcile(f.torrentId, f.actor, randomUUID());
    expect((await f.finish(rec.jobId)).status).toBe("succeeded");
    expect(await f.review()).toMatchObject({ receipt: { status: "retired" } });
    expect(f.removeCalls).toBe(1);
  });
  it.each(["common survivor", "disjoint survivors"])("requires a common reviewed anchor across both snapshots: %s", async (mode) => {
    const f = await fixture(), C = "c".repeat(40);
    f.jobs = [...f.jobs, { ...f.jobs[1]!, externalId: C }];
    f.throwRemove = true;
    const first = await f.apply();
    await f.finish(first.jobId);
    if (mode === "common survivor") f.jobs = f.jobs.filter((job) => job.externalId !== C);
    else {
      const inventory = f.adapter.getJobsSnapshot!;
      let reads = 0;
      f.adapter.getJobsSnapshot = async (config) => {
        const snapshot = await inventory(config), anchor = ++reads % 2 ? B : C;
        return { ...snapshot, jobs: snapshot.jobs.filter((job) => job.externalId === anchor) };
      };
    }
    const reconciliation = await f.service.enqueueReconcile(f.torrentId, f.actor, randomUUID());
    await f.finish(reconciliation.jobId);
    expect(await f.review()).toMatchObject({ receipt: { status: mode === "common survivor" ? "retired" : "uncertain" } });
    expect(f.removeCalls).toBe(1);
    expect((await f.db.selectFrom("ownership_claims").select("active").where("owner_ref", "=", f.torrentId).executeTakeFirstOrThrow()).active)
      .toBe(mode === "common survivor" ? 0 : 1);
  });
  it.each(["empty", "collapsed", "present", "failed-list"])(
    "retains claims on %s post-removal evidence and does not repeat RPC",
    async (mode) => {
      const f = await fixture();
      f.throwRemove = true;
      f.keepTarget = mode === "present";
      const i = await f.apply();
      await f.finish(i.jobId);
      if (mode === "empty") f.jobs = [];
      if (mode === "collapsed") f.jobs = [{ ...f.jobs[0]!, externalId: "c".repeat(40) }];
      if (mode === "failed-list") f.throwList = true;
      const rec = await f.service.enqueueReconcile(f.torrentId, f.actor, randomUUID());
      await f.finish(rec.jobId);
      if (mode === "present")
        expect(await f.review()).toMatchObject({ canApply: true, receipt: null });
      else expect(await f.review()).toMatchObject({ receipt: { status: "uncertain" } });
      expect(f.removeCalls).toBe(1);
      expect(
        (
          await f.db
            .selectFrom("ownership_claims")
            .select("active")
            .where("owner_ref", "=", f.torrentId)
            .executeTakeFirstOrThrow()
        ).active
      ).toBe(1);
    }
  );
  it("persisted dispatching after crash is visible offline and can reconcile without sending removal", async () => {
    const f = await fixture();
    f.throwRemove = true;
    const i = await f.apply();
    await f.finish(i.jobId);
    await f.db.updateTable("torrent_retirements").set({ status: "dispatching" }).execute();
    await f.db.updateTable("jobs").set({ status: "failed", finished_at: nowIso() }).execute();
    f.throwList = true;
    await f.db.updateTable("download_clients").set({ enabled: 0 }).execute();
    expect(await f.review()).toMatchObject({
      receipt: { status: "uncertain", canReconcile: true },
    });
    await f.db.updateTable("download_clients").set({ enabled: 1 }).execute();
    f.throwList = false;
    f.jobs = f.jobs.filter((j) => j.externalId !== A);
    await f.restart();
    const rec = await f.service.enqueueReconcile(f.torrentId, f.actor, randomUUID());
    await f.finish(rec.jobId);
    expect(f.removeCalls).toBe(1);
    expect((await f.review()).receipt?.status).toBe("retired");
  });
  it("worker rechecks tracker and current admin/adult permissions before dispatch", async () => {
    const f = await fixture(),
      i = await f.apply();
    await f.db
      .updateTable("grabs")
      .set({ resource_ref: `adult-movie:${randomUUID()}` })
      .execute();
    await f.finish(i.jobId);
    expect(f.removeCalls).toBe(0);
    await expect(f.review()).rejects.toMatchObject({ statusCode: 404 });
  });
  it("cancellation before dispatch leaves an inspectable hold without RPC", async () => {
    const f = await fixture(),
      i = await f.apply();
    await f.engine.requestCancel(i.jobId!);
    await f.engine.start();
    await f.engine.stop();
    expect(f.removeCalls).toBe(0);
    expect(await f.review()).toMatchObject({ canApply: true, receipt: null });
    expect(await f.db.selectFrom("torrent_retirements").selectAll().execute()).toHaveLength(1);
    expect((await f.engine.get(i.jobId!))?.status).toBe("cancelled");
  });
  it("tracker revocation after admission stops the real worker before RPC", async () => {
    const f = await fixture(),
      i = await f.apply();
    f.trackers = [{ url: "https://tracker.invalid", status: "Working", tier: 0, peers: 4 }];
    await f.finish(i.jobId);
    expect(f.removeCalls).toBe(0);
    expect((await f.review()).receipt?.status).toBe("needs_review");
  });
  it("admin revocation after admission stops worker without exposing target", async () => {
    const f = await fixture(),
      i = await f.apply();
    await f.db.updateTable("users").set({ role: "user" }).where("id", "=", f.actor).execute();
    await f.finish(i.jobId);
    expect(f.removeCalls).toBe(0);
    await expect(f.review()).rejects.toMatchObject({ statusCode: 403 });
  });
  it("fresh explicit review after cancelled predispatch attempt appends history and rejects the old POST", async () => {
    const f = await fixture(),
      firstReview = await f.review(),
      first = await f.apply();
    await f.engine.requestCancel(first.jobId!);
    const freshReview = await f.review();
    expect(freshReview).toMatchObject({ canApply: true, receipt: null });
    expect(freshReview.revision).not.toBe(firstReview.revision);
    await expect(
      f.service.apply(f.torrentId, firstReview.revision!, f.actor, randomUUID())
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(f.removeCalls).toBe(0);
    const next = await f.service.apply(f.torrentId, freshReview.revision!, f.actor, randomUUID());
    expect(next.id).not.toBe(first.id);
    const rows = await f.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .orderBy("created_at")
      .execute();
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === first.id)).toMatchObject({
      is_current: 0,
      evidence_json: null,
      job_id: first.jobId,
    });
    expect(rows.find((r) => r.id === next.id)).toMatchObject({
      is_current: 1,
      supersedes_id: first.id,
    });
    await f.finish(next.jobId);
    expect(f.removeCalls).toBe(1);
    expect((await f.review()).receipt?.status).toBe("retired");
  });
  it("corrected real configuration drift can be explicitly reviewed without reusing its prior intent", async () => {
    const f = await fixture(),
      first = await f.apply();
    await f.db.updateTable("download_clients").set({ host: "corrected.invalid" }).execute();
    await f.finish(first.jobId);
    expect(f.removeCalls).toBe(0);
    const nextReview = await f.review();
    expect(nextReview.canApply).toBe(true);
    const next = await f.service.apply(f.torrentId, nextReview.revision!, f.actor, randomUUID());
    expect(next.id).not.toBe(first.id);
    await f.finish(next.jobId);
    expect(f.removeCalls).toBe(1);
  });
  it("recovers proven target presence only into fresh review while retaining the original dispatch proof", async () => {
    const f = await fixture();
    const oldReview = await f.review();
    f.throwRemove = true;
    f.keepTarget = true;
    const first = await f.apply();
    await f.finish(first.jobId);
    const original = await f.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .where("id", "=", first.id)
      .executeTakeFirstOrThrow();
    expect(original.evidence_json).not.toBeNull();
    const rec = await f.service.enqueueReconcile(f.torrentId, f.actor, randomUUID());
    await f.finish(rec.jobId);
    const nextReview = await f.review();
    expect(nextReview.canApply).toBe(true);
    expect(nextReview.revision).not.toBe(oldReview.revision);
    expect(f.removeCalls).toBe(1);
    expect(
      (
        await f.db
          .selectFrom("ownership_claims")
          .select("active")
          .where("owner_ref", "=", f.torrentId)
          .executeTakeFirstOrThrow()
      ).active
    ).toBe(1);
    await expect(
      f.service.apply(f.torrentId, oldReview.revision!, f.actor, randomUUID())
    ).rejects.toMatchObject({ statusCode: 409 });
    f.throwRemove = false;
    f.keepTarget = false;
    const next = await f.service.apply(f.torrentId, nextReview.revision!, f.actor, randomUUID());
    expect(next.id).not.toBe(first.id);
    const old = await f.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .where("id", "=", first.id)
      .executeTakeFirstOrThrow();
    expect(old).toMatchObject({
      status: "needs_review",
      is_current: 0,
      evidence_json: original.evidence_json,
    });
    await f.finish(next.jobId);
    expect(f.removeCalls).toBe(2);
  });
  it.each(["incomplete", "unauthenticated", "presence changed"])(
    "keeps uncertain dispatch blocked on %s reconciliation snapshots",
    async (kind) => {
      const f = await fixture();
      f.throwRemove = true;
      f.keepTarget = true;
      const first = await f.apply();
      await f.finish(first.jobId);
      const inventory = f.adapter.getJobsSnapshot!;
      let passes = 0;
      f.adapter.getJobsSnapshot = async (config) => {
        const snapshot = await inventory(config);
        passes++;
        return {
          ...snapshot,
          complete: kind !== "incomplete",
          authenticated: kind !== "unauthenticated",
          jobs:
            kind === "presence changed" && passes > 1
              ? snapshot.jobs.filter((job) => job.externalId !== A)
              : snapshot.jobs,
        };
      };
      const rec = await f.service.enqueueReconcile(f.torrentId, f.actor, randomUUID());
      await f.finish(rec.jobId);
      expect(await f.review()).toMatchObject({ canApply: false, receipt: { status: "uncertain" } });
      expect(f.removeCalls).toBe(1);
      expect(
        (
          await f.db
            .selectFrom("ownership_claims")
            .select("active")
            .where("owner_ref", "=", f.torrentId)
            .executeTakeFirstOrThrow()
        ).active
      ).toBe(1);
    }
  );
  it("reviews and retires a target in a complete inventory beyond 500 torrents", async () => {
    const f = await fixture();
    const sibling = f.jobs.find((job) => job.externalId === B)!;
    f.jobs = [
      ...f.jobs,
      ...Array.from({ length: 600 }, (_, index) => ({
        ...sibling,
        externalId: index.toString(16).padStart(40, "0"),
      })),
    ];
    const intent = await f.apply();
    await f.finish(intent.jobId);
    expect(f.removeCalls).toBe(1);
    expect((await f.review()).receipt?.status).toBe("retired");
    expect(
      JSON.parse(
        (
          await f.db
            .selectFrom("torrent_retirements")
            .select("snapshot_ids")
            .where("id", "=", intent.id)
            .executeTakeFirstOrThrow()
        ).snapshot_ids
      )
    ).toHaveLength(602);
  });
  it("uncertain dispatch and any nonnull dispatch proof can never be re-armed", async () => {
    const f = await fixture(),
      firstReview = await f.review();
    f.throwRemove = true;
    const first = await f.apply();
    await f.finish(first.jobId);
    expect(await f.review()).toMatchObject({ canApply: false, receipt: { status: "uncertain" } });
    expect(
      await f.service.apply(f.torrentId, firstReview.revision!, f.actor, randomUUID())
    ).toMatchObject({ id: first.id, status: "uncertain" });
    await f.db.updateTable("torrent_retirements").set({ status: "needs_review" }).execute();
    expect(await f.review()).toMatchObject({
      canApply: false,
      receipt: { status: "needs_review" },
    });
    await f.service.apply(f.torrentId, firstReview.revision!, f.actor, randomUUID());
    expect(await f.db.selectFrom("torrent_retirements").selectAll().execute()).toHaveLength(1);
    expect(f.removeCalls).toBe(1);
  });
  it("new review token is invalidated by changed terminal predecessor generation", async () => {
    const f = await fixture(),
      first = await f.apply();
    await f.engine.requestCancel(first.jobId!);
    const reviewed = await f.review();
    expect(reviewed.canApply).toBe(true);
    await f.db
      .updateTable("jobs")
      .set({ execution_generation: 1 })
      .where("id", "=", first.jobId!)
      .execute();
    await expect(
      f.service.apply(f.torrentId, reviewed.revision!, f.actor, randomUUID())
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await f.db.selectFrom("torrent_retirements").selectAll().execute()).toHaveLength(1);
    expect(f.removeCalls).toBe(0);
  });
  it("concurrent explicit new attempts preserve one current intent and one queued job", async () => {
    const f = await fixture(),
      first = await f.apply();
    await f.engine.requestCancel(first.jobId!);
    const reviewed = await f.review();
    const attempts = await Promise.allSettled(
      [1, 2].map(() => f.service.apply(f.torrentId, reviewed.revision!, f.actor, randomUUID()))
    );
    const accepted = attempts.filter(
      (r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof f.service.apply>>> =>
        r.status === "fulfilled"
    );
    expect(accepted.length).toBeGreaterThan(0);
    expect(new Set(accepted.map((r) => r.value.id)).size).toBe(1);
    expect(await f.db.selectFrom("torrent_retirements").selectAll().execute()).toHaveLength(2);
    expect(
      await f.db.selectFrom("torrent_retirements").selectAll().where("is_current", "=", 1).execute()
    ).toHaveLength(1);
    expect(
      await f.db.selectFrom("jobs").selectAll().where("status", "=", "queued").execute()
    ).toHaveLength(1);
    await f.finish(accepted[0]!.value.jobId);
    expect(f.removeCalls).toBe(1);
  });
  it("correlation-only private grabs register private jobs and retained proof remains hidden after grab/job pruning", async () => {
    const f = await fixture();
    const grab = await f.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", f.grabId)
      .executeTakeFirstOrThrow();
    await registerPrivacyCorrelation(f.db, grab.correlation_id, "adult");
    await expect(f.review()).rejects.toMatchObject({ statusCode: 404 });
    await f.db
      .insertInto("app_settings")
      .values({ key: "adult.enabled", value: "1", updated_at: nowIso() })
      .execute();
    await f.db
      .insertInto("user_permissions")
      .values({ user_id: f.actor, permission: "adult", granted_by: f.actor, granted_at: nowIso() })
      .execute();
    const intent = await f.apply();
    const job = await f.engine.get(intent.jobId!);
    expect(
      await f.db
        .selectFrom("privacy_correlations")
        .selectAll()
        .where("correlation_id", "=", job!.correlation_id)
        .executeTakeFirst()
    ).toBeTruthy();
    expect(f.remembered).toContain(job!.correlation_id);
    await f.finish(intent.jobId);
    expect(f.removeCalls).toBe(1);
    const receipt = await f.db
      .selectFrom("torrent_retirements")
      .selectAll()
      .where("is_current", "=", 1)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(receipt.evidence_json!).privateScope).toBe("adult");
    await f.db.deleteFrom("user_permissions").where("user_id", "=", f.actor).execute();
    await f.db.deleteFrom("grabs").where("id", "=", f.grabId).execute();
    await f.db.deleteFrom("jobs").where("id", "=", intent.jobId!).execute();
    await expect(f.review()).rejects.toMatchObject({ statusCode: 404 });
  });
  it("private owning job keeps a never-dispatched receipt hidden after the grab disappears", async () => {
    const f = await fixture();
    const grab = await f.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", f.grabId)
      .executeTakeFirstOrThrow();
    await registerPrivacyCorrelation(f.db, grab.correlation_id, "adult");
    await f.db
      .insertInto("app_settings")
      .values({ key: "adult.enabled", value: "1", updated_at: nowIso() })
      .execute();
    await f.db
      .insertInto("user_permissions")
      .values({ user_id: f.actor, permission: "adult", granted_by: f.actor, granted_at: nowIso() })
      .execute();
    await f.apply();
    await f.db.deleteFrom("grabs").where("id", "=", f.grabId).execute();
    await f.db.deleteFrom("user_permissions").execute();
    await expect(f.review()).rejects.toMatchObject({ statusCode: 404 });
    expect(f.removeCalls).toBe(0);
  });
  it("an unrelated new job cannot turn sole-target disappearance into authoritative absence", async () => {
    const f = await fixture(),
      template = f.jobs[0]!;
    f.jobs = [template];
    f.throwRemove = true;
    const intent = await f.apply();
    await f.finish(intent.jobId);
    f.jobs = [{ ...template, externalId: "c".repeat(40) }];
    const rec = await f.service.enqueueReconcile(f.torrentId, f.actor, randomUUID());
    await f.finish(rec.jobId);
    expect((await f.review()).receipt?.status).toBe("uncertain");
    expect(f.removeCalls).toBe(1);
    expect(
      (
        await f.db
          .selectFrom("ownership_claims")
          .select("active")
          .where("owner_ref", "=", f.torrentId)
          .executeTakeFirstOrThrow()
      ).active
    ).toBe(1);
  });
  it("private scope survives never-dispatched grab and terminal job pruning", async () => {
    const f = await fixture(),
      grab = await f.db
        .selectFrom("grabs")
        .selectAll()
        .where("id", "=", f.grabId)
        .executeTakeFirstOrThrow();
    await registerPrivacyCorrelation(f.db, grab.correlation_id, "adult");
    await f.db
      .insertInto("app_settings")
      .values({ key: "adult.enabled", value: "1", updated_at: nowIso() })
      .execute();
    await f.db
      .insertInto("user_permissions")
      .values({ user_id: f.actor, permission: "adult", granted_by: f.actor, granted_at: nowIso() })
      .execute();
    const intent = await f.apply();
    await f.engine.requestCancel(intent.jobId!);
    expect(
      (
        await f.db
          .selectFrom("torrent_retirements")
          .selectAll()
          .where("is_current", "=", 1)
          .executeTakeFirstOrThrow()
      ).private_scope
    ).toBe("adult");
    await f.db.deleteFrom("user_permissions").execute();
    await f.db.deleteFrom("grabs").where("id", "=", f.grabId).execute();
    await f.db.deleteFrom("jobs").where("id", "=", intent.jobId!).execute();
    await expect(f.review()).rejects.toMatchObject({ statusCode: 404 });
    expect(f.removeCalls).toBe(0);
  });
  it("unknown client and duplicate/incomplete snapshot never authorize mutation", async () => {
    const f = await fixture();
    f.jobs = [...f.jobs, f.jobs[0]!];
    await expect(f.review()).rejects.toMatchObject({ details: { reason: "snapshot_incomplete" } });
    expect(f.removeCalls).toBe(0);
  });
});

it("real authenticated HTTP routes enforce admin/privacy/Observe and wire the durable worker", async () => {
  const f = await fixture();
  const password = "owned-fixture-password-128";
  await f.db
    .updateTable("users")
    .set({ password_hash: await hashPassword(password) })
    .where("id", "=", f.actor)
    .execute();
  await createUser(f.db, { username: "operator", password, role: "operator" });
  const runtime = createRuntime(f.db, {
    dataDir: f.root,
    pollMs: 10,
    testDownloadAdapter: f.adapter,
  });
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: f.root,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: f.handle,
    runtime,
    webDistDir: path.join(f.root, "no-dist"),
  });
  await app.ready();
  try {
    const base = `/api/v1/ownership/torrents/${encodeURIComponent(f.torrentId)}/retirement`;
    expect((await app.inject({ method: "GET", url: base })).statusCode).toBe(401);
    async function login(username: string) {
      const result = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username, password },
      });
      expect(result.statusCode, result.body).toBe(200);
      return `mediarr_session=${result.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    }
    const operator = await login("operator");
    expect(
      (await app.inject({ method: "GET", url: base, headers: { cookie: operator } })).statusCode
    ).toBe(403);
    const cookie = await login("admin");
    const read = await app.inject({ method: "GET", url: base, headers: { cookie } });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({ canApply: true, deleteData: false });
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: true },
        })
      ).statusCode
    ).toBe(200);
    const refused = await app.inject({
      method: "POST",
      url: base,
      headers: { cookie },
      payload: { expectedRevision: read.json().revision },
    });
    expect(refused.statusCode, refused.body).toBe(503);
    expect(await f.db.selectFrom("torrent_retirements").selectAll().execute()).toEqual([]);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: false },
        })
      ).statusCode
    ).toBe(200);
    const stale = await app.inject({
      method: "POST",
      url: base,
      headers: { cookie },
      payload: { expectedRevision: "0".repeat(64) },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({
      displayMessage: { key: "apiMessage.torrentRetirement.reviewRequired" },
      details: { reason: "evidence_changed" },
    });
    expect(stale.body).not.toMatch(/private-client-secret|private-tracker-secret|payload.bin/);
    const apply = await app.inject({
      method: "POST",
      url: base,
      headers: { cookie },
      payload: { expectedRevision: read.json().revision },
    });
    expect(apply.statusCode, apply.body).toBe(202);
    await runtime.engine.start();
    const deadline = Date.now() + 5000;
    for (;;) {
      const job = await runtime.engine.get(apply.json().jobId);
      if (job?.status === "succeeded") break;
      if (job?.status === "failed") throw Error(job.error ?? "retirement worker failed");
      if (Date.now() > deadline) throw Error("API retirement worker did not finish");
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(f.removeCalls).toBe(1);
    expect(
      (await app.inject({ method: "GET", url: base, headers: { cookie } })).json()
    ).toMatchObject({ receipt: { status: "retired" } });
    await f.db
      .updateTable("grabs")
      .set({ resource_ref: `adult-movie:${randomUUID()}` })
      .where("id", "=", f.grabId)
      .execute();
    expect((await app.inject({ method: "GET", url: base, headers: { cookie } })).statusCode).toBe(
      404
    );
  } finally {
    await runtime.stop();
    await app.close();
  }
});

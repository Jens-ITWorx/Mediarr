import { buildTestTorrent } from "./test-fixtures.js";
import { mintTestCapability } from "@mediarr/effects/testing";
import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type GrabsTable } from "@mediarr/database";
import {
  AdapterRegistry,
  BlackholeAdapter,
  ClientRouter,
  DownloadPoller,
  reachableDownloadQueueDepth,
  infohashFromMagnet,
  infohashFromTorrentFile,
  isContractSatisfied,
  mergeObligations,
  SeedContractStore,
  type ClientConfig,
  type ClientJob,
  type DownloadClientAdapter,
} from "./index.js";
const TEST_ACQ_CAP = await mintTestCapability("ACQUISITION", "test.download.add", "normal");

describe("V3-C1: external dispatch requires a capability", () => {
  it("adapter.add fails closed without a guard-issued ACQUISITION capability", async () => {
    const bh = new BlackholeAdapter();
    const config = {
      id: "c",
      name: "bh",
      kind: "blackhole",
      enabled: true,
      priority: 0,
      host: "",
      port: 0,
      useSsl: false,
      urlBase: null,
      username: null,
      password: null,
      apiKey: null,
      category: null,
      settings: { torrentDir: "/tmp/x" },
    } as unknown as ClientConfig;
    // no capability → refused before any filesystem work
    // @ts-expect-error — deliberately omitting the capability
    await expect(bh.add(config, { url: "magnet:?xt=urn:btih:abc" })).rejects.toMatchObject({
      code: "EFFECT_CAPABILITY_REQUIRED",
    });
    // a forged look-alike is refused too
    const forged = {
      effectClass: "ACQUISITION",
      op: "x",
      mode: "normal",
      issuedAt: 0,
    } as unknown as typeof TEST_ACQ_CAP;
    await expect(bh.add(forged, config, { url: "magnet:?xt=urn:btih:abc" })).rejects.toMatchObject({
      code: "EFFECT_CAPABILITY_REQUIRED",
    });
  });
});

describe("infohash", () => {
  it("extracts the infohash from a .torrent file (independent sha1 verification)", () => {
    const { bytes, infohash } = buildTestTorrent();
    expect(infohashFromTorrentFile(bytes)).toBe(infohash);
  });

  it("builds real synthetic payload bytes whose piece hash is embedded in the torrent", () => {
    const { bytes, payload } = buildTestTorrent("synthetic.bin");
    expect(payload).toHaveLength(16384);
    expect(
      bytes.includes(
        Buffer.concat([Buffer.from("6:pieces20:"), createHash("sha1").update(payload).digest()])
      )
    ).toBe(true);
    expect(bytes.includes(Buffer.from("6:lengthi16384e"))).toBe(true);
  });

  it("parses hex and base32 magnet btih values", () => {
    const hex = "c12fe1c06bba254a9dc9f519b335aa7c1367a88a";
    expect(infohashFromMagnet(`magnet:?xt=urn:btih:${hex}&dn=x`)).toBe(hex);
    expect(infohashFromMagnet(`magnet:?xt=urn:btih:${hex.toUpperCase()}`)).toBe(hex);
    // base32 of the same bytes
    const base32 = "YEX6DQDLXISUVHOJ6UM3GNNKPQJWPKEK";
    expect(infohashFromMagnet(`magnet:?xt=urn:btih:${base32}`)).toBe(hex);
    expect(infohashFromMagnet("magnet:?dn=no-hash-here")).toBeNull();
    expect(infohashFromMagnet("http://not-a-magnet")).toBeNull();
  });

  it("returns null for malformed torrent data instead of throwing", () => {
    expect(infohashFromTorrentFile(Buffer.from("not bencode at all"))).toBeNull();
    expect(infohashFromTorrentFile(Buffer.from("d4:spam4:eggse"))).toBeNull(); // no info dict
  });
});

describe("seed contracts", () => {
  it("merges obligations taking the stricter of tracker and user policy", () => {
    const merged = mergeObligations(
      { minRatio: 1.0, minSeedTimeSeconds: 7 * 86400 },
      { minRatio: 2.0, minSeedTimeSeconds: 2 * 86400, packMinSeedTimeSeconds: 14 * 86400 }
    );
    expect(merged).toEqual({
      minRatio: 2.0,
      minSeedTimeSeconds: 7 * 86400,
      packMinSeedTimeSeconds: 14 * 86400,
    });
  });

  it("requires every configured dimension and never auto-satisfies empty contracts", () => {
    const contract = {
      min_ratio: 1.0,
      min_seed_time_seconds: 3600,
      pack_min_seed_time_seconds: null,
    };
    expect(isContractSatisfied(contract, { ratio: 1.5, seedingTimeSeconds: 4000 })).toBe(true);
    expect(isContractSatisfied(contract, { ratio: 1.5, seedingTimeSeconds: 100 })).toBe(false); // time unmet
    expect(isContractSatisfied(contract, { ratio: 0.5, seedingTimeSeconds: 4000 })).toBe(false); // ratio unmet
    expect(
      isContractSatisfied(
        { min_ratio: null, min_seed_time_seconds: null, pack_min_seed_time_seconds: null },
        { ratio: 99, seedingTimeSeconds: 1e9 }
      )
    ).toBe(false); // nothing configured → never auto-eligible
  });

  it("uses the pack seed time for pack releases", () => {
    const contract = {
      min_ratio: null,
      min_seed_time_seconds: 3600,
      pack_min_seed_time_seconds: 7200,
    };
    expect(isContractSatisfied(contract, { ratio: null, seedingTimeSeconds: 5000 })).toBe(true);
    expect(
      isContractSatisfied(contract, { ratio: null, seedingTimeSeconds: 5000 }, { isPack: true })
    ).toBe(false);
  });

  it("never relaxes a user minimum for packs or accepts unbounded client readings", () => {
    const contract = { min_ratio: 1, min_seed_time_seconds: 900, pack_min_seed_time_seconds: 300 };
    const check = (ratio: number, seedingTimeSeconds: number) =>
      isContractSatisfied(contract, { ratio, seedingTimeSeconds }, { isPack: true });
    expect(check(1, 300)).toBe(false);
    expect(check(1, 900)).toBe(true);
    expect(check(Infinity, 900)).toBe(false);
    expect(check(1, Infinity)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------

class FakeAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = {
    protocol: "torrent",
    supportedFilePriorities: [],
    filePriorityNormalization: {},
    supportsPause: true,
    supportsRemove: true,
    supportsRemoveWithData: true,
    supportsCategories: false,
    supportsSetCategory: false,
    supportsSetPriority: false,
    supportsFilePriorities: false,
    reportsFiles: false,
    supportsMoveCompleted: false,
    supportsSeedPolicy: false,
    supportsSeedPolicyRemoval: false,
    reportsTrackers: false,
    supportsReannounce: false,
    supportsTransferLimits: false,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
    reportsTransferRates: false,
    reportsInFlightJobs: true,
    supportsTags: false,
  } as const;

  jobs: ClientJob[] = [];
  failGetJobs = false;

  async testConnection() {
    return { ok: true };
  }
  async add() {
    return { externalId: "fake-hash" };
  }
  async getJobs(): Promise<ClientJob[]> {
    if (this.failGetJobs) throw new Error("connection refused");
    return this.jobs;
  }
}

function fakeJob(overrides: Partial<ClientJob>): ClientJob {
  return {
    externalId: "abc",
    name: "Release",
    state: "downloading",
    progress: 0.5,
    sizeBytes: 1000,
    uploadedBytes: 0,
    ratio: 0,
    seedingTimeSeconds: 0,
    etaSeconds: null,
    category: null,
    savePath: "/downloads",
    contentPath: "/downloads/Release",
    seeding: false,
    errorMessage: null,
    ...overrides,
  };
}

describe("poller + router (db-backed)", () => {
  let dbCtx: TestDbContext;
  let fake: FakeAdapter;
  let router: ClientRouter;
  let clientId: string;

  beforeEach(async () => {
    dbCtx = await createSqliteTestDb();
    const registry = new AdapterRegistry();
    fake = new FakeAdapter();
    registry.register(fake);
    router = new ClientRouter(dbCtx.handle.db, registry);
    clientId = randomUUID();
    await dbCtx.handle.db
      .insertInto("download_clients")
      .values({
        id: clientId,
        name: "fake-client",
        kind: "fake",
        enabled: 1,
        priority: 10,
        host: "localhost",
        port: 1,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
  });

  afterEach(async () => {
    await dbCtx.cleanup();
  });

  async function insertGrab(overrides: Partial<GrabsTable> = {}): Promise<string> {
    const id = randomUUID();
    await dbCtx.handle.db
      .insertInto("grabs")
      .values({
        id,
        release_title: "Release",
        resource_ref: null,
        indexer_id: null,
        download_client_id: clientId,
        external_client_job_id: "abc",
        status: "downloading",
        grabbed_at: nowIso(),
        completed_at: null,
        import_plan_id: null,
        correlation_id: randomUUID(),
        stall_strikes: null,
        last_progress: null,
        last_progress_at: null,
        failure_reason: null,
        output_path: null,
        ...overrides,
      })
      .execute();
    return id;
  }

  it("routes by protocol and priority", async () => {
    expect(await router.route("torrent")).not.toBeNull();
    expect(await router.route("usenet")).toBeNull();
  });

  it("routes a configured usenet blackhole without changing the legacy torrent default", async () => {
    const registry = new AdapterRegistry(); registry.register(new BlackholeAdapter());
    const configured = new ClientRouter(dbCtx.handle.db, registry);
    await dbCtx.handle.db.updateTable("download_clients").set({ kind: "blackhole", settings: JSON.stringify({ protocol: "usenet" }) }).where("id", "=", clientId).execute();
    expect((await configured.route("usenet"))?.config.id).toBe(clientId);
    expect(await configured.route("torrent")).toBeNull();
    await dbCtx.handle.db.updateTable("download_clients").set({ settings: "{}" }).where("id", "=", clientId).execute();
    expect((await configured.route("torrent"))?.config.id).toBe(clientId);
  });

  async function ageAbsence(grabId: string): Promise<void> {
    const key = `client-job.absence:${grabId}`;
    const saved = await dbCtx.handle.db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow();
    const at = new Date(Date.now() - 5000).toISOString();
    await dbCtx.handle.db.updateTable("app_settings").set({ value: JSON.stringify({ ...JSON.parse(saved.value), firstObservedAt: at, lastObservedAt: at }) }).where("key", "=", key).execute();
  }

  it("holds unavailable clients durably, requests review after seven days, and frees only global backpressure on recovery", async () => {
    const grabId = await insertGrab();
    const db = dbCtx.handle.db;
    await db.insertInto("download_client_health").values({ client_id: clientId, state: "healthy", version: null,
      last_test_at: nowIso(), last_ok_at: nowIso(), last_error: null, job_count: 1, updated_at: nowIso(), account_expires_at: null }).execute();
    expect(await reachableDownloadQueueDepth(db)).toBe(1);
    fake.failGetJobs = true;
    const first = await new DownloadPoller(db, router).pollOnce();
    expect(first[0]).toMatchObject({ transition: "none", reason: "transport_failure" });
    expect(first[0]?.reviewRequired).not.toBe(true);
    expect(await reachableDownloadQueueDepth(db)).toBe(0);
    const key = `client-job.hold:${grabId}`;
    const receipt = await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow();
    const firstObservedAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await db.updateTable("app_settings").set({ value: JSON.stringify({ ...JSON.parse(receipt.value), firstObservedAt }) }).where("key", "=", key).execute();
    expect((await new DownloadPoller(db, router).pollOnce())[0]).toMatchObject({ transition: "none", reviewRequired: true, heldSince: firstObservedAt });
    expect((await db.selectFrom("grabs").select("status").where("id", "=", grabId).executeTakeFirstOrThrow()).status).toBe("downloading");
    await db.updateTable("download_clients").set({ enabled: 0 }).where("id", "=", clientId).execute();
    expect((await new DownloadPoller(db, router).pollOnce())[0]).toMatchObject({ reason: "client_unavailable", reviewRequired: true });
    expect(await reachableDownloadQueueDepth(db)).toBe(0);
    await db.updateTable("download_clients").set({ enabled: 1 }).where("id", "=", clientId).execute();
    fake.failGetJobs = false; fake.jobs = [fakeJob({ externalId: "abc", progress: 0.4 })];
    await new DownloadPoller(db, router).pollOnce();
    expect(await db.selectFrom("app_settings").select("key").where("key", "=", key).executeTakeFirst()).toBeUndefined();
    expect(await reachableDownloadQueueDepth(db)).toBe(1);
  });

  it("escalates an unverified blackhole after seven days while retaining its active external ownership", async () => {
    Object.defineProperty(fake.capabilities, "reportsInFlightJobs", { value: false });
    const grabId = await insertGrab();
    const db = dbCtx.handle.db;
    const poller = new DownloadPoller(db, router);
    expect((await poller.pollOnce())[0]).toMatchObject({ transition: "none", reason: "awaiting_external_completion" });
    const key = `client-job.hold:${grabId}`;
    const saved = await db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow();
    const firstObservedAt = new Date(Date.now() - 8 * 86_400_000).toISOString();
    await db.updateTable("app_settings").set({ value: JSON.stringify({ ...JSON.parse(saved.value), firstObservedAt }) }).where("key", "=", key).execute();
    expect((await new DownloadPoller(db, router).pollOnce())[0]).toMatchObject({ transition: "none", reason: "external_completion_unverified", reviewRequired: true });
    expect(await db.selectFrom("grabs").select(["status", "external_client_job_id"]).where("id", "=", grabId).executeTakeFirstOrThrow())
      .toEqual({ status: "downloading", external_client_job_id: "abc" });
    fake.jobs = [fakeJob({ externalId: "abc", state: "completed", progress: 1 })];
    expect((await poller.pollOnce())[0]?.transition).toBe("completed");
    expect(await db.selectFrom("app_settings").select("key").where("key", "=", key).executeTakeFirst()).toBeUndefined();
  });

  it("persists absence across restart, ignores transport failures, and clears it when the exact job reappears", async () => {
    const grabId = await insertGrab({ last_progress: 0.2, stall_strikes: 2 });
    const poller = new DownloadPoller(dbCtx.handle.db, router);
    const key = `client-job.absence:${grabId}`;
    expect((await poller.pollOnce())[0]?.transition).toBe("none");
    const first = await dbCtx.handle.db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow();
    fake.failGetJobs = true;
    expect((await new DownloadPoller(dbCtx.handle.db, router).pollOnce())[0]?.reason).toBe("transport_failure");
    expect((await dbCtx.handle.db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirstOrThrow()).value).toBe(first.value);
    fake.failGetJobs = false;
    fake.jobs = [fakeJob({ externalId: "abc", state: "paused", progress: 0.2 })];
    await new DownloadPoller(dbCtx.handle.db, router).pollOnce();
    expect(await dbCtx.handle.db.selectFrom("app_settings").select("key").where("key", "=", key).executeTakeFirst()).toBeUndefined();
    fake.jobs = [];
    expect((await poller.pollOnce())[0]?.transition).toBe("none");
    expect((await poller.pollOnce())[0]?.transition).toBe("none"); // another immediate listing cannot exhaust the hold
    await ageAbsence(grabId);
    expect((await new DownloadPoller(dbCtx.handle.db, router).pollOnce())[0]?.reason).toBe("client_job_missing");
    expect(await dbCtx.handle.db.selectFrom("app_settings").select("key").where("key", "=", key).executeTakeFirst()).toBeUndefined();
    expect(await dbCtx.handle.db.selectFrom("grabs").select(["last_progress", "stall_strikes"]).where("id", "=", grabId).executeTakeFirstOrThrow()).toEqual({ last_progress: 0.2, stall_strikes: 2 });
  });

  it("V3-H9 (V4-F8): an external client job cannot be ACTIVELY owned by two intents", async () => {
    await insertGrab({ external_client_job_id: "shared-job", status: "downloading" });
    // a second active grab binding the SAME (client, external job) is rejected by the unique index —
    // no title/racy adoption can ever double-own one download.
    await expect(
      insertGrab({ external_client_job_id: "shared-job", status: "dispatch_unknown" })
    ).rejects.toThrow();
    // but a TERMINAL grab for the same job is allowed (the infohash can be legitimately re-grabbed later)
    await expect(
      insertGrab({ external_client_job_id: "shared-job", status: "failed" })
    ).resolves.toBeTruthy();
  });

  it("marks completion with the client-reported output path (deterministic identity)", async () => {
    const grabId = await insertGrab();
    fake.jobs = [fakeJob({ state: "completed", progress: 1, contentPath: "/downloads/Release" })];
    const poller = new DownloadPoller(dbCtx.handle.db, router);
    const outcomes = await poller.pollOnce();
    expect(outcomes).toEqual([
      { grabId, transition: "completed", outputPath: "/downloads/Release" },
    ]);
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("completed");
    expect(grab.output_path).toBe("/downloads/Release");

    // duplicate completion event is a no-op
    const again = await poller.pollOnce();
    expect(again).toEqual([]); // grab no longer active
  });

  it("R14: overlapping polls trigger completion (and its import) at most once", async () => {
    const grabId = await insertGrab({ status: "downloading" });
    fake.jobs = [
      fakeJob({
        externalId: "abc",
        state: "completed",
        progress: 1,
        contentPath: "/downloads/Release",
      }),
    ];
    const p1 = new DownloadPoller(dbCtx.handle.db, router);
    const p2 = new DownloadPoller(dbCtx.handle.db, router);
    const [o1, o2] = await Promise.all([p1.pollOnce(), p2.pollOnce()]);
    // exactly ONE poll reports the completed transition (which enqueues the import); the other is
    // fenced to "none" — never a duplicate import trigger.
    const completed = [...o1, ...o2].filter(
      (o) => o.grabId === grabId && o.transition === "completed"
    );
    expect(completed).toHaveLength(1);
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("completed");
  });

  it("does not fail grabs on transport failure", async () => {
    const grabId = await insertGrab();
    fake.failGetJobs = true;
    const poller = new DownloadPoller(dbCtx.handle.db, router);
    const outcomes = await poller.pollOnce();
    expect(outcomes[0]).toEqual({ grabId, transition: "none", reason: "transport_failure" });
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("downloading"); // unchanged
  });

  it("fails a grab whose client job vanished (after the grace period)", async () => {
    const grabId = await insertGrab({
      status: "sent",
      grabbed_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
    });
    fake.jobs = [];
    const poller = new DownloadPoller(dbCtx.handle.db, router);
    expect((await poller.pollOnce())[0]?.transition).toBe("none");
    await ageAbsence(grabId);
    const outcomes = await poller.pollOnce();
    expect(outcomes[0]!.transition).toBe("failed");
    expect(outcomes[0]!.reason).toBe("client_job_missing");
  });

  it("holds a freshly sent grab during the visibility grace period", async () => {
    const grabId = await insertGrab({ status: "sent" });
    fake.jobs = [];
    const poller = new DownloadPoller(dbCtx.handle.db, router);
    const outcomes = await poller.pollOnce();
    expect(outcomes[0]).toEqual({ grabId, transition: "none" });
  });

  // ---- R4: durable-intent reconciliation ----------------------------------

  it("R4: adopts a pending intent when the download exists at the client", async () => {
    fake.jobs = [fakeJob({ externalId: "live-hash", name: "Release", state: "downloading" })];
    const grabId = await insertGrab({ status: "pending", external_client_job_id: "live-hash" });
    const poller = new DownloadPoller(dbCtx.handle.db, router);
    const outcomes = await poller.pollOnce();
    expect(outcomes.find((o) => o.grabId === grabId)?.transition).toBe("adopted");
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("sent");
    expect(grab.external_client_job_id).toBe("live-hash");
  });

  it("records the indexer's seed contract when a torrent intent is adopted", async () => {
    const indexerId = randomUUID();
    await dbCtx.handle.db
      .insertInto("indexers")
      .values({
        id: indexerId,
        name: "tracker",
        protocol: "torznab",
        enabled: 1,
        priority: 25,
        url: "http://tracker.invalid",
        api_key: null,
        categories: "[]",
        definition_id: null,
        settings: "{}",
        request_delay_ms: null,
        rate_limit_per_hour: null,
        query_limit_per_day: null,
        grab_limit_per_day: null,
        minimum_seeders: null,
        seed_ratio: 1.5,
        seed_time_minutes: 60,
        pack_seed_time_minutes: 120,
        proxy: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    fake.jobs = [fakeJob({ externalId: "adopted-hash", state: "downloading" })];
    const grabId = await insertGrab({
      status: "dispatch_unknown",
      external_client_job_id: "adopted-hash",
      indexer_id: indexerId,
    });
    const outcomes = await new DownloadPoller(dbCtx.handle.db, router).pollOnce();
    expect(outcomes.find((o) => o.grabId === grabId)?.transition).toBe("adopted");
    const store = new SeedContractStore(dbCtx.handle.db);
    expect(await store.getByGrab(grabId)).toMatchObject({
      min_ratio: 1.5,
      min_seed_time_seconds: 3600,
      pack_min_seed_time_seconds: 7200,
      source: "merged",
    });
    // the racing dispatch confirming the same intent keeps the recorded contract and does not throw
    await store.ensure(
      grabId,
      { minRatio: 9, minSeedTimeSeconds: null, packMinSeedTimeSeconds: null },
      "merged"
    );
    expect((await store.getByGrab(grabId))?.min_ratio).toBe(1.5);
  });

  it("V3-H9: adopts a pending intent by its CORRELATION TAG when no external id was known yet (never by title)", async () => {
    const grabId = await insertGrab({
      status: "pending",
      external_client_job_id: null,
      release_title: "The Release",
    });
    // the client job carries the Mediarr correlation id (grab id) as a tag; a DIFFERENT job shares the
    // title but is NOT ours — it must never be adopted.
    fake.jobs = [
      fakeJob({
        externalId: "someone-elses",
        name: "The.Release.mkv",
        state: "downloading",
        tags: [],
      }),
      fakeJob({
        externalId: "resolved-later",
        name: "unrelated-name",
        state: "downloading",
        tags: [grabId],
      }),
    ];
    const outcomes = await new DownloadPoller(dbCtx.handle.db, router).pollOnce();
    expect(outcomes.find((o) => o.grabId === grabId)?.transition).toBe("adopted");
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("sent");
    expect(grab.external_client_job_id).toBe("resolved-later"); // our correlated job, NOT the title twin
  });

  it("V3-H9: a KNOWN-infohash intent absent from a complete client query is proven-absent → failed (retryable)", async () => {
    fake.jobs = []; // the client's complete job list lacks our known infohash → authoritative absence
    const grabId = await insertGrab({
      status: "dispatch_unknown",
      external_client_job_id: "known-infohash",
      grabbed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    const poller = new DownloadPoller(dbCtx.handle.db, router, { intentGraceMs: 120_000 });
    expect((await poller.pollOnce())[0]?.transition).toBe("none");
    await ageAbsence(grabId);
    const outcomes = await poller.pollOnce();
    expect(outcomes.find((o) => o.grabId === grabId)).toMatchObject({
      transition: "failed",
      reason: "proven_absent_by_external_id",
    });
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .selectAll()
          .where("id", "=", grabId)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("failed");
  });

  it("V3-H9: an UNKNOWN-id dispatch_unknown intent cannot prove absence → reconciliation_required (NO auto-retry)", async () => {
    fake.jobs = []; // we have no external id to look up, so absence is UNPROVABLE
    const grabId = await insertGrab({
      status: "dispatch_unknown",
      external_client_job_id: null,
      grabbed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    const poller = new DownloadPoller(dbCtx.handle.db, router, { intentGraceMs: 120_000 });
    await poller.pollOnce();
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("reconciliation_required"); // never auto-failed/retried on unprovable absence
    expect(grab.failure_reason).toBe("dispatch_unknown_unprovable_absence");
  });

  it("only releases a scoped legacy Deluge hold with an exact pre-add rejection for that grab", async () => {
    const db = dbCtx.handle.db;
    await db.updateTable("download_clients").set({ kind: "deluge" }).where("id", "=", clientId).execute();
    const ref = `movie:${randomUUID()}`;
    const originalReason = "dispatch_unknown_unprovable_absence";
    const proof = 'Deluge "Dedicated": Failure: [Traceback\n' +
      "  File \"/deluge/core/core.py\", line 532, in add_torrent_url\n" +
      "    filename = await download_file(\n" +
      "twisted.web.error.Error: 429\n\n]";
    const insertHeld = async (reason: string, matchGrab = true) => {
      const correlation = randomUUID();
      const id = await insertGrab({
        resource_ref: ref, correlation_id: correlation, status: "reconciliation_required",
        failure_reason: originalReason, external_client_job_id: null,
      });
      await db.insertInto("events").values({
        id: randomUUID(), type: "grab.dispatch_unknown", occurred_at: nowIso(), resource_ref: ref,
        correlation_id: correlation, job_id: null, payload: JSON.stringify({ grabId: matchGrab ? id : randomUUID(), reason }),
      }).execute();
      return id;
    };
    const verified = await insertHeld(proof);
    await insertHeld(proof, false);
    await insertHeld(proof.replace("filename = await download_file(", "await add_torrent_file("));
    const excluded = await insertHeld(proof);
    const poller = new DownloadPoller(db, router, { authorizeGrab: async id => id !== excluded });
    expect(await poller.pollOnce()).toEqual([{
      grabId: verified, transition: "failed", reason: "deluge_url_fetch_rate_limited",
    }]);
    expect(await poller.pollOnce()).toEqual([]);
    expect(await db.selectFrom("grabs").select("id").where("status", "=", "failed").execute()).toEqual([{ id: verified }]);
  });

  it("V4-A1: a `dispatching` intent whose download the client ACCEPTED is ADOPTED by infohash (Deluge crash-during-add → no duplicate)", async () => {
    // crash struck AFTER add() reached the client: the torrent exists under the pre-computed infohash.
    fake.jobs = [fakeJob({ externalId: "deluge-hash", name: "Release", state: "downloading" })];
    const grabId = await insertGrab({
      status: "dispatching",
      external_client_job_id: "deluge-hash", // pre-computed at grab time (V4-A1)
      grabbed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    const poller = new DownloadPoller(dbCtx.handle.db, router, { intentGraceMs: 120_000 });
    const outcomes = await poller.pollOnce();
    expect(outcomes.find((o) => o.grabId === grabId)?.transition).toBe("adopted");
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("sent"); // continues normally, never re-added
    expect(grab.external_client_job_id).toBe("deluge-hash");
  });

  it("V4-A1: a `dispatching` intent with a KNOWN infohash absent from a complete client query is proven-absent → failed (retryable)", async () => {
    fake.jobs = []; // complete list lacks our pre-computed infohash → the add did NOT take effect
    const grabId = await insertGrab({
      status: "dispatching",
      external_client_job_id: "known-hash",
      grabbed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    const poller = new DownloadPoller(dbCtx.handle.db, router, { intentGraceMs: 120_000 });
    expect((await poller.pollOnce())[0]?.transition).toBe("none");
    await ageAbsence(grabId);
    const outcomes = await poller.pollOnce();
    expect(outcomes.find((o) => o.grabId === grabId)).toMatchObject({
      transition: "failed",
      reason: "proven_absent_by_external_id",
    });
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .selectAll()
          .where("id", "=", grabId)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("failed");
  });

  it("V4-A1 (CORE): a `dispatching` crash with NO external id cannot prove absence → reconciliation_required, NEVER retryable", async () => {
    // A process that died mid-add() reached add() (the dispatching transition happens BEFORE add), so the
    // download MAY exist; with no id to look it up by, absence is UNPROVABLE. Marking it failed would let
    // a retry re-add() → duplicate download. It must go to reconciliation_required instead.
    fake.jobs = [];
    const grabId = await insertGrab({
      status: "dispatching",
      external_client_job_id: null,
      idempotency_key: "crash-key",
      grabbed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    const poller = new DownloadPoller(dbCtx.handle.db, router, { intentGraceMs: 120_000 });
    await poller.pollOnce();
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("reconciliation_required"); // NOT failed/retryable
    expect(grab.failure_reason).toBe("dispatching_crash_unprovable_absence");
    // reconciliation_required is a TERMINAL state (outside ACTIVE_GRAB_STATES): it leaves the active
    // idempotency index, but it must NOT be silently re-grabbed. A human/authoritative reconcile resolves it.
    const active = await dbCtx.handle.db
      .selectFrom("grabs")
      .select("id")
      .where("idempotency_key", "=", "crash-key")
      .where("status", "in", [
        "pending",
        "dispatching",
        "dispatch_unknown",
        "sent",
        "downloading",
        "completed",
      ])
      .execute();
    expect(active).toHaveLength(0);
  });

  it("V4-A1: a `pending` intent (crashed BEFORE the dispatching transition, add never called) is proven-absent → failed (safe to retry)", async () => {
    // pending means the dispatching transition never happened, so add() was never invoked → no download.
    fake.jobs = [];
    const grabId = await insertGrab({
      status: "pending",
      external_client_job_id: null,
      grabbed_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    const poller = new DownloadPoller(dbCtx.handle.db, router, { intentGraceMs: 120_000 });
    const outcomes = await poller.pollOnce();
    expect(outcomes.find((o) => o.grabId === grabId)).toMatchObject({
      transition: "failed",
      reason: "intent_unconfirmed",
    });
    expect(
      (
        await dbCtx.handle.db
          .selectFrom("grabs")
          .selectAll()
          .where("id", "=", grabId)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("failed");
  });

  it("R4: holds a fresh pending intent within the grace window (add may still be in flight)", async () => {
    fake.jobs = [];
    const grabId = await insertGrab({
      status: "pending",
      external_client_job_id: null,
      grabbed_at: nowIso(),
    });
    const poller = new DownloadPoller(dbCtx.handle.db, router, { intentGraceMs: 120_000 });
    const outcomes = await poller.pollOnce();
    expect(outcomes.find((o) => o.grabId === grabId)?.transition).toBe("none");
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.status).toBe("pending"); // still an intent, not falsely failed
  });

  it("R4: the active-idempotency index rejects a duplicate live grab of the same release", async () => {
    await insertGrab({ status: "pending", idempotency_key: "dup-key" });
    // a second active grab with the SAME key must be refused at the DB layer
    await expect(insertGrab({ status: "sent", idempotency_key: "dup-key" })).rejects.toThrow();
    // once the first leaves the active states, a re-grab (retry/upgrade) is allowed
    await dbCtx.handle.db
      .updateTable("grabs")
      .set({ status: "failed" })
      .where("idempotency_key", "=", "dup-key")
      .execute();
    await expect(insertGrab({ status: "pending", idempotency_key: "dup-key" })).resolves.toBeTypeOf(
      "string"
    );
  });

  it("applies stall strikes before failing, and progress resets them", async () => {
    const grabId = await insertGrab({
      last_progress: 0.5,
      last_progress_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      stall_strikes: 0,
    });
    fake.jobs = [fakeJob({ progress: 0.5 })]; // no progress
    const poller = new DownloadPoller(dbCtx.handle.db, router, {
      stallStrikeLimit: 2,
      stallWindowMinutes: 10,
    });

    await poller.pollOnce(); // strike 1
    let grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.stall_strikes).toBe(1);
    expect(grab.status).toBe("downloading");

    // progress resumes → strikes reset
    fake.jobs = [fakeJob({ progress: 0.6 })];
    const progressed = await poller.pollOnce();
    expect(progressed.find((outcome) => outcome.grabId === grabId)?.transition).toBe("progress");
    grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.stall_strikes).toBe(0);

    // stall again long enough → strike, then final strike → failed
    await dbCtx.handle.db
      .updateTable("grabs")
      .set({ last_progress_at: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
      .where("id", "=", grabId)
      .execute();
    fake.jobs = [fakeJob({ progress: 0.6 })];
    await poller.pollOnce(); // strike 1
    await dbCtx.handle.db
      .updateTable("grabs")
      .set({ last_progress_at: new Date(Date.now() - 60 * 60 * 1000).toISOString() })
      .where("id", "=", grabId)
      .execute();
    const outcomes = await poller.pollOnce(); // strike 2 = limit → failed
    expect(outcomes[0]!.transition).toBe("failed");
    expect(outcomes[0]!.reason).toBe("stalled");
  });

  it("resets stall evidence during client processing and starts fresh when download resumes", async () => {
    const grabId = await insertGrab({
      last_progress: 0.99, stall_strikes: 2,
      last_progress_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    fake.jobs = [fakeJob({ state: "downloading", progress: 1, busy: true })];
    const poller = new DownloadPoller(dbCtx.handle.db, router);
    for (let i = 0; i < 2; i++) {
      await dbCtx.handle.db.updateTable("grabs").set({ last_progress_at: "2000-01-01T00:00:00.000Z" }).where("id", "=", grabId).execute();
      expect((await poller.pollOnce())[0]?.transition).toBe("none");
      const row = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();
      expect(row).toMatchObject({ status: "downloading", stall_strikes: 0, last_progress: 1, failure_reason: null });
    }
    fake.jobs = [fakeJob({ progress: 0.4 })];
    await poller.pollOnce();
    const resumed = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();
    expect(resumed).toMatchObject({ status: "downloading", stall_strikes: 0, last_progress: 0.4, failure_reason: null });
    expect(new Date(resumed.last_progress_at!).getTime()).toBeGreaterThan(Date.now() - 60_000);
  });

  it("a lower client progress baseline clears old strikes instead of failing a rechecked job", async () => {
    const grabId = await insertGrab({
      last_progress: 0.9, stall_strikes: 2, last_progress_at: "2000-01-01T00:00:00.000Z",
    });
    fake.jobs = [fakeJob({ progress: 0.1 })];
    const poller = new DownloadPoller(dbCtx.handle.db, router);
    expect((await poller.pollOnce())[0]?.transition).toBe("progress");
    const reset = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();
    expect(reset).toMatchObject({ status: "downloading", stall_strikes: 0, last_progress: 0.1, failure_reason: null });
    fake.jobs = [fakeJob({ progress: 0.2 })];
    expect((await poller.pollOnce())[0]?.transition).toBe("progress");
  });

  it("does NOT accrue stall strikes while the client keeps the job queued", async () => {
    const grabId = await insertGrab({
      last_progress: 0,
      last_progress_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      stall_strikes: 0,
    });
    // The client is holding the job in its queue (no download slot yet) — not stalled.
    fake.jobs = [fakeJob({ state: "queued", progress: 0 })];
    const poller = new DownloadPoller(dbCtx.handle.db, router, {
      stallStrikeLimit: 1,
      stallWindowMinutes: 10,
    });
    const outcomes = await poller.pollOnce();
    expect(outcomes[0]!.transition).toBe("none");
    const grab = await dbCtx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab.stall_strikes ?? 0).toBe(0);
    expect(grab.status).not.toBe("failed");
  });

  it("cleanup eligibility is gated on import + contract (fail closed)", async () => {
    const grabId = await insertGrab({ status: "downloading" });
    const store = new SeedContractStore(dbCtx.handle.db);

    // not imported yet
    let verdict = await store.isCleanupEligible({ id: grabId, status: "downloading" }, null);
    expect(verdict.eligible).toBe(false);

    // imported but no contract recorded → refuse
    verdict = await store.isCleanupEligible({ id: grabId, status: "imported" }, null);
    expect(verdict.eligible).toBe(false);
    expect(verdict.reason).toContain("no seed contract");

    await store.create(
      grabId,
      { minRatio: 1.0, minSeedTimeSeconds: null, packMinSeedTimeSeconds: null },
      "merged"
    );

    // obligations outstanding
    verdict = await store.isCleanupEligible(
      { id: grabId, status: "imported" },
      { ratio: 0.4, seedingTimeSeconds: 100 }
    );
    expect(verdict.eligible).toBe(false);

    // met → eligible and persisted
    verdict = await store.isCleanupEligible(
      { id: grabId, status: "imported" },
      { ratio: 1.2, seedingTimeSeconds: 100 }
    );
    expect(verdict.eligible).toBe(true);
    const contract = await store.getByGrab(grabId);
    expect(contract!.satisfied_at).not.toBeNull();
  });
});

describe("blackhole adapter", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-blackhole-"));
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("drops torrent files into the watch dir and reports output entries as completed", async () => {
    const adapter = new BlackholeAdapter();
    const config: ClientConfig = {
      id: "b1",
      name: "bh",
      kind: "blackhole",
      host: null,
      port: null,
      useSsl: false,
      urlBase: null,
      username: null,
      password: null,
      apiKey: null,
      category: null,
      settings: { watchDir: path.join(tmp, "watch"), outputDir: path.join(tmp, "out") },
    };
    await fsp.mkdir(path.join(tmp, "out"), { recursive: true });

    const { bytes } = buildTestTorrent();
    const result = await adapter.add(TEST_ACQ_CAP, config, {
      fileContent: bytes,
      fileName: "test.torrent",
    });
    // The external id is the torrent's PAYLOAD name — the only identity that can ever be observed
    // again on the completion side (an infohash matches nothing in an output directory).
    expect(result.externalId).toBe("blackhole:mediarr-test.bin");
    expect(await fsp.readFile(path.join(tmp, "watch", "test.torrent"))).toEqual(bytes);

    // Unconsumed drop: visible as queued under the same id.
    let jobs = await adapter.getJobs(config);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.externalId).toBe("blackhole:mediarr-test.bin");
    expect(jobs[0]!.state).toBe("queued");

    // An empty/new folder is not completed; the complete regular-file tree must settle first.
    await fsp.rm(path.join(tmp, "watch", "test.torrent"));
    await fsp.mkdir(path.join(tmp, "out", "mediarr-test.bin"), { recursive: true });
    jobs = await adapter.getJobs(config);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.externalId).toBe("blackhole:mediarr-test.bin");
    expect(jobs[0]!.state).toBe("downloading");
    expect(jobs[0]!.contentPath).toBeNull();
    await fsp.writeFile(path.join(tmp, "out", "mediarr-test.bin", "payload"), "done");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60_000);
      jobs = await adapter.getJobs(config);
      expect(jobs[0]!.state).toBe("completed");
      expect(jobs[0]!.contentPath).toBe(path.join(tmp, "out", "mediarr-test.bin"));
    } finally { vi.useRealTimers(); }
  });
});

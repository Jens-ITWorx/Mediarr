import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Secret } from "@mediarr/config";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql } from "@mediarr/database";
import { capabilityTable, type ClientJob } from "@mediarr/download-clients";
import type { RawRelease } from "@mediarr/indexers";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

const past = "2020-01-01T00:00:00.000Z";
let ctx: TestDbContext;
let runtime: ReturnType<typeof createRuntime>;
let dir: string;
let resourceRef: string;
let releases: RawRelease[];
let clientJobs: ClientJob[];
let searchCount: number;
let addCount: number;
let duringSearch: (() => Promise<void>) | null;

function audioRelease(publishDate = new Date().toISOString()): RawRelease {
  return {
    indexerId: "audio-delay-indexer",
    indexerName: "Audio delay fixture",
    title: "Delay Author Delay Work AAC",
    guid: randomUUID(),
    downloadUrl: null,
    magnetUrl: `magnet:?xt=urn:btih:${"b".repeat(40)}`,
    infohash: "b".repeat(40),
    sizeBytes: 123456,
    publishDate,
    seeders: 20,
    leechers: 0,
    protocol: "torrent",
    categories: [3030],
    flags: [],
  };
}

async function makePendingDelay() {
  releases = [audioRelease()];
  await runtime.prepareIndexers();
  const result = await runtime.orchestrator.acquireAudiobook(resourceRef, {
    manual: false,
    trigger: "auto",
    authorize: async () => {},
  });
  expect(result.pendingUntil).toBeDefined();
  const row = await ctx.handle.db
    .selectFrom("acquisition_delays")
    .selectAll()
    .executeTakeFirstOrThrow();
  await ctx.handle.db
    .updateTable("acquisition_delays")
    .set({ next_at: past })
    .where("id", "=", row.id)
    .execute();
  return row;
}

async function runDelayJob(beforeStart?: () => Promise<void>) {
  const jobId = await runtime.engine.enqueue("acquisition.delays", {});
  await beforeStart?.();
  await runtime.engine.start();
  await expect
    .poll(async () => (await runtime.engine.get(jobId))?.status, { timeout: 10_000, interval: 20 })
    .toBe("succeeded");
  await runtime.engine.stop();
}

describe.each(await testDialects())("Audio delay resume ($name)", (dialect) => {
  beforeEach(async () => {
    ctx = await dialect.create();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-audiobook-delay-"));
    const db = ctx.handle.db;
    releases = [];
    clientJobs = [];
    searchCount = 0;
    addCount = 0;
    duringSearch = null;
    await ensureDefaultPolicies(db);
    const profile = await db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow();
    await db
      .updateTable("quality_profiles")
      .set({
        audio_policy: JSON.stringify({
          version: 1,
          target: { version: 1, tier: "lossy", codec: "aac" },
        }),
      })
      .where("id", "=", profile.id)
      .execute();
    await db.updateTable("delay_profiles").set({ torrent_delay_minutes: 60 }).execute();
    const stamp = nowIso();
    await db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: stamp })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "0", updated_at: stamp }))
      .execute();
    const repo = new AudiobookRepository(db);
    const author = await repo.findOrCreateAuthor({ name: "Delay Author" });
    const work = await repo.findOrCreateWork(author, { title: "Delay Work" });
    const edition = await repo.createEdition({ workIdentityId: work });
    resourceRef = `audiobook-edition:${edition}`;

    await db
      .insertInto("indexers")
      .values({
        id: "audio-delay-indexer",
        name: "Audio delay fixture",
        protocol: "torznab",
        enabled: 1,
        priority: 0,
        url: "https://audio-delay.invalid",
        api_key: null,
        categories: "[3030]",
        definition_id: null,
        settings: "{}",
        request_delay_ms: null,
        rate_limit_per_hour: null,
        query_limit_per_day: null,
        grab_limit_per_day: null,
        minimum_seeders: null,
        seed_ratio: null,
        seed_time_minutes: null,
        pack_seed_time_minutes: null,
        proxy: null,
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    await db
      .insertInto("download_clients")
      .values({
        id: randomUUID(),
        name: "Audio delay fixture",
        kind: "audio-delay-fixture",
        enabled: 1,
        priority: 0,
        host: null,
        port: null,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: "{}",
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    runtime = createRuntime(db, {
      dataDir: dir,
      pollMs: 10,
      ...(dialect.name === "postgres"
        ? {
            appConfig: {
              allowPrivateHosts: [],
              database: {
                driver: "postgres" as const,
                url: new Secret(process.env.TEST_POSTGRES_URL!),
              },
            },
          }
        : {}),
      testIndexerClient: {
        fetchCapabilities: async () => ({
          search: { available: true, params: ["q"] },
          bookSearch: { available: true, params: ["q"] },
          tvSearch: { available: false, params: [] },
          movieSearch: { available: false, params: [] },
          musicSearch: { available: false, params: [] },
          categories: [3030],
        }),
        search: async () => {
          searchCount++;
          await duringSearch?.();
          return releases;
        },
      },
      testDownloadAdapter: {
        kind: "audio-delay-fixture",
        capabilities: capabilityTable("torrent", { reportsOutputPath: true }),
        testConnection: async () => ({ ok: true }),
        add: async () => {
          addCount++;
          return { externalId: "audio-delay-download" };
        },
        getJobs: async () => clientJobs,
      },
    });
  });

  afterEach(async () => {
    await runtime?.stop();
    await ctx?.cleanup();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("re-searches a due automatic row with the current same-profile policy", async () => {
    const row = await makePendingDelay();
    const beforeSearch = searchCount;
    const profileId = (
      await ctx.handle.db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow()
    ).id;
    await ctx.handle.db
      .updateTable("quality_profiles")
      .set({ min_format_score: 1000 })
      .where("id", "=", profileId)
      .execute();

    await runDelayJob();
    expect(searchCount).toBe(beforeSearch + 1);
    expect(addCount).toBe(0);
    expect(await ctx.handle.db.selectFrom("grabs").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ state: "pending", reason: "fresh search found no dispatchable candidate" });

    await ctx.handle.db
      .updateTable("quality_profiles")
      .set({ min_format_score: 0 })
      .where("id", "=", profileId)
      .execute();
    await ctx.handle.db.updateTable("delay_profiles").set({ torrent_delay_minutes: 0 }).execute();
    await ctx.handle.db
      .updateTable("acquisition_delays")
      .set({ next_at: past })
      .where("id", "=", row.id)
      .execute();
    await runDelayJob();
    const outcome = await ctx.handle.db
      .selectFrom("acquisition_delays")
      .selectAll()
      .where("id", "=", row.id)
      .executeTakeFirstOrThrow();
    expect(addCount, JSON.stringify({ outcome, searchCount })).toBe(1);
    expect(
      (
        await ctx.handle.db
          .selectFrom("acquisition_delays")
          .selectAll()
          .where("id", "=", row.id)
          .executeTakeFirstOrThrow()
      ).state
    ).toBe("completed");
  });

  it("uses the current default profile instead of historical delay-row profile provenance", async () => {
    const row = await makePendingDelay();
    const db = ctx.handle.db;
    const original = await db
      .selectFrom("quality_profiles")
      .selectAll()
      .where("id", "=", row.profile_id!)
      .executeTakeFirstOrThrow();
    const current = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    expect(current.id).toBe(row.profile_id);

    const replacementId = randomUUID();
    await db
      .updateTable("quality_profiles")
      .set({ created_at: "2099-01-01T00:00:00.000Z" })
      .where("id", "=", current.id)
      .execute();
    await db
      .insertInto("quality_profiles")
      .values({
        ...original,
        id: replacementId,
        name: "Current default Audio profile",
        min_format_score: 1000,
        created_at: "2000-01-01T00:00:00.000Z",
      })
      .execute();

    const beforeSearch = searchCount;
    await runDelayJob();
    expect(searchCount).toBe(beforeSearch + 1);
    expect(addCount).toBe(0);
    expect(
      await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ state: "pending", profile_id: row.profile_id });
  });

  it("does not turn a manual delayed result into future automatic consent", async () => {
    releases = [audioRelease()];
    await runtime.prepareIndexers();
    const result = await runtime.orchestrator.acquireAudiobook(resourceRef, {
      manual: true,
      trigger: "interactive",
      authorize: async () => {},
    });
    expect(result.pendingUntil).toBeDefined();
    expect(await ctx.handle.db.selectFrom("acquisition_delays").selectAll().execute()).toEqual([]);
    const beforeSearch = searchCount;
    await runDelayJob();
    expect(searchCount).toBe(beforeSearch);
    expect(addCount).toBe(0);
  });

  it.each([null, "not-json", JSON.stringify({ version: 2, editionId: randomUUID() })])(
    "cancels legacy or malformed Audio delay binding without provider search: %s",
    async (binding) => {
      const row = await makePendingDelay();
      await ctx.handle.db
        .updateTable("acquisition_delays")
        .set({ audiobook_binding: binding })
        .where("id", "=", row.id)
        .execute();
      const beforeSearch = searchCount;
      await runDelayJob();
      expect(searchCount).toBe(beforeSearch);
      expect(addCount).toBe(0);
      expect(
        await ctx.handle.db
          .selectFrom("acquisition_delays")
          .selectAll()
          .where("id", "=", row.id)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ state: "cancelled", reason: "Audio delayed target binding changed" });
    }
  );

  it("cancels when current Audio material no longer matches the retained binding", async () => {
    const row = await makePendingDelay();
    const editionId = resourceRef.slice("audiobook-edition:".length);
    const edition = await ctx.handle.db
      .selectFrom("audiobook_editions")
      .select("work_identity_id")
      .where("identity_id", "=", editionId)
      .executeTakeFirstOrThrow();
    await ctx.handle.db
      .updateTable("works")
      .set({ title: "Edited delayed work" })
      .where("identity_id", "=", edition.work_identity_id)
      .execute();
    const beforeSearch = searchCount;
    await runDelayJob();
    expect(searchCount).toBe(beforeSearch);
    expect(addCount).toBe(0);
    expect(
      await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ state: "cancelled", reason: "Audio delayed target binding changed" });
  });

  it("cancels when the Edition quality-profile assignment changes", async () => {
    const row = await makePendingDelay();
    const db = ctx.handle.db;
    const original = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    const alternateId = randomUUID();
    await db
      .insertInto("quality_profiles")
      .values({ ...original, id: alternateId, name: "Alternate Audio profile" })
      .execute();
    await db
      .updateTable("audiobook_editions")
      .set({ quality_profile_id: alternateId })
      .where("identity_id", "=", resourceRef.slice("audiobook-edition:".length))
      .execute();
    const beforeSearch = searchCount;
    await runDelayJob();
    expect(searchCount).toBe(beforeSearch);
    expect(addCount).toBe(0);
    expect(
      await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ state: "cancelled", reason: "Audio delayed target binding changed" });
  });

  it("does not dispatch when its delay lease is lost during fresh provider search", async () => {
    const row = await makePendingDelay();
    duringSearch = async () => {
      await ctx.handle.db
        .updateTable("acquisition_delays")
        .set({ generation: sql`generation + 1` })
        .where("id", "=", row.id)
        .execute();
    };
    await runDelayJob();
    expect(addCount).toBe(0);
    expect(await ctx.handle.db.selectFrom("grabs").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ state: "running", generation: row.generation + 2, attempts: 0 });
  });

  it("abandons the claimed grab when the delay lease is lost while minting dispatch capability", async () => {
    const row = await makePendingDelay();
    await ctx.handle.db.updateTable("delay_profiles").set({ torrent_delay_minutes: 0 }).execute();

    const execution = runtime.migrationExecution as unknown as {
      allowsDispatch: (resourceRef?: string, slot?: string | null) => Promise<boolean>;
    };
    const allowsDispatch = execution.allowsDispatch.bind(execution);
    let revoked = false;
    let concurrentGrabId: string | undefined;
    execution.allowsDispatch = async (resource, slot) => {
      const allowed = await allowsDispatch(resource, slot);
      if (allowed && !revoked) {
        // Initial admission also checks dispatch policy. Inject this race only once an actual
        // durable claim exists, so it exercises the post-claim capability check.
        const claimed = await ctx.handle.db.selectFrom("grabs").selectAll()
          .where("correlation_id", "=", row.correlation_id).executeTakeFirst();
        if(!claimed)return allowed;
        revoked = true;
        await ctx.handle.db.updateTable("acquisition_delays")
          .set({generation:sql`generation + 1`}).where("id","=",row.id).execute();
        concurrentGrabId = randomUUID();
        await ctx.handle.db
          .insertInto("grabs")
          .values({
            ...claimed,
            id: concurrentGrabId,
            release_title: "Concurrent retained dispatch outcome",
            idempotency_key: null,
            external_client_job_id: null,
          })
          .execute();
      }
      return allowed;
    };

    await runDelayJob();
    expect(revoked).toBe(true);
    expect(addCount).toBe(0);
    expect(concurrentGrabId).toBeDefined();
    const grab = await ctx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "!=", concurrentGrabId!)
      .executeTakeFirstOrThrow();
    expect.soft(grab.status).toBe("abandoned");
    expect.soft(grab.correlation_id).toBe(row.correlation_id);
    expect.soft(grab.failure_reason).toBe("acquisition intent authority changed before dispatch");
    expect(
      await ctx.handle.db
        .selectFrom("grabs")
        .select("status")
        .where("id", "=", concurrentGrabId!)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "dispatching" });
    expect(
      await ctx.handle.db
        .selectFrom("audiobook_acquisition_intents")
        .select(["status", "plan_id"])
        .where("grab_id", "=", grab.id)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "pending", plan_id: null });
    const delay = await ctx.handle.db
      .selectFrom("acquisition_delays")
      .selectAll()
      .where("id", "=", row.id)
      .executeTakeFirstOrThrow();
    expect.soft(delay.state).toBe("running");
    expect.soft(delay.attempts).toBe(0);
    expect.soft(delay.generation).toBe(row.generation + 2);
    expect.soft(delay.lease_until).not.toBeNull();
  });

  it("abandons post-grant dispatch when Observe starts, keeping the delay pending", async () => {
    const row = await makePendingDelay();
    await ctx.handle.db.updateTable("delay_profiles").set({ torrent_delay_minutes: 0 }).execute();

    const broker = runtime.effectBroker as unknown as {
      authorize: typeof runtime.effectBroker.authorize;
    };
    const authorize = broker.authorize.bind(runtime.effectBroker);
    let observeStarted = false;
    broker.authorize = async (effectClass, operation) => {
      const grant = await authorize(effectClass, operation);
      if (
        grant.granted &&
        effectClass === "ACQUISITION" &&
        operation === "download.add" &&
        !observeStarted
      ) {
        observeStarted = true;
        await runtime.mode.setObserve(true);
      }
      return grant;
    };

    await runDelayJob();
    expect(observeStarted).toBe(true);
    expect(addCount).toBe(0);
    const grab = await ctx.handle.db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    expect.soft(grab.status).toBe("abandoned");
    expect.soft(grab.correlation_id).toBe(row.correlation_id);
    expect.soft(grab.failure_reason).toBe("acquisition intent authority changed before dispatch");
    const delay = await ctx.handle.db
      .selectFrom("acquisition_delays")
      .selectAll()
      .where("id", "=", row.id)
      .executeTakeFirstOrThrow();
    expect.soft(delay.state).toBe("pending");
    // A18: an authority refusal (Observe started) is suppressed and keeps the retry budget
    expect.soft(delay.attempts).toBe(0);
  });

  it("keeps a due Audio delay pending under Observe without searching", async () => {
    const row = await makePendingDelay();
    const beforeSearch = searchCount;
    await runDelayJob(async () => {
      await ctx.handle.db
        .updateTable("app_settings")
        .set({ value: "1", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
    });
    expect(searchCount).toBe(beforeSearch);
    expect(addCount).toBe(0);
    expect(
      (
        await ctx.handle.db
          .selectFrom("acquisition_delays")
          .selectAll()
          .where("id", "=", row.id)
          .executeTakeFirstOrThrow()
      ).state
    ).toBe("pending");
  });

  it.each(["sent", "reconciliation_required"] as const)(
    "completes the delay ledger when a %s grab owns Audio",
    async (status) => {
      const row = await makePendingDelay();
      await ctx.handle.db.updateTable("delay_profiles").set({ torrent_delay_minutes: 0 }).execute();
      const direct = await runtime.orchestrator.acquireAudiobook(resourceRef, {
        manual: false,
        trigger: "auto",
        authorize: async () => {},
      });
      expect(direct.grabbed).toBe(true);
      expect(addCount).toBe(1);
      await ctx.handle.db
        .updateTable("grabs")
        .set({ status })
        .where("id", "=", direct.grabId!)
        .execute();
      const beforeSearch = searchCount;
      await runDelayJob();
      expect(searchCount).toBe(beforeSearch);
      expect(addCount).toBe(1);
      expect(
        await ctx.handle.db
          .selectFrom("acquisition_delays")
          .selectAll()
          .where("id", "=", row.id)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ state: "completed", reason: "existing acquisition owns this target" });
    }
  );
});

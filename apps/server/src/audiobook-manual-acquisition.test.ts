import { mkdtemp, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { capabilityTable, type ClientJob } from "@mediarr/download-clients";
import { AcquisitionExclusionRepository } from "@mediarr/domain";
import type { RawRelease } from "@mediarr/indexers";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

describe.each(await testDialects())("manual Audio acquisition [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let runtime: ReturnType<typeof createRuntime>, app: Awaited<ReturnType<typeof buildApp>>;
  let dir: string, ref: string, cookie: string, authorId: string, profileId: string;
  let releases: RawRelease[], clientJobs: ClientJob[], adds: number;

  beforeEach(async () => {
    ctx = await create();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-audio-manual-acquisition-"));
    const db = ctx.handle.db;
    releases = [];
    clientJobs = [];
    adds = 0;
    runtime = createRuntime(db, {
      dataDir: dir,
      pollMs: 20,
      testIndexerClient: {
        fetchCapabilities: async () => ({
          search: { available: true, params: ["q"] },
          bookSearch: { available: true, params: ["q"] },
          tvSearch: { available: false, params: [] },
          movieSearch: { available: false, params: [] },
          musicSearch: { available: false, params: [] },
          categories: [3030],
        }),
        search: async () => releases,
      },
      testDownloadAdapter: {
        kind: "audio-manual-fixture",
        capabilities: capabilityTable("torrent", { reportsOutputPath: true }),
        testConnection: async () => ({ ok: true }),
        add: async () => {
          adds++;
          return { externalId: "manual-audio-download" };
        },
        getJobs: async () => clientJobs,
      },
      audiobookProbeRunner: async () =>
        JSON.stringify({
          format: { format_name: "mov,mp4,m4a", duration: "60", bit_rate: "128000", tags: {} },
          streams: [
            { codec_type: "audio", codec_name: "aac", channels: 2, duration: "60", tags: {} },
          ],
          chapters: [],
        }),
    });
    app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "fatal",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "none"),
    });
    await app.ready();
    await ensureDefaultPolicies(db);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "synthetic-audio-manual-only" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const normal = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: false },
    });
    expect(normal.statusCode, normal.body).toBe(200);
    const profile = await db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow();
    profileId = profile.id;
    await db
      .updateTable("quality_profiles")
      .set({
        audio_policy: JSON.stringify({
          version: 1,
          target: { version: 1, tier: "lossy", codec: "aac" },
        }),
      })
      .where("id", "=", profileId)
      .execute();
    const indexerId = randomUUID();
    await db
      .insertInto("indexers")
      .values({
        id: indexerId,
        name: "Manual Audio indexer",
        protocol: "torznab",
        enabled: 1,
        priority: 0,
        url: "https://manual-audio-fixture.invalid",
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
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    await db
      .insertInto("download_clients")
      .values({
        id: randomUUID(),
        name: "Manual Audio client",
        kind: "audio-manual-fixture",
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
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const repo = new AudiobookRepository(db);
    authorId = await repo.findOrCreateAuthor({ name: "Manual Author" });
    const work = await repo.findOrCreateWork(authorId, { title: "Manual Audio" });
    const edition = await repo.createEdition({ workIdentityId: work });
    ref = `audiobook-edition:${edition}`;
    releases = [
      {
        indexerId,
        indexerName: "Manual Audio indexer",
        title: "Manual Author Manual Audio AAC",
        guid: randomUUID(),
        downloadUrl: null,
        magnetUrl: `magnet:?xt=urn:btih:${"b".repeat(40)}`,
        infohash: "b".repeat(40),
        sizeBytes: 123456,
        publishDate: nowIso(),
        seeders: 20,
        leechers: 0,
        protocol: "torrent",
        categories: [3030],
        flags: [],
      },
    ];
  });

  afterEach(async () => {
    await runtime?.stop();
    await app?.close();
    await ctx?.cleanup();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  async function searchAudio(fresh = true) {
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(ref)}&fresh=${fresh}`,
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    const evaluated = response.body
      .split("\n")
      .flatMap((line, index, lines) =>
        line === "event: evaluated" ? [JSON.parse(lines[index + 1]!.slice("data: ".length))] : []
      )[0];
    expect(evaluated).toBeTruthy();
    return evaluated as {
      reviewId: string;
      attemptId: string;
      snapshotId: string;
      candidates: Array<{ groupKey: string; accepted: boolean; pending: boolean }>;
    };
  }

  async function acquire(
    reviewId?: string,
    attemptId?: string,
    groupKey?: string,
    extra: Record<string, unknown> = {}
  ) {
    const review = !attemptId || !groupKey ? await searchAudio() : null;
    const body = {
      resourceRef: ref,
      groupKey: groupKey ?? review!.candidates[0]!.groupKey,
      attemptId: attemptId ?? review!.attemptId,
      ...extra,
      ...(reviewId ? { reviewId } : {}),
    };
    return app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie },
      payload: body,
    });
  }

  it("dispatches only the exact reviewed group through its durable Audio child intent", async () => {
    const review = await searchAudio();
    const candidate = review.candidates.find((item) => item.accepted && !item.pending)!;
    expect(candidate).toBeTruthy();
    const response = await acquire(review.reviewId, review.attemptId, candidate.groupKey);
    expect(response.statusCode, response.body).toBe(200);
    expect(adds).toBe(1);
    const grab = await ctx.handle.db
      .selectFrom("grabs")
      .selectAll()
      .where("resource_ref", "=", ref)
      .executeTakeFirstOrThrow();
    expect(grab.status).toMatch(/pending|sent|downloading|completed|imported/);
    const child = await ctx.handle.db
      .selectFrom("audiobook_acquisition_intents")
      .selectAll()
      .where("grab_id", "=", grab.id)
      .executeTakeFirstOrThrow();
    expect(child.status).toMatch(/pending|journaled|completed/);
    expect(child.payload).toContain('"manual":true');
    const event = await ctx.handle.db
      .selectFrom("events")
      .select("payload")
      .where("id", "=", review.reviewId)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(event.payload)).toMatchObject({
      attemptId: review.attemptId,
      snapshotId: review.snapshotId,
      audioReviewFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });

  it("requires one exact same-resource evaluated receipt and rejects foreign UUIDs", async () => {
    const missing = await acquire();
    expect(missing.statusCode).toBe(409);
    expect(adds).toBe(0);

    const review = await searchAudio();
    const foreignId = randomUUID();
    await ctx.handle.db
      .insertInto("events")
      .values({
        id: foreignId,
        type: "search.interactive_evaluated",
        occurred_at: nowIso(),
        correlation_id: randomUUID(),
        resource_ref: "audiobook-edition:00000000-0000-4000-8000-000000000001",
        job_id: null,
        payload: JSON.stringify({
          attemptId: review.attemptId,
          snapshotId: review.snapshotId,
          audioReviewFingerprint: "a".repeat(64),
        }),
      })
      .execute();
    const rejected = await acquire(foreignId, review.attemptId, review.candidates[0]!.groupKey);
    expect(rejected.statusCode).toBe(409);
    expect(adds).toBe(0);
  });

  it("rejects an older reviewed receipt when the planner has issued a newer attempt", async () => {
    const oldReview = await searchAudio();
    const currentReview = await searchAudio();
    expect(currentReview.attemptId).not.toBe(oldReview.attemptId);
    const response = await acquire(
      oldReview.reviewId,
      oldReview.attemptId,
      oldReview.candidates[0]!.groupKey
    );
    expect(response.statusCode).toBe(409);
    expect(adds).toBe(0);
  });

  it.each(["corrupt", "oversized", "fingerprint-object"])(
    "rejects a %s receipt before parsing or dispatch",
    async (kind) => {
      const review = await searchAudio();
      const reviewId = randomUUID();
      await ctx.handle.db
        .insertInto("events")
        .values({
          id: reviewId,
          type: "search.interactive_evaluated",
          occurred_at: nowIso(),
          correlation_id: randomUUID(),
          resource_ref: ref,
          job_id: null,
          payload:
            kind === "corrupt"
              ? "{broken"
              : kind === "oversized"
                ? JSON.stringify({ padding: "x".repeat(16_400) })
                : JSON.stringify({
                    attemptId: review.attemptId,
                    snapshotId: randomUUID(),
                    audioReviewFingerprint: { toString: "not callable" },
                    reviewGroupKeys: [review.candidates[0]!.groupKey],
                  }),
        })
        .execute();
      const response = await acquire(reviewId, review.attemptId, review.candidates[0]!.groupKey);
      expect(response.statusCode).toBe(409);
      expect(adds).toBe(0);
    }
  );

  it("keeps the exact reviewed group receipt bounded for a large Audio candidate set", async () => {
    const original = releases[0]!;
    releases = Array.from({ length: 500 }, (_, index) => ({
      ...original,
      guid: randomUUID(),
      infohash: (index + 1).toString(16).padStart(40, "0"),
      magnetUrl: `magnet:?xt=urn:btih:${(index + 1).toString(16).padStart(40, "0")}`,
      title: `${original.title} release-${index}`,
    }));
    const review = await searchAudio();
    expect(review.candidates.length).toBeGreaterThan(400);
    const receipt = await ctx.handle.db
      .selectFrom("events")
      .select("payload")
      .where("id", "=", review.reviewId)
      .executeTakeFirstOrThrow();
    expect(Buffer.byteLength(receipt.payload)).toBeLessThanOrEqual(16_384);
    const response = await acquire(
      review.reviewId,
      review.attemptId,
      review.candidates[0]!.groupKey
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(adds).toBe(1);
  });

  it.each(["policy", "material", "library-root"])(
    "refuses a reviewed receipt after current Audio %s changes",
    async (change) => {
      const review = await searchAudio();
      if (change === "policy")
        await ctx.handle.db
          .updateTable("quality_profiles")
          .set({
            audio_policy: JSON.stringify({
              version: 1,
              target: { version: 1, tier: "lossless", codec: "flac" },
            }),
          })
          .where("id", "=", profileId)
          .execute();
      if (change === "material")
        await ctx.handle.db
          .updateTable("authors")
          .set({ name: "Changed Manual Author" })
          .where("identity_id", "=", authorId)
          .execute();
      if (change === "library-root")
        runtime.audiobookImports.libraryRoot = path.join(dir, "changed-root");
      const response = await acquire(
        review.reviewId,
        review.attemptId,
        review.candidates[0]!.groupKey
      );
      expect(response.statusCode, response.body).toBe(409);
      expect(adds).toBe(0);
      expect(await ctx.handle.db.selectFrom("grabs").select("id").execute()).toHaveLength(0);
    }
  );

  it("rechecks current Observe authority at manual acquisition", async () => {
    const review = await searchAudio();
    const observe = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: true },
    });
    expect(observe.statusCode, observe.body).toBe(200);
    const response = await acquire(
      review.reviewId,
      review.attemptId,
      review.candidates[0]!.groupKey
    );
    expect(response.statusCode).toBe(503);
    expect(adds).toBe(0);
  });

  it.each(["session-revoked", "administrator-demoted"])(
    "refuses Audio dispatch after current authority loss: %s",
    async (loss) => {
      const review = await searchAudio();
      if (loss === "session-revoked") {
        await ctx.handle.db.deleteFrom("sessions").execute();
      } else {
        await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
      }
      const response = await acquire(
        review.reviewId,
        review.attemptId,
        review.candidates[0]!.groupKey
      );
      expect(response.statusCode).toBe(loss === "session-revoked" ? 401 : 403);
      expect(adds).toBe(0);
    }
  );

  it("respects a current item acquisition block without dispatch", async () => {
    const review = await searchAudio();
    await new AcquisitionExclusionRepository(ctx.handle.db).record({
      scopeType: "item",
      domain: "audiobook",
      resourceRef: ref,
      title: "Synthetic Audio block",
      reason: "fixture block",
    });
    const response = await acquire(
      review.reviewId,
      review.attemptId,
      review.candidates[0]!.groupKey
    );
    expect(response.statusCode).toBe(409);
    expect(adds).toBe(0);
  });

  it.each([
    { name: "representationTag", representationTag: "1080p" },
    { name: "representationSlotKey", representationSlotKey: "slot:1080p" },
  ])(
    "rejects a fabricated Audio $name without dispatch",
    async ({ representationTag, representationSlotKey }) => {
      const review = await searchAudio();
      const response = await acquire(
        review.reviewId,
        review.attemptId,
        review.candidates[0]!.groupKey,
        {
          ...(representationTag ? { representationTag } : {}),
          ...(representationSlotKey ? { representationSlotKey } : {}),
        }
      );
      expect(response.statusCode).toBe(400);
      expect(adds).toBe(0);
      expect(await ctx.handle.db.selectFrom("grabs").select("id").execute()).toHaveLength(0);
      expect(
        await ctx.handle.db.selectFrom("audiobook_acquisition_intents").select("grab_id").execute()
      ).toHaveLength(0);
    }
  );

  it.each(["actor", "session", "observe"] as const)(
    "rechecks current %s authority after the external ACQUISITION grant",
    async (loss) => {
      const review = await searchAudio();
      const authorize = runtime.effectBroker.authorize.bind(runtime.effectBroker);
      let revoked = false;
      const grant = vi
        .spyOn(runtime.effectBroker, "authorize")
        .mockImplementation(async (effect, operation) => {
          const result = await authorize(effect, operation);
          if (
            effect === "ACQUISITION" &&
            operation === "download.add" &&
            result.granted &&
            !revoked
          ) {
            revoked = true;
            if (loss === "actor")
              await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
            if (loss === "session") await ctx.handle.db.deleteFrom("sessions").execute();
            if (loss === "observe")
              await ctx.handle.db
                .updateTable("app_settings")
                .set({ value: "1", updated_at: nowIso() })
                .where("key", "=", "runtime.denyAllSideEffects")
                .execute();
          }
          return result;
        });

      const response = await acquire(
        review.reviewId,
        review.attemptId,
        review.candidates[0]!.groupKey
      );
      expect(revoked).toBe(true);
      expect(grant).toHaveBeenCalledWith("ACQUISITION", "download.add");
      if (loss === "actor")
        expect(
          (await ctx.handle.db.selectFrom("users").select("role").executeTakeFirstOrThrow()).role
        ).toBe("user");
      if (loss === "session")
        expect(await ctx.handle.db.selectFrom("sessions").selectAll().execute()).toHaveLength(0);
      if (loss === "observe")
        expect(
          (
            await ctx.handle.db
              .selectFrom("app_settings")
              .select("value")
              .where("key", "=", "runtime.denyAllSideEffects")
              .executeTakeFirstOrThrow()
          ).value
        ).toBe("1");
      expect(response.statusCode).not.toBe(200);
      expect(adds).toBe(0);
      const grabs = await ctx.handle.db
        .selectFrom("grabs")
        .selectAll()
        .where("resource_ref", "=", ref)
        .execute();
      const intents = await ctx.handle.db
        .selectFrom("audiobook_acquisition_intents")
        .selectAll()
        .execute();
      expect(grabs).toHaveLength(1);
      expect(grabs[0]!.status).toBe("abandoned");
      expect(intents).toHaveLength(1);
      expect(intents[0]!.payload).toContain('"manual":true');
      expect(intents[0]!.status).toBe("pending");
    }
  );

  it.each([
    { name: "unknown codec", codec: "mp3", delayMinutes: 0 },
    { name: "pending delay", codec: "aac", delayMinutes: 60 },
  ])("does not dispatch an Audio candidate with $name", async ({ codec, delayMinutes }) => {
    releases = [{ ...releases[0]!, title: `Manual Author Manual Audio ${codec.toUpperCase()}` }];
    if (delayMinutes) {
      const stamp = nowIso();
      const delay = await ctx.handle.db
        .selectFrom("delay_profiles")
        .selectAll()
        .executeTakeFirstOrThrow();
      await ctx.handle.db
        .insertInto("delay_profiles")
        .values({
          ...delay,
          id: "manual-audio-delay",
          name: "Manual Audio delay",
          preferred_protocol: "torrent",
          torrent_delay_minutes: delayMinutes,
          usenet_delay_minutes: 0,
          bypass_above_format_score: null,
          created_at: stamp,
        })
        .execute();
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key: "delay.activeProfileId", value: "manual-audio-delay", updated_at: stamp })
        .execute();
    }
    const review = await searchAudio();
    const candidate = review.candidates[0]!;
    const response = await acquire(review.reviewId, review.attemptId, candidate.groupKey);
    expect(response.statusCode).toBe(409);
    expect(adds).toBe(0);
    expect(await ctx.handle.db.selectFrom("grabs").select("id").execute()).toHaveLength(0);
  });
});

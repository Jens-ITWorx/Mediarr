import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  CreatorRepository,
  ExtractorError,
  type DiscoveredMedia,
  type ExtractorProvider,
} from "@mediarr/creator";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * M28 runtime composition: subscribing to a channel AND a playlist that both contain the SAME video
 * must resolve to ONE canonical media identity (deduped), retain BOTH source memberships, enqueue a
 * SINGLE acquisition, and expose a deterministic effective policy via the inspector — proving the
 * overlapping-source requirement holds through the real wired server, not just the unit layer.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const attemptedDownloads: { url: string; formatSelector: string }[] = [];

const vidA: DiscoveredMedia = {
  providerMediaId: "vidA",
  title: "Shared Homelab Video",
  url: "https://youtube.com/watch?v=vidA",
  publishedAt: "2024-05-01T00:00:00Z",
  durationSeconds: 900,
  contentKind: "video",
  liveStatus: "none",
  channelId: "UC1",
  channelName: "Homelab Creator",
  thumbnailUrl: null,
};
const vidB: DiscoveredMedia = {
  providerMediaId: "vidB",
  title: "Channel-only Video",
  url: "https://youtube.com/watch?v=vidB",
  publishedAt: "2024-05-02T00:00:00Z",
  durationSeconds: 600,
  contentKind: "video",
  liveStatus: "none",
  channelId: "UC1",
  channelName: "Homelab Creator",
  thumbnailUrl: null,
};

// a fake extractor: the channel lists [A, B]; the playlist lists [A] — A overlaps both.
const fakeExtractor: ExtractorProvider = {
  key: "youtube",
  capabilities: async () => ({
    reachable: true,
    version: "test",
    supportsFlatPlaylist: true,
    supportsFormatSelection: true,
    supportsSubtitles: true,
    supportsSponsorBlock: true,
  }),
  listSource: async (locator, opts) =>
    (/playlist|[?&]list=/.test(locator) ? [vidA] : [vidB, vidA]).slice(
      opts?.offset ?? 0,
      (opts?.offset ?? 0) + (opts?.limit ?? 100)
    ),
  probe: async () => {
    throw new Error("not used");
  },
  download: async (request) => {
    attemptedDownloads.push({ url: request.url, formatSelector: request.formatSelector });
    throw new ExtractorError("temporarily-unavailable", "fixture ends before media import");
  },
};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-creator-e2e-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: [] },
    creatorExtractor: fakeExtractor,
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("creator overlapping source dedupe (channel + playlist) through the wired runtime", () => {
  it("subscribes a channel + a playlist and drives the ONE monitor loop", async () => {
    const chan = await app.inject({
      method: "POST",
      url: "/api/v1/creators/subscribe",
      headers: { cookie },
      payload: {
        url: "https://youtube.com/channel/UC1",
        futureMode: "auto",
        initialHistory: { kind: "all" },
        representation: "compat",
      },
    });
    expect(chan.statusCode).toBe(201);
    expect(chan.json().kind).toBe("youtube-channel");
    const pl = await app.inject({
      method: "POST",
      url: "/api/v1/creators/subscribe",
      headers: { cookie },
      payload: {
        url: "https://youtube.com/playlist?list=PL0123456789",
        futureMode: "auto",
        initialHistory: { kind: "all" },
        representation: "archive",
      },
    });
    expect(pl.statusCode).toBe(201);
    expect(pl.json().kind).toBe("youtube-playlist");
    await runtime.monitor.runBackfill(chan.json().sourceId as string);
    await runtime.monitor.runBackfill(pl.json().sourceId as string);

    // the SHARED monitor.tick drains both sources (no per-domain scheduler)
    for (let i = 0; i < 8; i++) {
      const r = await runtime.monitor.tick();
      if (!r.sourceId) break;
    }

    // CRITICAL: vidA is ONE canonical media identity despite being in BOTH sources
    const rows = await dbCtx.handle.db
      .selectFrom("creator_media")
      .selectAll()
      .where("provider_media_id", "=", "vidA")
      .execute();
    expect(rows).toHaveLength(1);
    const mediaId = rows[0]!.identity_id;

    // both memberships retained as provenance (channel + playlist), NOT two media
    const detail = await app.inject({
      method: "GET",
      url: `/api/v1/creator-media/${mediaId}`,
      headers: { cookie },
    });
    const body = detail.json() as {
      memberships: { source_kind: string }[];
      effectivePolicy: { action: string; explanation: unknown[] };
      decidingPolicy: { policy: { futureMode: string; initialHistory: { kind: string } } } | null;
    };
    expect(body.memberships.map((m) => m.source_kind).sort()).toEqual(["channel", "playlist"]);
    // deterministic effective policy across the overlap, explained per source (the inspector)
    expect(body.effectivePolicy.action).toBe("auto-acquire");
    expect(body.effectivePolicy.explanation).toHaveLength(2);
    // OM116 — the deciding source's policy travels along for the one-line summary
    expect(body.decidingPolicy?.policy).toMatchObject({ futureMode: "auto", initialHistory: { kind: "all" } });
    const discoveryPage = await app.inject({
      method: "GET",
      url: `/api/v1/creators/sources/${chan.json().sourceId as string}/items?offset=0`,
      headers: { cookie },
    });
    expect(discoveryPage.statusCode).toBe(200);
    expect(
      discoveryPage
        .json()
        .items.find((item: { mediaId: string | null }) => item.mediaId === mediaId)
    ).toBeTruthy();

    // exactly ONE acquisition job for vidA (idempotency-keyed) — not downloaded twice
    const jobs = await dbCtx.handle.db
      .selectFrom("jobs")
      .selectAll()
      .where("type", "=", "creator.acquire")
      .execute();
    const forA = jobs.filter((j) => JSON.parse(j.payload as string).mediaId === mediaId);
    expect(forA).toHaveLength(1);
  });

  it("validates filters and applies independent review history with editable policy", async () => {
    const invalid = await app.inject({
      method: "POST",
      url: "/api/v1/creators/subscribe",
      headers: { cookie },
      payload: { url: "https://youtube.com/channel/UCfilter", futureMode: "auto-filtered" },
    });
    expect(invalid.statusCode).toBe(400);
    const duration = await app.inject({
      method: "POST",
      url: "/api/v1/creators/subscribe",
      headers: { cookie },
      payload: {
        url: "https://youtube.com/channel/UCfilter",
        filter: { minDurationSeconds: 1000, maxDurationSeconds: 100 },
      },
    });
    expect(duration.statusCode).toBe(400);
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/creators/subscribe",
      headers: { cookie },
      payload: {
        url: "https://youtube.com/channel/UCfilter",
        futureMode: "auto-filtered",
        initialHistory: { kind: "review" },
        filter: { titleIncludes: ["Homelab"], minDurationSeconds: 800 },
        representation: "audio",
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().sourceId as string;
    const duplicate = await app.inject({
      method: "POST",
      url: "/api/v1/creators/subscribe",
      headers: { cookie },
      payload: { url: "https://www.youtube.com/channel/UCfilter", futureMode: "review" },
    });
    expect(duplicate.statusCode).toBe(200);
    expect(duplicate.json().sourceId).toBe(id);
    const report = await runtime.monitor.runBackfill(id);
    expect(report.acquired).toBe(0);
    const items = await dbCtx.handle.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("source_id", "=", id)
      .execute();
    expect(items.find((item) => item.external_id === "vidA")?.state).toBe("review");
    expect(items.find((item) => item.external_id === "vidB")?.state).toBe("skipped");
    const reviewPage = await app.inject({
      method: "GET",
      url: `/api/v1/creators/sources/${id}/items?state=review&offset=0`,
      headers: { cookie },
    });
    expect(reviewPage.json().total).toBe(1);
    expect(reviewPage.json().items[0].title).toBe("Shared Homelab Video");
    const sources = await app.inject({
      method: "GET",
      url: "/api/v1/creators/sources",
      headers: { cookie },
    });
    expect(
      sources.json().sources.find((source: { id: string }) => source.id === id).policy
        .representationProfileId
    ).toBe("audio");
    const update = await app.inject({
      method: "PATCH",
      url: `/api/v1/creators/sources/${id}`,
      headers: { cookie },
      payload: {
        futureMode: "paused",
        initialHistory: { kind: "newest", count: 1 },
        representation: "compat",
        filter: { titleExcludes: ["Channel-only"] },
        extras: { subtitles: true, description: false },
      },
    });
    expect(update.statusCode).toBe(200);
    // OM120: the extras choice is stored on the source policy and read back.
    const afterUpdate = await app.inject({ method: "GET", url: "/api/v1/creators/sources", headers: { cookie } });
    expect(
      afterUpdate.json().sources.find((source: { id: string }) => source.id === id).policy.extras
    ).toEqual({ subtitles: true, description: false });
    const paused = await app.inject({
      method: "POST",
      url: `/api/v1/creators/sources/${id}/backfill`,
      headers: { cookie },
    });
    expect(paused.statusCode).toBe(400);
    expect((await runtime.monitor.runBackfill(id)).reason).toBe("source paused");
    const caps = await app.inject({
      method: "GET",
      url: "/api/v1/creators/extractor",
      headers: { cookie },
    });
    expect(caps.json()).toMatchObject({ reachable: true, version: "test" });
  });

  it("requires explicit failure reset for a manually retried permanently blocked item", async () => {
    const repo = new CreatorRepository(dbCtx.handle.db);
    const { id } = await repo.upsertMedia({
      providerMediaId: "retryVideo",
      title: "Retry",
      url: "https://youtube.com/watch?v=retryVideo",
      contentKind: "video",
    });
    await repo.recordFailure(id, { kind: "deleted", permanent: true, error: "media unavailable" });
    const denied = await app.inject({
      method: "POST",
      url: `/api/v1/creator-media/${id}/acquire`,
      headers: { cookie },
      payload: {},
    });
    expect(denied.statusCode).toBe(409);
    const retried = await app.inject({
      method: "POST",
      url: `/api/v1/creator-media/${id}/acquire`,
      headers: { cookie },
      payload: { resetFailure: true },
    });
    expect(retried.statusCode).toBe(202);
    expect(await repo.getFailure(id)).toBeUndefined();
  });

  it("ingests an INDIVIDUAL video by URL and enqueues the shared acquisition", async () => {
    // probe throws in this fake → best-effort: identity is still the stable video id, acquisition queued
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/creator-media",
      headers: { cookie },
      payload: { url: "https://youtu.be/soloVid", representation: "compat" },
    });
    expect(res.statusCode).toBe(202);
    const { mediaId, created, probed } = res.json() as {
      mediaId: string;
      created: boolean;
      probed: boolean;
    };
    expect(created).toBe(true);
    expect(probed).toBe(false);
    const row = await dbCtx.handle.db
      .selectFrom("creator_media")
      .selectAll()
      .where("provider_media_id", "=", "soloVid")
      .executeTakeFirst();
    expect(row?.identity_id).toBe(mediaId);
    const jobs = await dbCtx.handle.db
      .selectFrom("jobs")
      .selectAll()
      .where("type", "=", "creator.acquire")
      .execute();
    expect(jobs.some((j) => JSON.parse(j.payload as string).mediaId === mediaId)).toBe(true);
  });

  it("resolves overlapping source representation at execution while respecting explicit manual choice", async () => {
    await runtime.engine.start();
    try {
      await expect
        .poll(() => attemptedDownloads.find((request) => request.url.includes("vidA")), {
          timeout: 15000,
        })
        .toBeTruthy();
      expect(
        attemptedDownloads.find((request) => request.url.includes("vidA"))?.formatSelector
      ).toContain("height<=2160");
      await expect
        .poll(() => attemptedDownloads.find((request) => request.url.includes("soloVid")), {
          timeout: 15000,
        })
        .toBeTruthy();
      expect(
        attemptedDownloads.find((request) => request.url.includes("soloVid"))?.formatSelector
      ).toContain("height<=1080");
    } finally {
      await runtime.engine.stop();
    }
  });
});

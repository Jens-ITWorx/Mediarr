import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MusicRepository } from "@mediarr/domain";
import { loadConfig } from "@mediarr/config";
import { ActivityProjection } from "./services/activity-projection.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { buildApp } from "./app.js";

const types = [
  "music.audio-analyzed",
  "music.title-copied",
  "music.title-copy-retired",
  "library.renamed",
  "music.quality-policy.updated",
  "music.album.release.changed",
  "music.import.recovered",
  "music.import.continued",
] as const;
const at = "2026-10-10T10:00:00.000Z";
let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>;
let runtime: ReturnType<typeof createRuntime>;
let app: Awaited<ReturnType<typeof buildApp>>;
let projection: ActivityProjection;
let temp: string;
let cookie: string;
let albumId: string;
const audits = new Map<string, { id: string; jobId: string; resourceRef: string }>();
let before: unknown;

async function snapshot() {
  const db = ctx.handle.db;
  return {
    events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
    jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
    assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    mappings: await db.selectFrom("track_file_mappings").selectAll().execute(),
    plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
  };
}

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  temp = await mkdtemp(path.join(tmpdir(), "navi-music-history-"));
  const db = ctx.handle.db;
  runtime = createRuntime(db, { dataDir: temp });
  projection = new ActivityProjection(db, runtime);
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: temp, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(temp, "no-web"),
  });
  await app.ready();
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "navi-history-fixture-password" },
      })
    ).statusCode
  ).toBe(200);
  const actor = await createUser(db, {
    username: "viewer",
    password: "navi-history-viewer-password",
    role: "user",
  });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "viewer", password: "navi-history-viewer-password" },
  });
  expect(login.statusCode).toBe(200);
  cookie = `mediarr_session=${login.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
  const music = new MusicRepository(db);
  const artistId = await music.createArtist({ name: "Navi fixture artist" });
  const album = await music.addAlbum(artistId, { title: "Navi fixture album", tracks: [] });
  albumId = album.albumId;
  for (const type of types) {
    const id = randomUUID();
    const correlationId = randomUUID();
    const resourceRef = `album:${albumId}`;
    const jobId = await runtime.engine.enqueue(
      "music.resolve-tracks",
      { albumIdentityId: albumId },
      { resourceRef, correlationId }
    );
    await db
      .updateTable("jobs")
      .set({ status: "succeeded", queued_at: at, finished_at: at })
      .where("id", "=", jobId)
      .execute();
    const payload =
      type === "music.quality-policy.updated"
        ? {
            actorUserId: actor.id,
            albumId,
            editionId: album.editionId,
            reviewedRevision: "a".repeat(64),
            revision: "b".repeat(64),
            set: { minFormatTier: "lossy" },
            reset: [],
          }
        : type === "music.album.release.changed"
          ? {
              actorUserId: actor.id,
              editionId: album.editionId,
              releaseMbid: randomUUID(),
              tracks: 2,
            }
          : {
              actorUserId: actor.id,
              transferId: randomUUID(),
              planId: randomUUID(),
              trackId: randomUUID(),
              fileAssetId: randomUUID(),
              reviewedRevision: "a".repeat(64),
              ...(type === "music.import.continued" ? { jobId } : {}),
            };
    await db
      .insertInto("events")
      .values({
        id,
        type,
        resource_ref: resourceRef,
        correlation_id: correlationId,
        job_id: null,
        occurred_at: at,
        payload: JSON.stringify({
          ...payload,
          reason: "/private/music/never-display",
          token: "secret-fixture-credential",
        }),
      })
      .execute();
    await db
      .insertInto("events")
      .values({
        id: randomUUID(),
        type: "media_truth.failed",
        resource_ref: resourceRef,
        correlation_id: correlationId,
        job_id: jobId,
        occurred_at: "2026-10-10T10:01:00.000Z",
        payload: JSON.stringify({
          reason: "/unrelated/import/private",
          token: "secret-fixture-credential",
        }),
      })
      .execute();
    await db
      .insertInto("import_plans")
      .values({
        id: randomUUID(),
        status: "failed",
        plan: JSON.stringify({ source: "/unrelated/private/source" }),
        correlation_id: correlationId,
        created_at: at,
        updated_at: at,
        completed_at: at,
        error: "Unrelated import",
        op_count: 0,
      })
      .execute();
    audits.set(type, { id, jobId, resourceRef });
  }
  await runtime.mode.setObserve(true);
  before = await snapshot();
});

afterAll(async () => {
  await runtime?.stop();
  await app?.close();
  await ctx?.cleanup();
  if (temp) {
    const within = path.relative(path.resolve(tmpdir()), path.resolve(temp));
    if (
      within.startsWith("..") ||
      path.isAbsolute(within) ||
      !path.basename(temp).startsWith("navi-music-history-")
    )
      throw new Error("Unsafe fixture cleanup");
    await rm(temp, { recursive: true, force: true });
  }
});

describe("next Music album History vertical: actual projection and HTTP", () => {
  it.each(types)("lists %s for the exact album via current History API", async (type) => {
    const event = audits.get(type)!;
    for (const domain of ["", "&domain=music"]) {
      const response = await app.inject({
        url: `/api/v1/activity/history?entity=${encodeURIComponent(event.resourceRef)}${domain}`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      const item = response
        .json()
        .items.find((entry: { id: string }) => entry.id === `event:${event.id}`);
      expect(item, `${type} must be visible, not inferred from a correlated job`).toMatchObject({
        id: `event:${event.id}`,
        type,
        bucket: "HISTORY",
        domain: "music",
        entityRef: event.resourceRef,
        phase: "COMPLETED",
        attention: false,
      });
      expect(JSON.stringify(item)).not.toMatch(/private|secret-fixture-credential|payload/);
    }
  });

  it("includes existing album jobs when filtering domain=music", async () => {
    const jobIds = [...audits.values()].map((event) => `job:${event.jobId}`).sort();
    const query = { limit: 50, order: "desc" as const, entity: `album:${albumId}` };
    const plain = await projection.list("HISTORY", query);
    expect(
      plain.items
        .filter((item) => item.id.startsWith("job:"))
        .map((item) => item.id)
        .sort()
    ).toEqual(jobIds);
    const filtered = await projection.list("HISTORY", { ...query, domain: "music" });
    expect(
      filtered.items
        .filter((item) => item.id.startsWith("job:"))
        .map((item) => item.id)
        .sort()
    ).toEqual(jobIds);
    expect(filtered.items.every((item) => item.domain === "music")).toBe(true);
  });

  it.each(types)(
    "isolates %s detail from same-album/correlation jobs, imports and media-truth",
    async (type) => {
      const event = audits.get(type)!;
      const response = await app.inject({
        url: `/api/v1/activity/${encodeURIComponent(`event:${event.id}`)}`,
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      const detail = response.json().activity;
      expect(detail.item).toMatchObject({
        id: `event:${event.id}`,
        type,
        domain: "music",
        entityRef: event.resourceRef,
        attention: false,
        jobRef: null,
        importRef: null,
        decisionRef: null,
      });
      expect(detail).toMatchObject({
        selectedRelease: null,
        score: null,
        subjobs: [],
        mediaTruth: null,
        journal: null,
        recovery: null,
      });
      expect(detail.transitions).toHaveLength(1);
      expect(detail.transitions[0]).toMatchObject({ phase: "COMPLETED", occurredAt: at });
      expect(
        detail.item.actions.every((action: { kind: string }) => action.kind === "OPEN_ENTITY")
      ).toBe(true);
      expect(response.body).not.toMatch(
        /private|secret-fixture-credential|payload|unrelated|media_truth.failed/
      );
    }
  );

  it("keeps unauthenticated reads denied and viewer/Observe reads free of business writes", async () => {
    expect(
      (await app.inject({ url: `/api/v1/activity/history?entity=album:${albumId}` })).statusCode
    ).toBe(401);
    expect(
      (
        await app.inject({
          url: `/api/v1/activity/history?entity=album:${albumId}`,
          headers: { cookie },
        })
      ).statusCode
    ).toBe(200);
    expect(await snapshot()).toEqual(before);
  });

  it.each(["asc", "desc"] as const)(
    "paginates same-time Music audits and jobs in %s order without malformed rows consuming the limit",
    async (order) => {
      const db = ctx.handle.db;
      const resourceRef = `album:${randomUUID()}`;
      const ids: string[] = [];
      const base = {
        type: types[0],
        resource_ref: resourceRef,
        correlation_id: null,
        job_id: null,
        occurred_at: at,
        payload: "{}",
      };
      for (let i = 0; i < 12; i++) {
        const id = randomUUID();
        ids.push(`event:${id}`);
        await db
          .insertInto("events")
          .values({ ...base, id, type: types[i % types.length]! })
          .execute();
      }
      const invalid = [
        { id: `unsafe/path/${order}` },
        { id: randomUUID(), type: `${types[0]}.extra` },
        { id: randomUUID(), resource_ref: `album:${randomUUID()}:extra` },
        { id: randomUUID(), resource_ref: `artist:${randomUUID()}` },
        { id: randomUUID(), resource_ref: "album:gggggggg-0000-4000-8000-000000000001" },
        ...Array.from({ length: 30 }, () => ({
          id: randomUUID(),
          resource_ref: "album:/private/library",
        })),
        ...Array.from({ length: 30 }, (_, i) => ({ id: `unsafe/${order}/${i}` })),
      ];
      for (const row of invalid) {
        await db
          .insertInto("events")
          .values({ ...base, ...row })
          .execute();
        expect(await projection.detail(`event:${row.id}`)).toBeNull();
      }
      const jobId = await runtime.engine.enqueue("music.fixture", {}, { resourceRef });
      await db
        .updateTable("jobs")
        .set({ status: "succeeded", queued_at: at, finished_at: at })
        .where("id", "=", jobId)
        .execute();
      ids.push(`job:${jobId}`);
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
        const page = await projection.list("HISTORY", {
          entity: resourceRef,
          domain: "music",
          limit: 2,
          order,
          cursor,
          from: at,
          to: at,
        });
        seen.push(...page.items.map((item) => item.id));
        if (!page.page.hasMore) break;
        expect(page.page.cursor).toBeTruthy();
        cursor = page.page.cursor!;
      }
      ids.sort((a, b) => a.localeCompare(b));
      expect(seen).toEqual(order === "asc" ? ids : ids.reverse());
      for (const bucket of ["ACTIVE", "ATTENTION"] as const) {
        const page = await projection.list(bucket, { entity: resourceRef, limit: 50, order });
        expect(page.items.some((item) => item.id.startsWith("event:"))).toBe(false);
      }
    }
  );

  it("does not hydrate Music audit payloads or correlated private evidence for isolated details", async () => {
    const db = ctx.handle.db;
    const id = randomUUID();
    const correlationId = randomUUID();
    const resourceRef = `album:${randomUUID()}`;
    const oversized = "private-fixture-credential".repeat(100_000);
    await db
      .insertInto("events")
      .values({
        id,
        type: types[0],
        resource_ref: resourceRef,
        correlation_id: correlationId,
        job_id: null,
        occurred_at: at,
        payload: oversized,
      })
      .execute();
    await db
      .insertInto("events")
      .values({
        id: randomUUID(),
        type: "media_truth.failed",
        resource_ref: resourceRef,
        correlation_id: correlationId,
        job_id: null,
        occurred_at: at,
        payload: oversized,
      })
      .execute();
    const observed: unknown[] = [];
    const queries: string[] = [];
    const bounded = db.withPlugin({
      transformQuery: ({ node }) => {
        queries.push(JSON.stringify(node));
        return node;
      },
      async transformResult({ result }) {
        observed.push(...result.rows);
        return result;
      },
    });
    const reader = new ActivityProjection(bounded, runtime);
    const detail = await reader.detail(`event:${id}`);
    expect(detail?.item.type).toBe(types[0]);
    const list = await reader.list("HISTORY", { entity: resourceRef, limit: 8, order: "desc" });
    expect(list.items.map((item) => item.id)).toEqual([`event:${id}`]);
    expect(JSON.stringify(observed)).not.toContain(oversized);
    expect(JSON.stringify([detail, list])).not.toMatch(/private-fixture-credential|payload/);
    expect(queries.some((query) => query.includes('"attention_incidents"'))).toBe(false);
  });

  it("includes artist jobs in Music without mixing another album's History", async () => {
    const db = ctx.handle.db;
    const resourceRef = `artist:${randomUUID()}`;
    const id = await runtime.engine.enqueue("music.artist.refresh", {}, { resourceRef });
    await db
      .updateTable("jobs")
      .set({ status: "succeeded", queued_at: at, finished_at: at })
      .where("id", "=", id)
      .execute();
    const page = await projection.list("HISTORY", {
      domain: "music",
      entity: resourceRef,
      limit: 8,
      order: "desc",
    });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      id: `job:${id}`,
      domain: "music",
      entityRef: resourceRef,
    });
  });
});

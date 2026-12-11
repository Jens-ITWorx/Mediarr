import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { verifiedMusicAddSchema } from "@mediarr/contracts";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("verified Music Add HTTP [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let folder: string;
  let headers: { cookie: string };
  const body = () => ({
    mbid: randomUUID(),
    name: "Fresh HTTP artist",
    monitored: false,
    releaseGroups: [
      {
        mbid: randomUUID(),
        title: "Fresh HTTP album",
        albumType: "album",
        monitored: false,
        year: 1999,
        firstReleaseDate: "1999",
      },
    ],
  });
  const post = (payload: ReturnType<typeof body>) =>
    app.inject({
      method: "POST",
      url: "/api/v1/music/artists/from-musicbrainz/verified",
      headers,
      payload,
    });
  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(tmpdir(), "music-fresh-http-"));
    runtime = createRuntime(ctx.handle.db, { dataDir: folder, pollMs: 10 });
    vi.spyOn(runtime.musicBrainz, "tracksForReleaseGroup").mockResolvedValue(null);
    vi.spyOn(runtime.metadata, "fetchProvider").mockImplementation(async (_provider, lookup) => ({
      fields: { title: "Fresh provider album", year: 2024, firstReleaseDate: "2024-02-29" },
      aliases: [{ namespace: "music", value: lookup.aliasValue! }],
      confidence: 0.97,
    }));
    app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: folder,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(folder, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    expect(setup.statusCode).toBe(200);
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    await runtime.mode.setObserve(false);
  });
  afterEach(async () => {
    await runtime?.stop();
    await app?.close();
    vi.restoreAllMocks();
    await ctx?.cleanup();
    if (folder) await rm(folder, { recursive: true, force: true });
  });
  it("queues without provider I/O, exposes a durable request and applies fresh dates via the registered handler", async () => {
    const input = body();
    const response = await post(input);
    expect(response.statusCode, response.body).toBe(202);
    const queued = verifiedMusicAddSchema.parse(response.json());
    expect(queued).toMatchObject({ status: "queued", total: 1, verified: 0, result: null });
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
    expect(await ctx.handle.db.selectFrom("artists").selectAll().execute()).toEqual([]);
    const url = `/api/v1/music/add-requests/${queued.requestId}`;
    expect((await app.inject({ url: "/api/v1/music/add-requests", headers })).json()).toMatchObject(
      { requests: [{ requestId: queued.requestId }] }
    );
    await runtime.engine.start();
    let result: ReturnType<typeof verifiedMusicAddSchema.parse> | undefined;
    await vi.waitFor(
      async () => {
        const current = await app.inject({ url, headers });
        expect(current.statusCode, current.body).toBe(200);
        result = verifiedMusicAddSchema.parse(current.json());
        expect(result.status).toBe("applied");
      },
      { timeout: 20_000, interval: 25 }
    );
    await runtime.engine.stop();
    expect(runtime.metadata.fetchProvider).toHaveBeenCalledWith(
      "musicbrainz",
      { domain: "music", aliasValue: input.releaseGroups[0]!.mbid },
      expect.objectContaining({ fresh: true, priority: "foreground" })
    );
    expect(
      await ctx.handle.db
        .selectFrom("album_groups")
        .select(["release_year", "first_release_date"])
        .where("identity_id", "=", result!.result!.albums[0]!.albumId)
        .executeTakeFirstOrThrow()
    ).toEqual({ release_year: 2024, first_release_date: "2024-02-29" });
    await runtime.mode.setObserve(true);
    expect((await app.inject({ url, headers })).json()).toEqual(result);
    expect((await app.inject({ method: "POST", url: `${url}/resume`, headers })).statusCode).toBe(
      503
    );
  });
  it("replays an applied receipt through the production guard after lost job completion in Observe", async () => {
    const queued = verifiedMusicAddSchema.parse((await post(body())).json());
    const url = `/api/v1/music/add-requests/${queued.requestId}`;
    await runtime.engine.start();
    let applied: ReturnType<typeof verifiedMusicAddSchema.parse> | undefined;
    await vi.waitFor(
      async () => {
        applied = verifiedMusicAddSchema.parse((await app.inject({ url, headers })).json());
        expect(applied.status).toBe("applied");
      },
      { timeout: 20_000, interval: 25 }
    );
    await runtime.engine.stop();
    const jobId = applied!.currentJobId!;
    const snapshot = async () => ({
      artists: await ctx.handle.db.selectFrom("artists").selectAll().execute(),
      albums: await ctx.handle.db.selectFrom("album_groups").selectAll().execute(),
      witnesses: await ctx.handle.db.selectFrom("music_add_witnesses").selectAll().execute(),
      requests: await ctx.handle.db.selectFrom("music_add_requests").selectAll().execute(),
      trackJobs: await ctx.handle.db
        .selectFrom("jobs")
        .selectAll()
        .where("type", "=", "music.resolve-tracks")
        .execute(),
    });
    // Exercise only the lost-completion replay. Its independently queued track
    // resolution must not race the byte-for-byte snapshot assertion.
    await ctx.handle.db
      .updateTable("jobs")
      .set({ run_at: "2999-01-01T00:00:00.000Z" })
      .where("type", "=", "music.resolve-tracks")
      .where("status", "=", "queued")
      .execute();
    const before = await snapshot();
    const providerCalls = vi.mocked(runtime.metadata.fetchProvider).mock.calls.length;
    // Disposable fault injection: the canonical receipt survived, the worker's completion did not.
    await ctx.handle.db
      .updateTable("jobs")
      .set({
        status: "queued",
        result: null,
        finished_at: null,
        started_at: null,
        worker_id: null,
        lease_expires_at: null,
        heartbeat_at: null,
        run_at: new Date().toISOString(),
      })
      .where("id", "=", jobId)
      .execute();
    await runtime.mode.setObserve(true);
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        const job = await ctx.handle.db
          .selectFrom("jobs")
          .select(["status", "result"])
          .where("id", "=", jobId)
          .executeTakeFirstOrThrow();
        expect(job.status).toBe("succeeded");
        expect(JSON.parse(job.result!)).toEqual(applied);
      },
      { timeout: 20_000, interval: 25 }
    );
    await runtime.engine.stop();
    expect(await snapshot()).toEqual(before);
    expect(vi.mocked(runtime.metadata.fetchProvider).mock.calls).toHaveLength(providerCalls);
  });
  it("keeps unfinished verification suppressed by the production Observe guard", async () => {
    const queued = verifiedMusicAddSchema.parse((await post(body())).json());
    await runtime.mode.setObserve(true);
    await runtime.engine.start();
    await vi.waitFor(
      async () => {
        const job = await ctx.handle.db
          .selectFrom("jobs")
          .select(["status", "result"])
          .where("id", "=", queued.currentJobId!)
          .executeTakeFirstOrThrow();
        expect(job.status).toBe("succeeded");
        expect(JSON.parse(job.result!)).toMatchObject({ suppressed: true });
      },
      { timeout: 20_000, interval: 25 }
    );
    await runtime.engine.stop();
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
    expect(await ctx.handle.db.selectFrom("artists").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("music_add_witnesses").selectAll().execute()).toEqual([]);
  });
  it("fences the entire request through bodyless cancel and resume while keeping v1 synchronous Add compatible", async () => {
    const response = await post(body());
    const queued = verifiedMusicAddSchema.parse(response.json());
    const url = `/api/v1/music/add-requests/${queued.requestId}`;
    const cancelled = await app.inject({ method: "POST", url: `${url}/cancel`, headers });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    expect(cancelled.json()).toMatchObject({ status: "cancelled", result: null });
    const resumed = await app.inject({ method: "POST", url: `${url}/resume`, headers });
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(resumed.json()).toMatchObject({ status: "queued", requestId: queued.requestId });
    expect((await app.inject({ url: `${url}?unsafe=true`, headers })).statusCode).toBe(400);
    expect(
      (await app.inject({ url: "/api/v1/music/add-requests/not-an-id", headers })).statusCode
    ).toBe(400);
    expect(
      (await app.inject({ url: `/api/v1/music/add-requests/${randomUUID()}`, headers })).statusCode
    ).toBe(404);
    const legacyInput = body();
    const legacy = () =>
      app.inject({
        method: "POST",
        url: "/api/v1/music/artists/from-musicbrainz",
        headers,
        payload: legacyInput,
      });
    expect((await legacy()).statusCode).toBe(201);
    expect((await legacy()).statusCode).toBe(200);
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
  });
  it("fails closed for Observe and non-administrators before queuing or spending provider requests", async () => {
    await runtime.mode.setObserve(true);
    expect((await post(body())).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
    expect((await post(body())).statusCode).toBe(403);
    expect((await app.inject({ url: "/api/v1/music/add-requests", headers })).statusCode).toBe(403);
    expect(await ctx.handle.db.selectFrom("music_add_requests").selectAll().execute()).toEqual([]);
    expect(runtime.metadata.fetchProvider).not.toHaveBeenCalled();
  });
});

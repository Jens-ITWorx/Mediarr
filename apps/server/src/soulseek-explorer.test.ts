import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Release Explorer Soulseek source: the latest persisted peer search for one album, source-tagged
 * (peer/queue/speed/completeness), selected first, without contacting slskd.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let albumId: string;
let emptyAlbumId: string;

function snapshot(input: {
  id: string;
  searchId: string;
  ref: string;
  peer: string;
  score: number;
  decision: "selected" | "rejected" | "pending";
  capturedAt: string;
  reason?: string | null;
  runId?: string;
}) {
  return {
    id: input.id,
    search_id: input.searchId,
    resource_ref: input.ref,
    candidate: JSON.stringify({
      username: input.peer,
      folder: `/share/${input.peer}/Album`,
      uploadSpeed: 1_000_000,
      queueLength: 1,
      hasFreeUploadSlot: true,
      audioFileCount: 10,
      totalSizeBytes: 300_000_000,
    }),
    completeness: JSON.stringify({
      matchedTracks: 10,
      expectedTracks: 10,
      complete: true,
      missingTracks: [],
    }),
    match_evidence: JSON.stringify({
      ...(input.runId ? { runId: input.runId } : {}),
      formatTier: "lossless",
    }),
    peer_score: input.score,
    decision: input.decision,
    reason: input.reason ?? null,
    captured_at: input.capturedAt,
  };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-slexp-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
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

  const music = new MusicRepository(dbCtx.handle.db);
  const artist = await music.createArtist({ name: "Explorer Artist" });
  albumId = (
    await music.addAlbum(artist, {
      title: "Explorer Album",
      releaseYear: 2001,
      tracks: [{ disc: 1, track: 1, title: "One", durationSeconds: 120 }],
    })
  ).albumId;
  emptyAlbumId = (
    await music.addAlbum(artist, {
      title: "Never Searched",
      tracks: [{ disc: 1, track: 1, title: "Only", durationSeconds: 100 }],
    })
  ).albumId;
  const ref = `album:${albumId}`;
  await dbCtx.handle.db
    .insertInto("soulseek_candidate_snapshots")
    .values([
      // older search — must not leak into the latest result
      snapshot({
        id: "old-1",
        searchId: "album:1",
        runId: "run-old",
        ref,
        peer: "oldPeer",
        score: 99,
        decision: "selected",
        capturedAt: "2026-10-01T00:00:00.000Z",
      }),
      snapshot({
        id: "new-1",
        searchId: "missing-tracks:2",
        runId: "run-new",
        ref,
        peer: "lowPeer",
        score: 10,
        decision: "rejected",
        reason: "lossy below policy",
        capturedAt: "2026-10-02T00:00:05.000Z",
      }),
      snapshot({
        id: "new-2",
        searchId: "album:2",
        runId: "run-new",
        ref,
        peer: "winPeer",
        score: 70,
        decision: "selected",
        capturedAt: "2026-10-02T00:00:00.000Z",
      }),
      snapshot({
        id: "new-3",
        searchId: "album:2",
        runId: "run-new",
        ref,
        peer: "highRejected",
        score: 95,
        decision: "rejected",
        reason: "incomplete",
        capturedAt: "2026-10-02T00:00:00.000Z",
      }),
    ])
    .execute();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const get = (resourceRef: string, headers: Record<string, string> = { cookie }) =>
  app.inject({
    method: "GET",
    url: `/api/v1/search/soulseek?resourceRef=${encodeURIComponent(resourceRef)}`,
    headers,
  });

describe("GET /search/soulseek", () => {
  it("returns the whole latest run across strategies, selected first then by peer score", async () => {
    const res = await get(`album:${albumId}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.album).toMatchObject({
      identityId: albumId,
      title: "Explorer Album",
      trackCount: 1,
    });
    expect(body.configured).toBe(false);
    expect(body.latest.strategies).toBe(2);
    expect(body.latest.candidates.map((c: { peer: string }) => c.peer)).toEqual([
      "winPeer",
      "highRejected",
      "lowPeer",
    ]);
    const winner = body.latest.candidates[0];
    expect(winner).toMatchObject({ source: "soulseek", decision: "selected", queueLength: 1 });
    expect("seeders" in winner).toBe(false);
    expect(body.latest.candidates[1].reason).toBe("incomplete");
    expect("matchEvidence" in winner).toBe(false);
  });

  it("reports an album that was never searched as having no latest search", async () => {
    const res = await get(`album:${emptyAlbumId}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ latest: null });
  });

  it("reflects an enabled slskd integration without contacting it", async () => {
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("integrations")
      .values({
        id: "slskd-explorer",
        kind: "slskd",
        name: "slskd",
        enabled: 1,
        settings: JSON.stringify({ url: "http://127.0.0.1:1", pathMappings: [] }),
        created_at: now,
        updated_at: now,
      } as never)
      .execute();
    const res = await get(`album:${albumId}`);
    expect(res.json().configured).toBe(true);
    await dbCtx.handle.db.deleteFrom("integrations").where("id", "=", "slskd-explorer").execute();
  });

  it("refuses non-album targets and unknown albums", async () => {
    expect((await get("movie:abc")).statusCode).toBe(400);
    expect((await get("album:../x")).statusCode).toBe(400);
    expect((await get("album:missing-album")).statusCode).toBe(404);
  });

  it("requires a session", async () => {
    expect((await get(`album:${albumId}`, {})).statusCode).toBe(401);
  });
});

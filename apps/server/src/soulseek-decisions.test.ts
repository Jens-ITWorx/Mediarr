import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * The shared Decision Inspector (/decisions) surfaces Soulseek candidates source-tagged with
 * peer/queue/speed/completeness — NOT disguised as torrent releases, reusing the same endpoint.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-sldec-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  await dbCtx.handle.db.insertInto("soulseek_candidate_snapshots").values({
    id: "snap1",
    search_id: "s1",
    resource_ref: "album:pf",
    candidate: JSON.stringify({ username: "peerA", folder: "/m/DSotM", uploadSpeed: 15_728_640, queueLength: 2, hasFreeUploadSlot: true, audioFileCount: 12, totalSizeBytes: 400_000_000 }),
    completeness: JSON.stringify({ matchedTracks: 12, expectedTracks: 12, complete: true, missingTracks: [] }),
    match_evidence: JSON.stringify({ formatTier: "lossless" }),
    peer_score: 88,
    decision: "selected",
    reason: null,
    captured_at: nowIso(),
  }).execute();
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("GET /decisions — unified inspector incl. Soulseek", () => {
  it("returns Soulseek candidates source-tagged with peer/queue/speed/completeness", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/decisions?resourceRef=album:pf", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.soulseekCandidates)).toBe(true);
    const c = body.soulseekCandidates[0];
    expect(c.source).toBe("soulseek");
    expect(c.peer).toBe("peerA");
    expect(c.queueLength).toBe(2);
    expect(c.uploadSpeed).toBe(15_728_640);
    expect(c.completeness.matchedTracks).toBe(12);
    expect(c.decision).toBe("selected");
    // it is NOT flattened into torrent terminology (no seeders/quality fields on a peer candidate)
    expect("seeders" in c).toBe(false);
  });
});

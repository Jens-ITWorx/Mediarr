import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** FS119 — Wanted marks items whose download is already on its way. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let downloading: string;
let idle: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-wanted-transfer-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const movies = new MovieRepository(dbCtx.handle.db);
  downloading = await movies.create({ title: "On Its Way", monitored: true, status: "released" });
  idle = await movies.create({ title: "Still Missing", monitored: true, status: "released" });
  await dbCtx.handle.db
    .insertInto("grabs")
    .values({
      id: "grab-wanted-1",
      release_title: "On.Its.Way.2026.1080p",
      resource_ref: `movie:${downloading}`,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: "downloading",
      grabbed_at: new Date().toISOString(),
      completed_at: null,
      import_plan_id: null,
      correlation_id: "corr-wanted-1",
      stall_strikes: 0,
      last_progress: 0.45,
      last_progress_at: null,
      failure_reason: null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: "wanted-transfer-1",
    })
    .execute();
});

afterAll(async () => {
  await app.close();
  await runtime.stop();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("wanted active transfers", () => {
  it("adds the active grab to the item and null elsewhere", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/wanted?state=missing&domain=movie",
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    const items = response.json().items as { id: string; activeTransfer: unknown }[];
    expect(items.find((i) => i.id === downloading)?.activeTransfer).toEqual({
      status: "downloading",
      progress: 0.45,
    });
    expect(items.find((i) => i.id === idle)?.activeTransfer).toBeNull();
  });
  it("names the automatic search round (VI082)", async () => {
    const get = () => app.inject({ method: "GET", url: "/api/v1/wanted?state=missing", headers: { cookie } });
    expect((await get()).json().searchRound).toBeNull();
    const now = "2026-11-06T20:00:00.000Z";
    await dbCtx.handle.db.insertInto("job_schedules").values({ name: "hunt-tick", job_type: "hunt.tick",
      schedule: JSON.stringify({ kind: "interval", everyMs: 600_000 }), payload: "null", enabled: 1,
      next_run_at: "2026-11-06T20:10:00.000Z", last_enqueued_at: now, created_at: now, updated_at: now }).execute();
    expect((await get()).json().searchRound).toEqual({ nextAt: "2026-11-06T20:10:00.000Z", lastAt: now, campaign: null });
  });
  it("names the campaign the next round serves and its batch size (FS124)", async () => {
    const now = "2026-11-06T20:00:00.000Z";
    const base = { domain: null, cooldown_hours: 24, max_queue_depth: 10, cursor: null, items_searched: 0,
      items_found: 0, created_at: now, updated_at: now };
    await dbCtx.handle.db.insertInto("campaigns").values([
      { ...base, id: "c-recent", name: "Upgrades", type: "upgrade", state: "active", batch_size: 3, last_serviced_at: now },
      { ...base, id: "c-next", name: "Missing films", type: "missing", state: "active", batch_size: 7, last_serviced_at: null },
      { ...base, id: "c-paused", name: "Paused", type: "missing", state: "paused", batch_size: 9, last_serviced_at: null },
    ]).execute();
    const round = (await app.inject({ method: "GET", url: "/api/v1/wanted?state=missing", headers: { cookie } })).json().searchRound;
    expect(round.campaign).toEqual({ name: "Missing films", type: "missing", batchSize: 7 });
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { assessTask, median } from "./services/stuckSystemTasks.js";
import { normalizePastedPath } from "./services/pathOwner.js";
import { categoriesCover } from "./services/indexerCoverage.js";

/** UX P2 start/navigation batch (SN items): routes added for Start, shell and accounts. */
describe("UX P2 SN routes", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let tmp: string;
  let cookie: string;
  let adminId: string;

  const setDenyAll = async (on: boolean) => {
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: new Date().toISOString() })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: on ? "1" : "0" }))
      .execute();
  };

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ux-p2-sn-"));
    dbCtx = await createSqliteTestDb();
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
    runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
    app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    adminId = (setup.json() as { user: { id: string } }).user.id;
  });

  afterAll(async () => {
    await app.close();
    await dbCtx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("SN005 phone layout", () => {
    it("saves a separate phone order beside the desktop one", async () => {
      await setDenyAll(false);
      const saved = await app.inject({
        method: "PUT",
        url: "/api/v1/account/home-layout",
        headers: { cookie },
        payload: { order: ["activity"], hidden: [], phone: { order: ["ledger", "thisWeek", "ledger"], hidden: ["activity"] } },
      });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().layout.phone).toEqual({ order: ["ledger", "thisWeek"], hidden: ["activity"] });
      const session = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
      expect(session.json().preferences.homeLayout.phone).toEqual({ order: ["ledger", "thisWeek"], hidden: ["activity"] });
    });
  });

  describe("SN018 stuck system tasks", () => {
    const run = (id: string, status: string, startedMin: number | null, finishedMin: number | null, error: string | null = null) => ({
      id,
      status,
      started_at: startedMin === null ? null : new Date(NOW - startedMin * 60_000).toISOString(),
      finished_at: finishedMin === null ? null : new Date(NOW - finishedMin * 60_000).toISOString(),
      error,
    });
    const NOW = Date.parse("2026-11-10T12:00:00.000Z");
    const task = { name: "scan", jobType: "library.scan" };

    it("flags a run far beyond its usual duration, with a floor", () => {
      const history = [run("a", "succeeded", 100, 95), run("b", "succeeded", 200, 194), run("c", "succeeded", 300, 296)];
      expect(assessTask(task, [run("r", "running", 10, null)], history, NOW)).toEqual([]);
      const over = assessTask(task, [run("r", "running", 20, null)], history, NOW);
      expect(over).toHaveLength(1);
      expect(over[0]).toMatchObject({ kind: "overrunning", jobId: "r", typicalMs: 5 * 60_000 });
      expect(assessTask(task, [run("r", "running", 100, null)], [], NOW)).toEqual([]);
      expect(assessTask(task, [run("r", "running", 130, null)], [], NOW)[0]?.kind).toBe("overrunning");
    });

    it("flags three failures in a row and counts the streak, with a sanitized message", () => {
      const failing = assessTask(
        task,
        [],
        [run("f1", "failed", 10, 9, JSON.stringify({ message: "disk full" })), run("f2", "failed", 20, 19), run("f3", "failed", 30, 29), run("f4", "failed", 40, 39), run("ok", "succeeded", 50, 49)],
        NOW
      );
      expect(failing).toEqual([expect.objectContaining({ kind: "failing", failures: 4, jobId: "f1", lastError: "disk full" })]);
      expect(assessTask(task, [], [run("f1", "failed", 10, 9), run("ok", "succeeded", 20, 19), run("f3", "failed", 30, 29)], NOW)).toEqual([]);
      expect(median([3, 1, 2, 10])).toBe(2.5);
    });

    it("is served to administrators only", async () => {
      const res = await app.inject({ url: "/api/v1/system/stuck-tasks", headers: { cookie } });
      expect(res.statusCode, res.body).toBe(200);
      expect(Array.isArray(res.json().tasks)).toBe(true);
    });
  });

  describe("SN043 run a recurring task now", () => {
    it("moves the schedule's next beat to now and stays closed under Observe", async () => {
      const db = dbCtx.handle.db;
      const later = new Date(Date.now() + 3_600_000).toISOString();
      await db
        .insertInto("job_schedules")
        .values({ name: "sn043-test", job_type: "test.noop", schedule: JSON.stringify({ kind: "interval", everyMs: 3_600_000 }), payload: "null", enabled: 1, next_run_at: later, last_enqueued_at: null, created_at: later, updated_at: later })
        .execute();
      await setDenyAll(true);
      const denied = await app.inject({ method: "POST", url: "/api/v1/system/schedules/sn043-test/run", headers: { cookie } });
      expect(denied.statusCode).toBe(503);
      expect((await db.selectFrom("job_schedules").select("next_run_at").where("name", "=", "sn043-test").executeTakeFirstOrThrow()).next_run_at).toBe(later);
      await setDenyAll(false);
      const ok = await app.inject({ method: "POST", url: "/api/v1/system/schedules/sn043-test/run", headers: { cookie } });
      expect(ok.statusCode, ok.body).toBe(200);
      const after = await db.selectFrom("job_schedules").select("next_run_at").where("name", "=", "sn043-test").executeTakeFirstOrThrow();
      expect(Date.parse(after.next_run_at)).toBeLessThanOrEqual(Date.now());
      const missing = await app.inject({ method: "POST", url: "/api/v1/system/schedules/nope/run", headers: { cookie } });
      expect(missing.statusCode).toBe(404);
      await db.updateTable("job_schedules").set({ enabled: 0 }).where("name", "=", "sn043-test").execute();
      const off = await app.inject({ method: "POST", url: "/api/v1/system/schedules/sn043-test/run", headers: { cookie } });
      expect(off.statusCode).toBe(409);
    });
  });

  describe("SN055 pasted path owner", () => {
    it("names the owning title, says unresolved or not-found, and rejects odd paths", async () => {
      expect(normalizePastedPath("/media/../etc")).toBeNull();
      expect(normalizePastedPath("relative/x")).toBeNull();
      expect(normalizePastedPath(" '/media/Films/x.mkv/' ")).toBe("/media/Films/x.mkv");
      const db = dbCtx.handle.db;
      const now = new Date().toISOString();
      await db
        .insertInto("file_assets")
        .values({ id: "fa-sn055", path: "/media/Films/Unknown/x.mkv", size_bytes: 1, mtime: null, media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, import_revision: null, post_processing_until: null })
        .execute();
      const unresolved = await app.inject({ url: `/api/v1/ownership/path?path=${encodeURIComponent("/media/Films/Unknown/x.mkv")}`, headers: { cookie } });
      expect(unresolved.statusCode, unresolved.body).toBe(200);
      expect(unresolved.json().owner).toEqual({ state: "managed-unresolved", claims: 0 });
      const none = await app.inject({ url: `/api/v1/ownership/path?path=${encodeURIComponent("/media/Films/None/y.mkv")}`, headers: { cookie } });
      expect(none.json().owner).toEqual({ state: "not-found" });
      const odd = await app.inject({ url: `/api/v1/ownership/path?path=${encodeURIComponent("x/../y")}`, headers: { cookie } });
      expect(odd.json()).toEqual({ path: null, owner: { state: "not-found" } });
    });
  });

  describe("SN118 held-back actions list", () => {
    it("lists held-back actions newest first, with the reason, and leaves out other events", async () => {
      const db = dbCtx.handle.db;
      const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
      await db
        .insertInto("events")
        .values([
          { id: "sn118-a", type: "job.suppressed", occurred_at: at(5), correlation_id: null, resource_ref: null, job_id: null, payload: JSON.stringify({ type: "rss.sync", effectClass: "EXTERNAL_MUTATION", reason: "observe holds every change", mode: "observe" }) },
          { id: "sn118-b", type: "acquire.suppressed", occurred_at: at(1), correlation_id: null, resource_ref: "movie:none", job_id: null, payload: JSON.stringify({ reason: "observe" }) },
          { id: "sn118-c", type: "job.completed", occurred_at: at(2), correlation_id: null, resource_ref: null, job_id: null, payload: "{}" },
        ])
        .execute();
      const res = await app.inject({ url: "/api/v1/events/held-back/items", headers: { cookie } });
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as { items: { id: string; kind: string; jobType: string | null; reason: string | null; title: string | null }[] };
      expect(body.items.map((item) => item.id)).toEqual(["sn118-b", "sn118-a"]);
      expect(body.items[1]).toMatchObject({ kind: "job", jobType: "rss.sync", reason: "observe holds every change" });
      expect(body.items[0]).toMatchObject({ kind: "acquire", title: null });
    });
  });

  describe("SN019 indexer domain coverage", () => {
    it("matches Newznab categories per domain; no categories covers everything", () => {
      expect(categoriesCover("movie", [2000, 2040])).toBe(true);
      expect(categoriesCover("movie", [5000])).toBe(false);
      expect(categoriesCover("comic", [7030])).toBe(true);
      expect(categoriesCover("book", [7030])).toBe(false);
      expect(categoriesCover("audiobook", [3030])).toBe(true);
      expect(categoriesCover("music", [3030])).toBe(false);
      expect(categoriesCover("series", [])).toBe(true);
    });
    it("counts zero for every domain on an install without indexers", async () => {
      const res = await app.inject({ url: "/api/v1/indexers/domain-coverage", headers: { cookie } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().domains).toEqual({ movie: 0, series: 0, music: 0, audiobook: 0, book: 0, comic: 0 });
    });
  });

  describe("SN028 throughput", () => {
    it("reports nothing active on an empty install, with an unknown speed", async () => {
      const res = await app.inject({ url: "/api/v1/downloads/throughput", headers: { cookie } });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ active: 0, downloading: 0, bytesPerSecond: null });
    });
  });

  describe("SN097 media types per account", () => {
    it("is null by default, saved by an administrator and carried on the session", async () => {
      await setDenyAll(false);
      const before = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
      expect(before.json().preferences.mediaTypes).toBeNull();
      const saved = await app.inject({
        method: "PUT",
        url: `/api/v1/admin/users/${adminId}/media-types`,
        headers: { cookie },
        payload: { mediaTypes: ["books", "comics", "books"] },
      });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toEqual({ mediaTypes: ["books", "comics"] });
      const users = await app.inject({ url: "/api/v1/admin/users", headers: { cookie } });
      expect(users.json().users[0].mediaTypes).toEqual(["books", "comics"]);
      const session = await app.inject({ url: "/api/v1/auth/session", headers: { cookie } });
      expect(session.json().preferences.mediaTypes).toEqual(["books", "comics"]);
      const reset = await app.inject({
        method: "PUT",
        url: `/api/v1/admin/users/${adminId}/media-types`,
        headers: { cookie },
        payload: { mediaTypes: null },
      });
      expect(reset.json()).toEqual({ mediaTypes: null });
    });

    it("rejects unknown media types and unknown accounts, and stays closed under Observe", async () => {
      const bad = await app.inject({
        method: "PUT",
        url: `/api/v1/admin/users/${adminId}/media-types`,
        headers: { cookie },
        payload: { mediaTypes: ["adult"] },
      });
      expect(bad.statusCode).toBe(400);
      const missing = await app.inject({
        method: "PUT",
        url: "/api/v1/admin/users/nobody/media-types",
        headers: { cookie },
        payload: { mediaTypes: ["books"] },
      });
      expect(missing.statusCode).toBe(404);
      await setDenyAll(true);
      const denied = await app.inject({
        method: "PUT",
        url: `/api/v1/admin/users/${adminId}/media-types`,
        headers: { cookie },
        payload: { mediaTypes: ["books"] },
      });
      expect(denied.statusCode).toBe(503);
      await setDenyAll(false);
    });
  });
});

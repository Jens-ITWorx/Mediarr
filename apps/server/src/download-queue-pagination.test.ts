import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

describe.each(await testDialects())("download queue pagination [$name]", ({ create }) => {
  let app: FastifyInstance, db: TestDbContext, runtime: Runtime, directory: string, cookie: string;
  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "mediarr-queue-pages-"));
    db = await create();
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" });
    runtime = createRuntime(db.handle.db, { dataDir: directory });
    app = await buildApp({ config, dbHandle: db.handle, runtime, webDistDir: path.join(directory, "no-dist") });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    cookie = `mediarr_session=${setup.cookies.find(entry => entry.name === "mediarr_session")!.value}`;
  });
  afterAll(async () => {
    await runtime.stop(); await app.close(); await db.cleanup();
    rmSync(directory, { recursive: true, force: true });
  });
  async function insert(id: string, resource: string, status: "sent" | "imported" | "dispatch_unknown", at = "2026-11-05T00:00:00.000Z") {
    await db.handle.db.insertInto("grabs").values({ id, release_title: id, resource_ref: resource,
      indexer_id: null, download_client_id: null, external_client_job_id: null, status,
      grabbed_at: at, completed_at: null, import_plan_id: null, correlation_id: id, failure_reason: null }).execute();
  }
  const get = (query: string) => app.inject({ method: "GET", url: `/api/v1/downloads?${query}`, headers: { cookie } });

  it("filters active work before limiting even after over a hundred newer completions", async () => {
    for (let i = 0; i < 105; i++) await insert(`new-${i}`, "movie:busy", "imported");
    await insert("old-sent", "movie:busy", "sent", "2020-01-01T00:00:00.000Z");
    await insert("old-unknown", "movie:busy", "dispatch_unknown", "2020-01-01T00:00:00.000Z");
    const first = await get("state=active&resourceRef=movie%3Abusy&limit=1");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ total: 2, downloads: [{ id: "old-unknown" }] });
    expect(first.json().nextCursor).toEqual(expect.any(String));
    const second = await get(`state=active&resourceRef=movie%3Abusy&limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`);
    expect(second.json()).toMatchObject({ total: 2, downloads: [{ id: "old-sent" }], nextCursor: null });
  });
  it("keeps tied timestamps stable across history pages when newer work arrives", async () => {
    for (const id of ["page-a", "page-b", "page-c", "page-d"]) await insert(id, "movie:history", "imported");
    await insert("page-active", "movie:history", "sent");
    const first = await get("state=history&resourceRef=movie%3Ahistory&limit=2");
    expect(first.json().downloads.map((row: { id: string }) => row.id)).toEqual(["page-d", "page-c"]);
    await insert("page-new", "movie:history", "imported", "2026-11-05T01:00:00.000Z");
    const second = await get(`state=history&resourceRef=movie%3Ahistory&limit=2&cursor=${encodeURIComponent(first.json().nextCursor)}`);
    expect(second.json()).toMatchObject({ total: 5, nextCursor: null });
    expect(second.json().downloads.map((row: { id: string }) => row.id)).toEqual(["page-b", "page-a"]);
    const wrongScope = await get(`state=active&resourceRef=movie%3Ahistory&cursor=${encodeURIComponent(first.json().nextCursor)}`);
    expect(wrongScope.statusCode).toBe(400);
  });
  it("links each row to its title's page when the ref resolves (OP029)", async () => {
    const now = "2026-11-05T00:00:00.000Z";
    await db.handle.db.insertInto("media_identities").values({ id: "href-movie", kind: "movie", created_at: now, updated_at: now } as never).execute();
    await db.handle.db.insertInto("movies").values({ identity_id: "href-movie", title: "Arrival", sort_title: "arrival", year: 2016,
      status: "released", monitored: 1, monitor_policy: null, representation_profile_id: null, added_at: now, updated_at: now } as never).execute();
    await insert("href-grab", "movie:href-movie", "imported");
    await insert("href-unknown", "movie:href-missing", "imported");
    const resolved = await get("state=history&resourceRef=movie%3Ahref-movie");
    expect(resolved.json().downloads).toMatchObject([{ id: "href-grab", resourceHref: "/movie/href-movie" }]);
    const unresolved = await get("state=history&resourceRef=movie%3Ahref-missing");
    expect(unresolved.json().downloads).toMatchObject([{ id: "href-unknown", resourceHref: null }]);
  });
  it("rejects malformed cursors and never counts private grabs in public pages", async () => {
    await insert("private-grab", "adult-scene:hidden", "sent");
    const list = await get("state=active&limit=100");
    expect(list.body).not.toContain("private-grab");
    expect(list.json().total).toBe(3);
    expect((await get("state=history&cursor=not-a-cursor")).statusCode).toBe(400);
  });
  it("continues history cursors over legacy stored text timestamps without normalizing their ordering", async () => {
    const at = "2026-11-05 00:00:00";
    await insert("legacy-a", "movie:legacy-history", "imported", at);
    await insert("legacy-b", "movie:legacy-history", "imported", at);
    const first = await get("state=history&resourceRef=movie%3Alegacy-history&limit=1");
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ total: 2, downloads: [{ id: "legacy-b", grabbedAt: at }] });
    expect(first.json().nextCursor).toEqual(expect.any(String));
    const position = JSON.parse(Buffer.from(first.json().nextCursor, "base64url").toString("utf8"));
    expect(position.at).toBe(at);
    const second = await get(`state=history&resourceRef=movie%3Alegacy-history&limit=1&cursor=${encodeURIComponent(first.json().nextCursor)}`);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.json()).toMatchObject({ total: 2, downloads: [{ id: "legacy-a", grabbedAt: at }], nextCursor: null });
  });

  it("carries the client's last report and the indexer's seed goal on each row (OP032/OP033/OP037)", async () => {
    const now = "2026-11-05T00:00:00.000Z";
    await db.handle.db.insertInto("indexers").values({ id: "seed-indexer", name: "Seedy", protocol: "torznab", enabled: 1, priority: 0,
      url: "https://fixture.invalid/api", api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null,
      rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null, seed_ratio: 1.5,
      seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null, created_at: now, updated_at: now }).execute();
    await db.handle.db.insertInto("grabs").values({ id: "seen-grab", release_title: "seen-grab", resource_ref: "movie:seen",
      indexer_id: "seed-indexer", download_client_id: null, external_client_job_id: null, status: "downloading",
      grabbed_at: now, completed_at: null, import_plan_id: null, correlation_id: "seen-grab", failure_reason: null }).execute();
    await insert("unseen-grab", "movie:unseen", "sent");
    await db.handle.db.insertInto("download_client_observed_jobs").values({ id: "obs-1", client_id: "c1", external_id: "x1", name: "seen",
      state: "downloading", progress: 0.4, size_bytes: 1000, downloaded_bytes: 400, uploaded_bytes: 0, ratio: 0.2, seeding: 0,
      category: null, tags: null, save_path: null, content_path: null, error_message: null, ownership: "mediarr",
      grab_id: "seen-grab", first_seen_at: now, last_seen_at: now, gone_at: null } as never).execute();
    const seen = await get("state=active&resourceRef=movie%3Aseen");
    expect(seen.statusCode, seen.body).toBe(200);
    expect(seen.json().downloads).toMatchObject([{ id: "seen-grab", seedRatioGoal: 1.5,
      transfer: { state: "downloading", sizeBytes: 1000, downloadedBytes: 400, ratio: 0.2, seeding: false, lastSeenAt: now } }]);
    const unseen = await get("state=active&resourceRef=movie%3Aunseen");
    expect(unseen.json().downloads).toMatchObject([{ id: "unseen-grab", transfer: null, seedRatioGoal: null }]);
  });
  it("says whether a finished download already has an import plan (VI014)", async () => {
    await insert("phase-done", "movie:phases", "imported");
    await db.handle.db.updateTable("grabs").set({ import_plan_id: "plan-1" }).where("id", "=", "phase-done").execute();
    await insert("phase-waiting", "movie:phases", "sent");
    const rows = (await get("state=all&resourceRef=movie%3Aphases")).json().downloads as { id: string; importPlanned: boolean }[];
    expect(Object.fromEntries(rows.map((row) => [row.id, row.importPlanned]))).toEqual({ "phase-done": true, "phase-waiting": false });
  });
  it("names the next automatic search round on active lists only (VI019)", async () => {
    const before = await get("state=active&limit=1");
    expect(before.json().nextSearchAt).toBeNull();
    const now = "2026-11-06T00:00:00.000Z";
    await db.handle.db.insertInto("job_schedules").values({ name: "hunt-tick", job_type: "hunt.tick",
      schedule: JSON.stringify({ kind: "interval", everyMs: 600_000 }), payload: "null", enabled: 1,
      next_run_at: "2026-11-06T22:15:00.000Z", last_enqueued_at: null, created_at: now, updated_at: now }).execute();
    expect((await get("state=active&limit=1")).json().nextSearchAt).toBe("2026-11-06T22:15:00.000Z");
    expect((await get("state=history&limit=1")).json()).not.toHaveProperty("nextSearchAt");
  });
  it("reports queue place, tracker text and where an import landed (OP038 / OP039 / OP063 / OP125)", async () => {
    const now = "2026-11-07T00:00:00.000Z";
    await insert("evidence-queued", "movie:evidence-queue", "sent");
    await insert("evidence-imported", "movie:evidence-import", "imported");
    await db.handle.db.updateTable("grabs").set({ import_plan_id: "evidence-plan" }).where("id", "=", "evidence-imported").execute();
    await db.handle.db.insertInto("import_plans").values({ id: "evidence-plan", status: "completed", correlation_id: "evidence-imported",
      plan: JSON.stringify({ files: [{ targetPath: "/library/Arrival (2016)/Arrival.mkv", sizeBytes: 5000, strategy: "hardlink", role: "media" }] }),
      created_at: now, updated_at: now, completed_at: now, error: null, op_count: 2 }).execute();
    await db.handle.db.insertInto("file_operations").values({ id: "evidence-op", plan_id: "evidence-plan", step_index: 1, kind: "hardlink",
      source_path: "/downloads/Arrival.mkv", target_path: "/library/Arrival (2016)/Arrival.mkv", expected: "{}", state: "done", attempt: 1,
      started_at: now, finished_at: now, error: null }).execute();
    const observed = (id: string, over: Record<string, unknown>) => ({ id, client_id: "evidence-client", external_id: id, name: id, state: "queued",
      progress: 0, size_bytes: 1000, downloaded_bytes: 0, uploaded_bytes: null, ratio: null, seeding: 0, category: null, tags: null,
      save_path: null, content_path: null, error_message: null, ownership: "unknown", grab_id: null, first_seen_at: now, last_seen_at: now,
      gone_at: null, ...over });
    await db.handle.db.insertInto("download_client_observed_jobs").values([
      observed("evidence-dl", { state: "downloading", size_bytes: 3000, downloaded_bytes: 1000, download_speed: 100 }),
      observed("evidence-ahead", { queue_position: 1, size_bytes: 1000 }),
      observed("evidence-self", { queue_position: 2, grab_id: "evidence-queued", tracker_state: "Unregistered torrent" }),
      observed("evidence-seed", { state: "completed", progress: 1, seeding: 1, ratio: 0.5, grab_id: "evidence-imported" }),
    ] as never).execute();
    const active = (await get("state=active&resourceRef=movie%3Aevidence-queue")).json().downloads[0];
    // ahead: 2000 B still downloading + 1000 B queued earlier, at 100 B/s
    expect(active.queue).toEqual({ position: 2, expectedStartSeconds: 30 });
    expect(active.transfer).toMatchObject({ trackerState: "Unregistered torrent", errorMessage: null });
    expect(active.importOutcome).toBeNull();
    const imported = (await get("state=history&resourceRef=movie%3Aevidence-import")).json().downloads[0];
    expect(imported.importOutcome).toEqual({ planStatus: "completed", totalFiles: 1,
      files: [{ path: "/library/Arrival (2016)/Arrival.mkv", sizeBytes: 5000, mode: "hardlink", placed: true }] });
    expect(imported.queue).toBeNull();
    expect(imported.transfer).toMatchObject({ seeding: true });
  });
});

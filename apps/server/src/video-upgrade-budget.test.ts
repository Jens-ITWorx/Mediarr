import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository, FileAssetRepository } from "@mediarr/domain";
import { upgradeBudgetWeek } from "@mediarr/acquisition";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./services/runtime.js";
import { buildApp } from "./app.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { listWanted } from "./services/wanted.js";

const ctx = await createSqliteTestDb(), db = ctx.handle.db, dir = mkdtempSync(path.join(tmpdir(), "mediarr-week-budget-"));
const runtime = createRuntime(db, { dataDir: dir });
const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
afterAll(async () => { await app.close(); await runtime.stop(); await ctx.cleanup(); rmSync(dir, { recursive: true, force: true }); });

it("FS073 uses admin-only current-authority/CAS settings and gives Wanted a held reason without exposing household usage", async () => {
  const url = "/api/v1/video-upgrade-budget";
  expect((await app.inject({ url })).statusCode).toBe(401);
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "budget-admin", password: "correct-horse-battery" } });
  const headers = { cookie: `mediarr_session=${setup.cookies.find(value => value.name === "mediarr_session")!.value}` };
  // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
  await runtime.mode.setObserve(true);
  const initial = await app.inject({ url, headers }); expect(initial.statusCode, initial.body).toBe(200);
  expect(initial.json()).toMatchObject({ enabled: false, weeklyLimitBytes: null, timeZone: "UTC", accounting: "payload-byte-admission", coverage: "admissions-since-enabled" });
  const payload = { weeklyLimitBytes: 70, expectedRevision: initial.json().revision };
  expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(503);
  await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value: "0" })).execute();
  const saved = await app.inject({ method: "PUT", url, headers, payload }); expect(saved.statusCode, saved.body).toBe(200);
  expect((await app.inject({ method: "PUT", url, headers, payload })).statusCode).toBe(409);
  expect((await app.inject({ method: "PUT", url, headers, payload: { ...payload, weeklyLimitBytes: 0 } })).statusCode).toBe(400);
  const enabled = (await app.inject({ url, headers })).json(); expect(enabled.accountingStartedAt).toMatch(/^\d{4}-/);
  await ensureDefaultPolicies(db);
  const repo = new MovieRepository(db), movie = await repo.create({ title: "Budget held", status: "released" }), edition = (await repo.get(movie))!.editions[0]!.id;
  const asset = await new FileAssetRepository(db).upsertByPath({ path: "/disposable/budget.mkv", sizeBytes: 10, importQuality: "HDTV-720p" });
  await repo.attachFile(edition, asset.id);
  const id = randomUUID(), at = nowIso(), week = upgradeBudgetWeek();
  await db.insertInto("grabs").values({ id, resource_ref: `movie:${movie}`, release_title: "Fixture", indexer_id: null, download_client_id: null, external_client_job_id: null,
    status: "downloading", grabbed_at: at, completed_at: null, import_plan_id: null, correlation_id: randomUUID(), stall_strikes: null, last_progress: null,
    last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null, representation_slot_id: null, representation_slot_key: null, idempotency_key: randomUUID() }).execute();
  await db.insertInto("video_upgrade_budget_reservations").values({ grab_id: id, resource_ref: `movie:${movie}`, representation_slot_id: null, representation_slot_key: null,
    week_start: week.weekStart, reserved_bytes: 70, observed_bytes: null, observation_at: null, observation_binding: null, state: "attempt_intent", witness: "{}",
    reserved_at: at, attempted_at: at, released_at: null, updated_at: at }).execute();
  const item = (await listWanted(db, { state: "cutoff", domain: "movie" })).items.find(item => item.id === movie);
  expect(item?.upgradeBudgetHold).toEqual({ reason: "weekly-limit", resetsAt: week.resetsAt }); expect(item).not.toHaveProperty("chargedBytes");
  expect((await app.inject({ url, headers })).json()).toMatchObject({ chargedBytes: 70, recordedDownloadedBytes: 0, remainingBytes: 0, exhausted: true });
  await db.updateTable("users").set({ role: "user" }).where("username", "=", "budget-admin").execute();
  expect((await app.inject({ url, headers })).statusCode).toBe(403);
});

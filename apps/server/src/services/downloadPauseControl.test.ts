import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { capabilityTable, type ClientJob, type DownloadClientAdapter } from "@mediarr/download-clients";
import { assertCapability } from "@mediarr/effects";
import { buildApp } from "../app.js";
import { createRuntime } from "./runtime.js";
import * as adultScope from "./adultScope.js";

describe.each(await testDialects())("download pause/resume HTTP [$name]", ({ create }) => {
  let ctx: TestDbContext, app: Awaited<ReturnType<typeof buildApp>>, runtime: ReturnType<typeof createRuntime>, dir: string;
  let cookie: string, grabId: string, clientId: string, resourceRef: string, job: ClientJob;
  let calls: string[], listError: boolean, uncertain: boolean, supported: boolean;
  beforeEach(async () => {
    dir = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-pause-fixture-")); ctx = await create();
    runtime = createRuntime(ctx.handle.db, { dataDir: dir });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "fixture-download-pause-strong" } });
    expect(setup.statusCode, setup.body).toBe(200); cookie = `mediarr_session=${setup.cookies.find(row => row.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(false);
    grabId = randomUUID(); clientId = randomUUID(); resourceRef = `movie:${randomUUID()}`; calls = []; listError = false; uncertain = false; supported = true;
    const now = nowIso();
    await ctx.handle.db.insertInto("download_clients").values({ id: clientId, name: "Fixture client", kind: "pause-fixture", enabled: 1, priority: 0,
      host: "fixture.invalid", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: now, updated_at: now }).execute();
    await ctx.handle.db.insertInto("grabs").values({ id: grabId, release_title: "Fixture release", resource_ref: resourceRef, indexer_id: null, download_client_id: clientId,
      external_client_job_id: "a".repeat(40), status: "downloading", grabbed_at: now, completed_at: null, import_plan_id: null, correlation_id: randomUUID(),
      stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null,
      representation_slot_id: null, representation_slot_key: null, idempotency_key: null }).execute();
    job = { externalId: "a".repeat(40), name: "Fixture payload", state: "downloading", progress: 0.2, sizeBytes: 100, uploadedBytes: 0,
      ratio: 0, seedingTimeSeconds: 0, etaSeconds: 10, category: null, tags: [grabId], savePath: "/synthetic", contentPath: "/synthetic/payload", seeding: false, errorMessage: null };
    const adapter: DownloadClientAdapter = {
      kind: "pause-fixture", capabilities: capabilityTable("torrent", { supportsPause: true }),
      testConnection: async () => ({ ok: true }), add: async () => { throw new Error("No add permitted"); },
      getJobs: async () => { if (listError) throw new Error("private-fixture-client-secret"); return [structuredClone(job)]; },
      pause: async (cap, config, id) => { assertCapability(cap, "EXTERNAL_MUTATION", "download.pause"); expect(config.id).toBe(clientId); expect(id).toBe(job.externalId); calls.push("pause"); job.state = "paused"; if (uncertain) throw new Error("private-lost-ack"); },
      resume: async (cap, config, id) => { assertCapability(cap, "EXTERNAL_MUTATION", "download.resume"); expect(config.id).toBe(clientId); expect(id).toBe(job.externalId); calls.push("resume"); job.state = "downloading"; },
    };
    Object.defineProperty(adapter.capabilities, "supportsPause", { get: () => supported });
    runtime.clientRegistry.register(adapter);
  });
  afterEach(async () => {
    vi.restoreAllMocks(); await app?.close(); await runtime?.stop(); await ctx?.cleanup();
    if (dir && path.dirname(realpathSync(dir)) === realpathSync(tmpdir()) && path.basename(dir).startsWith("mediarr-pause-fixture-")) rmSync(dir, { recursive: true, force: true });
  });
  const read = () => app.inject({ url: `/api/v1/downloads/${grabId}/pause-control`, headers: { cookie } });
  const write = (review: { snapshot: string; reviewedAt: string }, action = "pause") => app.inject({ method: "POST", url: `/api/v1/downloads/${grabId}/pause-control`, headers: { cookie }, payload: { snapshot: review.snapshot, reviewedAt: review.reviewedAt, action } });

  it("reviews in Observe without side effects and pauses/resumes the exact client job through adapter capabilities", async () => {
    await runtime.mode.setObserve(true); const observed = await read(); expect(observed.statusCode, observed.body).toBe(200); expect(calls).toEqual([]);
    expect((await write(observed.json())).statusCode).toBe(503); expect(calls).toEqual([]);
    await runtime.mode.setObserve(false); const review = await read();
    expect(review.body).not.toMatch(/synthetic|aaaaaaa|fixture.invalid/);
    const paused = await write(review.json()); expect(paused.statusCode, paused.body).toBe(200); expect(paused.json()).toMatchObject({ grabId, action: "pause", outcome: "confirmed", state: "paused" });
    expect((await write((await read()).json(), "resume")).json()).toMatchObject({ action: "resume", outcome: "confirmed", state: "downloading" });
    expect(calls).toEqual(["pause", "resume"]);
  });
  it.each(["config", "client-disabled", "grab-binding", "job-reused", "state"])("refuses a changed %s snapshot before any mutation", async change => {
    const review = (await read()).json();
    if (change === "config") await ctx.handle.db.updateTable("download_clients").set({ host: "replacement.invalid" }).where("id", "=", clientId).execute();
    if (change === "client-disabled") await ctx.handle.db.updateTable("download_clients").set({ enabled: 0 }).where("id", "=", clientId).execute();
    if (change === "grab-binding") await ctx.handle.db.updateTable("grabs").set({ external_client_job_id: "b".repeat(40) }).where("id", "=", grabId).execute();
    if (change === "job-reused") job.name = "Different payload reusing the job ID";
    if (change === "state") job.state = "completed";
    expect((await write(review)).statusCode).toBe(409); expect(calls).toEqual([]);
  });
  it.each(["role", "session", "private", "observe"])("rechecks %s after the broker yields", async change => {
    const review = (await read()).json(), original = runtime.effectBroker.authorize.bind(runtime.effectBroker);
    vi.spyOn(runtime.effectBroker, "authorize").mockImplementationOnce(async (...args) => {
      const grant = await original(...args);
      if (change === "role") await ctx.handle.db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
      if (change === "session") await ctx.handle.db.deleteFrom("sessions").execute();
      if (change === "private") await ctx.handle.db.updateTable("grabs").set({ resource_ref: `adult-scene:${randomUUID()}` }).where("id", "=", grabId).execute();
      if (change === "observe") await runtime.mode.setObserve(true);
      return grant;
    });
    expect([403, 404, 503]).toContain((await write(review)).statusCode); expect(calls).toEqual([]);
  });
  it("hides private refs and client categories before returning review evidence", async () => {
    await ctx.handle.db.updateTable("grabs").set({ resource_ref: `adult-scene:${randomUUID()}` }).where("id", "=", grabId).execute();
    expect((await read()).statusCode).toBe(404);
    await ctx.handle.db.updateTable("grabs").set({ resource_ref: resourceRef }).where("id", "=", grabId).execute(); job.category = "mediarr-adult-private";
    expect((await read()).statusCode).toBe(404); expect(calls).toEqual([]);
  });
  it("reports unsupported, terminal and opaque reused identities without inventing actionable controls", async () => {
    supported = false; expect((await read()).json()).toMatchObject({ action: null, snapshot: null, blockedReason: "unsupported" });
    supported = true; job.state = "completed"; expect((await read()).json().blockedReason).toBe("terminal");
    job.state = "downloading"; job.tags = []; job.externalId = "opaque-reused-id"; await ctx.handle.db.updateTable("grabs").set({ external_client_job_id: job.externalId }).where("id", "=", grabId).execute();
    expect((await read()).json().blockedReason).toBe("identity_unproven"); expect(calls).toEqual([]);
  });
  it.each(["opaque-reused-id", "a".repeat(40)])("refuses a same-title replacement with reusable external ID %s and no correlation proof", async externalId => {
    job.externalId = externalId; job.name = "Fixture release"; job.tags = [];
    await ctx.handle.db.updateTable("grabs").set({ external_client_job_id: externalId }).where("id", "=", grabId).execute();
    expect((await read()).json()).toMatchObject({ action: null, blockedReason: "identity_unproven" }); expect(calls).toEqual([]);
  });
  it.each(["read-permission", "read-setting", "write-permission", "write-setting"])("retains the live Adult-category privacy witness across a %s revocation race", async race => {
    const actor = await ctx.handle.db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow();
    await ctx.handle.db.insertInto("user_permissions").values({ user_id: actor.id, permission: "adult", granted_by: null, granted_at: nowIso() }).execute();
    await ctx.handle.db.insertInto("app_settings").values({ key: "adult.enabled", value: "1", updated_at: nowIso() })
      .onConflict(conflict => conflict.column("key").doUpdateSet({ value: "1" })).execute();
    job.category = "mediarr-adult-private";
    const review = (await read()).json();
    const original = adultScope.freshPrivacyScope; let checks = 0;
    vi.spyOn(adultScope, "freshPrivacyScope").mockImplementation(async (...args) => {
      const scope = await original(...args); checks++;
      if (checks === (race.startsWith("read") ? 2 : 4)) {
        if (race.endsWith("permission")) await ctx.handle.db.deleteFrom("user_permissions").where("user_id", "=", actor.id).where("permission", "=", "adult").execute();
        else await ctx.handle.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "adult.enabled").execute();
      }
      return scope;
    });
    const result = race.startsWith("read") ? await read() : await write(review);
    expect(result.statusCode, result.body).toBe(404); expect(calls).toEqual([]);
  });
  it("does not leak client errors and returns an uncertain acknowledgement after a possible side effect", async () => {
    listError = true; const failed = await read(); expect(failed.statusCode).toBe(503); expect(failed.body).not.toContain("private-fixture-client-secret");
    listError = false; const review = (await read()).json(); uncertain = true;
    const result = await write(review); expect(result.statusCode, result.body).toBe(200); expect(result.json()).toMatchObject({ outcome: "unconfirmed", state: "unknown" });
    expect(result.body).not.toContain("private-lost-ack"); expect(calls).toEqual(["pause"]);
    expect((await write(review)).statusCode).toBe(409); expect(calls).toHaveLength(1);
  });
});

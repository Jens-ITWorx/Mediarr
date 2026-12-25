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

describe.each(await testDialects())("remove a download from its client [$name]", ({ create }) => {
  let ctx: TestDbContext, app: Awaited<ReturnType<typeof buildApp>>, runtime: ReturnType<typeof createRuntime>, dir: string;
  let cookie: string, grabId: string, clientId: string, resourceRef: string, jobs: ClientJob[];
  let calls: { id: string; deleteData: boolean }[], lostAck: boolean, adapter: DownloadClientAdapter;
  beforeEach(async () => {
    dir = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-remove-fixture-"));
    ctx = await create();
    runtime = createRuntime(ctx.handle.db, { dataDir: dir });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "fixture-download-remove-strong" } });
    expect(setup.statusCode, setup.body).toBe(200);
    cookie = `mediarr_session=${setup.cookies.find((row) => row.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(false);
    grabId = randomUUID(); clientId = randomUUID(); resourceRef = `movie:${randomUUID()}`; calls = []; lostAck = false;
    const now = nowIso();
    await ctx.handle.db.insertInto("download_clients").values({ id: clientId, name: "Fixture client", kind: "remove-fixture", enabled: 1, priority: 0,
      host: "fixture.invalid", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: now, updated_at: now }).execute();
    await ctx.handle.db.insertInto("grabs").values({ id: grabId, release_title: "Fixture.Release.1080p", resource_ref: resourceRef, indexer_id: null, download_client_id: clientId,
      external_client_job_id: "a".repeat(40), status: "downloading", grabbed_at: now, completed_at: null, import_plan_id: null, correlation_id: randomUUID(),
      stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null,
      representation_slot_id: null, representation_slot_key: null, idempotency_key: null }).execute();
    jobs = [{ externalId: "a".repeat(40), name: "Fixture payload", state: "downloading", progress: 0.2, sizeBytes: 100, uploadedBytes: 0,
      ratio: 0, seedingTimeSeconds: 0, etaSeconds: 10, category: null, tags: [], savePath: "/synthetic", contentPath: "/synthetic/payload", seeding: false, errorMessage: null }];
    adapter = {
      kind: "remove-fixture", capabilities: capabilityTable("torrent", { supportsRemove: true, supportsRemoveWithData: true }),
      testConnection: async () => ({ ok: true }), add: async () => { throw new Error("No add permitted"); },
      getJobs: async () => structuredClone(jobs),
      remove: async (cap, config, id, options) => {
        assertCapability(cap, "EXTERNAL_MUTATION", "download.remove");
        expect(config.id).toBe(clientId);
        calls.push({ id, deleteData: options.deleteData });
        if (lostAck) throw new Error("private-lost-ack");
        jobs = jobs.filter((job) => job.externalId !== id);
      },
    };
    runtime.clientRegistry.register(adapter);
  });
  afterEach(async () => {
    vi.restoreAllMocks(); await app?.close(); await runtime?.stop(); await ctx?.cleanup();
    if (dir && path.dirname(realpathSync(dir)) === realpathSync(tmpdir()) && path.basename(dir).startsWith("mediarr-remove-fixture-")) rmSync(dir, { recursive: true, force: true });
  });
  const remove = (payload: Record<string, boolean> = {}, headers: Record<string, string> = { cookie }) =>
    app.inject({ method: "POST", url: `/api/v1/downloads/${grabId}/remove`, headers, payload: { deleteData: false, blocklist: false, searchAgain: false, ...payload } });
  const grab = () => ctx.handle.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();

  it("is refused in Observe and without a session, before any client call", async () => {
    expect([401, 403]).toContain((await remove({}, {})).statusCode);
    await runtime.mode.setObserve(true);
    expect((await remove()).statusCode).toBe(503);
    expect(calls).toEqual([]);
    expect((await grab()).status).toBe("downloading");
  });

  it("removes a tagged job with its data, stops the grab, blocks the release and searches again", async () => {
    jobs[0]!.externalId = "opaque-1"; jobs[0]!.tags = [grabId];
    await ctx.handle.db.updateTable("grabs").set({ external_client_job_id: "opaque-1" }).where("id", "=", grabId).execute();
    const result = await remove({ deleteData: true, blocklist: true, searchAgain: true });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ grabId, outcome: "removed", blocklisted: true });
    expect(["queued", "suppressed"]).toContain(result.json().search);
    expect(calls).toEqual([{ id: "opaque-1", deleteData: true }]);
    expect(await grab()).toMatchObject({ status: "abandoned", failure_reason: "removed_by_operator" });
    const block = await ctx.handle.db.selectFrom("release_blocklist").selectAll().where("resource_ref", "=", resourceRef).execute();
    expect(block).toHaveLength(1);
    expect(block[0]).toMatchObject({ source: "manual", release_title: "Fixture.Release.1080p", removed_at: null });
    expect(result.body).not.toMatch(/synthetic|fixture.invalid|private-lost-ack/);
  });

  it("removes a content-hash job without its data and does not block or search unless asked", async () => {
    // Only a content-hash client turns a 40-hex external id into ownership evidence.
    vi.spyOn(runtime.clientRegistry, "get").mockReturnValue({ ...adapter, kind: "qbittorrent" });
    const result = await remove();
    expect(result.json()).toEqual({ grabId, outcome: "removed", blocklisted: false, search: "not_requested" });
    expect(calls).toEqual([{ id: "a".repeat(40), deleteData: false }]);
    expect(await ctx.handle.db.selectFrom("release_blocklist").selectAll().execute()).toEqual([]);
  });

  it("refuses a job whose ownership cannot be proven", async () => {
    expect((await remove()).statusCode).toBe(409);
    jobs[0]!.externalId = "opaque-reused-id"; jobs[0]!.name = "Fixture.Release.1080p";
    await ctx.handle.db.updateTable("grabs").set({ external_client_job_id: "opaque-reused-id" }).where("id", "=", grabId).execute();
    expect((await remove()).statusCode).toBe(409);
    expect(calls).toEqual([]);
    expect((await grab()).status).toBe("downloading");
  });

  it("stops a grab whose job is already gone from the client without calling remove", async () => {
    jobs = [];
    const result = await remove();
    expect(result.json()).toMatchObject({ outcome: "not_in_client" });
    expect(calls).toEqual([]);
    expect((await grab()).status).toBe("abandoned");
  });

  it("keeps the grab when the client does not confirm the removal", async () => {
    lostAck = true; jobs[0]!.tags = [grabId];
    const result = await remove();
    expect(result.statusCode).toBe(503);
    expect(result.body).not.toContain("private-lost-ack");
    expect((await grab()).status).toBe("downloading");
  });

  it("refuses finished grabs and hides private ones", async () => {
    await ctx.handle.db.updateTable("grabs").set({ status: "imported" }).where("id", "=", grabId).execute();
    expect((await remove()).statusCode).toBe(409);
    await ctx.handle.db.updateTable("grabs").set({ status: "downloading", resource_ref: `adult-scene:${randomUUID()}` }).where("id", "=", grabId).execute();
    expect((await remove()).statusCode).toBe(404);
    expect(calls).toEqual([]);
  });
});

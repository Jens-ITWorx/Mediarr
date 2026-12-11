import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { capabilityTable, type ClientJob, type DownloadClientAdapter } from "@mediarr/download-clients";
import { assertCapability } from "@mediarr/effects";
import { buildApp } from "../app.js";
import { createRuntime } from "./runtime.js";

describe.each(await testDialects())("FE101 global download pause/resume [$name]", ({ create }) => {
  let ctx: TestDbContext, app: Awaited<ReturnType<typeof buildApp>>, runtime: ReturnType<typeof createRuntime>, dir: string;
  let cookie: string, clientId: string, jobs: ClientJob[], grabIds: string[], calls: string[];
  beforeEach(async () => {
    dir = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-global-pause-")); ctx = await create();
    runtime = createRuntime(ctx.handle.db, { dataDir: dir });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "fixture-global-pause-strong" } });
    expect(setup.statusCode, setup.body).toBe(200); cookie = `mediarr_session=${setup.cookies.find(row => row.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(false);
    clientId = randomUUID(); calls = []; jobs = []; grabIds = [];
    const now = nowIso();
    await ctx.handle.db.insertInto("download_clients").values({ id: clientId, name: "Fixture client", kind: "global-pause-fixture", enabled: 1, priority: 0,
      host: "fixture.invalid", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: now, updated_at: now }).execute();
    for (const [index, ref] of [`movie:${randomUUID()}`, `movie:${randomUUID()}`, `adult-scene:${randomUUID()}`].entries()) {
      const grabId = randomUUID(), externalId = String(index + 1).repeat(40);
      grabIds.push(grabId);
      await ctx.handle.db.insertInto("grabs").values({ id: grabId, release_title: `Fixture release ${index}`, resource_ref: ref, indexer_id: null, download_client_id: clientId,
        external_client_job_id: externalId, status: "downloading", grabbed_at: now, completed_at: null, import_plan_id: null, correlation_id: randomUUID(),
        stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null,
        representation_slot_id: null, representation_slot_key: null, idempotency_key: null }).execute();
      jobs.push({ externalId, name: `Payload ${index}`, state: "downloading", progress: 0.2, sizeBytes: 100, uploadedBytes: 0,
        ratio: 0, seedingTimeSeconds: 0, etaSeconds: 10, category: null, tags: [grabId], savePath: "/synthetic", contentPath: `/synthetic/${index}`, seeding: false, errorMessage: null });
    }
    const find = (id: string) => jobs.find(job => job.externalId === id)!;
    const adapter: DownloadClientAdapter = {
      kind: "global-pause-fixture", capabilities: capabilityTable("torrent", { supportsPause: true }),
      testConnection: async () => ({ ok: true }), add: async () => { throw new Error("No add permitted"); },
      getJobs: async () => structuredClone(jobs),
      pause: async (cap, _config, id) => { assertCapability(cap, "EXTERNAL_MUTATION", "download.pause"); calls.push(`pause:${id}`); find(id).state = "paused"; },
      resume: async (cap, _config, id) => { assertCapability(cap, "EXTERNAL_MUTATION", "download.resume"); calls.push(`resume:${id}`); find(id).state = "downloading"; },
      remove: async () => { calls.push("remove"); },
    };
    runtime.clientRegistry.register(adapter);
  });
  afterEach(async () => {
    await app?.close(); await runtime?.stop(); await ctx?.cleanup();
    if (dir && path.basename(dir).startsWith("mediarr-global-pause-")) rmSync(dir, { recursive: true, force: true });
  });
  const review = (action: string) => app.inject({ url: `/api/v1/downloads/pause-all?action=${action}`, headers: { cookie } });
  const apply = (payload: Record<string, unknown>) => app.inject({ method: "POST", url: "/api/v1/downloads/pause-all", headers: { cookie }, payload });

  it("reviews only visible downloads, refuses under Observe and pauses then resumes through the per-download path", async () => {
    const first = await review("pause");
    expect(first.statusCode, first.body).toBe(200);
    const body = first.json() as { items: { grabId: string; snapshot: string; reviewedAt: string }[]; notApplicable: number; truncated: boolean };
    // the private download is neither listed nor counted
    expect(body.items.map(item => item.grabId).sort()).toEqual(grabIds.slice(0, 2).sort());
    expect(body.notApplicable).toBe(0);
    expect(first.body).not.toMatch(/adult|synthetic|fixture\.invalid/);
    const items = body.items.map(({ grabId, snapshot, reviewedAt }) => ({ grabId, snapshot, reviewedAt }));

    await runtime.mode.setObserve(true);
    expect((await apply({ action: "pause", items })).statusCode).toBe(503);
    expect(calls).toEqual([]);
    await runtime.mode.setObserve(false);

    const fresh = (await review("pause")).json() as typeof body;
    const paused = await apply({ action: "pause", items: fresh.items.map(({ grabId, snapshot, reviewedAt }) => ({ grabId, snapshot, reviewedAt })) });
    expect(paused.statusCode, paused.body).toBe(200);
    expect(paused.json().results.map((r: { outcome: string }) => r.outcome)).toEqual(["confirmed", "confirmed"]);
    expect(calls.filter(call => call.startsWith("pause")).length).toBe(2);

    // nothing left to pause; both now resumable
    expect((await review("pause")).json()).toMatchObject({ items: [], notApplicable: 2 });
    const resumable = (await review("resume")).json() as typeof body;
    expect(resumable.items).toHaveLength(2);
    const resumed = await apply({ action: "resume", items: resumable.items.map(({ grabId, snapshot, reviewedAt }) => ({ grabId, snapshot, reviewedAt })) });
    expect(resumed.json().results.every((r: { outcome: string }) => r.outcome === "confirmed")).toBe(true);
    expect(calls).not.toContain("remove");
  });

  it("reports a download that changed after review as changed, without touching it", async () => {
    const body = (await review("pause")).json() as { items: { grabId: string; snapshot: string; reviewedAt: string }[] };
    jobs[0]!.state = "paused"; // changed at the client meanwhile
    const result = await apply({ action: "pause", items: body.items.map(({ grabId, snapshot, reviewedAt }) => ({ grabId, snapshot, reviewedAt })) });
    expect(result.statusCode, result.body).toBe(200);
    const outcomes = Object.fromEntries(result.json().results.map((r: { grabId: string; outcome: string }) => [r.grabId, r.outcome]));
    expect(outcomes[grabIds[0]!]).toBe("changed");
    expect(outcomes[grabIds[1]!]).toBe("confirmed");
    expect(calls).toEqual([`pause:${"2".repeat(40)}`]);
  });

  it("FE012: suggests nothing for movie downloads or without play evidence", async () => {
    const now = nowIso();
    await ctx.handle.db.insertInto("grabs").values({ id: randomUUID(), release_title: "Episode release", resource_ref: `episode:${randomUUID()}`, indexer_id: null, download_client_id: clientId,
      external_client_job_id: "e".repeat(40), status: "downloading", grabbed_at: now, completed_at: null, import_plan_id: null, correlation_id: randomUUID(),
      stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null,
      representation_slot_id: null, representation_slot_key: null, idempotency_key: null }).execute();
    const result = await app.inject({ url: "/api/v1/downloads/followed-priority", headers: { cookie } });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ suggestions: [], backfill: 0 });
  });

  it("rejects duplicate entries", async () => {
    const body = (await review("pause")).json() as { items: { grabId: string; snapshot: string; reviewedAt: string }[] };
    const one = body.items[0]!;
    expect((await apply({ action: "pause", items: [one, one].map(({ grabId, snapshot, reviewedAt }) => ({ grabId, snapshot, reviewedAt })) })).statusCode).toBe(400);
    expect(calls).toEqual([]);
  });
});

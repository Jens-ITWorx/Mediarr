import { readFile, writeFile, access } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { DeletionExecutor } from "@mediarr/storage";
import type { JobContext } from "@mediarr/jobs";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createWatchedDownsizeFixture } from "./services/watched-downsize/testing.js";
import type { RepresentationRetentionJobInput } from "./services/commands.js";

afterEach(() => vi.restoreAllMocks());
async function setup() {
  const fixture = await createWatchedDownsizeFixture(); await fixture.enable(); await fixture.importTarget();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: fixture.dir });
  const runtime = createRuntime(fixture.db, { dataDir: fixture.dir, appConfig: config, pollMs: 10, libraryRoots: { movie: path.dirname(fixture.sourcePath), series: path.join(fixture.dir, "series") } });
  runtime.governor.setExternalPressure(null);
  const app = await buildApp({ config, dbHandle: fixture.dbHandle, runtime });
  await app.ready(); const response = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-downsize-password" } });
  const headers = { cookie: `mediarr_session=${response.cookies.find(x => x.name === "mediarr_session")!.value}` }, actorId = response.json().user.id as string;
  await runtime.mode.setObserve(false);
  const base = `/api/v1/video/watched-downsize/${fixture.profileId}/${fixture.sourceRepresentationId}`;
  const preview = await app.inject({ method: "POST", url: `${base}/preview`, headers, payload: {} }); expect(preview.statusCode, preview.body).toBe(200);
  const request = await app.inject({ method: "POST", url: `${base}/retire`, headers, payload: { expectedRevision: preview.json().revision } }); expect(request.statusCode, request.body).toBe(202);
  const jobId = request.json().jobId as string;
  const run = async () => { await runtime.engine.start(); await vi.waitFor(async () => { const row = await runtime.engine.get(jobId); expect(["succeeded", "failed"]).toContain(row?.status); }, { timeout: 8000 }); await runtime.engine.stop(); return fixture.db.selectFrom("jobs").selectAll().where("id", "=", jobId).executeTakeFirstOrThrow(); };
  return { ...fixture, runtime, app, actorId, jobId, run, close: async () => { await app.close(); await fixture.cleanup(); } };
}
for (const change of ["target", "actor"] as const) it(`rechecks ${change} after outer review and before the actual source recycle`, async () => {
  const fixture = await setup();
  try {
    const original = await readFile(fixture.sourcePath), execute = DeletionExecutor.prototype.execute;
    let boundaryReached = false;
    vi.spyOn(DeletionExecutor.prototype, "execute").mockImplementation(async function (this: DeletionExecutor, ...args) {
      boundaryReached = true;
      if (change === "target") await writeFile(fixture.targetPath, "changed replacement after outer proof");
      else await fixture.db.updateTable("users").set({ role: "user" }).where("id", "=", fixture.actorId).execute();
      return execute.apply(this, args);
    });
    const job = await fixture.run(); expect(boundaryReached).toBe(true); expect(job.status, job.error ?? "").toBe("succeeded");
    expect(JSON.parse(job.result!).status).toBe("review_required"); expect(await readFile(fixture.sourcePath)).toEqual(original);
    expect(await fixture.db.selectFrom("movie_representation_files").select("file_asset_id").where("representation_id", "=", fixture.sourceRepresentationId).execute()).toHaveLength(1);
  } finally { await fixture.close(); }
}, 60_000);
it("retires only after the exact replacement import and replays completed truth despite a later revoked actor", async () => {
  const fixture = await setup();
  try {
    const replacement = await readFile(fixture.targetPath), job = await fixture.run(); expect(job.status, job.error ?? "").toBe("succeeded");
    expect(JSON.parse(job.result!).status).toBe("retired"); await expect(access(fixture.sourcePath)).rejects.toThrow(); expect(await readFile(fixture.targetPath)).toEqual(replacement);
    await fixture.db.updateTable("users").set({ role: "user" }).where("id", "=", fixture.actorId).execute();
    const context = { jobId: job.id, correlationId: "completed-downsize-replay", signal: new AbortController().signal, setPhase: async () => {}, assertActive: async () => { throw new Error("Completed journal must not repeat an effect"); } } as unknown as JobContext;
    const replayed = await fixture.runtime.commands.executeRepresentationRetention(JSON.parse(job.payload) as RepresentationRetentionJobInput, context);
    expect(replayed).toMatchObject({ status: "retired", replayed: true }); expect(await readFile(fixture.targetPath)).toEqual(replacement);
  } finally { await fixture.close(); }
}, 60_000);

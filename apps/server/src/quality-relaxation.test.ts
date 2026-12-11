import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { admitRelaxedSearch, finishRelaxedSearch } from "./services/qualityRelaxation.js";
import { ensureDefaultPolicies } from "./services/policy.js";

describe.each(await testDialects())("OP082 one-search lower-quality exception [$name]", ({ create }) => {
  let context: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let directory: string;
  let cookie: string;
  let movieRef: string;
  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "mediarr-quality-relax-"));
    context = await create();
    runtime = createRuntime(context.handle.db, { pollMs: 10_000, dataDir: directory });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }),
      dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-dist") });
    const response = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    expect(response.statusCode, response.body).toBe(200);
    cookie = `mediarr_session=${response.cookies.find(entry => entry.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(false);
    const added = await app.inject({ method: "POST", url: "/api/v1/movies", headers: { cookie }, payload: { title: "Relaxed Movie", year: 2020, monitored: true } });
    expect(added.statusCode, added.body).toBe(201);
    movieRef = added.json().resourceRef;
    // a 1080p-only profile: 720p is a lower, not-yet-allowed quality
    await ensureDefaultPolicies(context.handle.db);
    await context.handle.db.updateTable("quality_profiles")
      .set({ items: JSON.stringify(["WEBDL-1080p", "Bluray-1080p"]), cutoff: "Bluray-1080p" }).execute();
  });
  afterEach(async () => {
    await app?.close(); await runtime?.stop(); await context?.cleanup();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const read = () => app.inject({ method: "GET", url: `/api/v1/recovery/quality-relaxation?resourceRef=${encodeURIComponent(movieRef)}`, headers: { cookie } });
  const create_ = (quality: string, hours = 24) => app.inject({ method: "POST", url: "/api/v1/recovery/quality-relaxation", headers: { cookie }, payload: { resourceRef: movieRef, quality, hours } });

  it("explains the profile and offers only lower, not-yet-allowed qualities", async () => {
    const response = await read();
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body.eligible).toBe(true);
    expect(body.profile).toMatchObject({ cutoff: "Bluray-1080p", allowed: ["WEBDL-1080p", "Bluray-1080p"] });
    expect(body.choices).toContain("WEBDL-720p");
    expect(body.choices).not.toContain("CAM");
    expect(body.choices).not.toContain("Remux-2160p");
  });

  it("is refused under Observe and writes nothing", async () => {
    await runtime.mode.setObserve(true);
    expect((await create_("WEBDL-720p")).statusCode).toBe(503);
    expect(await context.handle.db.selectFrom("quality_relaxations").selectAll().execute()).toHaveLength(0);
  });

  it("records one exception, queues one guarded search and never edits the profile", async () => {
    const before = await context.handle.db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    expect((await create_("Remux-2160p")).statusCode).toBe(409);
    expect((await create_("WEBDL-720p", 0)).statusCode).toBe(400);
    const response = await create_("WEBDL-720p");
    expect(response.statusCode, response.body).toBe(202);
    const row = await context.handle.db.selectFrom("quality_relaxations").selectAll().executeTakeFirstOrThrow();
    expect(row).toMatchObject({ resource_ref: movieRef, extra_quality: "WEBDL-720p", status: "pending", cutoff: "Bluray-1080p" });
    const job = await context.handle.db.selectFrom("jobs").selectAll().where("id", "=", row.job_id!).executeTakeFirstOrThrow();
    expect(job.type).toBe("acquire.search");
    expect(JSON.parse(job.payload)).toMatchObject({ resourceRef: movieRef, qualityRelaxationId: row.id });
    // one waiting exception per item
    expect((await create_("WEBDL-720p")).statusCode).toBe(409);
    expect((await read()).json()).toMatchObject({ eligible: false, reason: "pending" });
    const after = await context.handle.db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    expect(after.items).toBe(before.items);
    expect(after.cutoff).toBe(before.cutoff);
  });

  it("applies only while pending, unexpired and bound to the exact search; then ends", async () => {
    expect((await create_("WEBDL-720p")).statusCode).toBe(202);
    const db = context.handle.db;
    const row = await db.selectFrom("quality_relaxations").selectAll().executeTakeFirstOrThrow();
    expect(await admitRelaxedSearch(db, row.id, "movie:other", null)).toEqual({ refused: "relaxation does not belong to this search" });
    expect((await db.selectFrom("quality_relaxations").select("status").executeTakeFirstOrThrow()).status).toBe("refused");

    await db.updateTable("quality_relaxations").set({ status: "pending", expires_at: "2000-01-01T00:00:00.000Z" }).execute();
    expect(await admitRelaxedSearch(db, row.id, movieRef, null)).toMatchObject({ refused: expect.any(String) });
    expect((await db.selectFrom("quality_relaxations").select("status").executeTakeFirstOrThrow()).status).toBe("expired");

    await db.updateTable("quality_relaxations").set({ status: "pending", expires_at: "2999-01-01T00:00:00.000Z" }).execute();
    expect(await admitRelaxedSearch(db, row.id, movieRef, null)).toEqual({ id: row.id, extraQuality: "WEBDL-720p" });
    await finishRelaxedSearch(db, row.id, { grabbed: false, grabId: null, reason: "no acceptable candidate" });
    const done = await db.selectFrom("quality_relaxations").selectAll().executeTakeFirstOrThrow();
    expect(done.status).toBe("no_result");
    // a finished exception can never be reused by a retried job
    expect(await admitRelaxedSearch(db, row.id, movieRef, null)).toEqual({ refused: "relaxation is no longer pending" });
    expect((await read()).json().history[0]).toMatchObject({ status: "no_result", extraQuality: "WEBDL-720p" });
  });

  it("refuses domains outside the video quality ladder", async () => {
    const response = await app.inject({ method: "POST", url: "/api/v1/recovery/quality-relaxation", headers: { cookie },
      payload: { resourceRef: "book-work:abc", quality: "WEBDL-720p", hours: 4 } });
    expect([400, 404]).toContain(response.statusCode);
  });
});

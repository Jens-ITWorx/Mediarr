import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("exact-resource recovery reset [$name]", ({ create }) => {
  let context: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let directory: string;
  let cookie: string;
  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "mediarr-rehunt-reset-"));
    context = await create();
    runtime = createRuntime(context.handle.db, { pollMs: 10_000, dataDir: directory });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }),
      dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-dist") });
    const response = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    expect(response.statusCode, response.body).toBe(200);
    cookie = `mediarr_session=${response.cookies.find(entry => entry.name === "mediarr_session")!.value}`;
    for (const resourceRef of ["movie:reviewed", "movie:other", "adult-movie:private"]) {
      await runtime.recovery.scheduleRehunt({ resourceRef, reason: "synthetic failure", category: "corrupt-archive" });
    }
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close(); await runtime?.stop(); await context?.cleanup();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const reset = (resourceRef = "movie:reviewed") => app.inject({ method: "POST", url: "/api/v1/recovery/rehunt/clear", headers: { cookie }, payload: { resourceRef } });
  it("refuses Observe and leaves every resource unchanged", async () => {
    await runtime.mode.setObserve(true);
    expect((await reset()).statusCode).toBe(503);
    expect(await runtime.recovery.rehuntState("movie:reviewed")).not.toBeNull();
    expect(await runtime.recovery.rehuntState("movie:other")).not.toBeNull();
  });
  it("commits only the explicitly named resource after current authority is admitted", async () => {
    await runtime.mode.setObserve(false);
    const response = await reset();
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ resourceRef: "movie:reviewed", cleared: true });
    expect(await runtime.recovery.rehuntState("movie:reviewed")).toBeNull();
    expect(await runtime.recovery.rehuntState("movie:other")).not.toBeNull();
  });
  it("keeps a per-release history of reset and forgive with who did it (OP121)", async () => {
    await runtime.mode.setObserve(false);
    expect((await reset()).statusCode).toBe(200);
    await runtime.recovery.recordFailure({ releaseTitle: "Movie.2020.1080p-GRP", indexerId: null, resourceRef: "movie:reviewed", reason: "stalled" });
    const strike = await context.handle.db.selectFrom("release_strikes").select("fingerprint").executeTakeFirstOrThrow();
    const forgive = await app.inject({ method: "POST", url: `/api/v1/recovery/strikes/${strike.fingerprint}/forgive`, headers: { cookie } });
    expect(forgive.statusCode, forgive.body).toBe(200);
    const history = await app.inject({ method: "GET", url: `/api/v1/recovery/history?fingerprint=${strike.fingerprint}&resourceRef=movie:reviewed`, headers: { cookie } });
    expect(history.statusCode, history.body).toBe(200);
    expect(history.json().entries.map((entry: { action: string; actor: string | null }) => [entry.action, entry.actor]).sort())
      .toEqual([["forgiven", "admin"], ["rehunt_cleared", "admin"]]);
    expect((await app.inject({ method: "GET", url: `/api/v1/recovery/history?fingerprint=x&resourceRef=adult-movie:private`, headers: { cookie } })).statusCode).toBe(404);
  });
  it("keeps the target when the current broker refuses the metadata write", async () => {
    await runtime.mode.setObserve(false);
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockResolvedValue(null);
    expect((await reset()).statusCode).toBe(503);
    expect(await runtime.recovery.rehuntState("movie:reviewed")).not.toBeNull();
  });
  it("keeps private resources hidden and requires a current administrator session", async () => {
    await runtime.mode.setObserve(false);
    expect((await reset("adult-movie:private")).statusCode).toBe(404);
    expect(await runtime.recovery.rehuntState("adult-movie:private")).not.toBeNull();
    await context.handle.db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
    expect((await reset()).statusCode).toBe(403);
    expect(await runtime.recovery.rehuntState("movie:reviewed")).not.toBeNull();
  });
  it("rechecks private permission after asynchronous admission and rolls back a revoke", async () => {
    await runtime.mode.setObserve(false);
    const db = context.handle.db;
    const actor = await db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow();
    await db.insertInto("user_permissions").values({ user_id: actor.id, permission: "adult", granted_by: actor.id, granted_at: new Date().toISOString() }).execute();
    await db.insertInto("app_settings").values({ key: "adult.enabled", value: "1", updated_at: new Date().toISOString() })
      .onConflict(conflict => conflict.column("key").doUpdateSet({ value: "1" })).execute();
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementationOnce(async trx => {
      await trx.deleteFrom("user_permissions").where("user_id", "=", actor.id).where("permission", "=", "adult").execute();
      return null;
    });
    expect((await reset("adult-movie:private")).statusCode).toBe(404);
    expect(await runtime.recovery.rehuntState("adult-movie:private")).not.toBeNull();
    expect(await db.selectFrom("user_permissions").select("permission").where("user_id", "=", actor.id).execute()).toHaveLength(1);
  });
});

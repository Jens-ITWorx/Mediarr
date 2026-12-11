import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "../app.js";
import { createRuntime } from "../services/runtime.js";
import { observeIntentFromRequest } from "@mediarr/contracts/requests/observe-intents";

it("keeps only typed inert personal actions in Observe, explicitly confirms through the normal receipt-protected route and refuses drift/replay", async () => {
  const context = await createSqliteTestDb(), db = context.handle.db;
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-observe-intent-"));
  const runtime = createRuntime(db, { dataDir: directory });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: context.handle, runtime, webDistDir: path.join(directory, "none") });
  try {
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "Test-password-123!" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(cookie => cookie.name === "mediarr_session")!.value}` };
    const id = randomUUID(), at = nowIso();
    await db.insertInto("media_identities").values({ id, kind: "movie", created_at: at, updated_at: at }).execute();
    await db.insertInto("movies").values({ identity_id: id, title: "Fixture movie", sort_title: "Fixture movie", year: 2020, status: "released", monitored: 0, monitor_policy: null, representation_profile_id: null, added_at: at, updated_at: at }).execute();
    await runtime.mode.setObserve(true);
    const action = { kind: "movie-monitor", id, monitored: true };
    const save = () => app.inject({ method: "POST", url: "/api/v1/observe-intents", headers, payload: { action } });
    const saved = await save(); expect(saved.statusCode, saved.body).toBe(200);
    expect((await save()).json().id).toBe(saved.json().id);
    const base = `/api/v1/observe-intents/${saved.json().id}`;
    const confirm = { expectedRevision: saved.json().revision, confirmed: true };
    expect((await app.inject({ method: "POST", url: `${base}/confirm`, headers, payload: confirm })).statusCode).toBe(503);
    expect((await db.selectFrom("movies").select("monitored").where("identity_id", "=", id).executeTakeFirstOrThrow()).monitored).toBe(0);
    expect((await app.inject({ method: "POST", url: "/api/v1/observe-intents", headers, payload: { action: { ...action, token: "never-store" } } })).statusCode).toBe(400);
    await runtime.mode.setObserve(false);
    expect((await db.selectFrom("movies").select("monitored").where("identity_id", "=", id).executeTakeFirstOrThrow()).monitored).toBe(0);
    const applied = await app.inject({ method: "POST", url: `${base}/confirm`, headers, payload: confirm });
    expect(applied.statusCode, applied.body).toBe(200); expect(applied.json().state).toBe("succeeded");
    expect((await db.selectFrom("movies").select("monitored").where("identity_id", "=", id).executeTakeFirstOrThrow()).monitored).toBe(1);
    expect((await app.inject({ method: "POST", url: `${base}/confirm`, headers, payload: confirm })).statusCode).toBe(409);
    expect((await sql<{ n: number }>`select count(*) as n from browser_mutation_receipts`.execute(db)).rows[0]?.n).toBe(1);
    const next = await save();
    await db.updateTable("movies").set({ title: "Changed target", updated_at: nowIso() }).where("identity_id", "=", id).execute();
    expect((await app.inject({ method: "POST", url: `/api/v1/observe-intents/${next.json().id}/confirm`, headers, payload: { expectedRevision: next.json().revision, confirmed: true } })).statusCode).toBe(409);
    const list = await app.inject({ url: "/api/v1/observe-intents", headers });
    expect(list.json().intents.some((entry: {state:string}) => entry.state === "outdated")).toBe(true);
    expect(await db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    await db.updateTable("users").set({ role: "user" }).execute();
    expect((await app.inject({ url: "/api/v1/observe-intents", headers })).statusCode).toBe(403);
  } finally { await app.close(); await runtime.stop(); await context.cleanup(); await rm(directory, { recursive: true, force: true }); }
});

it("captures only exact safe command shapes and never carries credentials, tickets, arbitrary routes or a forged action kind", () => {
  const id = randomUUID();
  expect(observeIntentFromRequest(`/movies/${id}`, "PATCH", { monitored: true })).toEqual({ kind: "movie-monitor", id, monitored: true });
  for (const body of [{ monitored: true, token: "secret" }, { monitored: true, kind: "series-monitor" }, { monitored: true, reviewToken: "private" }]) expect(observeIntentFromRequest(`/movies/${id}`, "PATCH", body)).toBeNull();
  expect(observeIntentFromRequest("/integrations", "POST", { token: "secret" })).toBeNull();
  expect(observeIntentFromRequest("/search/acquire", "POST", { resourceRef: `adult-scene:${id}` })).toBeNull();
});

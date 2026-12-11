import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ListSyncEngine } from "@mediarr/metadata";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-profile-lifecycle-"));
const dbCtx = await createSqliteTestDb();
const runtime = createRuntime(dbCtx.handle.db, { dataDir: tmp });
const app = await buildApp({
  config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
  dbHandle: dbCtx.handle,
  runtime,
  webDistDir: path.join(tmp, "no-dist"),
});
let cookie: string;
beforeAll(async () => {
  await app.ready();
  await ensureDefaultPolicies(dbCtx.handle.db);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

it("creates, clones saved policy, CAS-renames, reloads and rejects duplicate/stale inputs", async () => {
  const request = async (method: "POST" | "PUT" | "GET", url: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { cookie },
      ...(payload ? { payload } : {}),
    });
  const created = await request("POST", "/policy/profiles", { name: "Custom HD" });
  expect(created.statusCode).toBe(201);
  const { id, updatedAt } = created.json();
  expect((await request("POST", "/policy/profiles", { name: " custom hd " })).statusCode).toBe(409);
  const edit = await request("PUT", `/policy/profiles/${id}`, {
    name: "Renamed HD",
    expectedUpdatedAt: updatedAt,
    minFormatScore: 17,
  });
  expect(edit.statusCode).toBe(200);
  expect(
    (
      await request("PUT", `/policy/profiles/${id}`, {
        name: "Stale",
        expectedUpdatedAt: updatedAt,
      })
    ).statusCode
  ).toBe(409);
  expect(
    (
      await request("POST", "/policy/profiles", {
        name: "Stale clone",
        cloneFrom: id,
        expectedUpdatedAt: updatedAt,
      })
    ).statusCode
  ).toBe(409);
  const cloned = await request("POST", "/policy/profiles", {
    name: "Clone HD",
    cloneFrom: id,
    expectedUpdatedAt: edit.json().updatedAt,
  });
  expect(cloned.statusCode).toBe(201);
  const profiles = (await request("GET", "/policy/profiles")).json().profiles;
  expect(profiles.find((profile: { id: string }) => profile.id === cloned.json().id)).toMatchObject(
    { name: "Clone HD", minFormatScore: 17 }
  );
  expect(profiles.find((profile: { id: string }) => profile.id === id).name).toBe("Renamed HD");
  const refs = (await request("GET", `/policy/profiles/${id}/references`)).json();
  expect(refs).toMatchObject({ isDefault: false, deletionAvailable: false });
  expect(refs.counts.representation_slots).toBe(0);
  await dbCtx.handle.db.insertInto("representation_profiles").values({
    id: randomUUID(), name: "Lifecycle representation", domain: "movie", is_default: 0,
    slots: JSON.stringify([{ key: "1080p", qualityProfileId: id }, { key: "2160p", qualityProfileId: id }]),
    created_at: updatedAt, updated_at: updatedAt,
  }).execute();
  await new ListSyncEngine(dbCtx.handle.db).createSource({ name: "Lifecycle list", kind: "url", domain: "movie", qualityProfileId: id, enabled: false });
  expect((await request("GET", `/policy/profiles/${id}/references`)).json().counts).toMatchObject({
    representation_slots: 2, list_sources: 1, movie_representations: 0,
  });
  expect(
    (await request("GET", `/policy/profiles/${profiles[0].id}/references`)).json().isDefault
  ).toBe(true);
});

it.each(["{", "null", "{}", "[null]", '[{"qualityProfileId":42}]'])("reports unavailable slot evidence for malformed stored slots: %s", async (slots) => {
  const profile = await dbCtx.handle.db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow();
  const id = randomUUID();
  const now = new Date().toISOString();
  await dbCtx.handle.db.insertInto("representation_profiles").values({
    id, name: "Malformed slot evidence", domain: "movie", is_default: 0, slots,
    created_at: now, updated_at: now,
  }).execute();
  try {
    const response = await app.inject({ method: "GET", url: `/api/v1/policy/profiles/${profile.id}/references`, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.json().counts.representation_slots).toBeNull();
    expect(response.json().deletionAvailable).toBe(false);
    expect(response.json().reason).toContain("could not be inspected");
  } finally {
    await dbCtx.handle.db.deleteFrom("representation_profiles").where("id", "=", id).execute();
  }
});

it("exposes only bounded provenance counts to administrators without returning stored payloads", async () => {
  const profile = await dbCtx.handle.db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow();
  const reportId = randomUUID();
  const eventId = randomUUID();
  const now = new Date().toISOString();
  await dbCtx.handle.db.insertInto("migration_reports").values({
    id: reportId, source_app: "radarr", source_version: "fixture", source_location: "private-fixture-path",
    mode: "preview", plan: JSON.stringify({ items: [], options: { arrProfileAssignments: [{ target: { id: profile.id } }] }, privateFixture: "private-fixture-payload" }),
    result: null, created_at: now, plan_hash: "fixture",
  }).execute();
  await dbCtx.handle.db.insertInto("events").values({
    id: eventId, type: "recovery.movie.reconstructed", occurred_at: now, correlation_id: null,
    resource_ref: null, job_id: null, payload: JSON.stringify({ selection: { qualityProfileId: profile.id }, privateFixture: "private-fixture-payload" }),
  }).execute();
  const url = `/api/v1/policy/profiles/${profile.id}/references`;
  try {
    const response = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().counts).toMatchObject({ migration_previews: 1, migration_history: 0, reconstruction_history: 1, import_list_metadata: 0, import_list_candidates: 0 });
    expect(response.json().deletionAvailable).toBe(false);
    expect(response.body).not.toContain("private-fixture");
    await dbCtx.handle.db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(403);
    expect(await dbCtx.handle.db.selectFrom("migration_reports").select("id").where("id", "=", reportId).executeTakeFirst()).toEqual({ id: reportId });
    expect(await dbCtx.handle.db.selectFrom("events").select("id").where("id", "=", eventId).executeTakeFirst()).toEqual({ id: eventId });
  } finally {
    await dbCtx.handle.db.updateTable("users").set({ role: "admin" }).where("username", "=", "admin").execute();
    await dbCtx.handle.db.deleteFrom("migration_reports").where("id", "=", reportId).execute();
    await dbCtx.handle.db.deleteFrom("events").where("id", "=", eventId).execute();
  }
});

it("denies non-admin profile creation and renaming", async () => {
  const profile = await dbCtx.handle.db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
  await dbCtx.handle.db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
  try {
    for (const request of [
      { method: "POST" as const, url: "/api/v1/policy/profiles", payload: { name: "Viewer profile" } },
      { method: "PUT" as const, url: `/api/v1/policy/profiles/${profile.id}`, payload: { name: "Viewer rename", expectedUpdatedAt: profile.updated_at } },
    ]) expect((await app.inject({ ...request, headers: { cookie } })).statusCode).toBe(403);
  } finally {
    await dbCtx.handle.db.updateTable("users").set({ role: "admin" }).where("username", "=", "admin").execute();
  }
});

it("requires authentication and denies creation in Observe", async () => {
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/policy/profiles",
        payload: { name: "Anonymous" },
      })
    ).statusCode
  ).toBe(401);
  const entered = await app.inject({
    method: "PUT",
    url: "/api/v1/operations/observe",
    headers: { cookie },
    payload: { enabled: true },
  });
  expect(entered.statusCode).toBe(200);
  const denied = await app.inject({
    method: "POST",
    url: "/api/v1/policy/profiles",
    headers: { cookie },
    payload: { name: "Forbidden" },
  });
  expect(denied.statusCode).toBe(503);
  expect(denied.json().code).toBe("EFFECT_DENIED");
  expect(
    await dbCtx.handle.db
      .selectFrom("quality_profiles")
      .select("id")
      .where("name", "=", "Forbidden")
      .execute()
  ).toEqual([]);
});

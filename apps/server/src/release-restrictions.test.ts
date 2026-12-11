import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";
import type { ReleaseRestrictionSpec } from "@mediarr/contracts";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { createUser } from "./services/users.js";

let app: FastifyInstance;
let context: TestDbContext;
let runtime: Runtime;
let directory: string;
let admin: string;
let viewer: string;
const base = "/api/v1/policy/release-restrictions";
const spec: ReleaseRestrictionSpec = {
  name: "No risky releases",
  enabled: true,
  mode: "reject",
  scope: { type: "global", id: null },
  alternatives: [{ type: "phrase", value: "badgroup" }],
  preferenceScore: 0,
};
beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-restrictions-api-"));
  context = await createSqliteTestDb();
  runtime = createRuntime(context.handle.db, { pollMs: 25, dataDir: directory });
  app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: context.handle,
    runtime,
    webDistDir: path.join(directory, "no-dist"),
  });
  await app.ready();
  await ensureDefaultPolicies(context.handle.db);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  admin = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await createUser(context.handle.db, {
    username: "viewer",
    password: "correct-horse-viewer",
    role: "user",
  });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "viewer", password: "correct-horse-viewer" },
  });
  viewer = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterEach(async () => {
  await app.inject({
    method: "PUT",
    url: "/api/v1/operations/observe",
    headers: { cookie: admin },
    payload: { enabled: false },
  });
  await context.handle.db.deleteFrom("release_restrictions").execute();
  await context.handle.db
    .deleteFrom("events")
    .where("type", "like", "release.restriction.%")
    .execute();
});
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await context.cleanup();
  rmSync(directory, { recursive: true, force: true });
});
const request = (
  method: "GET" | "POST" | "PUT" | "DELETE",
  url = base,
  payload?: Record<string, unknown>,
  cookie = admin
) =>
  app.inject({ method, url, headers: { cookie }, ...(payload === undefined ? {} : { payload }) });
async function effects() {
  const db = context.handle.db;
  const tables = ["decision_snapshots", "grabs", "jobs", "release_restrictions"] as const;
  return Promise.all(
    tables.map((table) => db.selectFrom(table).select("id").orderBy("id").execute())
  );
}
describe("Release Restrictions guarded API", () => {
  it("can remove a rule at the final portable revision without incrementing it", async () => {
    const created = await request("POST", base, { spec });
    const rule = created.json().rule;
    await context.handle.db
      .updateTable("release_restrictions")
      .set({ version: 2_147_483_647 })
      .where("id", "=", rule.id)
      .execute();
    const removed = await request("DELETE", `${base}/${rule.id}`, {
      expectedVersion: 2_147_483_647,
    });
    expect(removed.statusCode).toBe(200);
    expect(await new ReleaseRestrictionRepository(context.handle.db).get(rule.id)).toBeNull();
  });
  it("creates, edits and deletes with CAS and transactional audit; stale requests change nothing", async () => {
    const created = await request("POST", base, { spec });
    expect(created.statusCode).toBe(201);
    const rule = created.json().rule;
    const update = await request("PUT", `${base}/${rule.id}`, {
      expectedVersion: 1,
      spec: { ...spec, name: "Changed" },
    });
    expect(update.statusCode).toBe(200);
    expect(update.json().rule.version).toBe(2);
    const audit = await context.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "like", "release.restriction.%")
      .execute();
    expect(audit.map((e) => e.type)).toEqual([
      "release.restriction.created",
      "release.restriction.updated",
    ]);
    expect(
      (await request("PUT", `${base}/${rule.id}`, { expectedVersion: 1, spec })).statusCode
    ).toBe(409);
    expect((await request("DELETE", `${base}/${rule.id}`, { expectedVersion: 1 })).statusCode).toBe(
      409
    );
    expect(
      await context.handle.db
        .selectFrom("events")
        .selectAll()
        .where("type", "like", "release.restriction.%")
        .execute()
    ).toEqual(audit);
    expect((await request("DELETE", `${base}/${rule.id}`, { expectedVersion: 2 })).statusCode).toBe(
      200
    );
    expect((await request("GET")).json().rules).toEqual([]);
  });
  it("allows only one winner when two edits submit the same version", async () => {
    const rule = (await request("POST", base, { spec })).json().rule;
    const results = await Promise.all(
      ["First", "Second"].map((name) =>
        request("PUT", `${base}/${rule.id}`, { expectedVersion: 1, spec: { ...spec, name } })
      )
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await request("GET")).json().rules[0].version).toBe(2);
  });
  it("rejects invalid regex and missing bindings without a rule or audit write", async () => {
    for (const invalid of [
      { ...spec, alternatives: [{ type: "regex", value: "(?=unsafe)" }] },
      { ...spec, scope: { type: "profile", id: randomUUID() } },
      { ...spec, scope: { type: "entity", id: `movie:${randomUUID()}` } },
      { ...spec, scope: { type: "tag", id: "999999" } },
    ]) {
      const before = await effects();
      const response = await request("POST", base, { spec: invalid });
      expect(response.statusCode).toBe(400);
      expect(await effects()).toEqual(before);
    }
  });
  it("makes orphan and malformed rows explicit and permits versioned disabled recovery", async () => {
    const db = context.handle.db;
    const tag = await db
      .insertInto("compat_tags")
      .values({ id: 1001, label: "Dutch", created_at: nowIso() })
      .returningAll()
      .executeTakeFirstOrThrow();
    const rule = (
      await request("POST", base, { spec: { ...spec, scope: { type: "tag", id: String(tag.id) } } })
    ).json().rule;
    await db.deleteFrom("compat_tags").where("id", "=", tag.id).execute();
    expect((await request("GET")).json().rules[0].bindingStatus).toBe("missing");
    await db
      .updateTable("release_restrictions")
      .set({ alternatives: "not-json-private-marker" })
      .where("id", "=", rule.id)
      .execute();
    const list = await request("GET");
    expect(list.json().rules[0]).toMatchObject({ spec: null, bindingStatus: "invalid" });
    expect(list.body).not.toContain("private-marker");
    expect(
      (
        await request("PUT", `${base}/${rule.id}`, {
          expectedVersion: 1,
          spec: { ...spec, enabled: false },
        })
      ).statusCode
    ).toBe(200);
  });
  it("blocks viewer writes while allowing reads and a pure tester", async () => {
    expect((await request("GET", base, undefined, viewer)).statusCode).toBe(200);
    expect((await request("POST", base, { spec }, viewer)).statusCode).toBe(403);
    const before = await effects();
    const result = await request(
      "POST",
      `${base}/test`,
      { spec, title: "Film.badgroup.1080p" },
      viewer
    );
    expect(result.statusCode).toBe(200);
    expect(result.json().evaluation.rejections).toHaveLength(1);
    expect(await effects()).toEqual(before);
  });
  it("denies every configuration write in Observe but permits read-only testing without effects", async () => {
    const rule = (await request("POST", base, { spec })).json().rule;
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie: admin },
          payload: { enabled: true },
        })
      ).statusCode
    ).toBe(200);
    const before = await effects();
    for (const [method, url, payload] of [
      ["POST", base, { spec }],
      ["PUT", `${base}/${rule.id}`, { expectedVersion: 1, spec }],
      ["DELETE", `${base}/${rule.id}`, { expectedVersion: 1 }],
    ] as const) {
      expect((await request(method, url, payload)).statusCode).toBe(503);
    }
    const result = await request("POST", `${base}/test`, {
      spec: { ...spec, enabled: false },
      title: "Film.badgroup",
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      disabled: true,
      evaluation: { evidence: [], rejections: [], preferenceScore: 0 },
    });
    expect(await effects()).toEqual(before);
  });
  it("reports configured profile rules separately and provides bounded current tags", async () => {
    const profiles = (await request("GET", "/api/v1/policy/profiles")).json().profiles;
    const rule = (
      await request("POST", base, {
        spec: { ...spec, enabled: false, scope: { type: "profile", id: profiles[0].id } },
      })
    ).json().rule;
    await request("POST", base, { spec });
    const fresh = (await request("GET", "/api/v1/policy/profiles")).json().profiles;
    expect(fresh.find((p: { id: string }) => p.id === profiles[0].id).restrictionCount).toBe(1);
    expect(
      fresh
        .filter((p: { id: string }) => p.id !== profiles[0].id)
        .every((p: { restrictionCount: number }) => p.restrictionCount === 0)
    ).toBe(true);
    expect((await request("GET", `${base}/scopes`)).json()).toMatchObject({
      tags: expect.any(Array),
      tagsTruncated: false,
    });
    await request("DELETE", `${base}/${rule.id}`, { expectedVersion: 1 });
  });
  it("caps configured rules without silently truncating overflow recovery evidence", async () => {
    const db = context.handle.db;
    const rows = Array.from({ length: 257 }, (_, i) => ({
      id: randomUUID(),
      name: `Rule ${String(i).padStart(3, "0")}`,
      enabled: 1,
      mode: "require",
      scope_type: "global",
      scope_id: null,
      alternatives: '[{"type":"phrase","value":"safe"}]',
      preference_score: 0,
      version: 1,
      provenance: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    }));
    await db.insertInto("release_restrictions").values(rows).execute();
    const page = (await request("GET")).json();
    expect(page).toMatchObject({ total: 257, nextOffset: 256, limit: 256, coverage: "indexed" });
    expect(page.rules).toHaveLength(256);
    expect((await request("GET", `${base}?offset=256`)).json().rules[0].id).toBe(rows[256]!.id);
    expect((await request("POST", base, { spec })).statusCode).toBe(409);
  });
});

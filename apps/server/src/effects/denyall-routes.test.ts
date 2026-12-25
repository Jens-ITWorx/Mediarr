import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "../app.js";
import { GATED_EFFECTFUL_TEST_ENDPOINTS, isExempt } from "../plugins/effectGuard.js";
import { createRuntime, type Runtime } from "../services/runtime.js";
import { createUser } from "../services/users.js";

/**
 * V3-C1 (Section 1.5 / V4-F1) — the ROUTE half of the exhaustive deny-all gate. Under DENY_ALL every
 * business-mutating route is refused (default-closed), while operational routes (auth, the mode switch
 * that LETS the operator leave deny-all) and reads keep working.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-denyroute-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 30, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const setDenyAll = async (on: boolean) => {
  const existing = await dbCtx.handle.db
    .selectFrom("app_settings")
    .select("key")
    .where("key", "=", "runtime.denyAllSideEffects")
    .executeTakeFirst();
  if (existing)
    await dbCtx.handle.db
      .updateTable("app_settings")
      .set({ value: on ? "1" : "0", updated_at: nowIso() })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
  else
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
      .execute();
};

beforeEach(() => setDenyAll(false));

describe("SHADOW_OBSERVE profile (Phase C–E) — enter/enforce/leave via the real operations route", () => {
  it("entering SHADOW_OBSERVE blocks business mutation; the toggle stays reachable; leaving restores it", async () => {
    // baseline: business mutation works
    const before = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/mode",
      headers: { cookie },
      payload: { mode: "normal" },
    });
    expect(before.statusCode).not.toBe(503);

    // ENTER Observe through the authorized route (no direct DB write)
    const enter = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: true },
    });
    expect(enter.statusCode).toBe(200);
    expect(enter.json().observe).toBe(true);
    expect(enter.json().profile).toBe("SHADOW_OBSERVE");

    // a business-mutating POST is now refused (the whole effect boundary reads the flag Observe set)
    const blocked = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/profiles",
      headers: { cookie },
      payload: {
        name: "obs",
        requirements: [{ language: "en", forced: "no", hearingImpaired: "no", cutoffScore: 70 }],
      },
    });
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json().code).toBe("EFFECT_DENIED");

    // the observe toggle ITSELF stays reachable under Observe (so the operator can always LEAVE)
    const status = await app.inject({
      method: "GET",
      url: "/api/v1/operations/observe",
      headers: { cookie },
    });
    expect(status.statusCode).toBe(200);
    expect(status.json().observe).toBe(true);

    // LEAVE Observe
    const leave = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: false },
    });
    expect(leave.statusCode).toBe(200);
    expect(leave.json().observe).toBe(false);

    // business mutation works again
    const after = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/profiles",
      headers: { cookie },
      payload: {
        name: "ok",
        requirements: [{ language: "en", forced: "no", hearingImpaired: "no", cutoffScore: 70 }],
      },
    });
    expect(after.statusCode).not.toBe(503);
  });
});

describe("DENY_ALL route gate", () => {
  it("allows administrators to prepare and revoke one Seerr library scope only", async () => {
    await setDenyAll(true);
    const url = "/api/v1/tokens";
    const name = "Seerr library setup";
    const scopes = ["compat:radarr-library"];
    const anonymous = await app.inject({ method: "POST", url, payload: { name, scopes } });
    expect(anonymous.statusCode).toBe(401);
    const broad = await app.inject({
      method: "POST", url, headers: { cookie }, payload: { name, scopes: [...scopes, "metrics"] },
    });
    expect(broad.statusCode).toBe(503);
    const issued = await app.inject({ method: "POST", url, headers: { cookie }, payload: { name, scopes } });
    expect(issued.statusCode).toBe(201);
    const { id, token } = issued.json<{ id: string; token: string }>();
    const compatUrl = "/compat/radarr-library/api/v3";
    const headers = { "x-api-key": token };
    expect((await app.inject({ url: compatUrl + "/system/status", headers })).statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: compatUrl + "/movie", headers, payload: {} })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: url + "/" + id + "/revoke", headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ url: "/compat/radarr-library/api/v3/system/status", headers })).statusCode).toBe(401);
  });

  it("blocks a business-mutating POST with 503 EFFECT_DENIED under DENY_ALL", async () => {
    await setDenyAll(true);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/profiles",
      headers: { cookie },
      payload: {
        name: "X",
        requirements: [{ language: "en", forced: "no", hearingImpaired: "no", cutoffScore: 70 }],
      },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("EFFECT_DENIED");
    // and nothing was created
    const profiles = await dbCtx.handle.db.selectFrom("language_profiles").selectAll().execute();
    expect(profiles.filter((p) => p.name === "X")).toHaveLength(0);
  });

  it("blocks a compat DELETE under DENY_ALL", async () => {
    // mint the compat key BEFORE deny-all (token creation is itself a guarded mutation)
    const key = (
      await app.inject({
        method: "POST",
        url: "/api/v1/tokens",
        headers: { cookie },
        payload: { name: "radarr", scopes: ["compat:radarr"] },
      })
    ).json().token as string;
    await setDenyAll(true);
    const res = await app.inject({
      method: "DELETE",
      url: "/compat/radarr/api/v3/movie/1",
      headers: { "x-api-key": key },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("EFFECT_DENIED");
  });

  it("still allows the mode switch (so the operator can LEAVE deny-all)", async () => {
    await setDenyAll(true);
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/mode",
      headers: { cookie },
      payload: { mode: "normal" },
    });
    expect(res.statusCode).not.toBe(503);
  });

  it("still allows reads (GET) under DENY_ALL", async () => {
    await setDenyAll(true);
    const res = await app.inject({ method: "GET", url: "/api/v1/movies", headers: { cookie } });
    expect(res.statusCode).toBe(200);
  });

  it("V4-C1a / V5-F1..F3: effectful `*/test` endpoints (external calls) are GATED under DENY_ALL — 503, not suffix-exempt", async () => {
    await setDenyAll(true);
    // The guard is a global onRequest hook → it fires BEFORE handler auth/validation, so a nonexistent
    // :id / missing token is fine; DENY_ALL 503s first. Each of these makes an external call (connection
    // test / notification send) and must be fail-closed under Observe. (release-push/test is a dry-run
    // that acquires nothing — classified compute+audit, exempt — asserted separately below.)
    const notif = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/targets/nope/test",
      headers: { cookie },
    });
    const integ = await app.inject({
      method: "POST",
      url: "/api/v1/integrations/nope/test",
      headers: { cookie },
    });
    const idx = await app.inject({
      method: "POST",
      url: "/api/v1/indexers/nope/test",
      headers: { cookie },
    });
    for (const res of [notif, integ, idx]) {
      expect(res.statusCode, JSON.stringify(res.json())).toBe(503);
      expect(res.json().code).toBe("EFFECT_DENIED");
    }
  });

  it("V4-C1a: structural — no gated effectful `*/test` endpoint can ever be shadowed by an exemption", () => {
    // representative concrete paths for each gated pattern; isExempt MUST reject every one, so a future
    // dev cannot silently re-add a `/test$`/`/preview$` suffix exemption that shadows an effectful route.
    const gatedPaths = [
      "/api/v1/indexers/abc/test",
      "/api/v1/indexers/definitions/abc/test",
      "/api/v1/integrations/abc/test",
      "/api/v1/notifications/targets/abc/test",
      "/api/v1/subtitles/providers/gestdown/test",
    ];
    for (const p of gatedPaths) {
      expect(
        GATED_EFFECTFUL_TEST_ENDPOINTS.some((re) => re.test(p)),
        `${p} not in gated list`
      ).toBe(true);
      expect(isExempt(p), `${p} must NOT be exempt`).toBe(false);
    }
    // sanity: the genuinely read-only / dry-run compute endpoints (the EXACT reviewed paths) ARE exempt
    for (const p of [
      "/api/v1/naming/preview",
      "/api/v1/policy/formats/test",
      "/api/v1/policy/formats/plan",
      "/api/v1/policy/formats/rollback/plan",
      "/api/v1/policy/release-lab",
      "/api/v1/policy/release-restrictions/test",
      "/api/v1/workbench/plan",
      "/api/v1/migration/arr/preview",
      "/release-push/test",
    ]) {
      expect(isExempt(p), `${p} should be exempt`).toBe(true);
    }
  });

  it("Phase Q: NO generic suffix trust — a NEW route ending in preview/plan/simulate/test is NOT auto-exempt", () => {
    // these hypothetical paths would have been exempted by the old generic /preview$ //plan$ /simulate$
    // suffix regexes; with explicit exact-path classification they are gated until consciously listed.
    for (const p of [
      "/api/v1/something/preview",
      "/api/v1/migration/arr/plan",
      "/api/v1/foo/simulate",
      "/api/v1/bar/validate",
      "/api/v1/widgets/xyz/test",
    ]) {
      expect(isExempt(p), `${p} must NOT be exempt (no generic suffix trust)`).toBe(false);
    }
  });

  it("matches only the reviewed real parameterized path shapes", () => {
    const id = randomUUID();
    for (const path of [
      `/api/v1/admin/users/${id}/mfa/reset`,
      `/api/v1/admin/users/${id}/sessions/revoke`,
      `/api/v1/policy/sources/${id}/preview`,
      "/api/v1/account/sessions/8c48e2ae96f5b6d1",
      `/api/v1/representation-profiles/${id}/retention/${id}`,
    ]) {
      expect(isExempt(path), `${path} should be exempt`).toBe(true);
    }

    for (const path of [
      `/api/v1/admin/users/${id}/mfa/reset/extra`,
      "/api/v1/admin/users/not-a-uuid/mfa/reset",
      `/api/v1/policy/sources/${id}/sync`,
      `/api/v1/policy/sources/${id}/preview/extra`,
      "/api/v1/account/sessions/not-a-session-id",
      `/api/v1/representation-profiles/${id}/retention/not-a-uuid`,
      `/api/v1/representation-profiles/${id}/retention/${id}/extra`,
    ]) {
      expect(isExempt(path), `${path} must remain gated`).toBe(false);
    }
  });

  it("allows the real security-control and desired-state preview routes while a sibling mutation stays denied", async () => {
    const target = await createUser(dbCtx.handle.db, {
      username: `observe-target-${randomUUID().slice(0, 8)}`,
      password: "correct-horse-battery-target",
      role: "user",
    });
    const source = await app.inject({
      method: "POST",
      url: "/api/v1/policy/sources",
      headers: { cookie },
      payload: {
        name: "Observe parameter-path fixture",
        pinnedRevision: "fixture-revision",
        autoAdopt: false,
      },
    });
    expect(source.statusCode, source.body).toBe(201);
    const sourceId = source.json<{ id: string }>().id;

    await setDenyAll(true);

    const reset = await app.inject({
      method: "POST",
      url: `/api/v1/admin/users/${target.id}/mfa/reset`,
      headers: { cookie },
      payload: {
        adminPassword: "correct-horse-battery",
        reason: "Observe exemption regression fixture",
      },
    });
    expect(reset.statusCode, reset.body).toBe(200);

    const revoke = await app.inject({
      method: "POST",
      url: `/api/v1/admin/users/${target.id}/sessions/revoke`,
      headers: { cookie },
    });
    expect(revoke.statusCode, revoke.body).toBe(200);

    const preview = await app.inject({
      method: "POST",
      url: `/api/v1/policy/sources/${sourceId}/preview`,
      headers: { cookie },
      payload: { revision: "fixture-revision", formats: [] },
    });
    expect(preview.statusCode, preview.body).toBe(200);

    const sync = await app.inject({
      method: "POST",
      url: `/api/v1/policy/sources/${sourceId}/sync`,
      headers: { cookie },
      payload: { revision: "fixture-revision", formats: [] },
    });
    expect(sync.statusCode, sync.body).toBe(503);
    expect(sync.json().code).toBe("EFFECT_DENIED");
  });

  it("still allows genuinely read-only compute endpoints under DENY_ALL (explicit classification, not suffix)", async () => {
    await setDenyAll(true);
    // a dry-run / preview computes only — allowed under Observe. (naming preview requires no body state)
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: { domain: "movie", template: "{Movie Title}" },
    });
    expect(preview.statusCode, JSON.stringify(preview.json?.() ?? {})).not.toBe(503);
  });

  it("control: the same business POST succeeds with deny-all OFF", async () => {
    await setDenyAll(false);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/profiles",
      headers: { cookie },
      payload: {
        name: "Control",
        requirements: [{ language: "en", forced: "no", hearingImpaired: "no", cutoffScore: 70 }],
      },
    });
    expect(res.statusCode).toBe(201);
  });
});

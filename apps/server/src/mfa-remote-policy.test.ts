import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { isLanAddress, remoteMfaBlocks } from "./services/mfaRemotePolicy.js";

/**
 * ST096 — a second factor is required for sign-ins from outside the local network. The address is
 * the one Fastify resolves (`req.ip`); inject's remoteAddress plays the client here.
 */

describe("LAN address classification", () => {
  it("counts only loopback, private, link-local and unique-local ranges as LAN", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.50.10", "169.254.1.1", "::1", "fd12:3456::1", "fe80::1", "::ffff:192.168.1.5", "::ffff:c0a8:105"])
      expect(isLanAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "172.32.0.1", "100.64.0.1", "2a02:1810::1", "::ffff:8.8.8.8", "", "not-an-ip", undefined])
      expect(isLanAddress(ip), String(ip)).toBe(false);
  });

  it("blocks only when the rule is on, the session has no second factor and the address is outside", () => {
    expect(remoteMfaBlocks(false, "8.8.8.8", false)).toBe(false);
    expect(remoteMfaBlocks(true, "8.8.8.8", true)).toBe(false);
    expect(remoteMfaBlocks(true, "192.168.1.2", false)).toBe(false);
    expect(remoteMfaBlocks(true, "8.8.8.8", false)).toBe(true);
  });
});

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const PASSWORD = "correct-horse-battery";
const OUTSIDE = "203.0.113.7";

const api = (method: string, url: string, body?: unknown, remoteAddress = "192.168.1.20", jar = cookie) =>
  app.inject({
    method: method as "GET",
    url: `/api/v1${url}`,
    remoteAddress,
    headers: jar ? { cookie: jar } : {},
    ...(body ? { payload: body as object } : {}),
  });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-mfa-remote-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    remoteAddress: "192.168.1.20",
    payload: { username: "admin", password: PASSWORD },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("second factor required outside the LAN", () => {
  it("is on by default (owner decision 2026-11-11) and explains how the address is seen", async () => {
    const policy = await api("GET", "/auth/mfa-policy");
    expect(policy.statusCode, policy.body).toBe(200);
    expect(policy.json().outsideLan).toMatchObject({
      required: true,
      requestAddress: "192.168.1.20",
      requestIsLan: true,
      trustedProxiesConfigured: false,
      forwardedHeaderPresent: false,
      sessionHasSecondFactor: false,
    });
    // a session without a second factor does not count from outside
    expect((await api("GET", "/operations/mode", undefined, OUTSIDE)).statusCode).toBe(401);
    // an explicit "off" lifts the rule
    expect((await api("PUT", "/auth/mfa-policy", { outsideLan: false })).statusCode).toBe(200);
    expect((await api("GET", "/operations/mode", undefined, OUTSIDE)).statusCode).toBe(200);
  });

  it("refuses to turn on from outside without a second factor (self lock-out)", async () => {
    const refused = await api("PUT", "/auth/mfa-policy", { outsideLan: true }, OUTSIDE);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().details).toMatchObject({ reason: "MFA_REMOTE_SELF_LOCKOUT" });
  });

  it("when on, treats a session without a second factor from outside as signed out and refuses password sign-in there", async () => {
    const on = await api("PUT", "/auth/mfa-policy", { outsideLan: true });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json()).toMatchObject({ outsideLan: true, policy: "optional" });

    // inside: unchanged
    expect((await api("GET", "/operations/mode")).statusCode).toBe(200);
    // outside: the same session no longer counts
    const outside = await api("GET", "/operations/mode", undefined, OUTSIDE);
    expect(outside.statusCode).toBe(401);
    expect(outside.json().details).toMatchObject({ reason: "MFA_REQUIRED_OUTSIDE_LAN" });

    const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, OUTSIDE, "");
    expect(login.statusCode, login.body).toBe(403);
    expect(login.json().details).toMatchObject({ reason: "MFA_REQUIRED_OUTSIDE_LAN" });
    expect(login.cookies.some((c) => c.name === "mediarr_session" && c.value)).toBe(false);

    // a wrong password from outside still gets the ordinary answer
    const wrong = await api("POST", "/auth/login", { username: "admin", password: "nope-nope-nope" }, OUTSIDE, "");
    expect(wrong.statusCode).toBe(401);

    // from inside, password sign-in still works
    const inside = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "10.0.0.5", "");
    expect(inside.statusCode, inside.body).toBe(200);

    expect((await api("PUT", "/auth/mfa-policy", { outsideLan: false })).statusCode).toBe(200);
    expect((await api("GET", "/operations/mode", undefined, OUTSIDE)).statusCode).toBe(200);
  });

  it("rejects an empty policy update", async () => {
    expect((await api("PUT", "/auth/mfa-policy", {})).statusCode).toBe(400);
  });
});

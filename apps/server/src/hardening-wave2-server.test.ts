import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { MfaPolicyService } from "./services/mfaPolicy.js";
import { unlockLogin } from "./cli/unlock-login.js";
import { issueToken, TOKEN_TOUCH_INTERVAL_MS, validateToken } from "./services/tokens.js";
import {
  cachedSetting,
  invalidateCachedSetting,
  SETTING_CACHE_TTL_MS,
} from "./services/settingCache.js";
import {
  ARGON2_MAX_IN_FLIGHT,
  argon2Load,
  hashPassword,
  verifyAgainstDummy,
  verifyPassword,
} from "./services/passwords.js";

/** Code audit 2026-10-29, hardening wave 2: D12–D16 server findings. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let baseUrl: string;
let adminCookie: string;
const PASSWORD = "correct-horse-battery";

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${res.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-hardening2-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
    sseKeepaliveMs: 10_000,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  adminCookie = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: PASSWORD },
    })
  );
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const setDenyAll = (on: boolean) =>
  dbCtx.handle.db
    .insertInto("app_settings")
    .values({
      key: "runtime.denyAllSideEffects",
      value: on ? "1" : "0",
      updated_at: new Date().toISOString(),
    })
    .onConflict((c) => c.column("key").doUpdateSet({ value: on ? "1" : "0" }))
    .execute();

describe("D12 reviewed read-only POSTs stay available under deny-all", () => {
  it("config export, import preview and resource impact answer in Observe; import apply stays denied", async () => {
    await setDenyAll(true);
    try {
      const exported = await app.inject({
        method: "POST",
        url: "/api/v1/config/export",
        headers: { cookie: adminCookie },
      });
      expect(exported.statusCode).toBe(200);
      const preview = await app.inject({
        method: "POST",
        url: "/api/v1/config/import/preview",
        headers: { cookie: adminCookie },
        payload: { bundle: exported.json() },
      });
      expect(preview.statusCode).toBe(200);
      const impact = await app.inject({
        method: "POST",
        url: "/api/v1/resources/impact",
        headers: { cookie: adminCookie },
        payload: { operation: "scan", itemsDiscovered: 10, alreadyPresent: 4 },
      });
      expect(impact.statusCode).toBe(200);
      const apply = await app.inject({
        method: "POST",
        url: "/api/v1/config/import",
        headers: { cookie: adminCookie },
        payload: { bundle: exported.json() },
      });
      expect(apply.statusCode).toBe(503);
      expect(apply.json().code).toBe("EFFECT_DENIED");
    } finally {
      await setDenyAll(false);
    }
  });
});

describe("D13 client errors are 4xx VALIDATION_FAILED, not 500", () => {
  it("malformed JSON, unsupported media type and an empty JSON body", async () => {
    const malformed = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: "{not json",
    });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json()).toMatchObject({ code: "VALIDATION_FAILED" });
    const unsupported = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/x-unknown" },
      payload: "x",
    });
    expect(unsupported.statusCode).toBe(415);
    expect(unsupported.json()).toMatchObject({ code: "VALIDATION_FAILED" });
    const empty = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      headers: { "content-type": "application/json" },
      payload: "",
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("compat POST /api/v3/tag without a body is a 400", async () => {
    const token = await app.inject({
      method: "POST",
      url: "/api/v1/tokens",
      headers: { cookie: adminCookie },
      payload: { name: "d13-radarr", scopes: ["compat:radarr"] },
    });
    const key = token.json().token as string;
    const res = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/tag",
      headers: { "x-api-key": key },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe("VALIDATION_FAILED");
    const created = await app.inject({
      method: "POST",
      url: "/compat/radarr/api/v3/tag",
      headers: { "x-api-key": key },
      payload: { label: "d13" },
    });
    expect(created.statusCode).toBe(201);
  });
});

describe("D14 login hardening", () => {
  it("an unknown user pays an argon2 verify (dummy hash) and gets the same answer", async () => {
    const unknown = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "nobody-here", password: "whatever-password" },
    });
    expect(unknown.statusCode).toBe(401);
    expect(unknown.json().code).toBe("INVALID_CREDENTIALS");
    expect(await verifyAgainstDummy("anything")).toBe(false);
  });

  it("locks one account after repeated failures from many addresses", async () => {
    await createUser(dbCtx.handle.db, {
      username: "spray-target",
      password: PASSWORD,
      role: "user",
    });
    const attempt = (ip: string, password: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        remoteAddress: ip,
        payload: { username: "spray-target", password },
      });
    const spray = async (prefix: string) => {
      // 4 failures from each of 5 addresses: never 5 from one pair, but 20 for the account
      for (let a = 1; a <= 5; a++)
        for (let i = 0; i < 4; i++)
          expect((await attempt(`${prefix}.${a}`, "wrong-password")).statusCode).toBe(401);
    };
    await spray("10.0.0");
    // a spraying address is refused even with the correct password (no verify)
    const sprayer = await attempt("10.0.0.1", PASSWORD);
    expect(sprayer.statusCode).toBe(429);
    expect(sprayer.json().code).toBe("RATE_LIMITED");
    // a clean address with a wrong password learns nothing beyond the lock, and is no longer clean
    expect((await attempt("10.0.1.50", "still-wrong")).statusCode).toBe(429);
    expect((await attempt("10.0.1.50", PASSWORD)).statusCode).toBe(429);
    // P2-2: the owner from a clean address still gets in — a spray cannot keep them out
    expect((await attempt("10.0.0.99", PASSWORD)).statusCode).toBe(200);

    // break-glass operator unlock clears only the account lock
    await spray("10.0.2");
    expect((await attempt("10.0.2.1", PASSWORD)).statusCode).toBe(429);
    expect(await unlockLogin(dbCtx.handle.db, "Spray-Target")).toBe(true);
    expect(await unlockLogin(dbCtx.handle.db, "spray-target")).toBe(false);
    expect((await attempt("10.0.2.1", PASSWORD)).statusCode).toBe(200);
    // another account at a fresh address is unaffected
    await createUser(dbCtx.handle.db, { username: "bystander", password: PASSWORD, role: "user" });
    const ok = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      remoteAddress: "10.0.0.98",
      payload: { username: "bystander", password: PASSWORD },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("caps in-flight argon2 work", async () => {
    const hashed = await hashPassword("pw");
    let peak = 0;
    const watcher = setInterval(() => {
      peak = Math.max(peak, argon2Load().inFlight);
    }, 1);
    try {
      const verifies = Promise.all(Array.from({ length: 12 }, () => verifyPassword(hashed, "pw")));
      // hashing for account administration has its own pool: never queued behind sign-ins
      const adminHash = hashPassword("new-admin-password");
      expect(argon2Load().hashing.inFlight).toBe(1);
      await expect(adminHash).resolves.toMatch(/^\$argon2id\$/);
      const results = await verifies;
      expect(results.every(Boolean)).toBe(true);
    } finally {
      clearInterval(watcher);
    }
    expect(peak).toBeLessThanOrEqual(ARGON2_MAX_IN_FLIGHT);
    expect(argon2Load()).toEqual({ inFlight: 0, queued: 0, hashing: { inFlight: 0, queued: 0 } });
  });
});

describe("D15 per-request overhead", () => {
  it("touches token last_used_at at most once per interval", async () => {
    const db = dbCtx.handle.db;
    const admin = await db
      .selectFrom("users")
      .select("id")
      .where("username", "=", "admin")
      .executeTakeFirstOrThrow();
    const issued = await issueToken(db, {
      userId: admin.id,
      name: "d15",
      scopes: ["compat:radarr"],
    });
    expect(await validateToken(db, issued.raw, "compat:radarr")).not.toBeNull();
    const first = (
      await db
        .selectFrom("api_tokens")
        .select("last_used_at")
        .where("id", "=", issued.id)
        .executeTakeFirstOrThrow()
    ).last_used_at;
    expect(first).not.toBeNull();
    await sleep(5);
    await validateToken(db, issued.raw, "compat:radarr");
    const second = (
      await db
        .selectFrom("api_tokens")
        .select("last_used_at")
        .where("id", "=", issued.id)
        .executeTakeFirstOrThrow()
    ).last_used_at;
    expect(second).toBe(first);
    const old = new Date(Date.now() - TOKEN_TOUCH_INTERVAL_MS - 1000).toISOString();
    await db
      .updateTable("api_tokens")
      .set({ last_used_at: old })
      .where("id", "=", issued.id)
      .execute();
    await validateToken(db, issued.raw, "compat:radarr");
    const third = (
      await db
        .selectFrom("api_tokens")
        .select("last_used_at")
        .where("id", "=", issued.id)
        .executeTakeFirstOrThrow()
    ).last_used_at;
    expect(third).not.toBe(old);
  });

  it("caches hot settings briefly, per Db, and invalidates on write", async () => {
    const db = dbCtx.handle.db;
    const key = "d15.test.setting";
    const write = (value: string) =>
      db
        .insertInto("app_settings")
        .values({ key, value, updated_at: new Date().toISOString() })
        .onConflict((c) => c.column("key").doUpdateSet({ value }))
        .execute();
    let now = 1_000_000;
    await write("a");
    expect(await cachedSetting(db, key, () => now)).toBe("a");
    await write("b");
    expect(await cachedSetting(db, key, () => now)).toBe("a"); // within TTL
    now += SETTING_CACHE_TTL_MS + 1;
    expect(await cachedSetting(db, key, () => now)).toBe("b"); // expired
    await write("c");
    invalidateCachedSetting(key);
    expect(await cachedSetting(db, key, () => now)).toBe("c"); // invalidated
  });

  it("an MFA policy write is visible to the cached per-request read immediately", async () => {
    const service = new MfaPolicyService(dbCtx.handle.db);
    expect(await service.getCached()).toBe("optional");
    await service.set("admins");
    try {
      expect(await service.getCached()).toBe("admins");
    } finally {
      await service.set("optional");
    }
    expect(await service.getCached()).toBe("optional");
  });
});

describe("D16 SSE fan-out limits", () => {
  it("caps concurrent /events/stream connections per user and frees the slot on disconnect", async () => {
    const controllers: AbortController[] = [];
    const open = async () => {
      const controller = new AbortController();
      controllers.push(controller);
      return fetch(`${baseUrl}/api/v1/events/stream`, {
        headers: { cookie: adminCookie },
        signal: controller.signal,
      });
    };
    try {
      for (let i = 0; i < 8; i++) expect((await open()).status).toBe(200);
      const refused = await open();
      expect(refused.status).toBe(429);
      expect(((await refused.json()) as { code: string }).code).toBe("RATE_LIMITED");
      controllers[0]!.abort();
      let reopened = 0;
      for (let i = 0; i < 40 && reopened !== 200; i++) {
        await sleep(25);
        const next = await open();
        reopened = next.status;
        if (reopened !== 200) await next.body?.cancel();
      }
      expect(reopened).toBe(200);
    } finally {
      for (const controller of controllers) controller.abort();
    }
    expect(runtime.engine.changes.getMaxListeners()).toBeGreaterThan(10);
    expect(runtime.events.live.getMaxListeners()).toBeGreaterThan(10);
  });

  it("destroys the socket of a client that stops reading once its buffer passes the cap", async () => {
    const { port } = app.server.address() as net.AddressInfo;
    const serverSide = new Map<number, net.Socket>();
    const track = (conn: net.Socket) => {
      if (conn.remotePort) serverSide.set(conn.remotePort, conn);
    };
    app.server.on("connection", track);
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => undefined);
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    // a client that sends the request and then never reads a byte
    socket.write(
      [
        "GET /api/v1/events/stream HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        `Cookie: ${adminCookie}`,
        "",
        "",
      ].join(String.fromCharCode(13, 10))
    );
    socket.pause();
    try {
      let server: net.Socket | undefined;
      for (let i = 0; i < 50 && !server; i++) {
        await sleep(20);
        server = serverSide.get(socket.localPort!);
      }
      expect(server).toBeDefined();
      await sleep(100); // let the stream open and subscribe
      const big = "x".repeat(64 * 1024);
      for (let i = 0; i < 400 && !server!.destroyed; i++) {
        runtime.events.live.emit("event", {
          id: `d16-flood-${i}`,
          type: "d16.flood",
          resourceRef: null,
          correlationId: null,
          payload: { big },
          occurredAt: new Date().toISOString(),
        });
        if (i % 20 === 19) await sleep(10);
      }
      for (let i = 0; i < 100 && !server!.destroyed; i++) await sleep(20);
      // the server released the socket although the client never read (end() alone would not)
      expect(server!.destroyed).toBe(true);
    } finally {
      app.server.off("connection", track);
      socket.destroy();
    }
  });
});

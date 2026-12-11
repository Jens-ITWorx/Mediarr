import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { HttpRequester, SafeRequestOptions } from "@mediarr/networking";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

/**
 * Master TODO 330 — Web Push at the API boundary: the global switch is admin-only, subscriptions are
 * the caller's own, the private key / endpoint / keys never come back out, invalid endpoints are
 * refused, and the routes stay closed under deny-all like every other notification setting.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let adminCookie: string;
let viewerCookie: string;
let operatorCookie: string;
const pushed: { url: string; options: SafeRequestOptions }[] = [];
const fakePushService: HttpRequester = {
  async request(rawUrl, options = {}) {
    pushed.push({ url: String(rawUrl), options });
    return { statusCode: 201, headers: {}, body: Buffer.alloc(0), url: String(rawUrl), text: () => "", json: () => null };
  },
};

const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${res.cookies.find((c) => c.name === "mediarr_session")!.value}`;
const call = (cookie: string, method: "GET" | "PUT" | "POST" | "DELETE", url: string, payload?: object) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });

function device(endpoint = `https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString("hex")}`) {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  return {
    subscription: {
      endpoint,
      expirationTime: null,
      keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
    },
    label: "Firefox on Linux",
  };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-webpush-api-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, masterKey: "web-push-api-master-key-32-chars!!", webPushHttp: fakePushService });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  adminCookie = cookieOf(setup);
  for (const [username, role] of [["viewer", "user"], ["operator", "operator"]] as const)
    await createUser(dbCtx.handle.db, { username, password: `correct-horse-${username}`, role });
  const login = (username: string) =>
    app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username, password: `correct-horse-${username}` } });
  viewerCookie = cookieOf(await login("viewer"));
  operatorCookie = cookieOf(await login("operator"));
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Web Push API", () => {
  it("is off by default with no key until an admin enables it", async () => {
    const res = await call(viewerCookie, "GET", "/notifications/webpush");
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ enabled: false, publicKey: null, canSubscribe: false });
    expect(await dbCtx.handle.db.selectFrom("web_push_vapid").selectAll().execute()).toHaveLength(0);
  });

  it("only an admin may switch Web Push on or off", async () => {
    expect((await call(viewerCookie, "PUT", "/notifications/webpush", { enabled: true })).statusCode).toBe(403);
    expect((await call(operatorCookie, "PUT", "/notifications/webpush", { enabled: true })).statusCode).toBe(403);
    expect((await call(adminCookie, "PUT", "/notifications/webpush", { enabled: true, contact: "ftp://x" })).statusCode).toBe(400);
    const res = await call(adminCookie, "PUT", "/notifications/webpush", { enabled: true, contact: "mailto:owner@example.com" });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json<{ enabled: boolean; publicKey: string; contact: string }>();
    expect(body.enabled).toBe(true);
    expect(Buffer.from(body.publicKey, "base64url").length).toBe(65);
    expect(body.contact).toBe("mailto:owner@example.com");

    const stored = await dbCtx.handle.db.selectFrom("web_push_vapid").selectAll().executeTakeFirstOrThrow();
    expect(stored.private_key.startsWith("enc:v1:")).toBe(true);
    for (const cookie of [adminCookie, viewerCookie]) {
      const status = await call(cookie, "GET", "/notifications/webpush");
      expect(status.body).not.toContain(stored.private_key);
      expect(status.body).not.toMatch(/"d"\s*:/);
      expect(status.json().publicKey).toBe(stored.public_key);
    }
    expect((await call(viewerCookie, "GET", "/notifications/webpush")).json().canSubscribe).toBe(false);
    expect((await call(adminCookie, "GET", "/notifications/webpush")).json().canSubscribe).toBe(true);
    // the channel shows up as a routable notification target without leaking anything
    const targets = await call(adminCookie, "GET", "/notifications/targets");
    expect(targets.json().targets.map((t: { kind: string }) => t.kind)).toContain("webpush");
  });

  it("subscribes the caller's device, refuses invalid endpoints and never returns endpoint or keys", async () => {
    for (const endpoint of ["http://fcm.googleapis.com/x", "https://10.1.2.3/push", "https://localhost/push"]) {
      const res = await call(adminCookie, "POST", "/notifications/webpush/subscriptions", device(endpoint));
      expect(res.statusCode, endpoint).toBe(400);
    }
    const badKeys = device();
    badKeys.subscription.keys.auth = randomBytes(4).toString("base64url");
    expect((await call(adminCookie, "POST", "/notifications/webpush/subscriptions", badKeys)).statusCode).toBe(400);

    // the role that cannot see notifications in the app cannot subscribe
    expect((await call(viewerCookie, "POST", "/notifications/webpush/subscriptions", device())).statusCode).toBe(403);
    expect((await call(operatorCookie, "POST", "/notifications/webpush/subscriptions", device())).statusCode).toBe(403);
    expect((await call(viewerCookie, "POST", "/notifications/webpush/test")).statusCode).toBe(403);

    const mine = device("https://fcm.googleapis.com/fcm/send/the-secret-device-token");
    const created = await call(adminCookie, "POST", "/notifications/webpush/subscriptions", mine);
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json<{ id: string }>().id;
    const list = await call(adminCookie, "GET", "/notifications/webpush/subscriptions");
    expect(list.statusCode).toBe(200);
    expect(list.json().subscriptions).toEqual([
      expect.objectContaining({ id, label: "Firefox on Linux", pushService: "fcm.googleapis.com" }),
    ]);
    expect(list.body).not.toContain("the-secret-device-token");
    expect(list.body).not.toContain(mine.subscription.keys.p256dh);
    expect(list.body).not.toContain(mine.subscription.keys.auth);

    // another user sees none of it and cannot remove it
    expect((await call(viewerCookie, "GET", "/notifications/webpush/subscriptions")).json().subscriptions).toEqual([]);
    expect((await call(viewerCookie, "DELETE", `/notifications/webpush/subscriptions/${id}`)).statusCode).toBe(404);
    expect((await call(adminCookie, "DELETE", `/notifications/webpush/subscriptions/${id}`)).statusCode).toBe(200);
    expect((await call(adminCookie, "GET", "/notifications/webpush/subscriptions")).json().subscriptions).toEqual([]);
  });

  it("routes a real notification event through the Outbox to subscribed devices (never an adult one)", async () => {
    const created = await call(adminCookie, "POST", "/notifications/webpush/subscriptions", device("https://fcm.googleapis.com/fcm/send/e2e"));
    expect(created.statusCode).toBe(201);
    pushed.length = 0;
    await runtime.events.append("grab.failed", { resourceRef: "movie:e2e", payload: { reason: "no client" } });
    await runtime.outbox.dispatchOnce();
    expect(pushed.map((p) => p.url)).toEqual(["https://fcm.googleapis.com/fcm/send/e2e"]);
    expect(pushed[0]!.options.headers?.["content-encoding"]).toBe("aes128gcm");
    expect(pushed[0]!.options.headers?.authorization).toMatch(/^vapid t=/);
    const sub = await call(adminCookie, "GET", "/notifications/webpush/subscriptions");
    expect(sub.json().subscriptions[0].lastSuccessAt).not.toBeNull();

    pushed.length = 0;
    await runtime.events.append("grab.failed", { resourceRef: "adult-scene:e2e", payload: { reason: "no client" } });
    await runtime.outbox.dispatchOnce();
    expect(pushed).toEqual([]);
    await call(adminCookie, "DELETE", `/notifications/webpush/subscriptions/${created.json().id}`);
  });

  it("deny-all closes subscribing and the global switch (503), like other notification settings", async () => {
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((c) => c.column("key").doUpdateSet({ value: "1", updated_at: nowIso() }))
      .execute();
    try {
      for (const [method, url, payload] of [
        ["PUT", "/notifications/webpush", { enabled: false }],
        ["POST", "/notifications/webpush/subscriptions", device()],
        ["POST", "/notifications/webpush/test", undefined],
      ] as const) {
        const res = await call(adminCookie, method, url, payload);
        expect(res.statusCode, `${method} ${url}`).toBe(503);
      }
    } finally {
      await dbCtx.handle.db
        .updateTable("app_settings")
        .set({ value: "0", updated_at: nowIso() })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
    }
  });

  it("disabling refuses new subscriptions and hides the public key", async () => {
    expect((await call(adminCookie, "PUT", "/notifications/webpush", { enabled: false })).statusCode).toBe(200);
    expect((await call(adminCookie, "GET", "/notifications/webpush")).json()).toMatchObject({ enabled: false, publicKey: null });
    expect((await call(adminCookie, "POST", "/notifications/webpush/subscriptions", device())).statusCode).toBe(409);
    expect((await call(adminCookie, "POST", "/notifications/webpush/test")).statusCode).toBe(409);
  });
});

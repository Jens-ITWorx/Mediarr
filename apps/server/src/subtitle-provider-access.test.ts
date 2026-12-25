import type dns from "node:dns";
import { mkdtempSync, rmSync } from "node:fs";
import http, { type IncomingHttpHeaders } from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SafeHttpClient } from "@mediarr/networking";
import { openSubtitlesSessions, ProviderHealthRegistry } from "@mediarr/subtitles";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  buildSubtitleProvider,
  cookieExpiryState,
  cookieTokenExpiry,
  SubtitleProviderHttp,
  testSubtitleProvider,
} from "./services/subtitleProviderAccess.js";
import { HealthCoach } from "./services/operations.js";

/**
 * Master TODO 186 (owner decision 2026-10-28) — per-provider proxy and cookie access. Secrets are
 * sealed and never returned; the cookie only reaches the provider's own origin; a browser check is
 * reported and cooled down, never solved (no anti-captcha integration, deliberately).
 */

const MASTER_KEY = "subtitle-provider-access-master-key-32+";
const COOKIE_VALUE = "cf_clearance=SECRET-CLEARANCE-123; sid=SESSION-XYZ";
const PROXY_PASSWORD = "PROXY-PASSWORD-987";
const ADMIN_PASSWORD = "correct-horse-battery";

let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let admin: string, viewer: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-subaccess-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp, masterKey: MASTER_KEY });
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
    payload: { username: "admin", password: ADMIN_PASSWORD },
  });
  admin = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const created = await app.inject({
    method: "POST",
    url: "/api/v1/admin/users",
    headers: { cookie: admin },
    payload: {
      username: "viewer",
      password: "viewer-password-1",
      role: "user",
      adminPassword: ADMIN_PASSWORD,
    },
  });
  expect(created.statusCode, created.body).toBe(201);
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "viewer", password: "viewer-password-1" },
  });
  viewer = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
}, 120_000);

afterAll(async () => {
  await app.close();
  await runtime.stop();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const put = (key: string, payload: Record<string, unknown>, cookie = admin) =>
  app.inject({
    method: "PUT",
    url: `/api/v1/subtitles/providers/${key}`,
    headers: { cookie },
    payload,
  });
const getProviders = (cookie = admin) =>
  app.inject({ url: "/api/v1/subtitles/providers", headers: { cookie } });
type ProviderView = {
  key: string;
  access: {
    proxy: { url?: string; authConfigured?: boolean; configured?: boolean } | null;
    cookie: { configured: boolean; updatedAt?: string | null };
  };
  status: { state: string; challenge: unknown };
};
const view = async (key: string, cookie = admin) =>
  getProviders(cookie)
    .then((r) => r.json() as { providers: ProviderView[] })
    .then((body) => body.providers.find((p) => p.key === key)!);

describe("provider access settings", () => {
  it("seals the cookie and proxy credentials and never returns them", async () => {
    const saved = await put("podnapisi", {
      enabled: true,
      priority: 5,
      proxy: { url: `socks5://alice:${PROXY_PASSWORD}@proxy.example:1080` },
      cookie: `Cookie: ${COOKIE_VALUE}`,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.body).not.toContain("SECRET-CLEARANCE");
    expect(saved.body).not.toContain(PROXY_PASSWORD);

    const list = await getProviders();
    expect(list.body).not.toContain("SECRET-CLEARANCE");
    expect(list.body).not.toContain("SESSION-XYZ");
    expect(list.body).not.toContain(PROXY_PASSWORD);
    expect(list.body).not.toContain("alice");
    const podnapisi = await view("podnapisi");
    expect(podnapisi.access.proxy).toEqual({
      url: "socks5://proxy.example:1080",
      authConfigured: true,
    });
    expect(podnapisi.access.cookie.configured).toBe(true);
    expect(Date.parse(podnapisi.access.cookie.updatedAt!)).toBeGreaterThan(0);

    // sealed at rest: neither the cookie nor the proxy password is stored in plaintext
    const row = await dbCtx.handle.db
      .selectFrom("subtitle_providers")
      .select("settings")
      .where("kind", "=", "podnapisi")
      .executeTakeFirstOrThrow();
    expect(row.settings).not.toContain("SECRET-CLEARANCE");
    expect(row.settings).not.toContain(PROXY_PASSWORD);
    expect(row.settings).toContain("socks5://proxy.example:1080");
  });

  it("shows a non-admin only that access is configured", async () => {
    const body = (await getProviders(viewer)).body;
    expect(body).not.toContain("proxy.example");
    expect(body).not.toContain("SECRET-CLEARANCE");
    const podnapisi = await view("podnapisi", viewer);
    expect(podnapisi.access).toEqual({ proxy: { configured: true }, cookie: { configured: true } });
  });

  it("keeps, replaces and clears proxy and cookie independently", async () => {
    // re-saving without proxy/cookie keeps both
    expect((await put("podnapisi", { enabled: true, priority: 6 })).statusCode).toBe(200);
    let podnapisi = await view("podnapisi");
    expect(podnapisi.access.proxy).toEqual({
      url: "socks5://proxy.example:1080",
      authConfigured: true,
    });
    expect(podnapisi.access.cookie.configured).toBe(true);
    // the same redacted URL keeps the stored credentials
    expect(
      (
        await put("podnapisi", {
          enabled: true,
          priority: 6,
          proxy: { url: "socks5://proxy.example:1080" },
        })
      ).statusCode
    ).toBe(200);
    expect((await view("podnapisi")).access.proxy?.authConfigured).toBe(true);
    // a different proxy does not inherit them
    expect(
      (
        await put("podnapisi", {
          enabled: true,
          priority: 6,
          proxy: { url: "http://other-proxy.example:3128" },
        })
      ).statusCode
    ).toBe(200);
    expect((await view("podnapisi")).access.proxy).toEqual({
      url: "http://other-proxy.example:3128",
      authConfigured: false,
    });
    // clear both
    expect(
      (await put("podnapisi", { enabled: true, priority: 6, proxy: null, cookie: "" })).statusCode
    ).toBe(200);
    podnapisi = await view("podnapisi");
    expect(podnapisi.access.proxy).toBeNull();
    expect(podnapisi.access.cookie).toEqual({ configured: false, updatedAt: null, expiresAt: null, expirySource: null });
  });

  it("ST075: reads a token expiry from the cookie, lets an admin set the date and warns a day ahead", async () => {
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const exp = Math.floor(Date.parse("2030-01-02T03:04:05Z") / 1000);
    const token = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ exp })}.c2ln`;
    expect(cookieTokenExpiry(`sid=plain; auth=${token}`)).toBe("2030-01-02T03:04:05.000Z");
    expect(cookieTokenExpiry("sid=a.b.c; other=value")).toBeNull();

    expect((await put("podnapisi", { enabled: true, priority: 6, cookie: `auth=${token}` })).statusCode).toBe(200);
    let cookie = (await view("podnapisi")).access.cookie as Record<string, unknown>;
    expect(cookie).toMatchObject({ configured: true, expiresAt: "2030-01-02T03:04:05.000Z", expirySource: "token" });
    // the expiry is a readable date, the cookie stays sealed
    const row = await dbCtx.handle.db.selectFrom("subtitle_providers").select("settings").where("kind", "=", "podnapisi").executeTakeFirstOrThrow();
    expect(row.settings).toContain("2030-01-02T03:04:05.000Z");
    expect(row.settings).not.toContain(token);

    const soon = new Date(Date.now() + 6 * 3600_000).toISOString();
    expect((await put("podnapisi", { enabled: true, priority: 6, cookieExpiresAt: soon })).statusCode).toBe(200);
    cookie = (await view("podnapisi")).access.cookie as Record<string, unknown>;
    expect(cookie).toMatchObject({ expiresAt: soon, expirySource: "operator" });
    // a non-admin still learns only that a cookie exists
    expect((await view("podnapisi", viewer)).access.cookie).toEqual({ configured: true });

    const diagnoses = await new HealthCoach(dbCtx.handle.db).diagnose();
    expect(diagnoses.find((d) => d.id === "subtitle-cookie-expiry:podnapisi")?.problem).toContain("within a day");

    expect((await put("podnapisi", { enabled: true, priority: 6, cookieExpiresAt: null })).statusCode).toBe(200);
    expect(((await view("podnapisi")).access.cookie as Record<string, unknown>).expiresAt).toBeNull();
    expect((await new HealthCoach(dbCtx.handle.db).diagnose()).some((d) => d.id.startsWith("subtitle-cookie-expiry:"))).toBe(false);
    expect((await put("podnapisi", { enabled: true, priority: 6, cookieExpiresAt: "tomorrow" })).statusCode).toBe(400);

    const now = new Date("2030-01-01T00:00:00Z");
    expect(cookieExpiryState(null, now)).toBe("unknown");
    expect(cookieExpiryState("2030-01-03T00:00:00Z", now)).toBe("ok");
    expect(cookieExpiryState("2030-01-01T20:00:00Z", now)).toBe("soon");
    expect(cookieExpiryState("2029-12-31T00:00:00Z", now)).toBe("expired");
  });

  it("validates proxy and cookie input", async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ proxy: { url: "ftp://proxy.example" } }, /not supported/],
      [{ proxy: { url: "http://proxy.example/path" } }, /without a path/],
      [{ proxy: { url: "http://proxy.example:3128", password: "x" } }, /needs a username/],
      [{ cookie: "a=1\r\nX-Injected: yes" }, /single line/],
      [{ cookie: "no-equals-sign" }, /name=value/],
    ];
    for (const [extra, message] of cases) {
      const res = await put("gestdown", { enabled: false, priority: 1, ...extra });
      expect(res.statusCode, JSON.stringify(extra)).toBe(400);
      expect(res.json().message).toMatch(message);
    }
    expect(
      (
        await put("gestdown", {
          enabled: false,
          priority: 1,
          proxy: { url: "socks4://x" },
          extra: 1,
        })
      ).statusCode
    ).toBe(400);
  });

  it("stores an OpenSubtitles account sealed, never returns it and hands it to the adapter's login", async () => {
    // audit 2026-12-24, finding 2
    const ACCOUNT_PASSWORD = "OS-ACCOUNT-PASSWORD-55";
    const ACCOUNT_USER = "os-account-holder";
    // later tests expect OpenSubtitles unconfigured: the row this test creates goes again
    onTestFinished(async () => {
      await dbCtx.handle.db.deleteFrom("subtitle_providers").where("kind", "=", "opensubtitles").execute();
    });
    const saved = await put("opensubtitles", {
      enabled: false, priority: 0, apiKey: "os-api-key",
      account: { username: ACCOUNT_USER, password: ACCOUNT_PASSWORD },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    const list = await getProviders();
    expect(list.body).not.toContain(ACCOUNT_PASSWORD);
    expect(list.body).not.toContain(ACCOUNT_USER);
    const listed = (list.json() as { providers: (ProviderView & { optionalAccount?: boolean; access: { account?: unknown } })[] })
      .providers.find((provider) => provider.key === "opensubtitles")!;
    expect(listed.optionalAccount).toBe(true);
    expect(listed.access.account).toEqual({ configured: true });
    expect(((await view("opensubtitles", viewer)).access as { account?: unknown }).account).toBeUndefined();
    const stored = async () => (await dbCtx.handle.db.selectFrom("subtitle_providers").select(["kind", "settings"])
      .where("kind", "=", "opensubtitles").executeTakeFirstOrThrow());
    expect((await stored()).settings).not.toContain(ACCOUNT_PASSWORD);
    expect((await stored()).settings).not.toContain(ACCOUNT_USER);

    // the same username without a password keeps the stored password; a new one needs it
    expect((await put("opensubtitles", { enabled: false, priority: 0, account: { username: ACCOUNT_USER } })).statusCode).toBe(200);
    const missing = await put("opensubtitles", { enabled: false, priority: 0, account: { username: "someone-else" } });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().message).toMatch(/password/);
    // a provider without accounts refuses one
    const unsupported = await put("gestdown", { enabled: false, priority: 1, account: { username: "x", password: "y" } });
    expect(unsupported.statusCode).toBe(400);
    expect(unsupported.json().message).toMatch(/does not take an account/);

    // the built adapter logs in with exactly the stored account
    const requests: { url: string; body: string | null }[] = [];
    const fake = {
      request: async (rawUrl: string | URL, options: { body?: string | Buffer } = {}) => {
        requests.push({ url: String(rawUrl), body: typeof options.body === "string" ? options.body : null });
        const body = Buffer.from(String(rawUrl).endsWith("/login")
          ? JSON.stringify({ token: "account-token", base_url: "api.opensubtitles.com" })
          : JSON.stringify({ data: [] }));
        return { statusCode: 200, headers: { "content-type": "application/json" }, body, url: String(rawUrl),
          text: () => body.toString(), json: () => JSON.parse(body.toString()) as unknown };
      },
    };
    const built = await buildSubtitleProvider(await stored(), runtime.secretBox,
      new SubtitleProviderHttp(fake, { allowPrivateHosts: [] } as never));
    try {
      await built!.adapter.search({ mediaTitle: "Show", languages: ["en"] });
    } finally {
      openSubtitlesSessions.clear();
    }
    expect(requests[0]!.url).toBe("https://api.opensubtitles.com/api/v1/login");
    expect(JSON.parse(requests[0]!.body!)).toEqual({ username: ACCOUNT_USER, password: ACCOUNT_PASSWORD });

    // null removes it
    expect((await put("opensubtitles", { enabled: false, priority: 0, account: null })).statusCode).toBe(200);
    expect(((await view("opensubtitles")).access as { account?: unknown }).account).toEqual({ configured: false });
  });

  it("is admin-only and closed while observe mode is on", async () => {
    expect(
      (await put("gestdown", { enabled: false, priority: 1, cookie: "a=1" }, viewer)).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/subtitles/providers/gestdown/test",
          headers: { cookie: viewer },
        })
      ).statusCode
    ).toBe(403);
    await runtime.mode.setObserve(true);
    try {
      expect([403, 503]).toContain(
        (await put("gestdown", { enabled: false, priority: 1, cookie: "a=1" })).statusCode
      );
      const gated = await app.inject({
        method: "POST",
        url: "/api/v1/subtitles/providers/gestdown/test",
        headers: { cookie: admin },
      });
      expect(gated.statusCode).toBe(503);
      expect(gated.json().code).toBe("EFFECT_DENIED");
    } finally {
      await runtime.mode.setObserve(false);
    }
    expect((await view("gestdown")).access.cookie.configured).toBe(false);
  });

  it("reports an unconfigured provider from the test action and 404s an unknown one", async () => {
    const unknown = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/providers/nope/test",
      headers: { cookie: admin },
    });
    expect(unknown.statusCode).toBe(404);
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/providers/opensubtitles/test",
      headers: { cookie: admin },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: false, outcome: "not_configured" });
  });
});

describe("provider list status and unreadable settings", () => {
  it("returns the raw last error to admins only; others get a generic message per kind", async () => {
    const original = runtime.subtitleProviders.status;
    const raw = "Request to http://203.0.113.7:3128 failed: connect ECONNREFUSED 203.0.113.7:3128";
    const snapshot = (state: "error" | "cooling_down" | "challenge") => ({
      state,
      lastOutcome: state === "challenge" ? ("challenge" as const) : ("error" as const),
      lastError: raw,
      lastCheckedAt: "2026-10-28T10:00:00.000Z",
      cooldownUntil: state === "error" ? null : "2026-10-28T10:30:00.000Z",
      challenge:
        state === "challenge"
          ? { kind: "cloudflare" as const, detectedAt: "2026-10-28T10:00:00.000Z", guidance: "g" }
          : null,
    });
    try {
      for (const [state, generic] of [
        ["error", /last request to the provider failed/],
        ["cooling_down", /cooling down/],
        ["challenge", /browser check/],
      ] as const) {
        runtime.subtitleProviders.status = () => snapshot(state);
        const adminView = (await view("gestdown")) as ProviderView & { status: { lastError: string } };
        expect(adminView.status.lastError).toBe(raw);
        const userBody = (await getProviders(viewer)).body;
        expect(userBody).not.toContain("203.0.113.7");
        const userView = (await view("gestdown", viewer)) as ProviderView & { status: { lastError: string } };
        expect(userView.status.lastError, state).toMatch(generic);
        expect(userView.status.state).toBe(state);
      }
    } finally {
      runtime.subtitleProviders.status = original;
    }
  });

  it("never returns a sealed value when the stored settings cannot be opened", async () => {
    const { SecretBox } = await import("@mediarr/config");
    const other = new SecretBox("a-completely-different-master-key-32ch!!", []);
    await dbCtx.handle.db
      .insertInto("subtitle_providers")
      .values({
        id: "unreadable-os",
        name: "OpenSubtitles",
        kind: "opensubtitles",
        enabled: 0,
        priority: 0,
        created_at: nowIso(),
        settings: JSON.stringify({
          apiKey: other.encrypt("os-key"),
          cookie: other.encrypt("a=1"),
          cookieUpdatedAt: other.encrypt("2026-10-28T10:00:00.000Z"),
          proxyUrl: "http://proxy.example:3128",
          proxySecret: other.encrypt(JSON.stringify({ username: "u", password: "p" })),
        }),
      })
      .execute();
    try {
      const list = await getProviders();
      expect(list.statusCode).toBe(200);
      expect(list.body).not.toContain("enc:v1:");
      const os = await view("opensubtitles");
      expect(os.access.cookie).toEqual({ configured: true, updatedAt: null, expiresAt: null, expirySource: null });
      expect(os.access.proxy?.url).toBe("http://proxy.example:3128");
    } finally {
      await dbCtx.handle.db.deleteFrom("subtitle_providers").where("id", "=", "unreadable-os").execute();
    }
  });
});

describe("provider test through a proxy", () => {
  let upstream: http.Server;
  let proxy: http.Server;
  let proxyPort: number;
  let upstreamPort: number;
  const connects: string[] = [];
  const upstreamRequests: { url: string; headers: IncomingHttpHeaders }[] = [];

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      upstreamRequests.push({ url: req.url ?? "", headers: req.headers });
      res
        .writeHead(403, { "content-type": "text/html", server: "cloudflare" })
        .end(
          '<html><title>Just a moment...</title><script src="/cdn-cgi/challenge-platform/x"></script></html>'
        );
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    upstreamPort = (upstream.address() as AddressInfo).port;
    proxy = http.createServer();
    proxy.on("connect", (req, socket: net.Socket, head) => {
      connects.push(req.url ?? "");
      const target = net.connect(upstreamPort, "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        target.write(head);
        target.pipe(socket);
        socket.pipe(target);
      });
      target.on("error", () => socket.destroy());
      socket.on("error", () => target.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    proxyPort = (proxy.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise((r) => upstream.close(r));
    await new Promise((r) => proxy.close(r));
  });

  /** every provider name resolves "public"; the proxy tunnels it to the local fixture */
  const lookup = ((_host: string, options: unknown, callback: unknown) => {
    const cb = (typeof options === "function" ? options : callback) as (
      e: null,
      a: dns.LookupAddress[]
    ) => void;
    cb(null, [{ address: "93.184.216.34", family: 4 }]);
  }) as unknown as typeof dns.lookup;

  async function seed(settings: Record<string, unknown>) {
    const { sealSettings } = await import("./services/secret-fields.js");
    const { SecretBox } = await import("@mediarr/config");
    const ctx = await createSqliteTestDb();
    await ctx.handle.db
      .insertInto("subtitle_providers")
      .values({
        id: "p1",
        name: "Gestdown",
        kind: "gestdown",
        enabled: 1,
        priority: 0,
        created_at: nowIso(),
        settings: sealSettings(settings, new SecretBox(MASTER_KEY, [])),
      })
      .execute();
    return { ctx, secretBox: new SecretBox(MASTER_KEY, []) };
  }

  it("routes the probe through the proxy, sends the cookie to the provider host only, and reports the challenge", async () => {
    const { ctx, secretBox } = await seed({
      baseUrl: `http://provider.example:${upstreamPort}`,
      proxyUrl: `http://127.0.0.1:${proxyPort}`,
      cookie: COOKIE_VALUE,
    });
    const providerHttp = new SubtitleProviderHttp(
      new SafeHttpClient({ allowPrivateHosts: [] }),
      { allowPrivateHosts: ["127.0.0.1"] },
      { lookup, retries: 0 }
    );
    const health = new ProviderHealthRegistry();
    const lastTests = new Map<string, number>();
    try {
      const result = await testSubtitleProvider({
        key: "gestdown",
        db: ctx.handle.db,
        secretBox,
        http: providerHttp,
        health,
        lastTests,
      });
      expect(result).toMatchObject({
        ok: false,
        outcome: "challenge",
        proxy: { used: true, url: `http://127.0.0.1:${proxyPort}` },
        cookie: { configured: true },
        status: { state: "challenge", challenge: { kind: "cloudflare" } },
      });
      expect(result.message).toMatch(/refresh the cookie from your own signed-in browser session/);
      expect(JSON.stringify(result)).not.toContain("SECRET-CLEARANCE");
      expect(connects).toEqual([`provider.example:${upstreamPort}`]);
      // one request, not retried, carrying the cookie for the provider's own host
      expect(upstreamRequests).toHaveLength(1);
      expect(upstreamRequests[0]!.headers.cookie).toBe(COOKIE_VALUE);
      expect(upstreamRequests[0]!.headers.host).toBe(`provider.example:${upstreamPort}`);
      expect(health.isCoolingDown("gestdown")).toBe(true);

      // an immediate second test is refused rather than hammering the provider
      const again = await testSubtitleProvider({
        key: "gestdown",
        db: ctx.handle.db,
        secretBox,
        http: providerHttp,
        health,
        lastTests,
      });
      expect(again.outcome).toBe("rate_limited");
      expect(upstreamRequests).toHaveLength(1);
    } finally {
      await providerHttp.close();
      await ctx.cleanup();
    }
  });

  it("reports an unreachable proxy as a proxy error and a LAN proxy outside the allowlist as blocked", async () => {
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const deadPort = (closed.address() as AddressInfo).port;
    await new Promise((r) => closed.close(r));
    const { ctx, secretBox } = await seed({
      baseUrl: `http://provider.example:${upstreamPort}`,
      proxyUrl: `http://127.0.0.1:${deadPort}`,
    });
    const run = async (policy: string[]) => {
      const providerHttp = new SubtitleProviderHttp(
        new SafeHttpClient({ allowPrivateHosts: [] }),
        { allowPrivateHosts: policy },
        { lookup, retries: 0 }
      );
      try {
        return await testSubtitleProvider({
          key: "gestdown",
          db: ctx.handle.db,
          secretBox,
          http: providerHttp,
          health: new ProviderHealthRegistry(),
          lastTests: new Map(),
        });
      } finally {
        await providerHttp.close();
      }
    };
    try {
      const dead = await run(["127.0.0.1"]);
      expect(dead.outcome).toBe("proxy_error");
      expect(dead.message).toContain(`http://127.0.0.1:${deadPort}`);
      const blocked = await run([]);
      expect(blocked.outcome).toBe("blocked");
      expect(blocked.message).toMatch(/MEDIARR_ALLOW_PRIVATE_HOSTS/);
    } finally {
      await ctx.cleanup();
    }
  });
});

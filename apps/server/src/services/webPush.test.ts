import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createDecipheriv,
  createHash,
  createECDH,
  createHmac,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
} from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SecretBox } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  HttpRequestError,
  SafeHttpClient,
  type HttpRequester,
  type SafeRequestOptions,
} from "@mediarr/networking";
import { setAdultEnabled } from "./adultScope.js";
import { createUser } from "./users.js";
import {
  MAX_PLAINTEXT_BYTES,
  MAX_SUBSCRIPTIONS_PER_USER,
  WEB_PUSH_TARGET_ID,
  createWebPushHttpClient,
  WebPushService,
  encryptPushPayload,
  generateVapidKeys,
  validatePushEndpoint,
  validatePushKeys,
  vapidJwt,
  titleFirstPushTitle,
} from "./webPush.js";
import { resourceLabels } from "../routes/blocklist.js";

describe("push titles lead with the media title (SN094)", () => {
  it("puts the title before the event and keeps the event alone without one", () => {
    expect(titleFirstPushTitle("Dune (2021)", "Import completed")).toBe("Dune (2021) · Import completed");
    expect(titleFirstPushTitle("  Severance   S01E02 ", "Import failed")).toBe("Severance S01E02 · Import failed");
    expect(titleFirstPushTitle(null, "Import completed")).toBe("Import completed");
    expect(titleFirstPushTitle("", "Attention")).toBe("Attention");
    expect(titleFirstPushTitle("Dune", "Dune · already named")).toBe("Dune · already named");
    expect(titleFirstPushTitle("x".repeat(300), "E").length).toBeLessThan(130);
  });
  it("never resolves a title for a private or unknown reference", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const labels = await resourceLabels(ctx.handle.db, ["adult-scene:abc", "attention:1", "movie:missing"]);
      expect(labels.size).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });
});

/** Master TODO 330 — Web Push primitives (RFC 8291 / RFC 8292) and the delivery privacy boundary. */

// -- independent RFC 8291 decryption (HMAC-based HKDF written out, not the implementation's) ------
const hmac = (key: Buffer, data: Buffer): Buffer => createHmac("sha256", key).update(data).digest();
const expand = (prk: Buffer, info: Buffer, length: number): Buffer =>
  hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, length);

function decryptPush(body: Buffer, uaPrivate: ReturnType<typeof createECDH>, authSecret: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  expect(rs).toBe(4096);
  expect(ciphertext.length).toBeLessThanOrEqual(rs);
  const uaPublic = uaPrivate.getPublicKey();
  const ecdhSecret = uaPrivate.computeSecret(asPublic);
  const prkKey = hmac(authSecret, ecdhSecret);
  const ikm = expand(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32);
  const prk = hmac(salt, ikm);
  const cek = expand(prk, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = expand(prk, Buffer.from("Content-Encoding: nonce\0"), 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
  expect(padded[padded.length - 1]).toBe(0x02); // last-record delimiter
  return padded.subarray(0, padded.length - 1);
}

function browserKeys() {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16);
  return { ua, auth, p256dh: ua.getPublicKey().toString("base64url"), authB64: auth.toString("base64url") };
}

describe("VAPID keys and JWT (RFC 8292)", () => {
  it("generates a P-256 key pair whose public half is a 65-byte uncompressed point", () => {
    const keys = generateVapidKeys();
    const point = Buffer.from(keys.publicKey, "base64url");
    expect(point.length).toBe(65);
    expect(point[0]).toBe(0x04);
    expect(keys.privateJwk.d).toBeTruthy();
    expect(keys.publicKey).not.toContain(keys.privateJwk.d!);
  });

  it("signs ES256 with aud = push-service origin, exp within 24 h and a sub", () => {
    const keys = generateVapidKeys();
    const now = Math.floor(Date.now() / 1000);
    const jwt = vapidJwt(keys.privateJwk, "https://fcm.googleapis.com", "mailto:owner@example.com", now);
    const [header, claims, signature] = jwt.split(".") as [string, string, string];
    expect(JSON.parse(Buffer.from(header, "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
    const body = JSON.parse(Buffer.from(claims, "base64url").toString()) as { aud: string; exp: number; sub: string };
    expect(body.aud).toBe("https://fcm.googleapis.com");
    expect(body.sub).toBe("mailto:owner@example.com");
    expect(body.exp).toBeGreaterThan(now);
    expect(body.exp - now).toBeLessThanOrEqual(24 * 60 * 60);
    const { d: _d, ...publicJwk } = keys.privateJwk;
    const ok = verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: createPublicKey({ key: publicJwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url")
    );
    expect(ok).toBe(true);
  });
});

describe("payload encryption (RFC 8291 aes128gcm)", () => {
  it("round-trips: the subscription's private key decrypts what Mediarr encrypted", () => {
    const { ua, auth } = browserKeys();
    const plaintext = Buffer.from(JSON.stringify({ title: "Grab failed", body: "Retrying", url: "/activity" }));
    const body = encryptPushPayload({ uaPublic: ua.getPublicKey(), authSecret: auth, plaintext });
    expect(decryptPush(body, ua, auth).toString()).toBe(plaintext.toString());
    // a fresh ephemeral key and salt per message
    const again = encryptPushPayload({ uaPublic: ua.getPublicKey(), authSecret: auth, plaintext });
    expect(again.subarray(0, 16).equals(body.subarray(0, 16))).toBe(false);
  });

  it("fails authentication with a different auth secret and refuses oversized payloads", () => {
    const { ua, auth } = browserKeys();
    const body = encryptPushPayload({ uaPublic: ua.getPublicKey(), authSecret: auth, plaintext: Buffer.from("x") });
    expect(() => decryptPush(body, ua, randomBytes(16))).toThrow();
    expect(() =>
      encryptPushPayload({ uaPublic: ua.getPublicKey(), authSecret: auth, plaintext: Buffer.alloc(MAX_PLAINTEXT_BYTES + 1) })
    ).toThrow(/exceeds/);
    const max = encryptPushPayload({ uaPublic: ua.getPublicKey(), authSecret: auth, plaintext: Buffer.alloc(MAX_PLAINTEXT_BYTES) });
    expect(max.length).toBeLessThanOrEqual(4096);
  });
});

describe("subscription validation", () => {
  it("accepts https public endpoints only", () => {
    expect(validatePushEndpoint("https://fcm.googleapis.com/fcm/send/abc").hostname).toBe("fcm.googleapis.com");
    for (const bad of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://10.0.0.5/push",
      "https://127.0.0.1/push",
      "https://[::1]/push",
      "https://192.168.1.10/push",
      "https://localhost/push",
      "https://tower/push",
      "https://user:pw@push.example.com/x",
      "not a url",
    ])
      expect(() => validatePushEndpoint(bad), bad).toThrow();
  });

  it("checks p256dh is a P-256 point and auth is 16 bytes", () => {
    const { p256dh, authB64 } = browserKeys();
    expect(validatePushKeys({ p256dh, auth: authB64 }).authSecret.length).toBe(16);
    expect(() => validatePushKeys({ p256dh, auth: randomBytes(8).toString("base64url") })).toThrow();
    expect(() => validatePushKeys({ p256dh: randomBytes(33).toString("base64url"), auth: authB64 })).toThrow();
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
    expect(() => validatePushKeys({ p256dh: offCurve, auth: authB64 })).toThrow(/P-256/);
  });
});

// -- delivery ----------------------------------------------------------------------------------

class FakePushHttp implements HttpRequester {
  calls: { url: string; options: SafeRequestOptions }[] = [];
  status = new Map<string, number>();
  async request(rawUrl: string | URL, options: SafeRequestOptions = {}) {
    const url = String(rawUrl);
    this.calls.push({ url, options });
    const code = this.status.get(url) ?? 201;
    if (code >= 400) throw new HttpRequestError(`HTTP ${code} from ${url}`, url, code);
    const body = Buffer.alloc(0);
    return { statusCode: code, headers: {}, body, url, text: () => "", json: () => null };
  }
}

describe("WebPushService delivery", () => {
  let ctx: TestDbContext;
  let http: FakePushHttp;
  let push: WebPushService;
  const box = new SecretBox("web-push-test-master-key-32-chars!!");
  let admin: string, adultAdmin: string, viewer: string;
  const devices = new Map<string, ReturnType<typeof browserKeys>>();

  const db = () => ctx.handle.db;
  const subscribe = async (userId: string, endpoint: string) => {
    const keys = browserKeys();
    devices.set(endpoint, keys);
    return push.subscribe(userId, { endpoint, keys: { p256dh: keys.p256dh, auth: keys.authB64 } }, "Test device");
  };
  const incident = async (overrides: Record<string, unknown> = {}) => {
    const id = randomUUID();
    await db()
      .insertInto("notification_incidents")
      .values({
        id,
        fingerprint: randomUUID(),
        rule_id: "r",
        target_id: WEB_PUSH_TARGET_ID,
        event_class: "ACQUISITION_FAILED",
        severity: "warning",
        domain: "movie",
        resource_ref: null,
        title: "Acquisition failed",
        detail: null,
        occurrences: 1,
        first_seen_at: nowIso(),
        last_seen_at: nowIso(),
        delivered_at: null,
        digest_pending: 0,
        deferred_until: null,
        correlation_id: null,
        privacy_scope: null,
        ...overrides,
      } as never)
      .execute();
    return id;
  };
  const message = { title: "Mediarr: Acquisition", body: "Acquisition", tag: "t", url: "/activity" };

  beforeAll(async () => {
    ctx = await createSqliteTestDb();
    admin = (await createUser(db(), { username: "admin", password: "correct-horse-1", role: "admin" })).id;
    adultAdmin = (await createUser(db(), { username: "adultadmin", password: "correct-horse-2", role: "admin" })).id;
    viewer = (await createUser(db(), { username: "viewer", password: "correct-horse-3", role: "user" })).id;
    await db()
      .insertInto("user_permissions")
      .values({ user_id: adultAdmin, permission: "adult", granted_by: admin, granted_at: nowIso() })
      .execute();
  });
  afterAll(async () => ctx?.cleanup());
  beforeEach(async () => {
    await db().deleteFrom("web_push_subscriptions").execute();
    http = new FakePushHttp();
    push = new WebPushService(db(), http, box, { publicUrl: "https://media.example.org" });
    await push.setEnabled(true);
  });

  it("generates keys on first enable, seals the private key and never exposes it", async () => {
    const row = await db().selectFrom("web_push_vapid").selectAll().executeTakeFirstOrThrow();
    expect(row.private_key.startsWith("enc:v1:")).toBe(true);
    const status = await push.status();
    expect(status.publicKey).toBe(row.public_key);
    expect(JSON.stringify(status)).not.toContain(row.private_key);
    expect(JSON.stringify(status)).not.toMatch(/"d"/);
    // re-enabling keeps the same key pair (existing subscriptions stay valid)
    await push.setEnabled(false);
    await push.setEnabled(true);
    expect((await push.status()).publicKey).toBe(row.public_key);
    // the channel is a notification target with a default routing rule
    const target = await db().selectFrom("notification_targets").selectAll().where("id", "=", WEB_PUSH_TARGET_ID).executeTakeFirstOrThrow();
    expect(target.kind).toBe("webpush");
    expect(target.enabled).toBe(1);
    const rules = await db().selectFrom("notification_rules").selectAll().where("target_id", "=", WEB_PUSH_TARGET_ID).execute();
    expect(rules).toHaveLength(1);
    expect(rules[0]!.min_severity).toBe("warning");
  });

  it("seals endpoint and keys at rest and lists devices without them", async () => {
    const endpoint = "https://fcm.googleapis.com/fcm/send/device-secret-token";
    await subscribe(admin, endpoint);
    const row = await db().selectFrom("web_push_subscriptions").selectAll().executeTakeFirstOrThrow();
    expect(row.endpoint.startsWith("enc:v1:")).toBe(true);
    expect(row.keys.startsWith("enc:v1:")).toBe(true);
    const listed = JSON.stringify(await push.list(admin));
    expect(listed).toContain("fcm.googleapis.com");
    expect(listed).not.toContain("device-secret-token");
    expect(listed).not.toContain(devices.get(endpoint)!.p256dh);
  });

  it("sends an encrypted, VAPID-authenticated push the device can decrypt", async () => {
    const endpoint = "https://updates.push.services.mozilla.com/wpush/v2/abc";
    await subscribe(admin, endpoint);
    const id = await incident();
    const summary = await push.deliver(message, [id]);
    expect(summary).toMatchObject({ attempted: 1, sent: 1, failed: 0, removed: 0 });
    const call = http.calls[0]!;
    expect(call.url).toBe(endpoint);
    expect(call.options.headers?.["content-encoding"]).toBe("aes128gcm");
    expect(call.options.headers?.ttl).toBeDefined();
    const auth = call.options.headers!.authorization!;
    expect(auth).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/);
    const claims = JSON.parse(Buffer.from(auth.split("t=")[1]!.split(".")[1]!, "base64url").toString()) as { aud: string; sub: string };
    expect(claims.aud).toBe("https://updates.push.services.mozilla.com");
    expect(claims.sub).toBe("https://media.example.org");
    const keys = devices.get(endpoint)!;
    const payload = JSON.parse(decryptPush(call.options.body as Buffer, keys.ua, keys.auth).toString()) as Record<string, string>;
    expect(payload).toMatchObject({ title: "Mediarr: Acquisition", url: "/activity", tag: "t" });
    const after = await db().selectFrom("web_push_subscriptions").select(["last_success_at"]).executeTakeFirstOrThrow();
    expect(after.last_success_at).not.toBeNull();
  });

  it("deletes a subscription the push service reports gone (404/410) and records other failures without the URL", async () => {
    const gone = "https://fcm.googleapis.com/fcm/send/gone";
    const broken = "https://fcm.googleapis.com/fcm/send/broken-secret";
    await subscribe(admin, gone);
    await subscribe(admin, broken);
    http.status.set(gone, 410);
    http.status.set(broken, 500);
    const summary = await push.deliver(message, [await incident()]);
    expect(summary).toMatchObject({ attempted: 2, sent: 0, removed: 1, failed: 1 });
    const rows = await db().selectFrom("web_push_subscriptions").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.last_error).toBe("push service answered HTTP 500");
    expect(JSON.stringify(await push.list(admin))).not.toContain("broken-secret");
  });

  it("pushes an adult-scoped incident only to a user inside the adult scope", async () => {
    await subscribe(admin, "https://fcm.googleapis.com/fcm/send/plain-admin");
    await subscribe(adultAdmin, "https://fcm.googleapis.com/fcm/send/adult-admin");
    const adult = await incident({ domain: "adult", privacy_scope: "adult", title: "Acquisition failed" });

    await setAdultEnabled(db(), false);
    expect(await push.deliver(message, [adult])).toMatchObject({ sent: 0, skipped: 2 });

    await setAdultEnabled(db(), true);
    http.calls = [];
    const summary = await push.deliver(message, [adult]);
    expect(summary).toMatchObject({ sent: 1, skipped: 1 });
    expect(http.calls.map((c) => c.url)).toEqual(["https://fcm.googleapis.com/fcm/send/adult-admin"]);

    // a private correlation and an adult ref are hidden the same way
    await db().insertInto("privacy_correlations").values({ correlation_id: "corr-private", scope: "adult", created_at: nowIso() }).execute();
    http.calls = [];
    await push.deliver(message, [await incident({ correlation_id: "corr-private" })]);
    await push.deliver(message, [await incident({ resource_ref: "adult-scene:abc" })]);
    expect(http.calls.map((c) => c.url)).toEqual([
      "https://fcm.googleapis.com/fcm/send/adult-admin",
      "https://fcm.googleapis.com/fcm/send/adult-admin",
    ]);

    // an ordinary incident reaches both
    http.calls = [];
    expect(await push.deliver(message, [await incident()])).toMatchObject({ sent: 2, skipped: 0 });
    await setAdultEnabled(db(), false);
  });

  it("never pushes to a user who cannot see incidents in the app, a disabled user, or without an incident", async () => {
    await subscribe(admin, "https://fcm.googleapis.com/fcm/send/admin");
    // a subscription left behind by a user without the role (e.g. after a demotion)
    await db()
      .insertInto("web_push_subscriptions")
      .values({
        id: randomUUID(),
        user_id: viewer,
        endpoint_hash: "x".repeat(64),
        endpoint: box.encrypt("https://fcm.googleapis.com/fcm/send/viewer"),
        endpoint_origin: "https://fcm.googleapis.com",
        keys: box.encrypt(JSON.stringify({ p256dh: browserKeys().p256dh, auth: browserKeys().authB64 })),
        label: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        last_success_at: null,
        last_error_at: null,
        last_error: null,
      })
      .execute();
    expect(await push.deliver(message, [await incident()])).toMatchObject({ sent: 1, skipped: 1 });
    expect(await push.deliver(message, [])).toMatchObject({ sent: 0 });
    await db().updateTable("users").set({ disabled_at: nowIso() }).where("id", "=", admin).execute();
    expect(await push.deliver(message, [await incident()])).toMatchObject({ sent: 0, skipped: 2 });
    await db().updateTable("users").set({ disabled_at: null }).where("id", "=", admin).execute();
  });

  it("sends nothing while Web Push is disabled globally and refuses new subscriptions", async () => {
    await subscribe(admin, "https://fcm.googleapis.com/fcm/send/admin");
    await push.setEnabled(false);
    expect(await push.deliver(message, [await incident()])).toMatchObject({ attempted: 0, sent: 0 });
    await expect(push.sendTest(admin)).rejects.toThrow(/turned off/);
    await expect(subscribe(admin, "https://fcm.googleapis.com/fcm/send/new")).rejects.toThrow(/turned off/);
    expect(http.calls).toHaveLength(0);
    const target = await db().selectFrom("notification_targets").select("enabled").where("id", "=", WEB_PUSH_TARGET_ID).executeTakeFirstOrThrow();
    expect(target.enabled).toBe(0);
  });

  it("a re-subscribing browser updates its row and follows the user who subscribed it last", async () => {
    const endpoint = "https://fcm.googleapis.com/fcm/send/shared";
    const first = await subscribe(admin, endpoint);
    const second = await subscribe(adultAdmin, endpoint);
    expect(second.id).toBe(first.id);
    expect(await push.list(admin)).toHaveLength(0);
    expect(await push.list(adultAdmin)).toHaveLength(1);
    expect(await push.unsubscribe(admin, first.id)).toBe(false);
    expect(await push.unsubscribe(adultAdmin, first.id)).toBe(true);
  });

  it("moving an existing device to another user enforces that user's device cap", async () => {
    const endpoint = "https://fcm.googleapis.com/fcm/send/handover";
    const moved = await subscribe(admin, endpoint);
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_USER; i++)
      await subscribe(adultAdmin, `https://fcm.googleapis.com/fcm/send/full-${i}`);
    await expect(subscribe(adultAdmin, endpoint)).rejects.toThrow(/At most/);
    // the device stays with its previous owner, and that owner can still refresh it
    expect((await push.list(admin)).map((d) => d.id)).toEqual([moved.id]);
    expect(await push.list(adultAdmin)).toHaveLength(MAX_SUBSCRIPTIONS_PER_USER);
    expect((await subscribe(admin, endpoint)).id).toBe(moved.id);
  });

  describe("expired subscriptions and the push client's circuit breaker", () => {
    let pushServer: Server;
    let pushBase: string;
    const served: string[] = [];

    beforeAll(async () => {
      pushServer = createServer((req, res) => {
        served.push(req.url ?? "");
        res.writeHead(req.url?.includes("/expired-") ? 410 : 201).end();
      });
      await new Promise<void>((r) => pushServer.listen(0, "127.0.0.1", r));
      pushBase = `http://127.0.0.1:${(pushServer.address() as AddressInfo).port}`;
    });
    afterAll(async () => new Promise<void>((r) => pushServer.close(() => r())));

    /** Routes every https push endpoint to the local push service (one origin, like fcm.googleapis.com). */
    const toLocal = (inner: SafeHttpClient): HttpRequester => ({
      request: (rawUrl, options) => inner.request(`${pushBase}${new URL(String(rawUrl)).pathname}`, options),
    });

    const seed = async () => {
      for (let i = 0; i < 6; i++) await subscribe(admin, `https://fcm.googleapis.com/fcm/send/expired-${i}`);
      await subscribe(admin, "https://fcm.googleapis.com/fcm/send/live");
      // oldest first: the live device is sent after every expired one
      const liveHash = createHash("sha256").update("https://fcm.googleapis.com/fcm/send/live").digest("hex");
      await db()
        .updateTable("web_push_subscriptions")
        .set({ created_at: "2999-01-01T00:00:00.000Z" })
        .where("endpoint_hash", "=", liveHash)
        .execute();
    };

    it("six expired subscriptions do not block delivery to a live one", async () => {
      const client = createWebPushHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
      try {
        push = new WebPushService(db(), toLocal(client), box, { publicUrl: "https://media.example.org" });
        await seed();
        served.length = 0;
        const summary = await push.deliver(message, [await incident()]);
        expect(summary).toMatchObject({ attempted: 7, removed: 6, sent: 1, failed: 0 });
        expect(served.at(-1)).toBe("/fcm/send/live");
        expect(await db().selectFrom("web_push_subscriptions").select("id").execute()).toHaveLength(1);
      } finally {
        await client.close();
      }
    });

    it("control: a client that counts 410 as a breaker failure would cut the live device off", async () => {
      const client = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
      try {
        push = new WebPushService(db(), toLocal(client), box, { publicUrl: "https://media.example.org" });
        await seed();
        const summary = await push.deliver(message, [await incident()]);
        expect(summary).toMatchObject({ attempted: 7, sent: 0, failed: 2, removed: 5 });
      } finally {
        await client.close();
      }
    });
  });
});

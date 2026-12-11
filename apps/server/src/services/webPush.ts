import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  createECDH,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign,
  createCipheriv,
  type JsonWebKey,
} from "node:crypto";
import net from "node:net";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { SecretBox } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import {
  BlockedTargetError,
  HttpRequestError,
  isPrivateAddress,
  SafeHttpClient,
  sanitizeForEgress,
  type HttpRequester,
  type SafeHttpClientOptions,
} from "@mediarr/networking";
import { openColumn, sealColumn } from "./secret-fields.js";
import { incidentsVisibleToUser } from "./notificationVisibility.js";
import { pushRetryJobForIncidents } from "./pushJobRetry.js";

/**
 * Web Push (master TODO 330, DECISION_LOG 2026-10-28). Off by default.
 *
 * - Mediarr generates its own VAPID key pair (P-256) on first enable; the private key is sealed at
 *   rest with the deployment SecretBox and is never returned by any API.
 * - Each browser/device subscribes explicitly; the endpoint (a bearer capability URL) and the client
 *   keys are sealed too, and no GET ever returns them.
 * - Payloads are encrypted end to end (RFC 8291, aes128gcm) and authenticated with a VAPID JWT
 *   (RFC 8292, ES256): the browser vendor's push service only learns that a message goes to the device.
 * - A notification is pushed only to a subscription whose user could see that incident in the app
 *   right now (role + adult privacy scope, re-read at delivery).
 * - Egress goes through the SafeHttpClient with no private-host exemptions; push endpoints are
 *   public internet hosts.
 */

export const WEB_PUSH_ENABLED_KEY = "webpush.enabled";
export const WEB_PUSH_CONTACT_KEY = "webpush.contact";
/** The one notification target that represents the Web Push channel (rules attach to it). */
export const WEB_PUSH_TARGET_ID = "webpush";
const VAPID_ROW_ID = "default";
/** A push service accepts at most 4096 bytes of body (RFC 8030 §7.2); one aes128gcm record. */
const RECORD_SIZE = 4096;
const HEADER_BYTES = 16 + 4 + 1 + 65;
export const MAX_PLAINTEXT_BYTES = RECORD_SIZE - HEADER_BYTES - 16 - 1;
const JWT_LIFETIME_SECONDS = 12 * 60 * 60;
export const MAX_SUBSCRIPTIONS_PER_USER = 20;
/** RFC 8030 §7.3: the push service's answer for an expired or revoked subscription. */
export const PUSH_SUBSCRIPTION_GONE_STATUSES: readonly number[] = [404, 410];

/**
 * The SafeHttpClient Web Push deliveries use: public hosts only, a short deadline and no retries
 * inside the client (the Outbox owns retries). An expired-subscription answer is about one device,
 * not the push service's health, so it never trips the per-origin circuit breaker: a batch of stale
 * devices on one push service (sent oldest first) must not block the live devices behind them.
 */
export function createWebPushHttpClient(overrides: Partial<SafeHttpClientOptions> = {}): SafeHttpClient {
  return new SafeHttpClient({
    allowPrivateHosts: [],
    timeoutMs: 15_000,
    retries: 0,
    maxConcurrencyPerHost: 4,
    breakerNeutralStatuses: PUSH_SUBSCRIPTION_GONE_STATUSES,
    ...overrides,
  });
}

// -- RFC 8291 / RFC 8292 primitives ------------------------------------------------------------

const b64u = (value: Buffer | Uint8Array): string => Buffer.from(value).toString("base64url");
const fromB64u = (value: string): Buffer => Buffer.from(value, "base64url");

export interface VapidKeys {
  /** base64url uncompressed public point (65 bytes) */
  publicKey: string;
  /** the private key as a JWK (kept sealed at rest) */
  privateJwk: JsonWebKey;
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([0x04]), fromB64u(jwk.x!), fromB64u(jwk.y!)]);
  return { publicKey: b64u(point), privateJwk: jwk };
}

/** The VAPID JWT (RFC 8292 §2): aud = push service origin, exp ≤ 24 h, sub = contact. */
export function vapidJwt(
  privateJwk: JsonWebKey,
  audience: string,
  subject: string,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(
    Buffer.from(JSON.stringify({ aud: audience, exp: nowSeconds + JWT_LIFETIME_SECONDS, sub: subject }))
  );
  const input = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(input), {
    key: createPrivateKey({ key: privateJwk, format: "jwk" }),
    dsaEncoding: "ieee-p1363",
  });
  return `${input}.${b64u(signature)}`;
}

const hkdf = (salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer =>
  Buffer.from(hkdfSync("sha256", ikm, salt, info, length));

/**
 * Encrypt one push message (RFC 8291 §3.4 + RFC 8188 aes128gcm, a single record). `asKeys` and
 * `salt` are test seams; production uses a fresh ephemeral key pair and salt per message.
 */
export function encryptPushPayload(input: {
  uaPublic: Buffer;
  authSecret: Buffer;
  plaintext: Buffer;
  salt?: Buffer;
  asPrivate?: Buffer;
}): Buffer {
  if (input.plaintext.length > MAX_PLAINTEXT_BYTES)
    throw new Error(`push payload exceeds ${MAX_PLAINTEXT_BYTES} bytes`);
  const ecdh = createECDH("prime256v1");
  if (input.asPrivate) ecdh.setPrivateKey(input.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(input.uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), input.uaPublic, asPublic]);
  const ikm = hkdf(input.authSecret, ecdhSecret, keyInfo, 32);
  const salt = input.salt ?? randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  // 0x02 marks the last (and only) record; no extra padding.
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([input.plaintext, Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ciphertext]);
}

// -- validation ---------------------------------------------------------------------------------

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

const invalid = (message: ConstructorParameters<typeof AppError>[1]): AppError => new AppError(ErrorCode.VALIDATION_FAILED, message, 400);

/** Endpoint: https only, no credentials, a public DNS host (never an IP literal in a private range). */
export function validatePushEndpoint(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw invalid(applicationMessage("apiMessage.push_endpoint_is_not_a_cc0d1b3fd6"));
  }
  if (url.protocol !== "https:") throw invalid(applicationMessage("apiMessage.push_endpoint_must_use_https_baf48ec254"));
  if (url.username || url.password) throw invalid(applicationMessage("apiMessage.push_endpoint_must_not_carry_03c027fe7c"));
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (net.isIP(host) ? isPrivateAddress(host) : host === "localhost" || host.endsWith(".localhost") || !host.includes("."))
    throw invalid(applicationMessage("apiMessage.push_endpoint_must_be_a_456ab07cc1"));
  return url;
}

/** p256dh: an uncompressed P-256 point on the curve; auth: 16 bytes. */
export function validatePushKeys(keys: { p256dh: string; auth: string }): { uaPublic: Buffer; authSecret: Buffer } {
  const b64 = /^[A-Za-z0-9_-]+={0,2}$/;
  if (!b64.test(keys.p256dh) || !b64.test(keys.auth)) throw invalid(applicationMessage("apiMessage.push_keys_must_be_base64url_db814a23ce"));
  const uaPublic = fromB64u(keys.p256dh.replace(/=+$/, ""));
  const authSecret = fromB64u(keys.auth.replace(/=+$/, ""));
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) throw invalid(applicationMessage("apiMessage.p256dh_must_be_an_uncompressed_6b649e2c7c"));
  if (authSecret.length !== 16) throw invalid(applicationMessage("apiMessage.auth_must_be_16_bytes_096b6fe063"));
  try {
    createPublicKey({
      key: { kty: "EC", crv: "P-256", x: b64u(uaPublic.subarray(1, 33)), y: b64u(uaPublic.subarray(33)) },
      format: "jwk",
    });
  } catch {
    throw invalid(applicationMessage("apiMessage.p256dh_is_not_a_point_d014eef6c8"));
  }
  return { uaPublic, authSecret };
}

// -- service ------------------------------------------------------------------------------------

export interface WebPushMessage {
  title: string;
  body: string;
  /** replaces an earlier notification with the same tag on the device */
  tag: string;
  /** same-origin app path opened on click */
  url: string;
  severity?: string;
  /** SN086: notification buttons; each only OPENS a same-origin page (never a mutation) */
  actions?: readonly WebPushAction[];
  /** VI085: same-origin artwork path shown in the notification (served only to a signed-in session) */
  image?: string;
}

/**
 * SN086: the buttons a push may carry. `open` opens the item; `search` opens the app on a
 * confirmation that the person accepts in the app (POST /search/acquire, guarded as usual: under
 * Observe it answers "blocked"). Nothing is ever changed straight from the lock screen.
 */
export interface WebPushAction {
  id: "open" | "search" | "retry";
  url: string;
}

/** Refs a fresh search can be started for through the existing /search/acquire route. */
const SEARCHABLE_REF = /^(movie|episode):[0-9a-f-]{36}$/i;
const RETRY_EVENT_CLASSES = new Set(["ACQUISITION_FAILED", "IMPORT_FAILED", "DOWNLOAD_STALLED"]);

export function pushActionsFor(eventClass: string, resourceRef: string | null | undefined, openUrl: string): WebPushAction[] {
  const actions: WebPushAction[] = [{ id: "open", url: openUrl }];
  if (resourceRef && RETRY_EVENT_CLASSES.has(eventClass) && SEARCHABLE_REF.test(resourceRef))
    actions.push({ id: "search", url: `/?pushAction=search&ref=${encodeURIComponent(resourceRef.toLowerCase())}` });
  return actions;
}

const sameOriginPath = (value: string): boolean => value.startsWith("/") && !value.startsWith("//");
/** Only Mediarr's own artwork route; a remote artwork URL would tell a third party what you imported. */
export const pushImagePath = (value: string | null | undefined): string | undefined =>
  value && /^\/api\/v1\/artwork\/poster\/[0-9a-f-]{36}$/i.test(value) ? value : undefined;

export interface WebPushSendSummary {
  attempted: number;
  sent: number;
  failed: number;
  removed: number;
  skipped: number;
}

export interface WebPushSubscriptionView {
  id: string;
  label: string | null;
  pushService: string;
  createdAt: string;
  lastSuccessAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
}

type SubscriptionRow = {
  id: string;
  user_id: string;
  endpoint: string;
  keys: string;
};

const limit = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/**
 * SN094: a push title leads with the media title and then the event ("Dune (2021) · Import
 * completed"), so the first forty characters a lock screen shows say what it is about. Without a
 * resolvable title (or for a private event, which never resolves one) the event title stays alone.
 */
export function titleFirstPushTitle(mediaTitle: string | null | undefined, eventTitle: string): string {
  const media = mediaTitle?.replace(/\s+/g, " ").trim();
  if (!media) return eventTitle;
  if (eventTitle.toLowerCase().startsWith(media.toLowerCase())) return eventTitle;
  return `${limit(media, 120)} · ${eventTitle}`;
}

export class WebPushService {
  constructor(
    private readonly db: Db,
    private readonly http: HttpRequester,
    private readonly cipher: SecretBox | undefined,
    private readonly options: { publicUrl?: string | null; timeoutMs?: number } = {}
  ) {}

  async #setting(key: string): Promise<string | null> {
    const row = await this.db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
    return row?.value ?? null;
  }

  async #putSetting(key: string, value: string): Promise<void> {
    const at = nowIso();
    await this.db
      .insertInto("app_settings")
      .values({ key, value, updated_at: at })
      .onConflict((c) => c.column("key").doUpdateSet({ value, updated_at: at }))
      .execute();
  }

  async enabled(): Promise<boolean> {
    return (await this.#setting(WEB_PUSH_ENABLED_KEY)) === "1";
  }

  /** The public key only — never the private one. Null until first enabled. */
  async publicKey(): Promise<string | null> {
    const row = await this.db.selectFrom("web_push_vapid").select("public_key").where("id", "=", VAPID_ROW_ID).executeTakeFirst();
    return row?.public_key ?? null;
  }

  async status(): Promise<{ enabled: boolean; publicKey: string | null; contact: string; sealed: boolean }> {
    const enabled = await this.enabled();
    return {
      enabled,
      publicKey: enabled ? await this.publicKey() : null,
      contact: await this.contact(),
      sealed: this.cipher !== undefined,
    };
  }

  /** VAPID `sub`: the configured contact, else an https public URL, else a placeholder mailto. */
  async contact(): Promise<string> {
    const configured = await this.#setting(WEB_PUSH_CONTACT_KEY);
    if (configured) return configured;
    const publicUrl = this.options.publicUrl;
    if (publicUrl?.startsWith("https://")) return new URL(publicUrl).origin;
    return "mailto:mediarr@localhost";
  }

  async #ensureKeys(): Promise<void> {
    if (await this.publicKey()) return;
    const keys = generateVapidKeys();
    await this.db
      .insertInto("web_push_vapid")
      .values({
        id: VAPID_ROW_ID,
        public_key: keys.publicKey,
        private_key: sealColumn(JSON.stringify(keys.privateJwk), this.cipher)!,
        created_at: nowIso(),
      })
      .onConflict((c) => c.column("id").doNothing())
      .execute();
  }

  async #privateJwk(): Promise<JsonWebKey> {
    const row = await this.db.selectFrom("web_push_vapid").select("private_key").where("id", "=", VAPID_ROW_ID).executeTakeFirst();
    if (!row) throw new Error("Web Push keys have not been generated");
    return JSON.parse(openColumn(row.private_key, this.cipher)!) as JsonWebKey;
  }

  /**
   * Enable (generating the key pair once) or disable Web Push globally. The channel is represented
   * by one notification target so the existing routing rules (event classes, severity, domains,
   * quiet hours, grouping) apply to it; a first enable adds a default rule for warnings and above.
   */
  async setEnabled(enabled: boolean, contact?: string | null): Promise<void> {
    if (contact !== undefined) {
      if (contact === null || contact === "") await this.db.deleteFrom("app_settings").where("key", "=", WEB_PUSH_CONTACT_KEY).execute();
      else await this.#putSetting(WEB_PUSH_CONTACT_KEY, contact);
    }
    if (enabled) await this.#ensureKeys();
    const at = nowIso();
    const target = await this.db.selectFrom("notification_targets").select("id").where("id", "=", WEB_PUSH_TARGET_ID).executeTakeFirst();
    if (!target && enabled) {
      await this.db
        .insertInto("notification_targets")
        .values({
          id: WEB_PUSH_TARGET_ID,
          kind: "webpush",
          name: "Web Push (browsers and devices)",
          settings: "{}",
          events: JSON.stringify(["*"]),
          enabled: 1,
          created_at: at,
          updated_at: at,
          health: "unknown",
          last_success_at: null,
          last_failure_at: null,
          last_error: null,
          consecutive_failures: 0,
        })
        .execute();
      await this.db
        .insertInto("notification_rules")
        .values({
          id: randomUUID(),
          target_id: WEB_PUSH_TARGET_ID,
          name: "Web Push: warnings and above",
          enabled: 1,
          priority: 100,
          event_classes: "[]",
          min_severity: "warning",
          domains: "[]",
          user_id: null,
          quiet_hours: null,
          quiet_hours_bypass_critical: 1,
          group_window_seconds: 300,
          digest: 0,
          created_at: at,
          updated_at: at,
        })
        .execute();
    } else if (target) {
      await this.db
        .updateTable("notification_targets")
        .set({ enabled: enabled ? 1 : 0, updated_at: at })
        .where("id", "=", WEB_PUSH_TARGET_ID)
        .execute();
    }
    await this.#putSetting(WEB_PUSH_ENABLED_KEY, enabled ? "1" : "0");
  }

  async subscribe(userId: string, subscription: PushSubscriptionInput, label: string | null): Promise<{ id: string }> {
    if (!(await this.enabled())) throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.web_push_is_turned_off_c4daea0f90"), 409);
    const url = validatePushEndpoint(subscription.endpoint);
    validatePushKeys(subscription.keys);
    const endpointHash = createHash("sha256").update(url.href).digest("hex");
    const at = nowIso();
    const keys = sealColumn(JSON.stringify({ p256dh: subscription.keys.p256dh, auth: subscription.keys.auth }), this.cipher)!;
    const existing = await this.db
      .selectFrom("web_push_subscriptions")
      .select(["id", "user_id"])
      .where("endpoint_hash", "=", endpointHash)
      .executeTakeFirst();
    if (existing) {
      // The same browser re-subscribing (or a different user now signed in on it): the device
      // follows whoever subscribed it last. Moving it to another user counts toward that user's cap.
      if (existing.user_id !== userId) await this.#assertBelowLimit(userId);
      await this.db
        .updateTable("web_push_subscriptions")
        .set({ user_id: userId, keys, label, updated_at: at, last_error: null, last_error_at: null })
        .where("id", "=", existing.id)
        .execute();
      return { id: existing.id };
    }
    await this.#assertBelowLimit(userId);
    const id = randomUUID();
    await this.db
      .insertInto("web_push_subscriptions")
      .values({
        id,
        user_id: userId,
        endpoint_hash: endpointHash,
        endpoint: sealColumn(url.href, this.cipher)!,
        endpoint_origin: url.origin,
        keys,
        label,
        created_at: at,
        updated_at: at,
        last_success_at: null,
        last_error_at: null,
        last_error: null,
      })
      .execute();
    return { id };
  }

  async #assertBelowLimit(userId: string): Promise<void> {
    const count = await this.db
      .selectFrom("web_push_subscriptions")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("user_id", "=", userId)
      .executeTakeFirstOrThrow();
    if (Number(count.n) >= MAX_SUBSCRIPTIONS_PER_USER)
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.at_most_devices_can_be_81cc3e95d5", { apiValue0: `${MAX_SUBSCRIPTIONS_PER_USER}` }), 409);
  }

  async unsubscribe(userId: string, id: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom("web_push_subscriptions")
      .where("id", "=", id)
      .where("user_id", "=", userId)
      .executeTakeFirst();
    return Number(result.numDeletedRows) > 0;
  }

  async list(userId: string): Promise<WebPushSubscriptionView[]> {
    const rows = await this.db
      .selectFrom("web_push_subscriptions")
      .select(["id", "label", "endpoint_origin", "created_at", "last_success_at", "last_error_at", "last_error"])
      .where("user_id", "=", userId)
      .orderBy("created_at")
      .execute();
    return rows.map((r) => ({
      id: r.id,
      label: r.label,
      pushService: new URL(r.endpoint_origin).hostname,
      createdAt: r.created_at,
      lastSuccessAt: r.last_success_at,
      lastErrorAt: r.last_error_at,
      lastError: r.last_error,
    }));
  }

  /** A test push to the caller's own subscriptions (needs Web Push enabled). */
  async sendTest(userId: string): Promise<WebPushSendSummary> {
    if (!(await this.enabled())) throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.web_push_is_turned_off_c4daea0f90"), 409);
    const rows = await this.#subscriptions(userId);
    return this.#sendAll(rows, {
      title: "Mediarr test notification",
      body: "Push notifications reach this device.",
      tag: "mediarr-test",
      url: "/",
    });
  }

  /**
   * Deliver one routed notification. Each subscription receives it only when its user could see
   * every incident it is about in the app right now. A message tied to no incident is never pushed.
   */
  async deliver(message: WebPushMessage, incidentIds: readonly string[]): Promise<WebPushSendSummary> {
    const summary: WebPushSendSummary = { attempted: 0, sent: 0, failed: 0, removed: 0, skipped: 0 };
    if (!(await this.enabled())) return summary;
    const rows = await this.#subscriptions(null);
    const visible: SubscriptionRow[] = [];
    const byUser = new Map<string, boolean>();
    for (const row of rows) {
      if (!byUser.has(row.user_id)) byUser.set(row.user_id, await incidentsVisibleToUser(this.db, row.user_id, incidentIds));
      if (byUser.get(row.user_id)) visible.push(row);
      else summary.skipped++;
    }
    if (visible.length === 0) return summary;
    const critical = await this.db
      .selectFrom("notification_incidents")
      .select("id")
      .where("id", "in", [...new Set(incidentIds)])
      .where("severity", "=", "critical")
      .executeTakeFirst();
    // A job belongs to one actor. Other administrators seeing the same incident never receive
    // that actor's retry locator; the authenticated app still re-proves ownership on every click.
    for (const userId of new Set(visible.map(row => row.user_id))) {
      const retryJob = await pushRetryJobForIncidents(this.db, userId, incidentIds);
      const actions: readonly WebPushAction[] | undefined = retryJob
        ? [{ id: "open", url: message.url }, { id: "retry", url: `/?pushAction=retry&jobId=${encodeURIComponent(retryJob)}` }]
        : message.actions?.filter(action => action.id !== "retry");
      const sent = await this.#sendAll(visible.filter(row => row.user_id === userId), {
        ...message, ...(actions !== undefined ? { actions } : {}), severity: critical ? "critical" : (message.severity ?? "info"),
      });
      for (const field of ["attempted", "sent", "failed", "removed", "skipped"] as const) summary[field] += sent[field];
    }
    return summary;
  }

  /** FE025: one person's own devices (a request they made is ready). */
  async deliverToUser(userId: string, message: WebPushMessage): Promise<WebPushSendSummary> {
    if (!(await this.enabled())) return { attempted: 0, sent: 0, failed: 0, removed: 0, skipped: 0 };
    return this.#sendAll(await this.#subscriptions(userId), { ...message, severity: message.severity ?? "info" });
  }

  async #subscriptions(userId: string | null): Promise<SubscriptionRow[]> {
    return this.db
      .selectFrom("web_push_subscriptions")
      .select(["id", "user_id", "endpoint", "keys"])
      .$if(userId !== null, (q) => q.where("user_id", "=", userId!))
      .orderBy("created_at")
      .execute();
  }

  async #sendAll(rows: SubscriptionRow[], message: WebPushMessage): Promise<WebPushSendSummary> {
    const summary: WebPushSendSummary = { attempted: 0, sent: 0, failed: 0, removed: 0, skipped: 0 };
    if (rows.length === 0) return summary;
    const publicKey = await this.publicKey();
    if (!publicKey) return summary;
    const privateJwk = await this.#privateJwk();
    const subject = await this.contact();
    const plaintext = Buffer.from(
      JSON.stringify({
        title: limit(message.title, 200),
        body: limit(message.body, 1000),
        tag: limit(message.tag, 64),
        url: message.url.startsWith("/") && !message.url.startsWith("//") ? message.url : "/",
        ...(message.severity ? { severity: message.severity } : {}),
        ...(message.actions?.length
          ? { actions: message.actions.filter((action) => sameOriginPath(action.url)).slice(0, 2).map((action) => ({ id: action.id, url: limit(action.url, 512) })) }
          : {}),
        ...(pushImagePath(message.image) ? { image: message.image } : {}),
      })
    );
    for (const row of rows) {
      summary.attempted++;
      const outcome = await this.#sendOne(row, plaintext, publicKey, privateJwk, subject, message.severity);
      summary[outcome]++;
    }
    return summary;
  }

  async #sendOne(
    row: SubscriptionRow,
    plaintext: Buffer,
    publicKey: string,
    privateJwk: JsonWebKey,
    subject: string,
    severity: string | undefined
  ): Promise<"sent" | "failed" | "removed"> {
    try {
      const endpoint = new URL(openColumn(row.endpoint, this.cipher)!);
      const keys = JSON.parse(openColumn(row.keys, this.cipher)!) as { p256dh: string; auth: string };
      const { uaPublic, authSecret } = validatePushKeys(keys);
      const body = encryptPushPayload({ uaPublic, authSecret, plaintext });
      const jwt = vapidJwt(privateJwk, endpoint.origin, subject);
      const res = await this.http.request(endpoint, {
        method: "POST",
        redirect: "manual",
        timeoutMs: this.options.timeoutMs ?? 15_000,
        maxResponseBytes: 64 * 1024,
        headers: {
          "content-encoding": "aes128gcm",
          "content-type": "application/octet-stream",
          ttl: "86400",
          urgency: severity === "critical" ? "high" : "normal",
          authorization: `vapid t=${jwt}, k=${publicKey}`,
        },
        body,
      });
      if (res.statusCode < 200 || res.statusCode >= 300) throw new HttpRequestError(`HTTP ${res.statusCode}`, endpoint.origin, res.statusCode);
      await this.db
        .updateTable("web_push_subscriptions")
        .set({ last_success_at: nowIso(), last_error: null, last_error_at: null })
        .where("id", "=", row.id)
        .execute();
      return "sent";
    } catch (err) {
      const status = err instanceof HttpRequestError ? err.statusCode : undefined;
      if (status !== undefined && PUSH_SUBSCRIPTION_GONE_STATUSES.includes(status)) {
        // RFC 8030 §7.3: the subscription expired or was revoked by the user — forget it.
        await this.db.deleteFrom("web_push_subscriptions").where("id", "=", row.id).execute();
        return "removed";
      }
      // Never store the endpoint (a capability URL) or anything the error may have echoed.
      const reason =
        status !== undefined
          ? `push service answered HTTP ${status}`
          : err instanceof BlockedTargetError
            ? "push endpoint is not a public internet host"
            : "push service unreachable";
      await this.db
        .updateTable("web_push_subscriptions")
        .set({ last_error: sanitizeForEgress(reason).value, last_error_at: nowIso() })
        .where("id", "=", row.id)
        .execute();
      return "failed";
    }
  }
}

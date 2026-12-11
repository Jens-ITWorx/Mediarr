import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";
import type { SecretBox } from "@mediarr/config";
import type { HttpRequester } from "@mediarr/networking";

/**
 * WebSub / PubSubHubbub push for monitored sources (master TODO 21). YouTube publishes every
 * channel's upload feed through Google's hub; Mediarr subscribes each monitored channel (only when
 * MEDIARR_PUBLIC_URL makes the callback reachable) and a push merely brings that source's next poll
 * forward. Polling stays the source of truth: the pushed Atom body is never parsed into media, an
 * unsigned or wrongly signed push is ignored, and a lost subscription just falls back to polling.
 */
export const YOUTUBE_HUB = "https://pubsubhubbub.appspot.com/subscribe";
const LEASE_SECONDS = 5 * 24 * 60 * 60;
/** renew when less than this remains on the lease */
const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;
const CALLBACK_PREFIX = "/webhooks/websub/";

/**
 * Hub and topic for a source: YouTube channels use Google's hub; a podcast feed qualifies when it
 * advertises its own hub (<atom:link rel="hub">), with its rel="self" URL (else the feed URL) as
 * the topic. Hub URLs come from feed publishers, so they are only ever reached through the public
 * HTTP client (never the LAN) and a push still only brings the poll forward.
 */
export async function websubTarget(
  db: Db,
  source: { kind: string; locator: string; identity_ref: string | null },
  youtubeHub = YOUTUBE_HUB
): Promise<{ hub: string; topic: string } | null> {
  const youtube = websubTopic(source);
  if (youtube) return { hub: youtubeHub, topic: youtube };
  if (source.kind !== "podcast" || !source.identity_ref) return null;
  const show = await db
    .selectFrom("podcast_shows")
    .select("extras")
    .where("identity_id", "=", source.identity_ref)
    .executeTakeFirst();
  try {
    const websub = (
      JSON.parse(show?.extras ?? "{}") as { websub?: { hub?: unknown; self?: unknown } }
    ).websub;
    if (typeof websub?.hub !== "string" || !/^https:\/\//i.test(websub.hub)) return null;
    const self =
      typeof websub.self === "string" && /^https?:\/\//i.test(websub.self) ? websub.self : null;
    return { hub: websub.hub, topic: self ?? source.locator };
  } catch {
    return null;
  }
}

/** The hub topic for a source, or null when it has no push feed. */
export function websubTopic(source: { kind: string; locator: string }): string | null {
  if (source.kind !== "youtube-channel") return null;
  const match = /^https:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})\/?$/.exec(source.locator);
  return match ? `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${match[1]}` : null;
}

function callbackUrl(publicUrl: string, id: string): string {
  return new URL(`${CALLBACK_PREFIX}${id}`, publicUrl.endsWith("/") ? publicUrl : `${publicUrl}/`)
    .href;
}

async function postHub(
  http: HttpRequester,
  hub: string,
  fields: Record<string, string>
): Promise<void> {
  const res = await http.request(hub, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
    timeoutMs: 15_000,
    maxResponseBytes: 64 * 1024,
  });
  if (res.statusCode !== 202 && res.statusCode !== 204) {
    throw new Error(`hub answered HTTP ${res.statusCode}`);
  }
}

export interface WebSubSweepReport {
  enabled: boolean;
  subscribed: number;
  unsubscribed: number;
  failed: number;
}

/**
 * Subscribe every eligible unpaused source that has no live lease (or one about to lapse) and drop
 * subscriptions whose source was paused or no longer has a topic. Without a public URL nothing is
 * sent: the hub could never reach the callback.
 */
export async function sweepWebSub(deps: {
  db: Db;
  http: HttpRequester;
  publicUrl: string | null | undefined;
  secretBox?: SecretBox | undefined;
  hub?: string;
  now?: Date;
}): Promise<WebSubSweepReport> {
  const report: WebSubSweepReport = { enabled: false, subscribed: 0, unsubscribed: 0, failed: 0 };
  if (!deps.publicUrl) return report;
  report.enabled = true;
  const youtubeHub = deps.hub ?? YOUTUBE_HUB;
  const now = deps.now ?? new Date();
  const sources = await deps.db
    .selectFrom("monitorable_sources")
    .leftJoin("websub_subscriptions as w", "w.source_id", "monitorable_sources.id")
    .select([
      "monitorable_sources.id as source_id",
      "monitorable_sources.kind",
      "monitorable_sources.locator",
      "monitorable_sources.paused",
      "monitorable_sources.identity_ref",
      "w.id as sub_id",
      "w.hub as sub_hub",
      "w.topic",
      "w.state",
      "w.lease_expires_at",
      "w.secret",
      "w.updated_at as sub_updated_at",
    ])
    .execute();
  for (const row of sources) {
    const target = row.paused ? null : await websubTarget(deps.db, row, youtubeHub);
    const topic = target?.topic ?? null;
    const hub = target?.hub ?? row.sub_hub ?? youtubeHub;
    try {
      if (!topic) {
        if (row.sub_id && row.topic) {
          await postHub(deps.http, hub, {
            "hub.mode": "unsubscribe",
            "hub.topic": row.topic,
            "hub.callback": callbackUrl(deps.publicUrl, row.sub_id),
          });
          await deps.db.deleteFrom("websub_subscriptions").where("id", "=", row.sub_id).execute();
          report.unsubscribed++;
        }
        continue;
      }
      const leaseLeft = row.lease_expires_at
        ? new Date(row.lease_expires_at).getTime() - now.getTime()
        : -1;
      const fresh =
        row.topic === topic &&
        row.sub_hub === hub &&
        ((row.state === "active" && leaseLeft > RENEW_BEFORE_MS) ||
          // a pending request is given an hour to be verified before it is re-sent
          (row.state === "pending" &&
            now.getTime() - new Date(row.sub_updated_at ?? 0).getTime() < 60 * 60 * 1000));
      if (fresh) continue;
      const id = row.sub_id ?? randomBytes(24).toString("base64url");
      const secret = row.secret
        ? (deps.secretBox?.decrypt(row.secret) ?? row.secret)
        : randomBytes(32).toString("hex");
      const stored = deps.secretBox?.encrypt(secret) ?? secret;
      const at = nowIso();
      if (row.sub_id) {
        await deps.db
          .updateTable("websub_subscriptions")
          .set({ topic, hub, secret: stored, state: "pending", last_error: null, updated_at: at })
          .where("id", "=", id)
          .execute();
      } else {
        await deps.db
          .insertInto("websub_subscriptions")
          .values({
            id,
            source_id: row.source_id,
            hub,
            topic,
            secret: stored,
            state: "pending",
            lease_expires_at: null,
            last_push_at: null,
            last_error: null,
            created_at: at,
            updated_at: at,
          })
          .execute();
      }
      await postHub(deps.http, hub, {
        "hub.mode": "subscribe",
        "hub.topic": topic,
        "hub.callback": callbackUrl(deps.publicUrl, id),
        "hub.verify": "async",
        "hub.secret": secret,
        "hub.lease_seconds": String(LEASE_SECONDS),
      });
      report.subscribed++;
    } catch (err) {
      report.failed++;
      if (row.sub_id || topic) {
        await deps.db
          .updateTable("websub_subscriptions")
          .set({
            state: "failed",
            last_error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
            updated_at: nowIso(),
          })
          .where("source_id", "=", row.source_id)
          .execute();
      }
    }
  }
  return report;
}

/**
 * The hub's intent verification (GET). Returns the challenge to echo, or null to refuse. Only a
 * subscribe for the exact topic Mediarr asked for is confirmed; an unsubscribe is confirmed only
 * when Mediarr no longer holds that subscription.
 */
export async function verifyWebSubIntent(
  db: Db,
  id: string,
  query: Record<string, string | undefined>,
  now = new Date()
): Promise<string | null> {
  const mode = query["hub.mode"];
  const topic = query["hub.topic"];
  const challenge = query["hub.challenge"];
  const row = await db
    .selectFrom("websub_subscriptions")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  // confirm an unsubscribe only for a well-formed topic Mediarr could have subscribed
  if (mode === "unsubscribe")
    return row || !topic?.startsWith("https://www.youtube.com/xml/feeds/")
      ? null
      : (challenge ?? null);
  if (!row || topic !== row.topic) return null;
  if (mode === "denied") {
    await db
      .updateTable("websub_subscriptions")
      .set({
        state: "denied",
        last_error: query["hub.reason"]?.slice(0, 300) ?? "denied by hub",
        updated_at: nowIso(),
      })
      .where("id", "=", id)
      .execute();
    return "";
  }
  if (mode !== "subscribe" || !challenge) return null;
  const lease = Number(query["hub.lease_seconds"] ?? LEASE_SECONDS);
  const seconds =
    Number.isFinite(lease) && lease > 0 ? Math.min(lease, 30 * 24 * 3600) : LEASE_SECONDS;
  await db
    .updateTable("websub_subscriptions")
    .set({
      state: "active",
      lease_expires_at: new Date(now.getTime() + seconds * 1000).toISOString(),
      last_error: null,
      updated_at: nowIso(),
    })
    .where("id", "=", id)
    .execute();
  return challenge;
}

/**
 * A content push (POST). The body is authenticated with the subscription's HMAC secret
 * (`X-Hub-Signature: sha1=…`, sha256/sha512 also accepted) and then only used as a trigger.
 * Returns the source id to nudge, or null for an unknown, inactive or unauthenticated push.
 */
export async function acceptWebSubPush(
  db: Db,
  id: string,
  signature: string | undefined,
  body: Buffer,
  secretBox?: SecretBox
): Promise<string | null> {
  const row = await db
    .selectFrom("websub_subscriptions")
    .select(["source_id", "secret", "state"])
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row || row.state !== "active" || !signature) return null;
  const match = /^(sha1|sha256|sha384|sha512)=([0-9a-f]+)$/i.exec(signature.trim());
  if (!match) return null;
  const secret = secretBox?.decrypt(row.secret) ?? row.secret;
  const expected = createHmac(match[1]!.toLowerCase(), secret).update(body).digest();
  const given = Buffer.from(match[2]!, "hex");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  await db
    .updateTable("websub_subscriptions")
    .set({ last_push_at: nowIso() })
    .where("id", "=", id)
    .execute();
  return row.source_id;
}

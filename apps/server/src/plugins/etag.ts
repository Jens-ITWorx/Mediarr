import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { SENSITIVE_PATH } from "./compression.js";

/**
 * MA032: GET JSON responses from /api carry a weak ETag over their exact bytes. A client that sends
 * the tag back in If-None-Match gets an empty 304 when nothing changed, so refreshing a large list
 * costs a few hundred bytes instead of the whole list.
 *
 * `cache-control: no-store` stays (securityHeaders.ts): the browser's HTTP cache never keeps API
 * bodies. The web client remembers the last body it received itself, in memory, and sends the tag
 * explicitly (apps/web/src/lib/api-etag.ts). Because the tag is a hash of the exact body this user
 * would receive now, a 304 can only ever confirm a byte-identical copy, whoever asks; nothing
 * scoped to another user or permission can be served from it. Sign-in, session, token and key
 * routes never get a tag.
 */
export const ETAG_MIN_BYTES = 256;

export function etagFor(body: string | Buffer): string {
  return `W/"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
}

/** If-None-Match may list several tags or `*`; weak comparison, as RFC 9110 prescribes for GET. */
export function matchesIfNoneMatch(header: string | string[] | undefined, etag: string): boolean {
  if (!header) return false;
  const value = Array.isArray(header) ? header.join(",") : header;
  const bare = etag.replace(/^W\//, "");
  return value.split(",").some((candidate) => {
    const tag = candidate.trim();
    return tag === "*" || tag.replace(/^W\//, "") === bare;
  });
}

export function shouldTag(req: FastifyRequest, reply: FastifyReply, payload: unknown): boolean {
  if (req.method !== "GET") return false;
  if (!req.url.startsWith("/api/")) return false;
  if (SENSITIVE_PATH.test(req.url.split("?")[0] ?? "")) return false;
  if (reply.statusCode !== 200) return false;
  if (reply.getHeader("etag") || reply.getHeader("content-encoding")) return false;
  const type = String(reply.getHeader("content-type") ?? "");
  if (!/^application\/json/i.test(type)) return false;
  const size =
    typeof payload === "string" ? Buffer.byteLength(payload) : Buffer.isBuffer(payload) ? payload.length : -1;
  return size >= ETAG_MIN_BYTES;
}

export function registerApiEtags(app: FastifyInstance): void {
  app.addHook("onSend", async (req, reply, payload) => {
    if (!shouldTag(req, reply, payload)) return payload;
    const etag = etagFor(payload as string | Buffer);
    reply.header("etag", etag);
    if (!matchesIfNoneMatch(req.headers["if-none-match"], etag)) return payload;
    reply.code(304);
    reply.removeHeader("content-type");
    reply.removeHeader("content-length");
    return "";
  });
}

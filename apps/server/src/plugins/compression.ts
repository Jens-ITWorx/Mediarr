import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

/** Below this a compressed body plus its header costs about as much as it saves. */
export const COMPRESSION_MIN_BYTES = 1024;

/**
 * Responses that may carry a secret next to text a caller chose (BREACH) stay uncompressed: sign-in,
 * sessions, tokens, credentials and keys. Library lists, the bulk of the bytes, have no such secret.
 */
export const SENSITIVE_PATH = /\/(auth|sessions?|tokens?|api-tokens|passkeys|mfa|sso|oidc|credentials?|secrets?|keys?)(\/|\?|$)/i;

export type ApiEncoding = "br" | "gzip";

/** Brotli when the browser offers it, else gzip; an explicit q=0 refuses a coding. */
export function negotiateEncoding(acceptEncoding: string | undefined): ApiEncoding | null {
  if (!acceptEncoding) return null;
  const offered = new Map<string, number>();
  for (const part of acceptEncoding.split(",")) {
    const [rawName, ...params] = part.trim().split(";");
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
    const quality = q ? Number(q.slice(2)) : 1;
    offered.set(name, Number.isFinite(quality) ? quality : 0);
  }
  const accepts = (name: string) => (offered.get(name) ?? offered.get("*") ?? 0) > 0;
  if (accepts("br")) return "br";
  if (accepts("gzip")) return "gzip";
  return null;
}

export function shouldCompress(req: FastifyRequest, reply: FastifyReply, payload: unknown): boolean {
  if (!req.url.startsWith("/api/")) return false;
  if (SENSITIVE_PATH.test(req.url.split("?")[0] ?? "")) return false;
  if (req.method === "HEAD") return false;
  if (reply.getHeader("content-encoding")) return false;
  const type = String(reply.getHeader("content-type") ?? "");
  if (!/^application\/(json|problem\+json)/i.test(type)) return false;
  const size =
    typeof payload === "string" ? Buffer.byteLength(payload) : Buffer.isBuffer(payload) ? payload.length : -1;
  return size >= COMPRESSION_MIN_BYTES;
}

/**
 * MA031: JSON from /api goes out brotli- or gzip-compressed, so text-heavy library lists cost a
 * fraction of the bytes over mobile data. Compression runs on the libuv pool (async zlib), never
 * blocking the event loop; streams (SSE, files) never pass through here.
 */
export function registerApiCompression(app: FastifyInstance): void {
  app.addHook("onSend", async (req, reply, payload) => {
    if (!shouldCompress(req, reply, payload)) return payload;
    reply.header("vary", appendVary(reply.getHeader("vary")));
    const encoding = negotiateEncoding(req.headers["accept-encoding"]);
    if (!encoding) return payload;
    const body = typeof payload === "string" ? Buffer.from(payload) : (payload as Buffer);
    const compressed =
      encoding === "br"
        ? await brotli(body, {
            params: {
              [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
              [zlibConstants.BROTLI_PARAM_SIZE_HINT]: body.length,
            },
          })
        : await gzipAsync(body, { level: 6 });
    reply.header("content-encoding", encoding);
    reply.removeHeader("content-length");
    return compressed;
  });
}

function appendVary(current: unknown): string {
  const values = String(current ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!values.some((value) => value.toLowerCase() === "accept-encoding")) values.push("Accept-Encoding");
  return values.join(", ");
}

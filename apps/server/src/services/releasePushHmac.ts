import { createHmac, timingSafeEqual } from "node:crypto";
import type { Secret } from "@mediarr/config";

export const RELEASE_PUSH_SIGNATURE_HEADER = "x-mediarr-signature";
export const RELEASE_PUSH_TIMESTAMP_HEADER = "x-mediarr-timestamp";
export const RELEASE_PUSH_IDEMPOTENCY_HEADER = "x-idempotency-key";
export const RELEASE_PUSH_HMAC_ALGORITHM = "HMAC-SHA256";

/**
 * Deterministic JSON for cross-language webhook signing. Object keys are recursively sorted by
 * Unicode/JS code-unit order, arrays keep their order, and undefined object fields are omitted just
 * like JSON.stringify. The Release Push body is always an object, but the helper stays total.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value)) ?? "null";
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => (entry === undefined ? null : canonicalValue(entry)));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonicalValue(entry)])
    );
  }
  return value;
}

export function releasePushSigningMessage(timestamp: string, idempotencyKey: string, body: unknown): string {
  return `${timestamp}.${idempotencyKey}.${canonicalJson(body)}`;
}

/** Exported for contract tests and operator tooling examples; callers must keep the secret private. */
export function signReleasePushHmac(secret: string, timestamp: string, idempotencyKey: string, body: unknown): string {
  const digest = createHmac("sha256", secret).update(releasePushSigningMessage(timestamp, idempotencyKey, body), "utf8").digest("hex");
  return `sha256=${digest}`;
}

export interface ReleasePushHmacVerificationInput {
  secret: Secret;
  timestamp: string | undefined;
  idempotencyKey: string | undefined;
  signature: string | undefined;
  body: unknown;
  maxSkewSeconds: number;
  nowMs?: number;
}

/**
 * Verify a required Release Push signature. Parsing is strict before timingSafeEqual so malformed
 * encodings cannot produce variable-length compare errors. Failure is intentionally boolean/generic;
 * the ingress route does not expose which part of authentication failed.
 */
export function verifyReleasePushHmac(input: ReleasePushHmacVerificationInput): boolean {
  if (!input.timestamp || !/^\d{10,13}$/.test(input.timestamp)) return false;
  if (!input.idempotencyKey || input.idempotencyKey.length > 512) return false;
  if (!input.signature) return false;

  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(input.signature.trim());
  if (!match) return false;

  const timestampNumber = Number(input.timestamp);
  if (!Number.isSafeInteger(timestampNumber)) return false;
  const timestampMs = input.timestamp.length === 13 ? timestampNumber : timestampNumber * 1000;
  const nowMs = input.nowMs ?? Date.now();
  if (Math.abs(nowMs - timestampMs) > input.maxSkewSeconds * 1000) return false;

  const expectedHex = createHmac("sha256", input.secret.reveal())
    .update(releasePushSigningMessage(input.timestamp, input.idempotencyKey, input.body), "utf8")
    .digest("hex");
  const supplied = Buffer.from(match[1]!, "hex");
  const expected = Buffer.from(expectedHex, "hex");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

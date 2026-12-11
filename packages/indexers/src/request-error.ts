import { HttpRequestError } from "@mediarr/networking";
import { IndexerRequestError } from "./types.js";

/** Retry-After permits either whole seconds or an HTTP date. Never invent a zero for absence. */
export function retryAfterSeconds(value: unknown, now = Date.now()): number | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const input = value.trim();
  if (/^\d+$/.test(input)) {
    const seconds = Number(input);
    return Number.isSafeInteger(seconds) && seconds <= (8.64e15 - now) / 1000 ? seconds : undefined;
  }
  // Reject permissive Date.parse interpretations such as negative numbers or decimals.
  if (!/^[A-Za-z]{3,9},?\s/.test(input)) return undefined;
  const at = Date.parse(input);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : undefined;
}

export function indexerRequestError(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted)
    return signal.reason instanceof Error
      ? signal.reason
      : new DOMException("Indexer request aborted", "AbortError");
  if (error instanceof IndexerRequestError) return error;
  if (error instanceof HttpRequestError) {
    const status = error.statusCode;
    const retry = retryAfterSeconds(
      (error as HttpRequestError & { retryAfter?: string }).retryAfter
    );
    return new IndexerRequestError({
      kind:
        status === 401 || status === 403
          ? "auth"
          : status === 429
            ? "rate_limited"
            : status
              ? "http"
              : "network",
      message:
        status === 429
          ? "indexer rate limit (HTTP 429)"
          : status === 401 || status === 403
            ? `authentication rejected (HTTP ${status})`
            : error.message,
      ...(status === undefined ? {} : { statusCode: status }),
      ...(status === 429 && retry !== undefined ? { retryAfterSeconds: retry } : {}),
    });
  }
  return new IndexerRequestError({
    kind: "network",
    message: error instanceof Error ? error.message : "indexer request failed",
  });
}

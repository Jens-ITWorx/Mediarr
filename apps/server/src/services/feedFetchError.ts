import {
  BlockedTargetError,
  CircuitOpenError,
  HttpRequestError,
} from "@mediarr/networking";

/**
 * D6: an operator-safe classification of a feed fetch failure. The transport error itself is
 * never echoed — it can name LAN hosts, redirect targets, credentials or full URLs — but the
 * operator still learns what to fix (auth, a missing feed, a slow or blocked host).
 */
export function classifyFeedFetchError(error: unknown): string {
  if (error instanceof BlockedTargetError) return "host not allowed";
  if (error instanceof CircuitOpenError)
    return "host temporarily unavailable after repeated failures";
  if (error instanceof HttpRequestError && typeof error.statusCode === "number") {
    const status = error.statusCode;
    if (status === 401 || status === 403) return "authentication failed";
    if (Number.isInteger(status) && status >= 100 && status <= 599)
      return `feed returned HTTP ${status}`;
  }
  for (let cause: unknown = error, depth = 0; cause && depth < 5; depth++) {
    const { name, code } = cause as { name?: unknown; code?: unknown };
    if (name === "TimeoutError" || (typeof code === "string" && /TIMEOUT/i.test(code)))
      return "timed out";
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "host could not be resolved";
    if (code === "ECONNREFUSED" || code === "ECONNRESET") return "connection failed";
    if (code === "CERT_HAS_EXPIRED" || (typeof code === "string" && code.startsWith("ERR_TLS")))
      return "TLS certificate rejected";
    if (cause instanceof BlockedTargetError) return "host not allowed";
    cause = (cause as { cause?: unknown }).cause;
  }
  return "network error";
}

/** The full operator-facing message for a failed feed fetch. */
export const feedFetchFailureMessage = (error: unknown): string =>
  `could not fetch feed: ${classifyFeedFetchError(error)}`;

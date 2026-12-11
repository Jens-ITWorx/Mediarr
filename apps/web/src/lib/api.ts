import { withMutationIntent, releaseRefusedMutation } from "./mutation-intents.js";
import { API_V1, type ApiError } from "@mediarr/contracts/core";
import { applicationDisplayMessage } from "../i18n/application-message.js";
import { t } from "../i18n/messages.js";
import { apiEtags, usesEtagMemory } from "./api-etag.js";
import { previewAllowsRequest, previewRole } from "./view-as-role.js";
import { captureExpiryDrafts } from "./expiry-drafts.js";
import { offerRefusedObserveIntent } from "./observe-intents.js";

/** Display adapters never alter the server envelope used by machine checks. */
export function apiDisplayMessage(apiError: ApiError): string {
  if (apiError.details?.reason === "REQUEST_OUTCOME_UNKNOWN") return t("mutationIntent.unknown");
  if (apiError.details?.reason === "REQUEST_ALREADY_COMPLETED")
    return t("mutationIntent.completed");
  if (apiError.details?.reason === "IDEMPOTENCY_CONFLICT") return t("mutationIntent.scopeChanged");
  return applicationDisplayMessage(apiError.message, apiError.displayMessage);
}

export class ApiRequestError extends Error {
  constructor(
    readonly apiError: ApiError,
    readonly status: number,
    readonly parsed: boolean = true,
    readonly definitiveRefusal: boolean = isDefinitiveRefusal(status, apiError, parsed)
  ) {
    super(apiDisplayMessage(apiError));
    this.name = "ApiRequestError";
  }
}

/** MA014: a non-GET request while `navigator.onLine` reports no connection. */
export function isOfflineMutation(
  init: RequestInit | undefined,
  online: boolean = typeof navigator === "undefined" || navigator.onLine !== false
): boolean {
  const method = (init?.method ?? "GET").toUpperCase();
  return !online && method !== "GET" && method !== "HEAD";
}

const RECEIPT_REASONS = new Set([
  "REQUEST_OUTCOME_UNKNOWN",
  "REQUEST_ALREADY_COMPLETED",
  "IDEMPOTENCY_CONFLICT",
]);
/**
 * MA018: a received 4xx application refusal (conflict, validation, permission, absence) is a known
 * outcome without effect, so its request key is released and an explicit later attempt gets a new
 * one. Lost responses, 408, 5xx, unparseable bodies and receipt-layer outcomes keep their key.
 */
export function isDefinitiveRefusal(status: number, apiError: ApiError, parsed: boolean): boolean {
  if (!parsed || status < 400 || status >= 500 || status === 408) return false;
  const reason = apiError.details?.reason;
  return !(typeof reason === "string" && RECEIPT_REASONS.has(reason));
}

/** Only an explicit 404 response proves that a requested detail record is absent. */
export function isApiNotFoundError(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 404;
}

/** A stale or forged Workbench listing position: the caller should offer a rescan from the start. */
export function isCursorInvalidError(error: unknown): boolean {
  return error instanceof ApiRequestError && error.apiError.details?.reason === "CURSOR_INVALID";
}

/** Thin fetch wrapper: same-origin, JSON, ApiError envelope decoding. */
export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  // MA014: a change made while the device is offline fails at once, not after a network time-out.
  if (isOfflineMutation(init)) {
    // Like fetch itself when no response can arrive: a TypeError, classified as "offline" (MA013).
    throw new TypeError(t("mav.offline.action"));
  }
  // SN095: while an administrator views Mediarr as another role, nothing is changed from this tab.
  if (!previewAllowsRequest(path, init?.method, previewRole()))
    throw new ApiRequestError({ code: "FORBIDDEN", message: t("sn095.readOnly"), correlationId: "view-as-role" }, 403);
  // Only declare a JSON body when there actually is one. Sending
  // `content-type: application/json` with no body makes Fastify reject the request
  // (FST_ERR_CTP_EMPTY_JSON_BODY) before it ever reaches the handler, which turns every bodyless
  // POST — e.g. plan verify/execute — into an opaque 400/500.
  const send = async (headers: Headers): Promise<T> => {
    if (init?.body !== undefined && !headers.has("content-type"))
      headers.set("content-type", "application/json");
    // MA032: a remembered list is revalidated with its ETag; a 304 reuses the identical bytes.
    const remembered = usesEtagMemory(init, headers);
    const sentTag = remembered ? apiEtags.tagFor(path) : null;
    if (sentTag) headers.set("if-none-match", sentTag);
    const res = await fetch(`${API_V1}${path}`, { ...init, headers, credentials: "same-origin" });
    const etag = typeof res.headers?.get === "function" ? res.headers.get("etag") : null;
    if (res.status === 304 && sentTag) {
      const text = apiEtags.reuse(path, etag);
      if (text !== null) return JSON.parse(text) as T;
      // forgotten in the meantime (sign-out, purge): ask once more for the full body
      headers.delete("if-none-match");
      return send(headers);
    }
    if (!res.ok) {
      // SN084: the session ended while a form had unsaved changes — keep its non-secret draft
      if (res.status === 401 && !path.startsWith("/auth/") && typeof document !== "undefined") {
        try {
          captureExpiryDrafts();
        } catch {
          /* keeping a draft is best effort */
        }
      }
      let apiError: ApiError;
      let parsed = false;
      try {
        apiError = (await res.json()) as ApiError;
        parsed = typeof apiError?.code === "string";
      } catch {
        apiError = {
          code: "INTERNAL",
          message: `HTTP ${res.status}`,
          correlationId: "unknown",
        };
      }
      const definitiveRefusal = (typeof res.headers?.get === "function" &&
        res.headers.get("x-mediarr-request-state") === "not-claimed") ||
        isDefinitiveRefusal(res.status, apiError, parsed);
      if (init && definitiveRefusal) await releaseRefusedMutation(path, init);
      if (parsed && res.status === 503 && apiError.code === "EFFECT_DENIED" && apiError.details?.path === `${API_V1}${path}`)
        offerRefusedObserveIntent(path, init);
      throw new ApiRequestError(apiError, res.status, parsed, definitiveRefusal);
    }
    if (remembered && etag) {
      const text = await res.text();
      apiEtags.remember(path, etag, text);
      return JSON.parse(text) as T;
    }
    if (remembered) apiEtags.forget(path);
    return (await res.json()) as T;
  };
  const method = (init?.method ?? "GET").toUpperCase();
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method) && path !== "/integrations/media-server/preview")
    return withMutationIntent(path, init ?? {}, async (headers) => ({
      value: await send(headers),
      release: true,
    }));
  return send(new Headers(init?.headers));
}

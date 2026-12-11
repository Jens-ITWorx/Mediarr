import { ApiRequestError } from "./api.js";
import { t } from "../i18n/messages.js";

/**
 * Why a request failed, as far as the browser can tell (MA013). Each kind has its own next step:
 * an offline device waits for its network, an unreachable server is retried, a lost session signs in.
 */
export type FailureKind = "offline" | "unreachable" | "session" | "other";

/** Gateway answers mean a proxy is up but Mediarr behind it is not. */
const UNREACHABLE_STATUSES = new Set([502, 503, 504]);

export function classifyFailure(error: unknown, online: boolean): FailureKind {
  if (!online) return "offline";
  if (error instanceof ApiRequestError) {
    if (error.status === 401) return "session";
    // Only a gateway page without Mediarr's own error body: a 503 that Mediarr itself answered
    // carries its reason, and that reason is more useful than a generic "not responding".
    if (UNREACHABLE_STATUSES.has(error.status) && error.apiError.correlationId === "unknown")
      return "unreachable";
    return "other";
  }
  // `fetch` rejects with a TypeError when no response arrived at all (refused, reset, DNS).
  if (error instanceof TypeError) return "unreachable";
  return "other";
}

/** `navigator.onLine`, defaulting to online where the browser cannot say. */
export function browserOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/** The same localized explanation for banners and inline failures; raw diagnostics stay separate. */
export function failureText(error: unknown, online: boolean = browserOnline()): string {
  const kind = classifyFailure(error, online);
  return kind === "offline" ? t("mav.failure.offline")
    : kind === "unreachable" ? t("mav.failure.unreachable")
      : kind === "session" ? t("mav.failure.session")
        : t("settings.error.request");
}

/** Request-wait stages (MA015, VI088): quiet, then "longer than usual", then "the server is slow". */
export const SLOW_NOTICE_MS = 3_000;
export const STALLED_NOTICE_MS = 8_000;

export type WaitStage = "normal" | "slow" | "stalled";

export function waitStage(elapsedMs: number): WaitStage {
  if (elapsedMs >= STALLED_NOTICE_MS) return "stalled";
  if (elapsedMs >= SLOW_NOTICE_MS) return "slow";
  return "normal";
}

/**
 * SN125: the live stream came back after it had dropped (the server answered again, the device
 * never went offline). The shell then says so once and rereads the visible page.
 */
export function liveStreamReturned(previous: "idle" | "live" | "interrupted", next: "idle" | "live" | "interrupted"): boolean {
  return previous === "interrupted" && next === "live";
}

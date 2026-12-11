/**
 * SN093: what a channel test tells you. Only an explicit `ok: true` reads as delivered (with the
 * moment the service answered); anything else is a failure with the service's exact error, or an
 * unknown one. A push test can additionally ask whether this device actually showed it.
 * ST084: a replay of the last real event names the event it replayed, and says honestly when the
 * target has not received a real event yet.
 */
export type NotificationTestState =
  | { kind: "delivered"; at: number; askReceipt: boolean; replayedTitle: string | null }
  | { kind: "noRealEvent" }
  | { kind: "failed"; error: string | null };

export function notificationTestState(
  data: { ok?: unknown; error?: unknown; noRealEvent?: unknown; replayed?: unknown } | undefined,
  answeredAt: number,
  targetKind: string
): NotificationTestState | null {
  if (!data) return null;
  if (data.noRealEvent === true) return { kind: "noRealEvent" };
  if (data.ok === true && answeredAt > 0) {
    const replayed = data.replayed as { title?: unknown } | undefined;
    return {
      kind: "delivered",
      at: answeredAt,
      askReceipt: targetKind === "webpush",
      replayedTitle: typeof replayed?.title === "string" ? replayed.title : null,
    };
  }
  return { kind: "failed", error: typeof data.error === "string" && data.error.trim() ? data.error : null };
}

/**
 * ST087: a target pauses itself after N consecutive failures. Before that, how many failures are
 * left; once paused, nothing is sent until the operator resumes it.
 */
export type NotificationPauseState =
  | { kind: "paused"; since: string }
  | { kind: "nearPause"; failuresLeft: number }
  | { kind: "none" };

export function notificationPauseState(target: {
  pausedAt?: string | null | undefined;
  consecutiveFailures: number;
  pauseAfterFailures?: number | undefined;
}): NotificationPauseState {
  if (target.pausedAt) return { kind: "paused", since: target.pausedAt };
  const limit = target.pauseAfterFailures;
  if (!limit || target.consecutiveFailures <= 0) return { kind: "none" };
  const left = limit - target.consecutiveFailures;
  return left > 0 ? { kind: "nearPause", failuresLeft: left } : { kind: "none" };
}

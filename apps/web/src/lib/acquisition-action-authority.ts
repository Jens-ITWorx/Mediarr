import type { SessionResponse } from "@mediarr/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { canOperate, isCurrentMixedReadScope } from "../auth.js";
import { t } from "../i18n/messages.js";
import { OBSERVE_QUERY_KEY, RUNTIME_MODE_QUERY_KEY, RUNTIME_STATE_STALE_MS } from "./observe-mode.js";

/** Current actor and runtime evidence, checked again immediately before dispatch. */
export function requireAcquisitionAuthority(qc: QueryClient, scope: readonly [string, boolean], requireSeriesMode = false): void {
  const role = qc.getQueryData<SessionResponse | null>(["session"])?.user.role;
  const observe = qc.getQueryState<{ observe: boolean }>(OBSERVE_QUERY_KEY);
  const fresh = (state: { status: string; isInvalidated: boolean; dataUpdatedAt: number } | undefined) =>
    state?.status === "success" && !state.isInvalidated && Date.now() >= state.dataUpdatedAt && Date.now() - state.dataUpdatedAt < RUNTIME_STATE_STALE_MS;
  if (!isCurrentMixedReadScope(qc, scope) || !canOperate(role) || !fresh(observe) || observe?.data?.observe !== false)
    throw new Error(t("mediaSearchActions.reviewCurrentState"));
  if (requireSeriesMode) {
    const mode = qc.getQueryState<{ semantics: { mode: string } }>(RUNTIME_MODE_QUERY_KEY);
    if (!fresh(mode) || !["normal", "safe"].includes(mode?.data?.semantics?.mode ?? ""))
      throw new Error(t("mediaSearchActions.reviewCurrentState"));
  }
}

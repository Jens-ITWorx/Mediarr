import type { SessionResponse } from "@mediarr/contracts";
import type { QueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope } from "../auth.js";
import { t } from "../i18n/messages.js";
import { OBSERVE_QUERY_KEY, RUNTIME_STATE_STALE_MS } from "./observe-mode.js";

export function isCurrentLibraryAdmin(qc: QueryClient, scope: readonly [string, boolean]): boolean {
  return isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === "admin";
}

/** Recheck the shared authority cache before every batch; the server remains authoritative. */
export function requireLibraryBatchAuthority(qc: QueryClient, scope: readonly [string, boolean], mutation: boolean): void {
  if (!isCurrentLibraryAdmin(qc, scope)) throw new Error(t("libraryMassEdit.reviewRequired"));
  if (!mutation) return;
  const state = qc.getQueryState<{ observe: boolean }>(OBSERVE_QUERY_KEY);
  const age = state ? Date.now() - state.dataUpdatedAt : Number.NaN;
  if (state?.status !== "success" || state.isInvalidated || state.data?.observe !== false ||
      !Number.isFinite(age) || age < 0 || age >= RUNTIME_STATE_STALE_MS) {
    throw new Error(t("libraryMassEdit.observeBlocked"));
  }
}

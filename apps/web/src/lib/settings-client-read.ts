import { useQueryClient } from "@tanstack/react-query";
import type { SessionResponse } from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "./api.js";
import { t } from "../i18n/messages.js";
/** Current admin/Actor/Adult bound client metadata reads; consuming signal lets panel unmount abort. */
export function useSettingsClientRead() {
  const session = useSession(), qc = useQueryClient(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  const allowed = !!scope && session.isSuccess && role === "admin";
  const current = () => allowed && scope !== null && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === "admin";
  return { allowed, scope, role, current, read: async <T,>(path: string, signal: AbortSignal): Promise<T> => {
    signal.throwIfAborted(); if (!current()) throw new Error(t("settingsPanels.readRequired"));
    const value = await api<T>(path, { signal }); signal.throwIfAborted();
    if (!current()) throw new Error(t("settingsPanels.readRequired"));
    return value;
  } };
}

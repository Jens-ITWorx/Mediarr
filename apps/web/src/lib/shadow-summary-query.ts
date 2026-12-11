import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "./api.js";
import { parseShadowSummary, type ShadowSummary } from "./shadow-summary.js";

/**
 * One admin-only, actor-scoped and abortable read of the saved Shadow comparisons (SN119/SN074).
 * A scope change during the read, or a malformed answer, is an error, never an empty summary.
 */
export function useShadowSummary(scope: readonly [string, boolean]) {
  const qc = useQueryClient();
  const current = () =>
    isCurrentMixedReadScope(qc, scope) &&
    qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  return useQuery({
    queryKey: ["shadow-summary", ...scope, "admin"],
    retry: false,
    staleTime: 60_000,
    queryFn: async ({ signal }): Promise<ShadowSummary> => {
      if (!current()) throw new Error(t("shadowSummary.scopeChanged"));
      const summary = parseShadowSummary(await api<unknown>("/migration/shadow/summary", { signal }));
      if (!current()) throw new Error(t("shadowSummary.scopeChanged"));
      if (!summary) throw new Error(t("shadowSummary.invalid"));
      return summary;
    },
  });
}

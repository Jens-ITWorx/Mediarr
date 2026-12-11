import { useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SessionResponse } from "@mediarr/contracts";
import { isCurrentMixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import { readVideoComparison, videoComparisonPath, type VideoSearchTicket } from "../lib/video-candidate-comparison.js";
import { t } from "../i18n/messages.js";
/** One automatic read per exact completed video evaluation, shared by every row. */
export function useVideoComparison(ticket: VideoSearchTicket | null, scope: readonly [string, boolean], role: string) {
  const qc = useQueryClient(), identity = JSON.stringify(ticket), live = useRef(identity); live.current = identity;
  return useQuery({ queryKey: ["video-candidate-comparison", ...scope, role, identity], enabled: ticket !== null,
    queryFn: async ({ signal }) => {
      const current = () => live.current === identity && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === role;
      if (!ticket || !current()) throw new Error(t("videoCompare.stale"));
      const value = await api<unknown>(videoComparisonPath(ticket), { signal }); signal.throwIfAborted();
      const parsed = readVideoComparison(value, ticket);
      if (!current() || !parsed) throw new Error(t("videoCompare.invalid"));
      return parsed;
    }, retry: false, staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
}

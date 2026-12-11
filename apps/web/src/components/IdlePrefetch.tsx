import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { dataSaver } from "../lib/data-saver.js";
import {
  IDLE_PREFETCH_STALE_MS,
  activeDownloadsPrefetch,
  missingWantedPrefetch,
  shouldIdlePrefetch,
} from "../lib/idle-prefetch.js";

const IDLE_TIMEOUT_MS = 4_000;

/**
 * MA037: mounted while Start is shown. Once the browser is idle it loads the code of Downloads and
 * Wanted and their first page of data, so the next tap opens without waiting. Renders nothing.
 */
export function IdlePrefetch() {
  const qc = useQueryClient();
  const router = useRouter();
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const scopeKey = scope ? JSON.stringify(scope) : null;

  useEffect(() => {
    if (!scope) return;
    const run = () => {
      if (
        !shouldIdlePrefetch({
          dataSaver: dataSaver(),
          hidden: document.visibilityState === "hidden",
          online: navigator.onLine !== false,
        })
      )
        return;
      for (const to of ["/downloads", "/wanted"] as const) {
        void router.preloadRoute({ to }).catch(() => undefined);
      }
      for (const plan of [activeDownloadsPrefetch(scope), missingWantedPrefetch(scope)]) {
        void qc
          .prefetchQuery({
            queryKey: plan.queryKey,
            queryFn: ({ signal }) => api(plan.url, { signal }),
            staleTime: IDLE_PREFETCH_STALE_MS,
          })
          .catch(() => undefined);
      }
    };
    const idle = (window as { requestIdleCallback?: (fn: () => void, options?: { timeout: number }) => number })
      .requestIdleCallback;
    if (idle) {
      const handle = idle(run, { timeout: IDLE_TIMEOUT_MS });
      return () => (window as { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(run, 1_500);
    return () => window.clearTimeout(timer);
    // the scope's identity is its serialised value
  }, [scopeKey, qc, router]);

  return null;
}

import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime, formatNumber, formatRecent } from "../lib/format.js";
import { heldBackLabelKey, isHeldBackSummary, type HeldBackSummary } from "../lib/held-back.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

export const HELD_BACK_POLL_MS = 60_000;

/**
 * SN111: "N actions held back since …" under the Observe/mode banner, with the groups (readable
 * job names, latest reason) in a disclosure. A read of the event log only; it appears exactly
 * when the banner does, and an unknown count never reads as "nothing held back".
 */
export function HeldBackCounter() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const mode = useRuntimeMode();
  const observe = useObserveMode();
  const m = mode.data?.semantics.mode;
  const visible = observe.data?.observe === true || (Boolean(m) && m !== "normal");
  const count = useQuery({
    queryKey: ["events-held-back", ...(scope ?? [null, null])],
    enabled: visible && scope !== null,
    refetchInterval: HELD_BACK_POLL_MS,
    retry: false,
    queryFn: async ({ signal }): Promise<HeldBackSummary> => {
      const value = await api<unknown>("/events/held-back", { signal });
      if (!isHeldBackSummary(value)) throw new Error(t("heldBack.unavailable"));
      return value;
    },
  });
  if (!visible || scope === null || count.isPending) return null;
  if (count.isError || !count.data)
    return (
      <HeldBackRegion>
        <p className="border-b border-b-rule px-4 py-1 text-center text-meta text-ink-3">
          {t("heldBack.unavailable")}
        </p>
      </HeldBackRegion>
    );
  const data = count.data;
  const since = formatDateTime(data.since);
  if (data.total === 0)
    return (
      <HeldBackRegion>
        <p className="border-b border-b-rule px-4 py-1 text-center text-meta text-ink-3">
          {t("heldBack.none", { since })}
        </p>
      </HeldBackRegion>
    );
  return (
    <HeldBackRegion>
      <details className="border-b border-b-rule px-4 py-1 text-meta text-ink-2">
        <summary className="mx-auto w-fit cursor-pointer underline decoration-rule underline-offset-4">
          {data.total === 1
            ? t("heldBack.summary.one", { since })
            : t("heldBack.summary", { count: formatNumber(data.total), since })}
        </summary>
        <ul
          aria-label={t("heldBack.list")}
          className="mx-auto mt-1 grid max-h-64 max-w-3xl gap-1 overflow-y-auto pb-1"
        >
          {data.groups.map((group) => (
            <li
              key={`${group.kind}|${group.jobType ?? ""}|${group.effectClass ?? ""}`}
              className="grid gap-0.5 border-l-2 border-warning/60 pl-2"
            >
              <span className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium text-ink">{t(heldBackLabelKey(group))}</span>
                <span className="tabular-nums text-ink-2">
                  {t("heldBack.count", { count: formatNumber(group.count) })}
                </span>
                <span className="text-ink-3">
                  {t("heldBack.latest", { at: formatRecent(group.latestAt) })}
                </span>
              </span>
              {group.latestReason && (
                <span className="break-words text-ink-3">{group.latestReason}</span>
              )}
            </li>
          ))}
          {data.truncated && <li className="text-ink-3">{t("heldBack.truncated")}</li>}
        </ul>
      </details>
    </HeldBackRegion>
  );
}

/** The counter sits in the top bar outside <main>; a labelled region keeps it inside a landmark. */
function HeldBackRegion({ children }: { children: ReactNode }) {
  return <section aria-label={t("heldBack.region")}>{children}</section>;
}

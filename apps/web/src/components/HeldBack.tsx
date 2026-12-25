import { useQuery } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime, formatNumber, formatRecent } from "../lib/format.js";
import { heldBackLabelKey, isHeldBackSummary, type HeldBackSummary } from "../lib/held-back.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

export const HELD_BACK_POLL_MS = 60_000;

/**
 * SN111: how many actions Observe or a special mode held back. A read of the event log only; it is
 * read exactly while such a mode is on, and an unknown count never reads as "nothing held back".
 */
export function useHeldBack() {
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
  return { visible: visible && scope !== null, count };
}

/** The short count for the status strip; null while it is not known. */
export function heldBackShort(data: HeldBackSummary | undefined): string | null {
  if (!data) return null;
  return data.total === 1
    ? t("strip.heldOne")
    : t("strip.held", { count: formatNumber(data.total) });
}

/** The kinds behind that count, with how often, when last and why. */
export function HeldBackList({ data }: { data: HeldBackSummary }) {
  const since = formatDateTime(data.since);
  return (
    <section aria-label={t("heldBack.region")} className="text-meta text-ink-2">
      <h2 className="text-ui text-ink">
        {data.total === 0
          ? t("heldBack.none", { since })
          : data.total === 1
            ? t("heldBack.summary.one", { since })
            : t("heldBack.summary", { count: formatNumber(data.total), since })}
      </h2>
      {data.groups.length > 0 && (
        <ul aria-label={t("heldBack.list")} className="mt-2 divide-y divide-rule border-y border-rule">
          {data.groups.map((group) => (
            <li
              key={`${group.kind}|${group.jobType ?? ""}|${group.effectClass ?? ""}`}
              className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 py-2"
            >
              <span className="text-ink">{t(heldBackLabelKey(group))}</span>
              <span className="tabular-nums">{t("heldBack.count", { count: formatNumber(group.count) })}</span>
              <span className="min-w-0 break-words text-ink-3">{group.latestReason}</span>
              <span className="text-ink-3">{t("heldBack.latest", { at: formatRecent(group.latestAt) })}</span>
            </li>
          ))}
          {data.truncated && <li className="py-2 text-ink-3">{t("heldBack.truncated")}</li>}
        </ul>
      )}
    </section>
  );
}

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { heldBackLabelKey, readHeldBackItems } from "../lib/held-back.js";
import { formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, SelectInput, StateChip } from "./ui/index.js";

const WINDOWS = [
  { id: "1", hours: 24 },
  { id: "7", hours: 24 * 7 },
  { id: "30", hours: 24 * 30 },
] as const;

/**
 * SN118: Activity filtered to what Mediarr would have done but was held back (Observe, Safe Mode,
 * admission denials): per row the action, the title when known, the reason and when. A read of the
 * event log only; an unreadable answer says so instead of looking like "nothing held back".
 */
export function HeldBackActivity() {
  const [windowId, setWindowId] = useState<(typeof WINDOWS)[number]["id"]>("1");
  const hours = WINDOWS.find((entry) => entry.id === windowId)?.hours ?? 24;
  const list = useQuery({
    queryKey: ["activity", "held-back-items", windowId],
    queryFn: async ({ signal }) => {
      const since = new Date(Date.now() - hours * 3_600_000).toISOString();
      const value = readHeldBackItems(await api<unknown>(`/events/held-back/items?since=${encodeURIComponent(since)}&limit=200`, { signal }));
      if (!value) throw new Error(t("heldBack.unavailable"));
      return value;
    },
    refetchInterval: 60_000,
    retry: false,
  });
  return (
    <section aria-label={t("sn118.region")} className="mt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-meta text-ink-3">{t("sn118.hint")}</p>
        <label className="flex items-center gap-2 text-meta text-ink-2">
          {t("sn118.window")}
          <SelectInput value={windowId} onChange={(event) => setWindowId(event.target.value as typeof windowId)} className="w-auto">
            {WINDOWS.map((entry) => (
              <option key={entry.id} value={entry.id}>{t(`sn118.window.${entry.id}`)}</option>
            ))}
          </SelectInput>
        </label>
      </div>
      {list.isPending ? (
        <p role="status" className="mt-3 text-meta text-ink-3">{t("common.loading")}</p>
      ) : list.isError ? (
        <p role="alert" className="mt-3 flex flex-wrap items-center gap-2 text-meta text-danger">
          {list.error.message}
          <Button variant="secondary" onClick={() => void list.refetch()}>{t("sn118.retry")}</Button>
        </p>
      ) : list.data.items.length === 0 ? (
        <p className="mt-3 rounded-panel border border-rule bg-raised px-3 py-3 text-ui text-ink-2">{t("sn118.none")}</p>
      ) : (
        <>
          <ul className="mt-3 divide-y divide-rule rounded-panel border border-rule bg-raised">
            {list.data.items.map((item) => (
              <li key={item.id} className="flex flex-wrap items-start justify-between gap-2 px-3 py-2.5">
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-2">
                    <StateChip tone="warning">{t(heldBackLabelKey(item))}</StateChip>
                    {item.href && item.title ? (
                      <a href={item.href} className="break-words text-ui font-medium text-ink hover:text-accent">{item.title}</a>
                    ) : (
                      <span className="text-ui text-ink-2">{item.title ?? t("sn118.noTitle")}</span>
                    )}
                  </span>
                  {item.reason && <span className="mt-1 block break-words text-meta text-ink-3">{item.reason}</span>}
                </span>
                <span className="shrink-0 text-meta text-ink-3">{formatDateTime(item.occurredAt)}</span>
              </li>
            ))}
          </ul>
          {list.data.truncated && <p className="mt-2 text-meta text-ink-3">{t("sn118.truncated", { count: list.data.items.length })}</p>}
        </>
      )}
    </section>
  );
}

import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { bytesFreedWithin, daysSince, recycleCountdown, type RecycleBinEntry, type RecycleBinOverview } from "../lib/recycle-bin.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";

const SHOWN = 25;

function countdownText(entry: RecycleBinEntry, now: number): { text: string; tone: "warning" | "neutral" | "info" } {
  const countdown = recycleCountdown(entry, now);
  switch (countdown.kind) {
    case "review":
      return { text: t("recycleBin.countdown.review"), tone: "warning" };
    case "kept":
      return { text: t("recycleBin.countdown.kept"), tone: "neutral" };
    case "nextRun":
      return { text: t("recycleBin.countdown.nextRun"), tone: "warning" };
    case "days":
      return { text: t("recycleBin.countdown.days", { days: countdown.days }), tone: countdown.days <= 3 ? "warning" : "info" };
  }
}

/**
 * FE117 — what sits in the recycle bin now: total size, oldest item, how much space the existing
 * daily purge frees soon and, per item, the countdown to that purge. Restoring uses the existing
 * guarded undo route; this card adds no deletion.
 */
export function RecycleBinCard() {
  const headingId = useId();
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const qc = useQueryClient();
  const observe = useObserveMode({ enabled: admin });
  const [showAll, setShowAll] = useState(false);
  const [restored, setRestored] = useState<string | null>(null);
  const bin = useQuery({
    queryKey: ["storage", "recycle-bin"],
    queryFn: () => api<RecycleBinOverview>("/storage/recycle-bin"),
    enabled: admin,
  });
  const restore = useMutation({
    mutationFn: async (entry: RecycleBinEntry) => {
      const result = await api<{ succeeded: number; failed: number; results?: { ok: boolean; message?: string }[] }>("/operations/undo", {
        method: "POST",
        body: JSON.stringify({ items: [{ kind: "recycle-item", id: entry.id }] }),
      });
      if (result.failed > 0) throw new Error(result.results?.find((item) => !item.ok)?.message ?? t("recycleBin.restoreFailed"));
      return entry;
    },
    onSuccess: (entry) => setRestored(entry.name),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["storage", "recycle-bin"] });
      void qc.invalidateQueries({ queryKey: ["ops-undo"] });
    },
  });
  if (!admin) return null;
  const now = Date.now();
  const data = bin.data;
  const restoreBlocked = !observe.mutationsAllowed || restore.isPending;
  return (
    <section id="recycle-bin" aria-labelledby={headingId} className="mt-3 grid gap-2 rounded-panel border border-rule p-3 text-ui">
      <h3 id={headingId} className="text-sm font-semibold">{t("recycleBin.title")}</h3>
      {bin.isPending ? (
        <p role="status" className="text-ink-3">{t("common.loading")}</p>
      ) : bin.isError ? (
        <p role="alert" className="text-danger">{t("recycleBin.loadFailed")}</p>
      ) : data && data.count === 0 ? (
        <p className="text-ink-3">{t("recycleBin.empty")}</p>
      ) : data ? (
        <>
          <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div><dt className="text-meta text-ink-3">{t("recycleBin.total")}</dt><dd className="font-semibold">{formatBytes(data.totalBytes)}</dd></div>
            <div><dt className="text-meta text-ink-3">{t("recycleBin.items")}</dt><dd className="font-semibold">{data.count}</dd></div>
            <div><dt className="text-meta text-ink-3">{t("recycleBin.oldest")}</dt><dd className="font-semibold">{t("recycleBin.daysAgo", { days: daysSince(data.oldestDeletedAt, now) })}</dd></div>
            <div><dt className="text-meta text-ink-3">{t("recycleBin.freedWeek")}</dt><dd className="font-semibold">{formatBytes(bytesFreedWithin(data.items, 7, now))}</dd></div>
          </dl>
          <p className="text-meta text-ink-3">
            {data.autoPurge.enabled ? t("recycleBin.purgeOn", { days: data.autoPurge.days }) : t("recycleBin.purgeOff")}
          </p>
          {data.truncated && <p className="text-meta text-ink-3">{t("recycleBin.truncated", { shown: data.items.length })}</p>}
          <ul className="grid gap-1.5" aria-label={t("recycleBin.list")}>
            {(showAll ? data.items : data.items.slice(0, SHOWN)).map((entry) => {
              const countdown = countdownText(entry, now);
              return (
                <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-1.5">
                  <div className="min-w-0">
                    <p className="break-all text-ink">{entry.name}</p>
                    <p className="text-meta text-ink-3">
                      {formatBytes(entry.sizeBytes)} · {t("recycleBin.deletedAt", { at: formatDateTime(entry.deletedAt) })}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <StateChip tone={countdown.tone}>{countdown.text}</StateChip>
                    <Button
                      onClick={() => restore.mutate(entry)}
                      disabled={restoreBlocked}
                      aria-label={t("recycleBin.restoreNamed", { name: entry.name })}
                    >
                      {t("recycleBin.restore")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
          {data.items.length > SHOWN && (
            <div>
              <Button variant="ghost" onClick={() => setShowAll((value) => !value)} aria-expanded={showAll}>
                {showAll ? t("recycleBin.showFewer") : t("recycleBin.showAll", { count: data.items.length })}
              </Button>
            </div>
          )}
          {!observe.mutationsAllowed && <p className="text-meta text-ink-3">{t("recycleBin.restoreObserve")}</p>}
          {restore.error && <p role="alert" className="text-danger">{restore.error instanceof Error ? restore.error.message : t("recycleBin.restoreFailed")}</p>}
          {restored && !restore.isPending && !restore.error && <p role="status" className="text-success">{t("recycleBin.restored", { name: restored })}</p>}
        </>
      ) : null}
    </section>
  );
}

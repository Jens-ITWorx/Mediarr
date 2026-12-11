import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { comicIssueMonitoringResultSchema } from "@mediarr/contracts";
import { api } from "../lib/api.js";
import { formatDate } from "../lib/format.js";
import { groupComicPullDays, parseComicWeeklyPull, type ComicPullEntry } from "../lib/comic-weekly-pull.js";
import { Button, EmptyState, PageHeader, PosterThumb, StateChip, type StateTone } from "./ui/index.js";
import { requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { useObserveMode, RUNTIME_STATE_STALE_MS } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

const STATUS: Record<ComicPullEntry["status"], { label: string; tone: StateTone }> = {
  downloaded: { get label() { return t("comicWeeklyPull.inLibrary"); }, tone: "success" },
  missing: { get label() { return t("comicWeeklyPull.wanted"); }, tone: "wanted" },
  unaired: { get label() { return t("comicWeeklyPull.upcoming"); }, tone: "info" },
  unmonitored: { get label() { return t("comicWeeklyPull.notFollowed"); }, tone: "neutral" },
};

const iso = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** Monday of the week containing `date` (local time). */
export function weekStart(date: Date): Date {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  return start;
}

/**
 * Weekly pull list (master TODO 300): every comic issue with a store (or cover) date in the chosen
 * week, grouped by calendar day, with its library state. Read-only; it uses calendar comic entries.
 */
export function ComicWeeklyPull({ onLibrary }: { onLibrary: () => void }) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const role = session.data?.user.role;
  if (session.isError) return (
    <div role="alert" className="px-3 py-4 text-sm text-danger">
      <p>{t("comicWeeklyPull.thePullListCouldNot", { message: session.error.message })}</p>
      <Button variant="secondary" onClick={() => void session.refetch()}>{t("comicWeekly.retry")}</Button>
    </div>
  );
  if (!scope || !role)
    return <p role="status" className="px-3 py-4 text-sm text-ink-3">{t("comicWeekly.checking")}</p>;
  return <ComicWeeklyPullContent key={JSON.stringify([...scope, role])} scope={scope} role={role} sessionChecking={session.isFetching} onLibrary={onLibrary} />;
}

function ComicWeeklyPullContent({ onLibrary, scope, role, sessionChecking }: {
  onLibrary: () => void;
  scope: readonly [string, boolean];
  role: string;
  sessionChecking: boolean;
}) {
  const [start, setStart] = useState(() => weekStart(new Date()));
  const [notice, setNotice] = useState<string | null>(null);
  const qc = useQueryClient();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const observe = useObserveMode({ enabled: role === "admin" });
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const range = { start: iso(start), end: iso(end) };
  const queryKey = ["comics-pull", range.start, range.end, ...scope, role];
  const pull = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const value = await api<unknown>(
        `/comics/pull?start=${range.start}&end=${range.end}`, { signal }
      );
      const parsed = parseComicWeeklyPull(value, range);
      if (parsed === null) throw new Error(t("comicWeekly.invalidEvidence"));
      return parsed;
    },
    retry: false,
    enabled: !sessionChecking,
  });
  const shift = (weeks: number) => {
    const next = new Date(start);
    next.setDate(next.getDate() + weeks * 7);
    setStart(next);
    setNotice(null);
  };
  type Change = { issueId: string; seriesId: string; expectedMonitored: boolean; expectedSeriesMonitored: boolean; monitored: boolean; week: string };
  const currentActor = () => alive.current && isCurrentMixedReadScope(qc, scope);
  const monitoring = useMutation({
    retry: false,
    mutationFn: async (change: Change) => {
      requireLibraryBatchAuthority(qc, scope, true);
      const state = qc.getQueryState<ComicPullEntry[]>(queryKey);
      const age = state ? Date.now() - state.dataUpdatedAt : NaN;
      const entry = state?.data?.find(row => row.id === change.issueId);
      if (!currentActor() || change.week !== range.start || state?.status !== "success" || state.isInvalidated || !Number.isFinite(age) || age < 0 || age >= RUNTIME_STATE_STALE_MS ||
        !entry?.monitoring || entry.parentId !== change.seriesId || entry.monitoring.issue !== change.expectedMonitored || entry.monitoring.series !== change.expectedSeriesMonitored)
        throw new Error(t("comicWeekly.reviewMonitoring"));
      return api<unknown>(`/comics/series/${encodeURIComponent(change.seriesId)}/issues/${encodeURIComponent(change.issueId)}/monitoring`, {
        method: "PATCH", body: JSON.stringify({ expectedMonitored: change.expectedMonitored, expectedSeriesMonitored: change.expectedSeriesMonitored, monitored: change.monitored }),
      });
    },
    onSuccess: async (value, change) => {
      if (!currentActor()) return;
      const parsed = comicIssueMonitoringResultSchema.safeParse(value);
      const proven = parsed.success && parsed.data.issueId === change.issueId && parsed.data.seriesId === change.seriesId && parsed.data.monitored === change.monitored;
      const refreshed = await pull.refetch();
      if (!currentActor()) return;
      setNotice(!proven ? t("comicWeekly.monitoringUncertain") : refreshed.isError ? t("comicWeekly.savedRefreshFailed") : t("comicWeekly.monitoringSaved"));
      void qc.invalidateQueries({ queryKey: ["comics"] });
    },
    onError: async () => {
      if (!currentActor()) return;
      await pull.refetch();
      if (currentActor()) setNotice(t("comicWeekly.monitoringUncertain"));
    },
  });
  // A failed refresh retains data in React Query; only a settled successful read is displayed.
  const current = !sessionChecking && pull.isSuccess && !pull.isFetching;
  const days = current ? groupComicPullDays(pull.data) : [];
  return (
    <div className="mx-auto max-w-[1100px] px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("comicWeeklyPull.comics")}
        title={t("comicWeeklyPull.weeklyPull")}
        subtitle={t("comicWeeklyPull.issuesReleasedTo", { start: range.start, end: range.end })}
        actions={
          <div className="flex flex-wrap gap-1.5">
            <Button variant="ghost" disabled={monitoring.isPending} onClick={() => shift(-1)}>{t("comicWeeklyPull.previousWeek")}</Button>
            <Button variant="ghost" disabled={monitoring.isPending} onClick={() => { setStart(weekStart(new Date())); setNotice(null); }}>{t("comicWeeklyPull.thisWeek")}</Button>
            <Button variant="ghost" disabled={monitoring.isPending} onClick={() => shift(1)}>{t("comicWeeklyPull.nextWeek")}</Button>
            <Button disabled={monitoring.isPending} onClick={onLibrary}>{t("comicWeeklyPull.backToLibrary")}</Button>
          </div>
        }
      />
      <p className="mt-2 text-meta text-ink-3">{t("comicWeekly.monitoringHint")}</p>
      {role !== "admin" || !observe.isSuccess || observe.data?.observe !== false ? <p className="mt-1 text-meta text-ink-3">{t("comicWeekly.monitoringBlocked")}</p> : null}
      {notice && <p role="status" className="mt-2 rounded-control border border-rule p-2 text-ui">{notice}</p>}
      {(sessionChecking || pull.isPending || pull.isFetching) && (
        <p role="status" className="py-4 text-sm text-ink-3">{t("comicWeekly.checking")}</p>
      )}
      {pull.isError && !pull.isFetching && !sessionChecking && (
        <div role="alert" className="space-y-2 py-4 text-sm text-danger">
          <p>{t("comicWeeklyPull.thePullListCouldNot", { message: pull.error.message })}</p>
          <Button variant="secondary" onClick={() => void pull.refetch()}>{t("comicWeekly.retry")}</Button>
        </div>
      )}
      {current && days.length === 0 && (
        <EmptyState
          title={t("comicWeeklyPull.noIssuesThisWeek")}
          description={t("comicWeeklyPull.noIssueOfASeries")}
        />
      )}
      <div className="mt-3 space-y-4">
        {days.map(({ date, entries }) => (
          <section
            key={date}
            aria-label={t("comicWeekly.dayTitle", { date: formatDate(date) })}
          >
            <h2 className="text-body font-medium">
              {t("comicWeekly.dayTitle", { date: formatDate(date) })}
            </h2>
            <ul className="mt-1 divide-y divide-rule border-y border-rule">
              {entries.map((entry) => (
                  <li
                    key={entry.id}
                    className="flex flex-wrap items-center gap-3 py-2 text-ui"
                  >
                    <PosterThumb posterUrl={entry.posterUrl} resourceRef={`comic-issue:${entry.id}`} />
                    <div className="min-w-0 flex-1 basis-40">
                      {entry.parentId ? <Link to="/comics/$id" params={{ id: entry.parentId }} className="break-words hover:text-accent">{entry.title}</Link> : <span className="break-words">{entry.title}</span>}
                      {entry.detail && <p className="break-words text-meta text-ink-3">{entry.detail}</p>}
                      <p className="text-meta text-ink-3">
                        {entry.releaseType === "store" ? t("comicWeekly.storeDate") : entry.releaseType === "cover" ? t("comicWeekly.coverDate") : t("comicWeekly.unknownDateSource")}
                      </p>
                      {entry.posterSource === "series" && <p className="text-meta text-ink-3">{t("comicWeekly.seriesCover")}</p>}
                      {entry.monitoring?.issue && !entry.monitoring.series && <p className="text-meta text-ink-3">{t("comicWeekly.pausedBySeries")}</p>}
                    </div>
                    <div className="flex w-full flex-wrap items-center gap-2 pl-11 sm:w-auto sm:pl-0">
                    <StateChip tone={entry.requiresFileReview ? "warning" : STATUS[entry.status].tone}>
                      {entry.requiresFileReview ? t("comicWeekly.fileReview") : STATUS[entry.status].label}
                    </StateChip>
                    <Button variant="secondary" aria-label={t(entry.monitoring?.issue ? "comicWeekly.skipIssue" : "comicWeekly.followIssue", { title: entry.title })}
                      disabled={!current || monitoring.isPending || role !== "admin" || !observe.isSuccess || observe.data?.observe !== false || !entry.parentId || !entry.monitoring}
                      onClick={() => {
                        if (!entry.parentId || !entry.monitoring) return;
                        setNotice(null);
                        monitoring.mutate({ issueId: entry.id, seriesId: entry.parentId, expectedMonitored: entry.monitoring.issue,
                          expectedSeriesMonitored: entry.monitoring.series, monitored: !entry.monitoring.issue, week: range.start });
                      }}>{t(entry.monitoring?.issue ? "comicWeekly.skip" : "comicWeekly.follow")}</Button>
                    </div>
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

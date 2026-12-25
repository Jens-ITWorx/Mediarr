import { useEffect, useRef, useState } from "react";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { hasAcquisitionRepeatFence } from "../lib/acquisition-search.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { runWantedPage, wantedSearchPage } from "../lib/paged-wanted-search.js";
import type { WantedBulkResult, WantedSearchTarget } from "../lib/wanted-bulk-search.js";
import { Button } from "./ui/index.js";

interface Props {
  queryKey: string[];
  source: unknown;
  season?: number;
  targets: WantedSearchTarget[];
  disabled: boolean;
  reason?: string;
}

export function PagedWantedSearch(props: Props) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const admin = session.data?.user.role === "admin";
  return <ScopedSearch key={JSON.stringify([props.queryKey, props.season, scope, admin])}
    {...props} scope={scope} disabled={!admin || props.disabled} />;
}

function ScopedSearch({ queryKey, season, source, targets, disabled, reason, scope }: Props & {
  scope: readonly [string, boolean] | null;
}) {
  const qc = useQueryClient();
  const mode = useObserveMode({ enabled: !disabled });
  const [cursor, setCursor] = useState<{ index: number; order: string[] }>({ index: 0, order: [] });
  const [progress, setProgress] = useState<WantedBulkResult | null>(null);
  const active = useRef(false);
  useEffect(() => () => { active.current = false; }, []);
  const history = useMutationState({
    filters: { mutationKey: ["automatic-acquisition"] },
    select: m => ({ key: m.options.mutationKey, status: m.state.status, data: m.state.data }),
  });
  const blocked = new Set(history.filter(entry => scope && entry.key?.[2] === scope[0] &&
    entry.key[3] === scope[1] && (entry.status === "pending" || hasAcquisitionRepeatFence([entry])))
    .map(entry => entry.key?.[1]));
  const page = wantedSearchPage(targets, cursor.index, cursor.order);
  const eligible = page.targets.filter(target => !blocked.has(target.resourceRef));
  const search = useMutation({
    retry: false,
    networkMode: "always",
    mutationFn: async () => {
      if (!scope || disabled) throw new Error(t("mediaSearchActions.reviewCurrentState"));
      return runWantedPage(qc, scope, eligible, () => {
        const state = qc.getQueryState(queryKey);
        return active.current && state?.status === "success" && !state.isInvalidated &&
          state.fetchStatus === "idle" && state.data === source;
      }, setProgress);
    },
    onSettled: async () => {
      active.current = false;
      await qc.invalidateQueries({ queryKey, exact: true });
    },
  });
  if (season !== undefined && !targets.length && search.isIdle) return null;
  const move = (index: number) => {
    setCursor({ index, order: page.sequence });
    search.reset();
    setProgress(null);
  };
  const count = eligible.length;
  return <span className="inline-flex max-w-full flex-wrap items-center gap-2 text-meta">
    {(page.previous !== undefined || page.next !== undefined) && <>
      <Button disabled={search.isPending || page.previous === undefined} onClick={() => move(page.previous!)}>{t("common.previous")}</Button>
      <span>{t("activityCounts.range", { start: page.offset + 1, end: page.offset + page.targets.length, total: page.total })}</span>
      <Button disabled={search.isPending || page.next === undefined} onClick={() => move(page.next!)}>{t("common.next")}</Button>
    </>}
    {(season === undefined || targets.length > 0) && <Button variant={season === undefined ? "primary" : "secondary"}
      aria-label={season !== undefined ? t("seasonMissing.searchFor", { season, count }) : undefined}
      disabled={disabled || !scope || !mode.mutationsAllowed || !count || search.isPending || history.some(m => m.status === "pending")}
      title={disabled ? reason : !page.total ? t("comicDetailPage.noWantedIssues") : !count ? t("mediaSearchActions.reviewCurrentState") : undefined}
      onClick={() => {
        if (active.current || search.isPending) return;
        active.current = true;
        setCursor({ index: page.page, order: page.sequence });
        setProgress(null);
        search.mutate();
      }}>
      {season !== undefined ? t("seasonMissing.search", { count }) :
        search.isPending ? t("comicDetailPage.searchingWanted") :
        t("residual.automatic_search_wanted_value0_2786d3", { value0: count ? ` (${count})` : "" })}
    </Button>}
    {search.isPending && <>
      {progress && <span role="status">{t("wanted.bulk.progress", { completed: progress.completed, total: progress.requested })}</span>}
      <Button title={t("wanted.bulk.stopHint")} onClick={() => { active.current = false; }}>{t("wanted.bulk.stop")}</Button>
    </>}
    {search.isError && <span role="alert">{search.error.message}</span>}
    {search.isSuccess && <span role="status" className="basis-full">
      {t("wanted.bulk.result", { grabbed: search.data.grabbed, noMatch: search.data.noMatch, failed: search.data.failed,
        deferred: search.data.deferred, remaining: search.data.remaining.length })}
      {search.data.failures.map(failure => <span className="block break-words" key={failure.resourceRef}>{failure.title} — {failure.message}</span>)}
    </span>}
  </span>;
}

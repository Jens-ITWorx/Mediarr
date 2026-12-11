import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime, formatNumber, formatRecent } from "../lib/format.js";
import { heldBackLabelKey } from "../lib/held-back.js";
import {
  anyTruncated,
  parseReleasePreview,
  shownCount,
  topJobGroups,
  type ReleasePreview,
} from "../lib/observe-release.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

const fmt = (n: number) => formatNumber(n);

/**
 * SN112: before Observe is switched off, say in plain words what Mediarr will start doing, each
 * with a link to where it can be inspected. A read of Mediarr's own records only. It is advice:
 * a failed or partial preview says so and never blocks or replaces the existing guarded action.
 */
export function ObserveReleasePreview({ partial }: { partial: boolean }) {
  const session = useSession();
  const actor = session.data?.user.id ?? null;
  const admin = session.data?.user.role === "admin";
  const preview = useQuery({
    queryKey: ["observe-release-preview", actor],
    enabled: admin && actor !== null,
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      const parsed = parseReleasePreview(await api<unknown>("/operations/observe/release-preview", { signal }));
      if (!parsed) throw new Error(t("observeRelease.failed"));
      return parsed;
    },
  });
  if (!admin) return null;
  return (
    <section
      aria-labelledby="observe-release-title"
      className="grid gap-2 border-l-2 border-warning pl-3"
    >
      <h3 id="observe-release-title" className="text-ui font-semibold text-ink">
        {t("observeRelease.title")}
      </h3>
      <p className="text-meta text-ink-2">{t("observeRelease.hint")}</p>
      {partial && <p className="text-meta text-ink-2">{t("observeRelease.partialHint")}</p>}
      {preview.isPending ? (
        <p role="status" className="text-meta text-ink-2">
          {t("observeRelease.loading")}
        </p>
      ) : preview.isError || !preview.data ? (
        <div className="grid gap-2">
          <p role="alert" className="text-meta text-ink">
            {t("observeRelease.failed")}
          </p>
          <div>
            <Button disabled={preview.isFetching} onClick={() => void preview.refetch()}>
              {t("observeRelease.retry")}
            </Button>
          </div>
        </div>
      ) : (
        <PreviewList data={preview.data} refreshing={preview.isFetching} onRefresh={() => void preview.refetch()} />
      )}
    </section>
  );
}

function Row({ children, link }: { children: ReactNode; link: ReactNode }) {
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <span className="min-w-0 text-ui text-ink">{children}</span>
      {link}
    </li>
  );
}

function Unknown({ label }: { label: string }) {
  return <span>{t("observeRelease.unknown", { label })}</span>;
}

function PreviewList({ data, refreshing, onRefresh }: { data: ReleasePreview; refreshing: boolean; onRefresh: () => void }) {
  const { heldBack, jobs, wanted, imports } = data;
  const linkClass = "text-meta text-accent underline";
  return (
    <div className="grid gap-2">
      <ul className="grid gap-1.5" aria-label={t("observeRelease.list")}>
        <Row
          link={
            <Link to="/activity" search={{ tab: "history" }} className={linkClass}>
              {t("observeRelease.link.history")}
            </Link>
          }
        >
          {heldBack.available ? (
            t("observeRelease.heldBack", {
              since: formatDateTime(heldBack.since),
              count: shownCount(heldBack.total, heldBack.truncated, fmt),
            })
          ) : (
            <Unknown label={t("observeRelease.label.heldBack")} />
          )}
        </Row>
        <Row
          link={
            <Link to="/system" className={linkClass}>
              {t("observeRelease.link.tasks")}
            </Link>
          }
        >
          {jobs.available ? (
            <>
              <span className="block">
                {t("observeRelease.queued", { count: shownCount(jobs.queued, jobs.truncated, fmt) })}
              </span>
              <span className="block">{t("observeRelease.schedules", { count: fmt(jobs.schedules) })}</span>
            </>
          ) : (
            <Unknown label={t("observeRelease.label.jobs")} />
          )}
        </Row>
        <Row
          link={
            <Link to="/wanted" className={linkClass}>
              {t("observeRelease.link.wanted")}
            </Link>
          }
        >
          {!wanted.available ? (
            <Unknown label={t("observeRelease.label.wanted")} />
          ) : wanted.activeCampaigns === 0 ? (
            t("observeRelease.wantedNone")
          ) : (
            t("observeRelease.wanted", {
              count: shownCount(wanted.dueNow, wanted.truncated, fmt),
              campaigns: fmt(wanted.activeCampaigns),
            })
          )}
        </Row>
        <Row
          link={
            <Link to="/activity" className={linkClass}>
              {t("observeRelease.link.activity")}
            </Link>
          }
        >
          {imports.available ? (
            <>
              {t("observeRelease.imports", { count: shownCount(imports.waiting, imports.truncated, fmt) })}
              {imports.oldestCompletedAt && imports.waiting > 0 && (
                <span className="text-meta text-ink-2">
                  {" "}
                  {t("observeRelease.oldest", { at: formatRecent(imports.oldestCompletedAt) })}
                </span>
              )}
            </>
          ) : (
            <Unknown label={t("observeRelease.label.imports")} />
          )}
        </Row>
      </ul>
      {jobs.available && topJobGroups(jobs).length > 0 && (
        <details className="text-meta text-ink-2">
          <summary className="w-fit cursor-pointer underline decoration-rule underline-offset-4">
            {t("observeRelease.byKind")}
          </summary>
          <ul className="mt-1 grid gap-1">
            {topJobGroups(jobs).map((group) => (
              <li key={group.jobType} className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium text-ink">
                  {t(heldBackLabelKey({ kind: "job", jobType: group.jobType, effectClass: null }))}
                </span>
                <span className="tabular-nums">
                  {t("observeRelease.kindCounts", { queued: fmt(group.queued), schedules: fmt(group.schedules) })}
                </span>
                {group.nextDueAt && (
                  <span className="text-ink-3">{t("observeRelease.nextDue", { at: formatDateTime(group.nextDueAt) })}</span>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {anyTruncated(data) && <p className="text-meta text-ink-2">{t("observeRelease.truncated")}</p>}
      <p className="flex flex-wrap items-center gap-2 text-meta text-ink-3">
        <span>{t("observeRelease.countedAt", { at: formatRecent(data.generatedAt) })}</span>
        <Button disabled={refreshing} onClick={onRefresh}>
          {t("observeRelease.retry")}
        </Button>
      </p>
    </div>
  );
}

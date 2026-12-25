import { NewsletterIssueReader, type NewsletterIssueSelection } from "../components/NewsletterIssueReader.js";
import { EmptyState, QueryErrorState } from "../components/ui/index.js";
import { backgroundFailureText } from "../lib/operator-copy.js";
import { Fragment, useState } from "react";
import { formatDate, formatDateTime } from "../lib/format.js";
import { nextIssueExpectation, yearSummaries } from "../lib/periodical-rhythm.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { canOperate, mixedReadScope, useSession } from "../auth.js";
import { Button, PageHeader, StateChip } from "../components/ui/index.js";
import { t } from "../i18n/messages.js";
import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { periodicalIssueMonth } from "../lib/periodical-issue-month.js";
import { PeriodicalCoverGrid } from "../components/PeriodicalCoverGrid.js";
import { PeriodicalRetentionSettings } from "../components/PeriodicalRetentionSettings.js";
import {
  PERIODICAL_FORMAT_OPTIONS,
  moveFormat,
  readFormatPreference,
  samePreference,
  toggleFormat,
  type PeriodicalFormatOption,
} from "../lib/periodical-format-preference.js";

/** One publication (master TODO 358): its issues by volume, download state and retention. */
interface Issue {
  identityId: string;
  volume: string;
  title: string;
  publishedAt: string | null;
  format: string | null;
  monitored: boolean;
  wanted: boolean;
  fileAssetId: string | null;
  lastError: string | null;
  enclosureUrl: string | null;
  /** OM105: the issue's cover when artwork is recorded; absent on older servers */
  posterUrl?: string | null;
}
interface Detail {
  publication: {
    identityId: string;
    title: string;
    publisher: string | null;
    description: string | null;
    feedUrl: string;
    monitored: boolean;
    formats: string[];
    retentionKeepLatest: number | null;
  };
  monitoring: { paused: boolean; lastPolledAt: string | null } | null;
  issues: Issue[];
  total: number;
}

const PAGE = 50;

export function PeriodicalDetailPage() {
  const { id } = useParams({ strict: false }) as { id: string };
  const qc = useQueryClient();
  const session = useSession();
  const role = session.data?.user.role;
  const readScope = mixedReadScope(session.isSuccess ? session.data : undefined), readScopeKey = readScope && role ? JSON.stringify([...readScope, role]) : null;
  const [readingIssue, setReadingIssue] = useState<{ issue: NewsletterIssueSelection; scopeKey: string } | null>(null);
  const operator = canOperate(role);
  const admin = role === "admin";
  const [offset, setOffset] = useState(0);
  // OM105: issues as a cover grid per year by default; the table stays for actions
  const [layout, setLayout] = useState<"grid" | "table">("grid");
  const key = ["periodicals", id, offset] as const;
  const detail = useQuery({
    queryKey: key,
    queryFn: () =>
      api<Detail>(`/periodicals/${encodeURIComponent(id)}?limit=${PAGE}&offset=${offset}`),
  });
  const readReady = detail.isSuccess && !detail.isFetching && !qc.getQueryState(key)?.isInvalidated && session.isSuccess && !session.isFetching && readScopeKey !== null;
  const openReader = (issue: Issue) => { if (readReady && readScopeKey) setReadingIssue({ issue: { identityId: issue.identityId, title: issue.title }, scopeKey: readScopeKey }); };
  const invalidate = () => qc.invalidateQueries({ queryKey: ["periodicals", id] });
  const download = useMutation({
    mutationFn: (issueId: string) =>
      api(`/periodicals/${encodeURIComponent(id)}/issues/${encodeURIComponent(issueId)}/download`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  });
  const monitor = useMutation({
    mutationFn: (input: { issueId: string; monitored: boolean }) =>
      api(
        `/periodicals/${encodeURIComponent(id)}/issues/${encodeURIComponent(input.issueId)}/monitor`,
        {
          method: "POST",
          body: JSON.stringify({ monitored: input.monitored }),
        }
      ),
    onSuccess: invalidate,
  });
  const refresh = useMutation({
    mutationFn: () => api(`/periodicals/${encodeURIComponent(id)}/refresh`, { method: "POST" }),
    onSuccess: invalidate,
  });
  // OM110: the unsaved format preference while an admin edits it
  const [preference, setPreference] = useState<PeriodicalFormatOption[] | null>(null);
  const settings = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api(`/periodicals/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: async () => {
      setPreference(null);
      await invalidate();
      await qc.invalidateQueries({ queryKey: ["periodicals"] });
    },
  });

  if (detail.isPending) return <p className="py-6 text-ui text-ink-2">{t("periodicalDetailPage.loadingPublication")}</p>;
  if (detail.isError) return <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} />;
  const { publication, issues, total, monitoring } = detail.data;
  const error = download.error ?? monitor.error ?? refresh.error ?? settings.error;
  // OM108: the usual rhythm from the listed issues, and whether the next one is overdue
  const expectation = offset === 0 ? nextIssueExpectation(issues.map((issue) => issue.publishedAt)) : null;
  // OM113: per year, how many of the listed issues are in
  const years = yearSummaries(issues);
  const issueYear = (issue: Issue): number | null => {
    const year = issue.publishedAt ? Number(issue.publishedAt.slice(0, 4)) : Number.NaN;
    return Number.isInteger(year) ? year : null;
  };

  return (
    <div className="mx-auto max-w-[1600px] space-y-5 px-3 pb-12 md:px-4">
      <PageHeader
        eyebrow={t("periodicalDetailPage.periodical")}
        title={publication.title}
        {...(publication.publisher ? { subtitle: publication.publisher } : {})}
        actions={
          operator ? (
            <Button disabled={refresh.isPending} onClick={() => refresh.mutate()}>
              {refresh.isPending ? t("periodicalDetailPage.readingFeed") : t("periodicalDetailPage.refreshCatalogue")}
            </Button>
          ) : undefined
        }
      />
      <div className="flex flex-wrap items-end gap-3 text-ui">
        <span>
          {(Boolean(total === 1) ? t("periodicalDetailPage.issueFormats", { total, toUpperCase: publication.formats.join(", ").toUpperCase(), value: monitoring?.lastPolledAt
            ? t("residual.feed_read_value0_6e8ddc", { value0: formatDateTime(monitoring.lastPolledAt) })
            : "" }) : t("periodicalDetailPage.issuesFormats", { total, toUpperCase: publication.formats.join(", ").toUpperCase(), value: monitoring?.lastPolledAt
            ? t("residual.feed_read_value0_6e8ddc", { value0: formatDateTime(monitoring.lastPolledAt) })
            : "" }))}
        </span>
        {publication.monitored && !monitoring?.paused ? (
          <StateChip tone="success">{t("periodicalDetailPage.monitored")}</StateChip>
        ) : (
          <StateChip tone="neutral">{t("periodicalDetailPage.notMonitored")}</StateChip>
        )}
        {expectation && (
          <span className={expectation.late ? "text-warning" : "text-ink-2"}>
            {t(`periodicalDetailPage.cadence.${expectation.cadence}`)} ·{" "}
            {t(expectation.late ? "periodicalDetailPage.nextIssueLate" : "periodicalDetailPage.nextIssueAround", {
              date: formatDate(new Date(expectation.expectedAt).toISOString().slice(0, 10)),
            })}
          </span>
        )}
        {admin && (
          <>
            <Button
              disabled={settings.isPending}
              onClick={() => settings.mutate({ monitored: !publication.monitored })}
            >
              {publication.monitored ? t("periodicalDetailPage.stopMonitoring") : t("periodicalDetailPage.monitor")}
            </Button>
          </>
        )}
      </div>
      <PeriodicalRetentionSettings publicationId={id} />
      {admin && (() => {
        const saved = readFormatPreference(publication.formats);
        const current = preference ?? saved;
        return (
          <section aria-labelledby="periodical-format-preference" className="max-w-xl rounded-panel border border-rule p-3">
            <h2 id="periodical-format-preference" className="text-ui font-semibold">{t("periodicalFormats.heading")}</h2>
            <p className="mt-0.5 text-meta text-ink-3">{t("periodicalFormats.hint")}</p>
            <ol className="mt-2 grid gap-1">
              {current.map((format, index) => (
                <li key={format} className="flex flex-wrap items-center gap-2 text-ui">
                  <span className="w-6 text-meta text-ink-3">{index + 1}.</span>
                  <span className="min-w-12 font-medium">{format.toUpperCase()}</span>
                  <Button variant="ghost" className="px-2 text-meta" disabled={index === 0 || settings.isPending}
                    aria-label={t("periodicalFormats.moveUp", { format: format.toUpperCase() })}
                    onClick={() => setPreference(moveFormat(current, index, -1))}>{t("periodicalFormats.up")}</Button>
                  <Button variant="ghost" className="px-2 text-meta" disabled={index === current.length - 1 || settings.isPending}
                    aria-label={t("periodicalFormats.moveDown", { format: format.toUpperCase() })}
                    onClick={() => setPreference(moveFormat(current, index, 1))}>{t("periodicalFormats.down")}</Button>
                  <Button variant="ghost" className="px-2 text-meta" disabled={current.length <= 1 || settings.isPending}
                    aria-label={t("periodicalFormats.removeLabel", { format: format.toUpperCase() })}
                    onClick={() => setPreference(toggleFormat(current, format, false))}>{t("periodicalFormats.remove")}</Button>
                </li>
              ))}
            </ol>
            {PERIODICAL_FORMAT_OPTIONS.some((format) => !current.includes(format)) && (
              <div className="mt-2 flex flex-wrap items-center gap-2 text-meta text-ink-3">
                <span>{t("periodicalFormats.notAccepted")}</span>
                {PERIODICAL_FORMAT_OPTIONS.filter((format) => !current.includes(format)).map((format) => (
                  <Button key={format} variant="secondary" className="px-2 text-meta" disabled={settings.isPending}
                    aria-label={t("periodicalFormats.addLabel", { format: format.toUpperCase() })}
                    onClick={() => setPreference(toggleFormat(current, format, true))}>{t("periodicalFormats.add", { format: format.toUpperCase() })}</Button>
                ))}
              </div>
            )}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button disabled={samePreference(current, saved) || settings.isPending}
                onClick={() => settings.mutate({ formats: current })}>{t("periodicalFormats.save")}</Button>
              {!samePreference(current, saved) && (
                <Button variant="ghost" disabled={settings.isPending} onClick={() => setPreference(null)}>{t("periodicalFormats.reset")}</Button>
              )}
            </div>
          </section>
        );
      })()}
      {error && (
        <p role="alert" className="text-ui text-danger">
          {error.message}
        </p>
      )}
      <div role="group" aria-label={t("periodicalGrid.layout")} className="flex w-fit overflow-hidden rounded-control border border-rule">
        {(["grid", "table"] as const).map((value) => (
          <Button
            key={value}
            variant={layout === value ? "primary" : "ghost"}
            aria-pressed={layout === value}
            className="rounded-none"
            onClick={() => setLayout(value)}
          >
            {value === "grid" ? t("periodicalGrid.grid") : t("periodicalGrid.table")}
          </Button>
        ))}
      </div>
      {issues.length === 0 ? <EmptyState title={t("periodicalGrid.empty")} description={t("periodicalGrid.emptyHint")} action={operator ? <Button disabled={refresh.isPending} onClick={() => refresh.mutate()}>{refresh.isPending ? t("periodicalDetailPage.readingFeed") : t("periodicalDetailPage.refreshCatalogue")}</Button> : undefined} /> : layout === "grid" ? (
        <PeriodicalCoverGrid issues={issues} onReadIssue={openReader} readDisabled={!readReady} />
      ) : (
      <table className="w-full text-left text-ui">
        <thead className="border-b border-rule text-ink-3">
          <tr>
            <th className="py-2 pr-3 font-medium">{t("periodicalDetailPage.issue")}</th>
            <th className="py-2 pr-3 font-medium">{t("periodicalDetailPage.volume")}</th>
            <th className="py-2 pr-3 font-medium">{t("periodicalDetailPage.edition")}</th>
            <th className="py-2 pr-3 font-medium">{t("periodicalDetailPage.state")}</th>
            {operator && <th className="py-2 font-medium">{t("periodicalDetailPage.actions")}</th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-rule">
          {issues.map((issue, index) => (
            <Fragment key={issue.identityId}>
            {issueYear(issue) !== null && issueYear(issue) !== (index > 0 ? issueYear(issues[index - 1]!) : null) && (
              <tr className="bg-raised/60">
                <th colSpan={operator ? 5 : 4} scope="colgroup" className="py-1.5 pr-3 text-meta font-semibold text-ink-2">
                  {t("periodicalDetailPage.yearSummary", {
                    year: issueYear(issue)!,
                    have: years.get(issueYear(issue)!)?.have ?? 0,
                    total: years.get(issueYear(issue)!)?.total ?? 0,
                  })}
                </th>
              </tr>
            )}
            <tr>
              <td className="py-2 pr-3">
                <span className="block">{issue.title}</span>
                <Button variant="ghost" className="mt-1" disabled={!readReady} aria-label={t("newsletterReader.open", { title: issue.title })} onClick={() => openReader(issue)}>{t("newsletterReader.openShort")}</Button>
                {issue.publishedAt && (
                  // VI048: the month an issue belongs to, the exact date stays machine-readable
                  <time dateTime={issue.publishedAt.slice(0, 10)} className="text-ink-3">
                    {periodicalIssueMonth(issue.publishedAt, intlLocale(readUiLocale())) ?? (Number.isFinite(Date.parse(issue.publishedAt)) ? formatDate(issue.publishedAt.slice(0, 10)) : "—")}
                  </time>
                )}
                {issue.lastError && !issue.fileAssetId && (
                  <div className="text-danger"><p>{backgroundFailureText(issue.lastError)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{issue.lastError}</pre></details></div>
                )}
              </td>
              <td className="py-2 pr-3">{issue.volume}</td>
              <td className="py-2 pr-3">
                {issue.format ? issue.format.toUpperCase() : t("periodicalDetailPage.unsupported")}
              </td>
              <td className="py-2 pr-3">
                {issue.fileAssetId ? (
                  <StateChip tone="success">{t("periodicalDetailPage.downloaded")}</StateChip>
                ) : issue.wanted ? (
                  <StateChip tone="wanted">{t("periodicalDetailPage.wanted")}</StateChip>
                ) : (
                  <StateChip tone="neutral">{issue.monitored ? t("periodicalDetailPage.notWanted") : t("periodicalDetailPage.skipped")}</StateChip>
                )}
              </td>
              {operator && (
                <td className="py-2">
                  <div className="flex flex-wrap gap-2">
                    {!issue.fileAssetId && issue.enclosureUrl && issue.format && (
                      <Button
                        disabled={download.isPending}
                        onClick={() => download.mutate(issue.identityId)}
                      >{t("periodicalDetailPage.download")}</Button>
                    )}
                    {!issue.fileAssetId && (
                      // OM106 — want or skip in one click, with the current choice visible
                      <div
                        role="group"
                        aria-label={t("periodicalDetailPage.wantOrSkip", { title: issue.title })}
                        className="inline-flex overflow-hidden rounded-control border border-rule-strong"
                      >
                        {([true, false] as const).map((wanted) => (
                          <Button
                            key={String(wanted)}
                            variant={issue.monitored === wanted ? "primary" : "ghost"}
                            aria-pressed={issue.monitored === wanted}
                            className="rounded-none"
                            disabled={monitor.isPending}
                            onClick={() => {
                              if (issue.monitored !== wanted)
                                monitor.mutate({ issueId: issue.identityId, monitored: wanted });
                            }}
                          >
                            {wanted ? t("periodicalDetailPage.segment.want") : t("periodicalDetailPage.skip")}
                          </Button>
                        ))}
                      </div>
                    )}
                  </div>
                </td>
              )}
            </tr>
            </Fragment>
          ))}
        </tbody>
      </table>
      )}
      {total > PAGE && (
        <div className="flex items-center gap-3 text-ui">
          <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>{t("periodicalDetailPage.newerIssues")}</Button>
          <span>
            {t("periodicalDetailPage.of", { offset: offset + 1, min: Math.min(offset + PAGE, total), total })}
          </span>
          <Button disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>{t("periodicalDetailPage.olderIssues")}</Button>
        </div>
      )}
      <NewsletterIssueReader publicationId={id} issue={readingIssue && readingIssue.scopeKey === readScopeKey ? readingIssue.issue : null} readReady={readReady} onClose={() => setReadingIssue(null)} />
    </div>
  );
}

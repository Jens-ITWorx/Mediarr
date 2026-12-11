import { formatDate } from "../lib/format.js";
import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { t } from "../i18n/messages.js";
import { periodicalIssueMonth } from "../lib/periodical-issue-month.js";
import {
  coverGridByYear,
  periodicalIssueState,
  type CoverGridIssue,
  type PeriodicalIssueState,
} from "../lib/periodical-cover-grid.js";
import { Button, EmptyState, IconStateChip, PosterCard, PosterGrid } from "./ui/index.js";

const STATE_CHIP: Record<PeriodicalIssueState, { tone: "success" | "wanted" | "neutral"; icon: string }> = {
  downloaded: { tone: "success", icon: "download_done" },
  wanted: { tone: "wanted", icon: "search" },
  skipped: { tone: "neutral", icon: "block" },
  notWanted: { tone: "neutral", icon: "remove" },
};

/**
 * OM105 — a periodical's issues as a cover grid per year. An issue with recorded artwork shows its
 * cover; without one the tile is typographic (title and month), never an invented cover.
 */
export function PeriodicalCoverGrid<T extends CoverGridIssue & { title: string; posterUrl?: string | null }>({
  issues, onReadIssue, readDisabled = false,
}: {
  issues: T[]; onReadIssue?: (issue: T) => void; readDisabled?: boolean;
}) {
  if (issues.length === 0) return <EmptyState title={t("periodicalGrid.empty")} description={t("periodicalGrid.emptyHint")} />;
  const groups = coverGridByYear(issues);
  const locale = intlLocale(readUiLocale());
  return (
    <div className="grid gap-5">
      {groups.map((group) => {
        const have = group.issues.filter((issue) => issue.fileAssetId).length;
        const heading =
          group.year === null
            ? t("periodicalGrid.unknownYear", { have, total: group.issues.length })
            : t("periodicalDetailPage.yearSummary", { year: group.year, have, total: group.issues.length });
        return (
          <section key={group.year ?? "unknown"} aria-label={heading}>
            <h2 className="mb-2 text-meta font-semibold text-ink-2">{heading}</h2>
            <PosterGrid dense>
              {group.issues.map((issue) => {
                const state = periodicalIssueState(issue);
                const month = issue.publishedAt ? periodicalIssueMonth(issue.publishedAt, locale) : null;
                const card = (
                  <PosterCard
                    key={issue.identityId}
                    {...{ title: issue.title }}
                    subtitle={month ?? (issue.publishedAt && Number.isFinite(Date.parse(issue.publishedAt)) ? formatDate(issue.publishedAt.slice(0, 10)) : null)}
                    posterUrl={issue.posterUrl ?? null}
                    dimmed={state === "skipped"}
                    state={
                      <IconStateChip
                        tone={STATE_CHIP[state].tone}
                        icon={STATE_CHIP[state].icon}
                        label={t(`periodicalGrid.state.${state}`)}
                      />
                    }
                  />
                );
                return onReadIssue ? <Button variant="ghost" key={issue.identityId} disabled={readDisabled} onClick={() => onReadIssue(issue)} aria-label={t("newsletterReader.open", { title: issue.title })} className="block h-full w-full text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-info disabled:cursor-not-allowed">{card}</Button> : card;
              })}
            </PosterGrid>
          </section>
        );
      })}
    </div>
  );
}

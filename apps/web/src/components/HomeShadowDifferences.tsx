import { Link } from "@tanstack/react-router";
import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { formatRelative } from "../lib/format.js";
import { useShadowSummary } from "../lib/shadow-summary-query.js";
import { newestComparison, shadowDomainState, shadowWeekTotals, type ShadowDomainSummary } from "../lib/shadow-summary.js";
import { Button, ExactTime, SectionLabel, StateChip } from "./ui/index.js";

const DOMAIN_LABEL = { movie: "wanted.domain.movie", series: "wanted.domain.series" } as const;

/** "Last compared 3 days ago" or "Not compared yet": never an empty week shown as agreement. */
export function ComparedAge({ at }: { at: string | null }) {
  if (at === null) return <span>{t("shadowSummary.neverCompared")}</span>;
  return (
    <ExactTime at={at}>
      {t("shadowSummary.lastCompared", { age: formatRelative(at) })}
    </ExactTime>
  );
}

function DomainLine({ domain }: { domain: ShadowDomainSummary }) {
  const state = shadowDomainState(domain);
  return (
    <li className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-b border-rule py-2 last:border-0">
      <span className="min-w-0">
        <span className="text-ui font-medium text-ink">{t(DOMAIN_LABEL[domain.domain])}</span>
        <span className="block text-meta text-ink-3">
          {state === "never" || state === "stale" ? (
            t("shadowSummary.noneThisWeek")
          ) : (
            t("shadowSummary.weekCounts", { different: domain.different, same: domain.same, compared: domain.compared })
          )}
          {" · "}
          <ComparedAge at={domain.lastComparedAt} />
        </span>
        {domain.unreadable > 0 && (
          <span className="block text-meta text-ink">{t("shadowSummary.unreadable", { count: domain.unreadable })}</span>
        )}
      </span>
      {state === "differs" ? (
        <StateChip tone="warning">{t("shadowSummary.state.differs")}</StateChip>
      ) : state === "agrees" ? (
        <StateChip tone="success">{t("shadowSummary.state.agrees")}</StateChip>
      ) : (
        <StateChip tone="neutral">{t(`shadowSummary.state.${state}`)}</StateChip>
      )}
    </li>
  );
}

/**
 * SN119: on Start during Observe/Shadow, the week's differences between Mediarr and the old stack,
 * from saved comparisons only. The parent decides visibility (admin, Observe or Shadow).
 */
export function HomeShadowDifferences() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedHomeShadowDifferences key={JSON.stringify(scope)} scope={scope} />;
}

function ScopedHomeShadowDifferences({ scope }: { scope: readonly [string, boolean] }) {
  const summary = useShadowSummary(scope);
  const data = summary.data;
  const totals = data ? shadowWeekTotals(data) : null;
  return (
    <section className="mt-3 rounded-panel border border-rule bg-raised p-3">
      <SectionLabel trailing={data ? <ComparedAge at={newestComparison(data)} /> : undefined}>
        {t("shadowSummary.homeTitle")}
      </SectionLabel>
      {summary.isPending ? (
        <p role="status" className="py-2 text-ui text-ink-3">{t("common.loading")}</p>
      ) : summary.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 py-2 text-ui">
          <span className="text-danger">{t("shadowSummary.error")}</span>
          <Button variant="secondary" onClick={() => void summary.refetch()}>{t("homePage.retry")}</Button>
        </div>
      ) : data && totals ? (
        <>
          <p className="text-ui text-ink">
            {totals.compared
              ? t("shadowSummary.weekTotal", { different: totals.different, same: totals.same })
              : t("shadowSummary.weekNone")}
          </p>
          <ul className="mt-1">
            {data.domains.map((domain) => (
              <DomainLine key={domain.domain} domain={domain} />
            ))}
          </ul>
          {data.truncated && <p className="mt-1 text-meta text-ink-3">{t("shadowSummary.truncated")}</p>}
        </>
      ) : null}
      <Link to="/shadow" className="mt-2 inline-block text-meta font-medium text-accent underline underline-offset-4">
        {t("shadowSummary.open")}
      </Link>
    </section>
  );
}

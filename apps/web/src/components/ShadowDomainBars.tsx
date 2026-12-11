import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { chartColorClass } from "../lib/chart-palette.js";
import { shadowBars } from "../lib/shadow-bars.js";
import { useShadowSummary } from "../lib/shadow-summary-query.js";
import type { ShadowDomainSummary } from "../lib/shadow-summary.js";
import { ComparedAge } from "./HomeShadowDifferences.js";
import { Button, SectionLabel } from "./ui/index.js";

const DOMAIN_LABEL = { movie: "wanted.domain.movie", series: "wanted.domain.series" } as const;

/**
 * VI078: on the Shadow page, the week's saved comparisons per media type as two bars side by side
 * (old stack, and the same decision in Mediarr) with the difference as a number. "Compare now"
 * preselects the matching old app in the form below.
 */
export function ShadowDomainBars({ onCompare }: { onCompare: (app: "radarr" | "sonarr") => void }) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedBars key={JSON.stringify(scope)} scope={scope} onCompare={onCompare} />;
}

function ScopedBars({
  scope,
  onCompare,
}: {
  scope: readonly [string, boolean];
  onCompare: (app: "radarr" | "sonarr") => void;
}) {
  const summary = useShadowSummary(scope);
  if (summary.isPending)
    return (
      <p role="status" className="mt-4 text-ui text-ink-3">
        {t("common.loading")}
      </p>
    );
  if (summary.isError)
    return (
      <p role="alert" className="mt-4 text-ui text-danger">
        {t("shadowSummary.error")}{" "}
        <Button variant="ghost" onClick={() => void summary.refetch()}>
          {t("shadow.retry")}
        </Button>
      </p>
    );
  return (
    <section className="mt-4 rounded-panel border border-rule bg-raised p-4" aria-labelledby="shadow-bars-heading">
      <SectionLabel as="h2">
        <span id="shadow-bars-heading">{t("vima.shadowBars.heading", { days: summary.data.windowDays })}</span>
      </SectionLabel>
      <ul className="grid gap-4 md:grid-cols-2">
        {summary.data.domains.map((domain) => (
          <DomainBars key={domain.domain} domain={domain} onCompare={onCompare} />
        ))}
      </ul>
    </section>
  );
}

function DomainBars({ domain, onCompare }: { domain: ShadowDomainSummary; onCompare: (app: "radarr" | "sonarr") => void }) {
  const bars = shadowBars(domain);
  return (
    <li className="grid gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-ui font-medium text-ink">{t(DOMAIN_LABEL[domain.domain])}</span>
        <span className="text-meta text-ink-3">
          <ComparedAge at={domain.lastComparedAt} />
        </span>
      </div>
      {bars ? (
        <>
          <Bar label={t("vima.shadowBars.oldStack", { app: domain.app === "radarr" ? t("shadowComparisonPage.radarr") : t("shadowComparisonPage.sonarr") })} value={bars.oldStack} fraction={1} tone="bg-chart-other" />
          <Bar label={t("vima.shadowBars.mediarrSame")} value={bars.sameInMediarr} fraction={bars.sameFraction} tone={chartColorClass(domain.domain)} />
          <p className="text-meta text-ink-2">
            {bars.different > 0 ? (
              <span className="font-semibold text-ink">{t("vima.shadowBars.different", { count: bars.different })}</span>
            ) : (
              t("vima.shadowBars.noDifference")
            )}
            {bars.other > 0 && <> · {t("vima.shadowBars.other", { count: bars.other })}</>}
          </p>
        </>
      ) : (
        <p className="text-meta text-ink-3">{t("shadowSummary.noneThisWeek")}</p>
      )}
      <div>
        <Button variant="ghost" onClick={() => onCompare(domain.app)}>
          {t("vima.shadowBars.compareNow")}
        </Button>
      </div>
    </li>
  );
}

function Bar({ label, value, fraction, tone }: { label: string; value: number; fraction: number; tone: string }) {
  return (
    <div className="grid grid-cols-[minmax(7rem,auto)_1fr_auto] items-center gap-2 text-meta">
      <span className="text-ink-2">{label}</span>
      <span aria-hidden="true" className="block h-2.5 overflow-hidden rounded-full bg-interactive">
        <span className={`block h-full rounded-full ${tone}`} style={{ width: `${Math.round(fraction * 100)}%` }} />
      </span>
      <span className="tabular-nums text-ink">{value}</span>
    </div>
  );
}

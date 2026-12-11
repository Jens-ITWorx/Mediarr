import { Link } from "@tanstack/react-router";
import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { useShadowSummary } from "../lib/shadow-summary-query.js";
import { shadowDomainState, type ShadowDomainSummary } from "../lib/shadow-summary.js";
import { ComparedAge } from "./HomeShadowDifferences.js";
import { Button, SectionLabel, StateChip } from "./ui/index.js";

const DOMAIN_LABEL = { movie: "wanted.domain.movie", series: "wanted.domain.series" } as const;

/** One domain's agreement with the old stack; without saved evidence it says there is none. */
function ReadinessRow({ domain }: { domain: ShadowDomainSummary }) {
  const state = shadowDomainState(domain);
  const detail =
    state === "never"
      ? t("takeoverReadiness.noEvidence")
      : state === "stale"
        ? t("takeoverReadiness.noRecentEvidence")
        : state === "inconclusive"
          ? t("takeoverReadiness.inconclusive", { compared: domain.compared })
          : t("takeoverReadiness.agreement", { same: domain.same, decided: domain.same + domain.different });
  return (
    <li className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 border-b border-rule py-2.5 last:border-0">
      <span className="min-w-0">
        <span className="block text-ui font-medium text-ink">{t(DOMAIN_LABEL[domain.domain])}</span>
        <span className="block text-meta text-ink-2">{detail}</span>
        {state !== "never" && (
          <span className="block text-meta text-ink-3">
            <ComparedAge at={domain.lastComparedAt} />
          </span>
        )}
      </span>
      {state === "agrees" ? (
        <StateChip tone="success">{t("shadowSummary.state.agrees")}</StateChip>
      ) : state === "differs" ? (
        <StateChip tone="warning">{t("shadowSummary.state.differs")}</StateChip>
      ) : (
        <StateChip tone="neutral">{t("takeoverReadiness.state.noEvidence")}</StateChip>
      )}
    </li>
  );
}

/**
 * SN074: the last onboarding card, "ready to take over?", from saved Shadow comparisons only. It
 * never runs a comparison or a takeover; the Shadow page and the takeover panel stay the way in.
 */
export function OnboardingTakeoverReadiness() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedReadiness key={JSON.stringify(scope)} scope={scope} />;
}

function ScopedReadiness({ scope }: { scope: readonly [string, boolean] }) {
  const summary = useShadowSummary(scope);
  return (
    <section className="mt-6" aria-labelledby="onboarding-takeover-readiness">
      <SectionLabel>
        <span id="onboarding-takeover-readiness">{t("takeoverReadiness.title")}</span>
      </SectionLabel>
      <p className="text-meta text-ink-3">{t("takeoverReadiness.hint")}</p>
      {summary.isPending ? (
        <p role="status" className="py-2 text-meta text-ink-3">{t("common.loading")}</p>
      ) : summary.isError ? (
        <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-meta">
          <span className="text-danger">{t("shadowSummary.error")}</span>
          <Button variant="secondary" onClick={() => void summary.refetch()}>{t("onboarding.retry")}</Button>
        </div>
      ) : (
        <ul className="mt-2">
          {summary.data.domains.map((domain) => (
            <ReadinessRow key={domain.domain} domain={domain} />
          ))}
        </ul>
      )}
      <p className="mt-2 text-meta text-ink-3">
        <Link to="/shadow" className="font-medium text-accent underline underline-offset-4">
          {t("takeoverReadiness.open")}
        </Link>
      </p>
    </section>
  );
}

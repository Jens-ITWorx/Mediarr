import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useSession } from "../auth.js";
import { Button, SectionLabel, StateChip } from "./ui/index.js";
import {
  IntegrityDuplicateRemediation,
  type DuplicateRemediationPlanContext,
} from "./IntegrityDuplicateRemediation.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

interface Plan extends DuplicateRemediationPlanContext {
  createdAt: string;
  lastRevalidatedAt: string | null;
}

/** Storage-facing operator surface for plans that passed decoded-audio review. */
export function IntegrityDuplicateRemediationCenter() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const plans = useQuery({
    queryKey: ["integrity-audio-duplicate-plans"],
    queryFn: () => api<{ plans: Plan[] }>("/integrity/audio-duplicates/plans"),
    enabled: isAdmin,
  });

  if (session.isPending) return <p role="status">{t("integrityDuplicateRemediationCenter.loadingIntegrityAccess")}</p>;
  if (session.isError) {
    return (
      <p role="alert">{t("integrityDuplicateRemediationCenter.integrityAccessCouldNotBe")}<Button onClick={() => void session.refetch()}>{t("integrityDuplicateRemediationCenter.retry")}</Button>
      </p>
    );
  }
  if (!isAdmin) return null;

  const actionable =
    plans.data?.plans.filter((plan) =>
      ["ready_for_journal", "approved", "stale"].includes(plan.status)
    ) ?? [];

  return (
    <section
      id="duplicate-remediation"
      className="mt-3 scroll-mt-6 rounded-panel border border-rule bg-raised p-3"
    >
      <SectionLabel>{t("integrityDuplicateRemediationCenter.duplicateRemediation")}</SectionLabel>
      <p className="mt-1 text-ui text-ink-3">{t("integrityDuplicateRemediationCenter.reviewedAudioMatchesCanBe")}</p>
      {observe.data?.observe && (
        <p className="mt-2 text-xs text-warning">{t("integrityDuplicateRemediationCenter.observeIsActiveReviewRemains")}</p>
      )}
      {plans.isPending && <p role="status" className="mt-2">{t("integrityDuplicateRemediationCenter.loadingReviewedDuplicatePlans")}</p>}
      {plans.isError && (
        <p role="alert" className="mt-2 text-sm text-danger">{t("integrityDuplicateRemediationCenter.reviewedDuplicatePlansCouldNot")}
          <Button onClick={() => void plans.refetch()}>{t("integrityDuplicateRemediationCenter.retry")}</Button>
        </p>
      )}
      {plans.isSuccess && actionable.length === 0 && (
        <p className="mt-2 text-sm text-ink-3">{t("integrityDuplicateRemediationCenter.noReviewedDuplicatePlanCurrently")}</p>
      )}
      <div className="mt-3 space-y-3">
        {actionable.map((plan) => (
          <div key={plan.id} className="rounded-control border border-rule bg-canvas p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium">{t("integrityDuplicateRemediationCenter.reviewedDuplicateSet")}</span>
              <StateChip
                tone={
                  plan.status === "ready_for_journal"
                    ? "success"
                    : plan.status === "stale"
                      ? "warning"
                      : "neutral"
                }
              >
                {plan.status.replaceAll("_", " ").toUpperCase()}
              </StateChip>
            </div>
            {plan.status === "approved" && (
              <p className="mt-2 text-xs text-ink-3">{t("integrityDuplicateRemediationCenter.returnToStudioIntegrityAnd")}</p>
            )}
            {plan.status === "stale" && (
              <p role="alert" className="mt-2 text-xs text-warning">{t("integrityDuplicateRemediationCenter.theOriginalEvidenceDriftedThis")}</p>
            )}
            {(plan.status === "ready_for_journal" || plan.status === "stale") && (
              <IntegrityDuplicateRemediation plan={plan} observe={observe.data?.observe ?? true} />
            )}
          </div>
        ))}
      </div>
    </section>
  );
}

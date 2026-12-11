import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api, ApiRequestError } from "../lib/api.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { decisionChain, type DecisionRule } from "../lib/decision-chain.js";

const RULE_LABEL: Record<DecisionRule, MessageKey> = {
  quality: "vi007.rule.quality",
  formatScore: "vi007.rule.formatScore",
  restrictionPreference: "vi007.rule.restrictionPreference",
  revision: "vi007.rule.revision",
  protocolPreference: "vi007.rule.protocolPreference",
  sizePreference: "vi007.rule.sizePreference",
  seeders: "vi007.rule.seeders",
};

/** VI007: the ranking rules as a chain — equal, the deciding rule (large, with both scores), never needed. */
function DecisionChainView({ ranking }: { ranking: DecisionRankingView | null }) {
  const chain = decisionChain(ranking);
  if (chain.outcome !== "decided") return null;
  return (
    <ol aria-label={t("vi007.chain")} className="flex flex-wrap items-center gap-1 py-1">
      {chain.steps.map((step, index) => (
        <li key={step.rule} className="inline-flex items-center gap-1">
          {index > 0 && <UiIcon name="chevron_right" className="text-meta text-ink-3" />}
          {step.state === "decisive" ? (
            <span className="inline-flex flex-col rounded-control border-2 border-accent bg-raised px-2 py-1 text-ink">
              <span className="inline-flex items-center gap-1 text-ui font-semibold">
                <UiIcon name="check_circle" className="text-ui text-success" />
                {t(RULE_LABEL[step.rule])}
              </span>
              <span className="text-meta text-ink-2">
                {chain.winnerScore !== null && chain.secondScore !== null
                  ? t("vi007.decisiveScores", { winner: chain.winnerScore, second: chain.secondScore })
                  : t("vi007.decisive")}
              </span>
            </span>
          ) : (
            <span className={`inline-flex items-center gap-1 rounded-control border border-rule px-1.5 py-0.5 text-meta ${step.state === "equal" ? "text-ink-2" : "text-ink-3"}`}>
              <UiIcon name={step.state === "equal" ? "drag_handle" : "remove"} className="text-meta" />
              <span>{t(RULE_LABEL[step.rule])}</span>
              <span className="sr-only">{step.state === "equal" ? t("vi007.equal") : t("vi007.unused")}</span>
            </span>
          )}
        </li>
      ))}
    </ol>
  );
}

export type DecisionRankingView = {
  selection: "automatic" | "manual" | "none";
  winnerGroupKey: string | null;
  acceptedCount: number;
  rejectedCount: number;
  pendingCount: number;
  secondChoice: {
    groupKey: string;
    title: string;
    decidedBy: string | null;
    winnerScore: number | null;
    secondScore: number | null;
  } | null;
};

type Replay =
  | { status: "unavailable"; reason: "legacy_snapshot" | "input_not_retained" | "domain_matcher" }
  | {
      status: "replayed";
      selection: "automatic" | "manual";
      original: { winnerTitle: string | null; reproducible: boolean };
      proposed: { winnerTitle: string | null; policyVersion: string };
      winnerChanged: boolean;
      acceptanceChanges: { groupKey: string; title: string; before: boolean; after: boolean }[];
    };

const SCORE_LABELS: Record<string, string> = {
  quality: "quality",
  formatScore: "custom format score",
  restrictionPreference: "release restriction preference",
  revision: "revision (proper/repack)",
  protocolPreference: "preferred protocol",
  sizePreference: "size preference",
  seeders: "seeders",
};
const UNAVAILABLE: Record<string, string> = {
  get legacy_snapshot() { return t("decisionAudit.recordedBeforePolicyHistoryWas"); },
  get input_not_retained() { return t("decisionAudit.theReleaseInputWasToo"); },
  get domain_matcher() { return t("decisionAudit.thisDecisionUsedDomainSpecific"); },
};

export type DecisionReplayability =
  "available" | "legacy_snapshot" | "input_not_retained" | "domain_matcher";

export function DecisionAudit({
  id,
  policyVersion,
  ranking,
  replay: replayability,
}: {
  id: string;
  policyVersion: string | null;
  ranking: DecisionRankingView | null;
  replay: DecisionReplayability;
}) {
  const [result, setResult] = useState<Replay | null>(null);
  const replay = useMutation({
    mutationFn: async () => api<Replay>(`/decisions/${encodeURIComponent(id)}/replay`),
    onSuccess: setResult,
  });
  const second = ranking?.secondChoice ?? null;
  return (
    <div className="mt-2 space-y-1 border-l-2 border-info pl-3 text-meta text-ink-2">
      <p className="text-meta text-ink-3">{t("decisionAudit.policyVersion", { value: policyVersion ? policyVersion.slice(0, 12) : t("residual.not_recorded_legacy_b035d8"), value2: ranking ? t("residual.value0_selection_3c9f24", { value0: ranking.selection }) : "" })}
      </p>
      {ranking && (
        <p>
          {t("decisionAudit.acceptedRejected", { acceptedCount: ranking.acceptedCount, rejectedCount: ranking.rejectedCount, value: ranking.pendingCount ? t("residual.value0_in_delay_window_0259d8", { value0: ranking.pendingCount }) : "", value2: second
            ? second.decidedBy
              ? t("residual.preferred_over_value0_on_value1_value2_vs_value3_474342", { value0: second.title, value1: SCORE_LABELS[second.decidedBy] ?? second.decidedBy, value2: second.winnerScore, value3: second.secondScore })
              : ranking.selection === "manual"
                ? t("residual.manually_chosen_over_the_automatic_ranking_value0_ra_c50dde", { value0: second.title })
                : t("residual.tied_with_value0_the_first_ranked_release_was_kept_66ba67", { value0: second.title })
            : ranking.selection !== "none"
              ? t("residual.no_other_accepted_release_50e363")
              : "" })}
        </p>
      )}
      <DecisionChainView ranking={ranking} />
      {replayability === "available" ? (
        <Button
          variant="ghost"
          className="mt-1"
          disabled={replay.isPending}
          onClick={() => replay.mutate()}
        >
          <UiIcon name="history" />
          {replay.isPending ? t("decisionAudit.replaying") : t("decisionAudit.replayWithCurrentProfile")}
        </Button>
      ) : (
        <p className="text-ink-3">{UNAVAILABLE[replayability]}</p>
      )}
      {replay.isError && (
        <p className="text-danger" role="status">
          {replay.error instanceof ApiRequestError && replay.error.status === 404
            ? t("decisionAudit.theQualityProfileThisDecision")
            : t("decisionAudit.replayCouldNotBeCompleted")}
        </p>
      )}
      {result && (
        <div role="status" className="mt-1">
          {result.status === "unavailable" ? (
            <p className="text-ink-3">{UNAVAILABLE[result.reason]}</p>
          ) : (
            <>
              <p>
                {result.selection === "manual"
                  ? result.proposed.winnerTitle
                    ? t("decisionAudit.theCurrentProfileWouldStill", { winnerTitle: result.proposed.winnerTitle })
                    : t("decisionAudit.theCurrentProfileWouldNo", { winnerTitle: result.original.winnerTitle ?? t("comicsPage.unknown") })
                  : result.winnerChanged
                    ? t("decisionAudit.theCurrentProfileWouldPick", { winnerTitle: result.proposed.winnerTitle ?? t("residual.nothing_1785cf"), winnerTitle2: result.original.winnerTitle ?? t("residual.nothing_1785cf") })
                    : t("residual.the_current_profile_would_make_the_same_choice_value_f54152", { value0: result.proposed.winnerTitle ? ` ("${result.proposed.winnerTitle}")` : "" })}
              </p>
              {!result.original.reproducible && (
                <p className="text-warning">{t("decisionAudit.theStoredPolicyNoLonger")}</p>
              )}
              {result.acceptanceChanges.length > 0 && (
                <ul className="list-disc pl-4">
                  {result.acceptanceChanges.map((change) => (
                    <li key={change.groupKey}>
                      {change.title}: {change.before ? t("decisionAudit.accepted") : t("decisionAudit.rejected")} →{" "}
                      {change.after ? t("decisionAudit.accepted") : t("decisionAudit.rejected")}
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-meta text-ink-3">{t("decisionAudit.replayedUnderPolicyNothingWas", { slice: result.proposed.policyVersion.slice(0, 12) })}</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

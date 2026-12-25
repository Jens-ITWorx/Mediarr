import { useEffect, useRef, useState } from "react";
import { useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { isReadOnlyRole } from "../lib/read-only-role.js";
import { useSession, canOperate, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import {
  classifyAcquisitionResponse,
  hasAcquisitionRepeatFence,
  acquisitionSearchSlotEvidence,
  type AcquisitionSearchOutcome,
} from "../lib/acquisition-search.js";
import { formatDateTime } from "../lib/format.js";
import { Button } from "./ui/index.js";
import { ConceptIcon } from "./ConceptIcon.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { requireAcquisitionAuthority } from "../lib/acquisition-action-authority.js";
import { noteAcquisitionSettled, releaseAcquisitionFence, watchAcquisitionReview } from "../lib/acquisition-fence.js";
import { confirmAction } from "./ConfirmHost.js";

function searchOutcomeText(outcome: AcquisitionSearchOutcome, compact: boolean): string {
  if (outcome.status === "no_match") {
    return compact
      ? t("mediaSearchActions.noMatch")
      : t("mediaSearchActions.searchFinishedWithoutADownload");
  }
  const parts: string[] = [];
  if (outcome.status === "grabbed" || ("grabbed" in outcome && outcome.grabbed)) {
    parts.push(compact ? t("mediaSearchActions.sent") : t("residual.release_sent_to_the_download_client_a2f91e"));
  }
  if (outcome.status === "failed") parts.push(outcome.message);
  if ("pendingUntil" in outcome && outcome.pendingUntil) {
    parts.push(t("residual.waiting_until_value0_f65ef5", { value0: formatDateTime(outcome.pendingUntil) }));
  }
  return parts.join(" ");
}

/** Uses the same policy-aware acquisition path as the interactive release explorer. */
export function MediaSearchActions({
  resourceRef,
  label = "item",
  compact = false,
  quiet = false,
  onOutcome,
}: {
  resourceRef: string;
  label?: string;
  compact?: boolean;
  /** Another action is the main one now, such as resolving a stuck import. */
  quiet?: boolean;
  /** Called with the classified result of an automatic search started here. */
  onOutcome?: (outcome: AcquisitionSearchOutcome) => void;
}) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return <span role="status">{t("common.loading")}</span>;
  return (
    <ResourceSearchActions
      key={JSON.stringify([resourceRef, ...scope, session.data?.user.role])}
      scope={scope}
      resourceRef={resourceRef}
      label={label}
      compact={compact}
      quiet={quiet}
      {...(onOutcome ? { onOutcome } : {})}
    />
  );
}

function ResourceSearchActions({
  resourceRef,
  scope,
  label = "item",
  compact = false,
  quiet = false,
  onOutcome,
}: {
  resourceRef: string;
  scope: readonly [string, boolean];
  label?: string;
  compact?: boolean;
  quiet?: boolean;
  onOutcome?: (outcome: AcquisitionSearchOutcome) => void;
}) {
  // In-app navigation keeps the loaded app and its cached data; a full reload would not.
  const router = useRouter();
  const session = useSession();
  const qc = useQueryClient();
  const mode = useObserveMode();
  // acquisition is ACQUIRE_MUTATE on the server: admins and operators (TODO 322)
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const currentScope = () => alive.current && isCurrentMixedReadScope(qc, scope);
  const disabled = !canOperate(session.data?.user.role) || !mode.mutationsAllowed;
  const readOnly = isReadOnlyRole(session.data?.user.role);
  const mutationKey = ["automatic-acquisition", resourceRef, ...scope];
  const history = useMutationState({ filters: { mutationKey }, select: mutation => ({ status: mutation.state.status, data: mutation.state.data }) });
  const search = useMutation({
    mutationKey,
    gcTime: Infinity,
    retry: false,
    mutationFn: () => {
      if (!currentScope()) throw new Error(t("mediaSearchActions.reviewCurrentState"));
      requireAcquisitionAuthority(qc, scope);
      const prior = qc.getMutationCache().findAll({ mutationKey }).map(mutation => mutation.state);
      if (hasAcquisitionRepeatFence(prior) || prior.filter(state => state.status === "pending").length > 1)
        throw new Error(t("mediaSearchActions.reviewCurrentState"));
      return api<unknown>("/search/acquire", {
        method: "POST",
        body: JSON.stringify({ resourceRef }),
      });
    },
    onSuccess: (data) => { if (currentScope()) onOutcome?.(classifyAcquisitionResponse(data)); },
    onSettled: () => {
      noteAcquisitionSettled(mutationKey);
      if (!currentScope()) return;
      void qc.invalidateQueries({ queryKey: ["attempts", resourceRef] });
      void qc.invalidateQueries({ queryKey: ["decisions", resourceRef] });
    },
  });
  const lastResult = history.filter(entry => entry.status === "success").at(-1);
  const result = search.isSuccess ? search.data : lastResult?.data;
  const outcome = search.isSuccess || lastResult ? classifyAcquisitionResponse(result) : null;
  // The fence lifts once the title's current state was shown again, or on an explicit go-ahead.
  const [reviewedAt, setReviewedAt] = useState(0);
  const fenceKey = JSON.stringify(mutationKey);
  useEffect(
    () => watchAcquisitionReview(qc, resourceRef, JSON.parse(fenceKey) as unknown[], () => setReviewedAt(Date.now())),
    [qc, resourceRef, fenceKey]
  );
  const allowNewSearch = async () => {
    if (!(await confirmAction(t("mediaSearchActions.allowNewSearchQuestion")))) return;
    releaseAcquisitionFence(qc, mutationKey);
    setReviewedAt(Date.now());
  };
  const repeatNeedsReview =
    (search.isError && !(reviewedAt > 0 && search.submittedAt <= reviewedAt)) || hasAcquisitionRepeatFence(history);
  const pending = search.isPending || history.some(entry => entry.status === "pending");
  const slots = (search.isSuccess || lastResult) && !compact ? acquisitionSearchSlotEvidence(result) : [];
  // AU-E08/F01: compact rows keep the manual and automatic search buttons side by side
  return (
    <div
      className={`flex flex-wrap items-center ${compact ? "min-w-0 max-w-xs justify-end gap-1" : "gap-2"}`}
    >
      <Button
        variant="secondary"
        className={compact ? "px-2 text-meta" : ""}
        aria-label={t("mediaSearchActions.manuallySearch", { label })}
        onClick={() =>
          router.history.push(
            `/explorer?resourceRef=${encodeURIComponent(resourceRef)}&title=${encodeURIComponent(label)}`
          )
        }
      >
        <ConceptIcon concept="search" />
        {compact ? t("mediaSearchActions.manual") : t("mediaSearchActions.manualSearch")}
      </Button>
      {/* SN103: a viewer never gets the automatic search as a dead button */}
      {!readOnly && <Button
        variant={compact || quiet ? "secondary" : "primary"}
        className={compact ? "px-2 text-meta" : ""}
        aria-label={t("mediaSearchActions.automaticallySearch", { label })}
        disabled={disabled || pending || repeatNeedsReview}
        title={
          repeatNeedsReview ? t("mediaSearchActions.reviewCurrentState") : disabled
            ? t("mediaSearchActions.automaticAcquisitionRequiresAnAdministra")
            : t("mediaSearchActions.searchAllEligibleConfiguredIndexers")
        }
        onClick={() => search.mutate()}
      >
        <ConceptIcon concept="autoSearch" />
        {pending ? t("mediaSearchActions.searching") : compact ? t("mediaSearchActions.auto") : t("mediaSearchActions.automaticSearch")}
      </Button>}
      {mode.data?.observe && !compact && (
        <span className="text-xs text-ink-3">{t("mediaSearchActions.automaticAcquisitionPausedInObserve")}</span>
      )}
      {outcome && (
        <p
          role={outcome.status === "failed" ? "alert" : "status"}
          className={
            compact
              ? "w-full min-w-0 [overflow-wrap:anywhere] text-meta text-ink-3"
              : "w-full text-sm text-ink-2"
          }
        >
          {searchOutcomeText(outcome, compact)}
        </p>
      )}
      {slots.map(({ slot, outcome: slotOutcome }, index) => (
        <p key={`${slot}:${index}`} role="status" className="w-full text-sm text-ink-2">
          {slotOutcome.status === "no_match" || slotOutcome.status === "deferred"
            ? t("residual.value0_value1_no_acceptable_candidate_3b1164", { value0: slot, value1: slotOutcome.status === "deferred" ? t("residual.waiting_until_value0_7a2093", { value0: formatDateTime(slotOutcome.pendingUntil) }) : "" })
            : `${slotOutcome.status === "grabbed" ? `${slot}: ` : ""}${searchOutcomeText(slotOutcome, false)}`}
        </p>
      ))}
      {repeatNeedsReview && <p role="status" className="w-full text-meta text-ink-3">{t("mediaSearchActions.reviewCurrentState")}</p>}
      {repeatNeedsReview && !readOnly && !disabled && !pending && (
        <Button variant="ghost" className="px-2 text-meta" onClick={() => void allowNewSearch()}>
          {t("mediaSearchActions.allowNewSearch")}
        </Button>
      )}
      {search.isError && (
        <p
          role="alert"
          className={
            compact
              ? "w-full min-w-0 [overflow-wrap:anywhere] text-meta text-danger"
              : "w-full text-sm text-danger"
          }
        >
          {compact ? t("mediaSearchActions.searchFailed") : search.error.message}
        </p>
      )}
    </div>
  );
}

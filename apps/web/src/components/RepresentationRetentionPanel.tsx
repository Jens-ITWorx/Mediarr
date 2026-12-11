import { applicationReason } from "../i18n/application-message.js";
import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { Button, LedgerRow, Panel, SectionLabel, SelectInput, StateChip } from "./ui/index.js";
import { JobFeedback } from "./JobFeedback.js";
import { t } from "../i18n/messages.js";

interface Profile {
  id: string;
  name: string;
  domain: "movie" | "series" | string;
  slots: {
    lifecycle?: {
      retention?: {
        mode?: "keep" | "managed";
        minimumAgeDays?: number;
        gracePeriodDays?: number;
      };
    };
  }[];
}

interface RetentionHold {
  mode: "protect" | "postpone";
  until: string | null;
  reason: string | null;
  createdBy: string | null;
  updatedAt: string;
}

interface RetentionCandidate {
  fileAssetId: string;
  path: string;
  sizeBytes: number;
  eligibleSince: string;
  itemLabel: string;
  resourceRef: string;
  actionable: boolean;
  hold: RetentionHold | null;
  graceUntil: string;
  reason: string | null;
}

interface ForecastSlot {
  slot: string;
  label: string;
  lifecycle: {
    retention: {
      mode: "keep" | "managed";
      minimumAgeDays: number;
      gracePeriodDays?: number;
    };
  };
  retentionCandidates: RetentionCandidate[];
}

interface Forecast {
  profileId: string;
  profileName: string;
  domain: string;
  generatedAt: string;
  slots: ForecastSlot[];
}

interface RetentionRequest {
  status: "queued" | "plan_only" | "review_required";
  reason: string | null;
  planId?: string;
  jobId?: string;
  sharedPreserved?: string[];
}

interface BulkRetentionResponse {
  requested: number;
  queued: number;
  planOnly: number;
  reviewRequired: number;
  failed: number;
  results: { fileAssetId: string; status: string; error?: string }[];
}

interface CandidateRow extends RetentionCandidate {
  slot: string;
  slotLabel: string;
  minimumAgeDays: number;
  gracePeriodDays: number;
}

const candidateKey = (candidate: CandidateRow) => `${candidate.slot}:${candidate.fileAssetId}`;

export function RepresentationRetentionPanel() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const qc = useQueryClient();
  const [profileId, setProfileId] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([]);
  const [outcome, setOutcome] = useState<RetentionRequest | null>(null);
  const [bulkOutcome, setBulkOutcome] = useState<BulkRetentionResponse | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const profiles = useQuery({
    queryKey: ["representation-retention-profiles"],
    queryFn: () => api<{ profiles: Profile[] }>("/representation-profiles"),
    enabled: isAdmin,
    retry: false,
  });
  const managedProfiles = (profiles.data?.profiles ?? []).filter((profile) =>
    profile.slots.some((slot) => slot.lifecycle?.retention?.mode === "managed")
  );
  const selectedProfile =
    managedProfiles.find((profile) => profile.id === profileId) ?? managedProfiles[0] ?? null;
  const forecast = useQuery({
    queryKey: ["representation-retention-forecast", selectedProfile?.id],
    queryFn: () => api<Forecast>(`/representation-profiles/${selectedProfile!.id}/forecast`),
    enabled: isAdmin && selectedProfile !== null,
    retry: false,
  });
  const candidates = useMemo<CandidateRow[]>(
    () =>
      (forecast.data?.slots ?? []).flatMap((slot) =>
        slot.retentionCandidates.map((candidate) => ({
          ...candidate,
          slot: slot.slot,
          slotLabel: slot.label,
          minimumAgeDays: slot.lifecycle.retention.minimumAgeDays,
          gracePeriodDays: slot.lifecycle.retention.gracePeriodDays ?? 0,
        }))
      ),
    [forecast.data]
  );
  const selected = candidates.find((candidate) => candidateKey(candidate) === reviewing) ?? null;
  const actionable = candidates.filter((candidate) => candidate.actionable);
  const selectedActionableIds = selectedAssetIds.filter((id) =>
    actionable.some((candidate) => candidate.fileAssetId === id)
  );

  const refresh = async () => {
    await qc.invalidateQueries({
      queryKey: ["representation-retention-forecast", selectedProfile?.id],
    });
  };

  const request = useMutation({
    mutationFn: (candidate: CandidateRow) =>
      api<RetentionRequest>(
        `/representation-profiles/${selectedProfile!.id}/retention/${candidate.fileAssetId}`,
        { method: "POST" }
      ),
    onSuccess: async (result) => {
      setOutcome(result);
      setBulkOutcome(null);
      setReviewing(null);
      setJobId(result.status === "queued" ? (result.jobId ?? null) : null);
      await refresh();
    },
  });

  const bulk = useMutation({
    mutationFn: (fileAssetIds: string[]) =>
      api<BulkRetentionResponse>(`/representation-profiles/${selectedProfile!.id}/retention/bulk`, {
        method: "POST",
        body: JSON.stringify({ fileAssetIds }),
      }),
    onSuccess: async (result) => {
      setBulkOutcome(result);
      setOutcome(null);
      setSelectedAssetIds([]);
      setReviewing(null);
      setJobId(null);
      await refresh();
    },
    onError: (error: Error) => setNotice(error.message),
  });

  const hold = useMutation({
    mutationFn: (input: { candidate: CandidateRow; mode: "protect" | "postpone"; days?: number }) => {
      const until =
        input.mode === "postpone" && input.days
          ? new Date(Date.now() + input.days * 86_400_000).toISOString()
          : null;
      return api<{ hold: RetentionHold }>(
        `/representation-profiles/${selectedProfile!.id}/retention/${input.candidate.fileAssetId}/hold`,
        {
          method: "PUT",
          body: JSON.stringify({
            mode: input.mode,
            until,
            reason:
              input.mode === "protect"
                ? t("residual.protected_by_administrator_from_managed_retention_b38229")
                : t("residual.postponed_value0_days_by_administrator_962eae", { value0: input.days }),
          }),
        }
      );
    },
    onSuccess: async ({ hold: saved }) => {
      setNotice(
        saved.mode === "protect"
          ? t("residual.representation_protected_from_managed_retention_47aeba")
          : t("residual.retention_postponed_until_value0_f97ef2", { value0: formatDateTime(saved.until!) })
      );
      setSelectedAssetIds([]);
      await refresh();
    },
    onError: (error: Error) => setNotice(error.message),
  });

  const clearHold = useMutation({
    mutationFn: (candidate: CandidateRow) =>
      api<{ cleared: boolean }>(
        `/representation-profiles/${selectedProfile!.id}/retention/${candidate.fileAssetId}/hold`,
        { method: "DELETE" }
      ),
    onSuccess: async () => {
      setNotice(t("residual.retention_protection_cleared_the_server_will_recompu_fd5224"));
      await refresh();
    },
    onError: (error: Error) => setNotice(error.message),
  });

  const outcomeTone =
    outcome?.status === "queued" ? "info" : outcome?.status === "plan_only" ? "warning" : "danger";
  const busy = request.isPending || bulk.isPending || hold.isPending || clearHold.isPending;

  return (
    <Panel
      id="representation-retention"
      title={t("representationRetentionPanel.managedRepresentationRetention")}
      description={t("representationRetentionPanel.reviewEligibleRepresentationsProtectOr")}
    >
      <p className="mb-3 text-ui leading-relaxed text-ink-2">{t("representationRetentionPanel.minimumAgeIsFollowedBy")}</p>
      {notice && (
        <p role="status" aria-live="polite" className="mb-3 border-l-2 border-info pl-3 text-meta text-ink-2">
          {notice}
        </p>
      )}
      {session.isPending ? (
        <p role="status">{t("representationRetentionPanel.checkingAdministratorAccess")}</p>
      ) : !isAdmin ? (
        <p role="status">{t("representationRetentionPanel.administratorAccessIsRequiredTo")}</p>
      ) : profiles.isPending ? (
        <p role="status">{t("representationRetentionPanel.loadingRepresentationPolicies")}</p>
      ) : profiles.isError ? (
        <div role="alert" className="text-danger">
          <p>{t("representationRetentionPanel.representationPoliciesCouldNotBe", { message: profiles.error.message })}</p>
          <Button className="mt-2" onClick={() => void profiles.refetch()}>{t("representationRetentionPanel.retryLoadingPolicies")}</Button>
        </div>
      ) : managedProfiles.length === 0 ? (
        <p>{t("representationRetentionPanel.noRepresentationProfileHasManaged")}</p>
      ) : (
        <div className="space-y-3">
          <label className="grid max-w-xl gap-1 text-ui text-ink-2">{t("representationRetentionPanel.representationProfile")}<SelectInput
              value={selectedProfile?.id ?? ""}
              onChange={(event) => {
                setProfileId(event.target.value);
                setReviewing(null);
                setSelectedAssetIds([]);
                setOutcome(null);
                setBulkOutcome(null);
                setJobId(null);
                setNotice(null);
              }}
            >
              {managedProfiles.map((profile) => (
                <option key={profile.id} value={profile.id}>
                  {profile.name} · {profile.domain}
                </option>
              ))}
            </SelectInput>
          </label>
          {forecast.isPending ? (
            <p role="status">{t("representationRetentionPanel.calculatingCurrentRetentionEvidence")}</p>
          ) : forecast.isError ? (
            <div role="alert" className="text-danger">
              <p>{t("representationRetentionPanel.retentionEvidenceCouldNotBe", { message: forecast.error.message })}</p>
              <Button className="mt-2" onClick={() => void forecast.refetch()}>{t("representationRetentionPanel.retryEvidence")}</Button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-end justify-between gap-3">
                <SectionLabel
                  trailing={
                    candidates.length > 0
                      ? t("representationRetentionPanel.actionableObserved", { length: actionable.length, length2: candidates.length })
                      : t("representationRetentionPanel.none")
                  }
                >{t("representationRetentionPanel.retentionReview")}</SectionLabel>
                {actionable.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      disabled={busy}
                      onClick={() =>
                        setSelectedAssetIds(
                          selectedActionableIds.length === actionable.length
                            ? []
                            : actionable.slice(0, 25).map((candidate) => candidate.fileAssetId)
                        )
                      }
                    >
                      {selectedActionableIds.length === actionable.length ? t("representationRetentionPanel.clearSelection") : t("representationRetentionPanel.selectActionable")}
                    </Button>
                    <Button
                      variant="danger"
                      disabled={busy || selectedActionableIds.length === 0 || selectedActionableIds.length > 25}
                      onClick={() => bulk.mutate(selectedActionableIds.slice(0, 25))}
                    >
                      {bulk.isPending
                        ? t("representationRetentionPanel.preparingJournals")
                        : (Boolean(selectedActionableIds.length === 1) ? t("representationRetentionPanel.prepareRetirement", { length: selectedActionableIds.length || t("detail.decisions.selected") }) : t("representationRetentionPanel.prepareRetirements", { length: selectedActionableIds.length || t("detail.decisions.selected") }))}
                    </Button>
                  </div>
                )}
              </div>
              {forecast.data && (
                <p className="-mt-2 text-meta text-ink-3">{t("representationRetentionPanel.evidenceRefreshedBulkIsCapped", { formatDateTime: formatDateTime(forecast.data.generatedAt) })}</p>
              )}
              {candidates.length === 0 ? (
                <p>{t("representationRetentionPanel.noCurrentOneFileManaged")}</p>
              ) : (
                candidates.map((candidate) => {
                  const key = candidateKey(candidate);
                  const isReviewing =
                    selected?.fileAssetId === candidate.fileAssetId && selected.slot === candidate.slot;
                  const checked = selectedAssetIds.includes(candidate.fileAssetId);
                  const held = candidate.hold !== null;
                  const tone = held ? "info" : candidate.actionable ? "warning" : "neutral";
                  const state = candidate.hold?.mode === "protect"
                    ? "protected"
                    : candidate.hold?.mode === "postpone"
                      ? "postponed"
                      : candidate.actionable
                        ? "review"
                        : "grace";
                  return (
                    <div key={key} className="border-b border-rule py-1 last:border-b-0">
                      <LedgerRow
                        state={<StateChip tone={tone}>{state}</StateChip>}
                        metrics={`${formatBytes(candidate.sizeBytes)} · ${candidate.slotLabel}`}
                      >
                        <div className="flex min-w-0 items-start gap-3">
                          <input
                            type="checkbox"
                            aria-label={t("representationRetentionPanel.select", { itemLabel: candidate.itemLabel })}
                            checked={checked}
                            disabled={!candidate.actionable || busy}
                            onChange={(event) =>
                              setSelectedAssetIds((current) =>
                                event.target.checked
                                  ? [...new Set([...current, candidate.fileAssetId])].slice(0, 25)
                                  : current.filter((id) => id !== candidate.fileAssetId)
                              )
                            }
                            className="mt-1.5 h-4 w-4 shrink-0 accent-accent"
                          />
                          <div className="min-w-0">
                            <p className="truncate text-ui font-medium">{candidate.itemLabel}</p>
                            <p
                              className="truncate font-mono text-meta text-ink-3"
                              title={candidate.path}
                            >
                              {candidate.path}
                            </p>
                            <p className="text-meta text-ink-3">{t("representationRetentionPanel.minimumAgeD", { minimumAgeDays: candidate.minimumAgeDays, value: candidate.gracePeriodDays > 0 ? t("residual.grace_value0_d_8342ca", { value0: candidate.gracePeriodDays }) : "", value2: candidate.actionable
                                ? t("residual.actionable_since_value0_57e857", { value0: formatDateTime(candidate.graceUntil) })
                                : candidate.hold?.mode === "postpone" && candidate.hold.until
                                  ? t("residual.postponed_until_value0_855288", { value0: formatDateTime(candidate.hold.until) })
                                  : candidate.hold?.mode === "protect"
                                    ? t("residual.protected_until_cleared_abddea")
                                    : t("residual.grace_until_value0_6e39ad", { value0: formatDateTime(candidate.graceUntil) }) })}
                            </p>
                            {!candidate.actionable && candidate.reason && (
                              <p className="mt-0.5 text-meta text-ink-2">{applicationReason(candidate)}</p>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap justify-end gap-1.5">
                          {held ? (
                            <Button disabled={busy} onClick={() => clearHold.mutate(candidate)}>{t("representationRetentionPanel.clearHold")}</Button>
                          ) : (
                            <>
                              <Button disabled={busy} onClick={() => hold.mutate({ candidate, mode: "protect" })}>{t("representationRetentionPanel.protect")}</Button>
                              <Button disabled={busy} onClick={() => hold.mutate({ candidate, mode: "postpone", days: 7 })}>
                                {t("retention.postpone", { days: 7 })}
                              </Button>
                              <Button disabled={busy} onClick={() => hold.mutate({ candidate, mode: "postpone", days: 30 })}>
                                {t("retention.postpone", { days: 30 })}
                              </Button>
                            </>
                          )}
                          <Button
                            aria-expanded={isReviewing}
                            onClick={() => {
                              setReviewing(isReviewing ? null : key);
                              setOutcome(null);
                              setBulkOutcome(null);
                            }}
                            disabled={!candidate.actionable || busy}
                          >
                            {isReviewing ? t("representationRetentionPanel.hideReview") : t("representationRetentionPanel.reviewRetirement")}
                          </Button>
                        </div>
                      </LedgerRow>
                      {isReviewing && candidate.actionable && (
                        <div className="mb-2 ml-0 border-l-2 border-warning bg-warning/10 p-3 text-meta sm:ml-4">
                          <p className="font-medium">{t("representationRetentionPanel.confirmOneRepresentationRetirement")}</p>
                          <p className="mt-1 text-ink-2">{t("representationRetentionPanel.thisCanRecycleOnlyThis", { slotLabel: candidate.slotLabel })}</p>
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <Button
                              variant="danger"
                              disabled={busy}
                              onClick={() => request.mutate(candidate)}
                            >
                              {request.isPending ? t("representationRetentionPanel.preparingJournal") : t("representationRetentionPanel.createReviewedRetirement")}
                            </Button>
                            <Button disabled={busy} onClick={() => setReviewing(null)}>{t("representationRetentionPanel.cancel")}</Button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </>
          )}
          {request.isError && (
            <p role="alert" className="text-danger">{t("representationRetentionPanel.retentionRequestFailed", { message: request.error.message })}
            </p>
          )}
          {bulk.isError && (
            <p role="alert" className="text-danger">{t("representationRetentionPanel.bulkRetentionRequestFailed", { message: bulk.error.message })}</p>
          )}
          {bulkOutcome && (
            <div className="border-l-2 border-rule-strong pl-3" role="status" aria-live="polite">
              <StateChip tone={bulkOutcome.failed > 0 ? "warning" : "info"}>{t("representationRetentionPanel.bulkReviewed")}</StateChip>
              <p className="mt-1 text-ui text-ink-2">
                {t("representationRetentionPanel.requestedQueuedPlanOnlyReview", { requested: bulkOutcome.requested, queued: bulkOutcome.queued, planOnly: bulkOutcome.planOnly, reviewRequired: bulkOutcome.reviewRequired, failed: bulkOutcome.failed })}</p>
            </div>
          )}
          {outcome && (
            <div className="border-l-2 border-rule-strong pl-3" role="status" aria-live="polite">
              <StateChip tone={outcomeTone}>{outcome.status}</StateChip>
              <p className="mt-1 text-ui text-ink-2">
                {outcome.status === "queued"
                  ? t("representationRetentionPanel.aDurableWorkerOwnsThis")
                  : outcome.status === "plan_only"
                    ? (applicationReason(outcome) ?? t("representationRetentionPanel.aDurablePreviewWasSaved"))
                    : (applicationReason(outcome) ?? t("representationRetentionPanel.theJournalWasKeptFor"))}
              </p>
              {outcome.planId && (
                <p className="text-meta text-ink-3">{t("representationRetentionPanel.plan", { planId: outcome.planId })}</p>
              )}
              {outcome.sharedPreserved && outcome.sharedPreserved.length > 0 && (
                <p className="break-all font-mono text-meta text-ink-3">{t("representationRetentionPanel.sharedBytesPreserved", { sharedPreserved: outcome.sharedPreserved.join(", ") })}
                </p>
              )}
            </div>
          )}
          {jobId && (
            <JobFeedback
              jobId={jobId}
              label={t("representationRetentionPanel.representationRetentionJob")}
              refreshKey="representation-retention-forecast"
            />
          )}
        </div>
      )}
    </Panel>
  );
}

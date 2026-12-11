import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { Button, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface DuplicateAction {
  assetId: string;
  relativePath: string | null;
  locationAvailable: boolean;
  kind: "retain" | "review-for-recycle" | "preserve-hardlink-alias" | "preserve-variant";
  sizeBytes: number;
}

export interface DuplicateRemediationPlanContext {
  id: string;
  status: "review_required" | "approved" | "stale" | "ready_for_journal";
  canonicalAssetId: string;
  actions: DuplicateAction[];
}

interface Remediation {
  id: string;
  parentPlanId: string;
  duplicateAssetId: string;
  revision: string;
  status: string;
  phase: "planned" | "placed_backup_retained" | "finalized" | "needs_review";
  sizeBytes: number;
  retainedBytes: number;
  reclaimedBytes: number;
  executable: boolean;
  reason: string | null;
}

function phaseLabel(phase: Remediation["phase"]): string {
  switch (phase) {
    case "planned":
      return t("integrityDuplicateRemediation.byteExactPlanReady");
    case "placed_backup_retained":
      return t("integrityDuplicateRemediation.aliasPlacedBackupRetained");
    case "finalized":
      return t("integrityDuplicateRemediation.finalized");
    case "needs_review":
      return t("integrityDuplicateRemediation.stoppedForReview");
  }
}

/**
 * Operator-only escalation from decoded-audio evidence to byte-exact hardlink remediation.
 * The parent component already requires admin access. This control deliberately exposes two
 * separate destructive decisions: alias placement first, backup removal/finalization second.
 */
export function IntegrityDuplicateRemediation({
  plan,
  observe,
}: {
  plan: DuplicateRemediationPlanContext;
  observe: boolean;
}) {
  const qc = useQueryClient();
  const key = ["integrity-audio-duplicate-remediations", plan.id];
  const remediations = useQuery({
    queryKey: key,
    queryFn: () =>
      api<{ remediations: Remediation[] }>(
        `/integrity/audio-duplicates/plans/${plan.id}/remediations`
      ),
  });
  const refresh = () => qc.invalidateQueries({ queryKey: key });
  const prepare = useMutation({
    mutationFn: (duplicateAssetId: string) =>
      api<Remediation>(`/integrity/audio-duplicates/plans/${plan.id}/remediations`, {
        method: "POST",
        body: JSON.stringify({ duplicateAssetId }),
      }),
    onSuccess: refresh,
  });
  const execute = useMutation({
    mutationFn: (item: Remediation) =>
      api<Remediation>(
        `/integrity/audio-duplicates/plans/${plan.id}/remediations/${item.id}/execute`,
        { method: "POST", body: JSON.stringify({ revision: item.revision }) }
      ),
    onSuccess: refresh,
  });
  const finalize = useMutation({
    mutationFn: (item: Remediation) =>
      api<Remediation>(
        `/integrity/audio-duplicates/plans/${plan.id}/remediations/${item.id}/finalize`,
        { method: "POST", body: JSON.stringify({ revision: item.revision }) }
      ),
    onSuccess: refresh,
  });

  const latestByAsset = new Map<string, Remediation>();
  for (const item of remediations.data?.remediations ?? []) {
    if (!latestByAsset.has(item.duplicateAssetId)) latestByAsset.set(item.duplicateAssetId, item);
  }
  const candidates = plan.actions.filter((action) => action.kind === "review-for-recycle");
  if (candidates.length === 0) return null;

  return (
    <div className="mt-3 rounded-control border border-rule bg-raised p-3">
      <p className="text-sm font-medium">{t("integrityDuplicateRemediation.byteExactRemediation")}</p>
      <p className="mt-1 text-xs text-ink-3">{t("integrityDuplicateRemediation.audioMatchingOnlyFoundThe")}</p>
      <p className="mt-1 text-xs text-ink-3">{t("integrityDuplicateRemediation.placementIsRecoverableTheOriginal")}</p>
      {observe && (
        <p className="mt-2 text-xs text-warning">{t("integrityDuplicateRemediation.observeAllowsCompleteFileVerification")}</p>
      )}
      {remediations.isPending && (
        <p role="status" className="mt-2 text-xs">{t("integrityDuplicateRemediation.loadingRemediationState")}</p>
      )}
      {remediations.isError && (
        <p role="alert" className="mt-2 text-xs text-danger">{t("integrityDuplicateRemediation.remediationStateCouldNotBe")}
          <Button onClick={() => void remediations.refetch()}>{t("integrityDuplicateRemediation.retry")}</Button>
        </p>
      )}
      <div className="mt-2 space-y-2">
        {candidates.map((candidate) => {
          const item = latestByAsset.get(candidate.assetId);
          return (
            <div key={candidate.assetId} className="rounded-control border border-rule bg-canvas px-3 py-2">
              <div className="flex min-w-0 flex-wrap items-start gap-2">
                <div className="min-w-0 flex-1">
                  <p className="break-all font-mono text-meta text-ink-2">
                    {candidate.relativePath ?? t("integrityDuplicateRemediation.reviewedLocationUnavailable")}
                  </p>
                  <p className="mt-1 text-meta text-ink-3">{formatBytes(candidate.sizeBytes)}</p>
                </div>
                {item && (
                  <StateChip
                    tone={
                      item.phase === "finalized"
                        ? "success"
                        : item.phase === "needs_review"
                          ? "warning"
                          : "neutral"
                    }
                  >
                    {phaseLabel(item.phase)}
                  </StateChip>
                )}
              </div>
              {!item && (
                <Button
                  type="button"
                  className="mt-2"
                  disabled={
                    plan.status !== "ready_for_journal" ||
                    !candidate.locationAvailable ||
                    prepare.isPending
                  }
                  onClick={() => prepare.mutate(candidate.assetId)}
                >
                  {prepare.isPending && prepare.variables === candidate.assetId
                    ? t("integrityDuplicateRemediation.verifyingCompleteFiles")
                    : t("integrityDuplicateRemediation.verifyFullBytesPrepare")}
                </Button>
              )}
              {item?.phase === "planned" && (
                <div className="mt-2">
                  <p className="text-xs text-success">{t("integrityDuplicateRemediation.fullFileSha256And")}</p>
                  <Button
                    type="button"
                    variant="primary"
                    className="mt-2"
                    disabled={observe || !item.executable || execute.isPending}
                    onClick={() => execute.mutate(item)}
                  >
                    {execute.isPending && execute.variables?.id === item.id
                      ? t("integrityDuplicateRemediation.applyingJournaledAlias")
                      : t("integrityDuplicateRemediation.placeRecoverableHardlinkAlias")}
                  </Button>
                  {observe && (
                    <p className="mt-1 text-xs text-warning">{t("integrityDuplicateRemediation.leaveObserveBeforeApplyingThis")}</p>
                  )}
                  {!item.executable && (
                    <p className="mt-1 text-xs text-warning">{t("integrityDuplicateRemediation.theRegisteredLibraryRootIs")}</p>
                  )}
                </div>
              )}
              {item?.phase === "placed_backup_retained" && (
                <div className="mt-2">
                  <p role="status" className="text-xs text-success">{t("integrityDuplicateRemediation.theLibraryPathNowUses", { formatBytes: formatBytes(item.retainedBytes) })}</p>
                  <p className="mt-1 text-xs text-ink-3">{t("integrityDuplicateRemediation.finalizationIsTheOnlyStep")}</p>
                  <Button
                    type="button"
                    variant="primary"
                    className="mt-2"
                    disabled={observe || !item.executable || finalize.isPending}
                    onClick={() => finalize.mutate(item)}
                  >
                    {finalize.isPending && finalize.variables?.id === item.id
                      ? t("integrityDuplicateRemediation.finalizing")
                      : t("integrityDuplicateRemediation.finalizeReclaim", { formatBytes: formatBytes(item.sizeBytes) })}
                  </Button>
                </div>
              )}
              {item?.phase === "finalized" && (
                <p role="status" className="mt-2 text-xs text-success">{t("integrityDuplicateRemediation.finalizedSafelyReclaimed", { formatBytes: formatBytes(item.reclaimedBytes) })}</p>
              )}
              {item?.phase === "needs_review" && (
                <p role="alert" className="mt-2 text-xs text-warning">{t("integrityDuplicateRemediation.remediationStoppedBeforeItCould", { value: item.reason ? `: ${item.reason}` : "." })}</p>
              )}
            </div>
          );
        })}
      </div>
      {(prepare.isError || execute.isError || finalize.isError) && (
        <p role="alert" className="mt-2 text-xs text-danger">
          {prepare.isError
            ? prepare.error.message
            : execute.isError
              ? execute.error.message
              : finalize.isError
                ? finalize.error.message
                : t("integrityDuplicateRemediation.remediationFailed")}
        </p>
      )}
    </div>
  );
}

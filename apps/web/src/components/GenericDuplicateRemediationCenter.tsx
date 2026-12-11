import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { Button, SectionLabel, StateChip } from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

interface Candidate {
  id: string;
  libraryRootId: string | null;
  domain: string | null;
  relativePath: string | null;
  sizeBytes: number;
  wasteBytes: number;
  ready: boolean;
  blockers: string[];
}

interface Remediation {
  id: string;
  candidateId: string;
  revision: string;
  status: string;
  phase: "planned" | "placed_backup_retained" | "finalized" | "needs_review";
  sizeBytes: number;
  retainedBytes: number;
  reclaimedBytes: number;
  executable: boolean;
  reason: string | null;
}

const blockerLabels: Record<string, string> = {
  get "library-root-unavailable"() { return t("genericDuplicateRemediationCenter.libraryRootIsUnavailable"); },
  get "download-root-unavailable"() { return t("genericDuplicateRemediationCenter.downloadRootIsUnavailable"); },
  get "library-root-read-only"() { return t("genericDuplicateRemediationCenter.libraryRootIsReadOnly"); },
  get "library-symlink-path"() { return t("genericDuplicateRemediationCenter.libraryPathIncludesASymbolic"); },
  get "download-symlink-path"() { return t("genericDuplicateRemediationCenter.downloadPathIncludesASymbolic"); },
  get "library-ownership-ambiguous"() { return t("genericDuplicateRemediationCenter.libraryOwnershipIsAmbiguous"); },
  get "download-ownership-ambiguous"() { return t("genericDuplicateRemediationCenter.downloadOwnershipIsAmbiguous"); },
  get "regular-file-required"() { return t("genericDuplicateRemediationCenter.bothPathsMustBeRegular"); },
  get "different-filesystems"() { return t("genericDuplicateRemediationCenter.filesAreOnDifferentFilesystems"); },
  get "already-hardlinked"() { return t("genericDuplicateRemediationCenter.filesAlreadyShareOnePhysical"); },
  get "size-evidence-stale"() { return t("genericDuplicateRemediationCenter.fileSizeEvidenceChanged"); },
  get "unreviewed-hardlink-owners"() { return t("genericDuplicateRemediationCenter.additionalHardlinkOwnersRequireReview"); },
  get "access-identity-mismatch"() { return t("genericDuplicateRemediationCenter.fileAccessIdentitiesDiffer"); },
  get "library-record-stale"() { return t("genericDuplicateRemediationCenter.libraryRecordChanged"); },
  get "torrent-record-stale"() { return t("genericDuplicateRemediationCenter.downloadOwnershipRecordChanged"); },
};

function blockerLabel(code: string): string {
  return blockerLabels[code] ?? t("genericDuplicateRemediationCenter.currentSafetyEvidenceRequiresReview");
}

function phaseLabel(phase: Remediation["phase"]): string {
  switch (phase) {
    case "planned":
      return t("genericDuplicateRemediationCenter.byteExactPlanReady");
    case "placed_backup_retained":
      return t("genericDuplicateRemediationCenter.aliasPlacedBackupRetained");
    case "finalized":
      return t("genericDuplicateRemediationCenter.finalized");
    case "needs_review":
      return t("genericDuplicateRemediationCenter.stoppedForReview");
  }
}

/**
 * Privacy-safe operator surface for exact-byte duplicate copies across registered download and
 * library roots. Candidate discovery never grants mutation authority; full-file verification,
 * journaled placement and backup finalization remain three explicit stages.
 */
export function GenericDuplicateRemediationCenter() {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const scope = [session.data?.user.id ?? null, session.data?.features?.adult === true];
  const qc = useQueryClient();
  const observe = useObserveMode({ enabled: isAdmin });
  const candidates = useQuery({
    queryKey: ["integrity-generic-duplicate-candidates", ...scope],
    queryFn: () =>
      api<{ candidates: Candidate[]; truncated: boolean }>("/integrity/duplicate-copies"),
    enabled: isAdmin,
  });
  const remediations = useQuery({
    queryKey: ["integrity-generic-duplicate-remediations", ...scope],
    queryFn: () => api<{ remediations: Remediation[] }>("/integrity/duplicate-copy-remediations"),
    enabled: isAdmin,
  });
  const refresh = async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: ["integrity-generic-duplicate-candidates"] }),
      qc.invalidateQueries({ queryKey: ["integrity-generic-duplicate-remediations"] }),
    ]);
  };
  const prepare = useMutation({
    mutationFn: (candidateId: string) =>
      api<Remediation>(`/integrity/duplicate-copies/${candidateId}/remediations`, {
        method: "POST",
        body: JSON.stringify({}),
      }),
    onSuccess: refresh,
  });
  const execute = useMutation({
    mutationFn: (item: Remediation) =>
      api<Remediation>(`/integrity/duplicate-copy-remediations/${item.id}/execute`, {
        method: "POST",
        body: JSON.stringify({ revision: item.revision }),
      }),
    onSuccess: refresh,
  });
  const finalize = useMutation({
    mutationFn: (item: Remediation) =>
      api<Remediation>(`/integrity/duplicate-copy-remediations/${item.id}/finalize`, {
        method: "POST",
        body: JSON.stringify({ revision: item.revision }),
      }),
    onSuccess: refresh,
  });

  if (session.isPending) return <p role="status">{t("genericDuplicateRemediationCenter.loadingDuplicateRepairAccess")}</p>;
  if (session.isError) {
    return (
      <p role="alert">{t("genericDuplicateRemediationCenter.duplicateRepairAccessCouldNot")}
        <Button onClick={() => void session.refetch()}>{t("genericDuplicateRemediationCenter.retry")}</Button>
      </p>
    );
  }
  if (!isAdmin) return null;

  const existingCandidates = new Set(
    remediations.data?.remediations.map((item) => item.candidateId) ?? []
  );
  const mutationDenied = !observe.isSuccess || observe.isError || observe.data.observe;

  return (
    <div className="mt-4 rounded-control border border-rule bg-canvas p-3">
      <SectionLabel>{t("genericDuplicateRemediationCenter.exactByteDuplicateRepair")}</SectionLabel>
      <p className="mt-1 text-xs text-ink-3">{t("genericDuplicateRemediationCenter.nameAndSizeOnlyIdentify")}</p>
      <p className="mt-1 text-xs text-ink-3">{t("genericDuplicateRemediationCenter.placementKeepsTheOriginalLibrary")}</p>
      {observe.data?.observe && (
        <p className="mt-2 text-xs text-warning">{t("genericDuplicateRemediationCenter.observeAllowsFullByteVerification")}</p>
      )}
      {observe.isError && (
        <p role="alert" className="mt-2 text-xs text-danger">{t("genericDuplicateRemediationCenter.runtimeModeCouldNotBe")}
          <Button onClick={() => void observe.refetch()}>{t("genericDuplicateRemediationCenter.retryRuntimeMode")}</Button>
        </p>
      )}

      {candidates.isPending && <p role="status">{t("genericDuplicateRemediationCenter.loadingDuplicateCopyCandidates")}</p>}
      {candidates.isError && (
        <p role="alert" className="mt-2 text-xs text-danger">{t("genericDuplicateRemediationCenter.duplicateCopyCandidatesCouldNot")}
          <Button onClick={() => void candidates.refetch()}>{t("genericDuplicateRemediationCenter.retryCandidates")}</Button>
        </p>
      )}
      {candidates.isSuccess && candidates.data.candidates.length === 0 && (
        <p className="mt-2 text-xs text-ink-3">{t("genericDuplicateRemediationCenter.noOwnershipProvenDuplicateCopy")}</p>
      )}
      <div className="mt-2 space-y-2">
        {candidates.data?.candidates.map((candidate) => (
          <div key={candidate.id} className="rounded-control border border-rule bg-raised px-3 py-2">
            <div className="flex min-w-0 flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1">
                <p className="break-all font-mono text-meta text-ink-2">
                  {candidate.domain ? `${candidate.domain} · ` : ""}
                  {candidate.relativePath ?? t("genericDuplicateRemediationCenter.reviewedLibraryLocationUnavailable")}
                </p>
                <p className="mt-1 text-meta text-ink-3">
                  {t("genericDuplicateRemediationCenter.upToReclaimedOnlyAfter", { formatBytes: formatBytes(candidate.sizeBytes), formatBytes2: formatBytes(candidate.wasteBytes) })}</p>
              </div>
              <StateChip tone={candidate.ready ? "success" : "warning"}>
                {candidate.ready ? t("genericDuplicateRemediationCenter.readyToVerify") : t("genericDuplicateRemediationCenter.reviewRequired")}
              </StateChip>
            </div>
            {candidate.blockers.length > 0 && (
              <ul className="mt-2 list-disc pl-5 text-xs text-warning">
                {candidate.blockers.map((blocker) => (
                  <li key={blocker}>{blockerLabel(blocker)}</li>
                ))}
              </ul>
            )}
            {candidate.ready && !existingCandidates.has(candidate.id) && (
              <Button
                type="button"
                className="mt-2"
                disabled={prepare.isPending}
                onClick={() => prepare.mutate(candidate.id)}
              >
                {prepare.isPending && prepare.variables === candidate.id
                  ? t("genericDuplicateRemediationCenter.verifyingCompleteFiles")
                  : t("genericDuplicateRemediationCenter.verifyFullBytesPrepare")}
              </Button>
            )}
          </div>
        ))}
      </div>
      {candidates.data?.truncated && (
        <p className="mt-2 text-xs text-ink-3">{t("genericDuplicateRemediationCenter.thisBoundedViewIsTruncated")}</p>
      )}

      {remediations.isPending && <p role="status">{t("genericDuplicateRemediationCenter.loadingDuplicateRepairJournals")}</p>}
      {remediations.isError && (
        <p role="alert" className="mt-2 text-xs text-danger">{t("genericDuplicateRemediationCenter.duplicateRepairJournalsCouldNot")}
          <Button onClick={() => void remediations.refetch()}>{t("genericDuplicateRemediationCenter.retryJournals")}</Button>
        </p>
      )}
      {(remediations.data?.remediations.length ?? 0) > 0 && (
        <div className="mt-4 space-y-2">
          <p className="text-xs font-medium">{t("genericDuplicateRemediationCenter.preparedAndCompletedRepairs")}</p>
          {remediations.data!.remediations.map((item) => (
            <div key={item.id} className="rounded-control border border-rule bg-raised px-3 py-2">
              <div className="flex flex-wrap items-center gap-2">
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
                <span className="text-xs text-ink-3">{formatBytes(item.sizeBytes)}</span>
              </div>
              {item.phase === "planned" && (
                <div className="mt-2">
                  <p className="text-xs text-success">{t("genericDuplicateRemediationCenter.completeSha256EqualityWas")}</p>
                  <Button
                    type="button"
                    variant="primary"
                    className="mt-2"
                    disabled={mutationDenied || !item.executable || execute.isPending}
                    onClick={() => execute.mutate(item)}
                  >
                    {execute.isPending && execute.variables?.id === item.id
                      ? t("genericDuplicateRemediationCenter.applyingJournaledAlias")
                      : t("genericDuplicateRemediationCenter.placeRecoverableHardlinkAlias")}
                  </Button>
                </div>
              )}
              {item.phase === "placed_backup_retained" && (
                <div className="mt-2">
                  <p role="status" className="text-xs text-success">
                    {t("genericDuplicateRemediationCenter.retainedAsARecoverableBackup", { formatBytes: formatBytes(item.retainedBytes) })}</p>
                  <Button
                    type="button"
                    variant="primary"
                    className="mt-2"
                    disabled={mutationDenied || !item.executable || finalize.isPending}
                    onClick={() => finalize.mutate(item)}
                  >
                    {finalize.isPending && finalize.variables?.id === item.id
                      ? t("genericDuplicateRemediationCenter.finalizing")
                      : t("genericDuplicateRemediationCenter.finalizeReclaim", { formatBytes: formatBytes(item.sizeBytes) })}
                  </Button>
                </div>
              )}
              {item.phase === "finalized" && (
                <p role="status" className="mt-2 text-xs text-success">
                  {t("genericDuplicateRemediationCenter.reclaimedAfterFinalization", { formatBytes: formatBytes(item.reclaimedBytes) })}</p>
              )}
              {item.phase === "needs_review" && (
                <p role="alert" className="mt-2 text-xs text-warning">{t("genericDuplicateRemediationCenter.theRepairStoppedSafelyAnd")}</p>
              )}
              {!item.executable && item.phase !== "finalized" && (
                <p className="mt-1 text-xs text-warning">{t("genericDuplicateRemediationCenter.theCurrentRegisteredRootsNo")}</p>
              )}
            </div>
          ))}
        </div>
      )}
      {(prepare.isError || execute.isError || finalize.isError) && (
        <p role="alert" className="mt-2 text-xs text-danger">{t("genericDuplicateRemediationCenter.theRequestedDuplicateRepairDid")}</p>
      )}
    </div>
  );
}

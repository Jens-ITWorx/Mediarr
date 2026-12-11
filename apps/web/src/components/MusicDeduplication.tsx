import { backgroundFailureText } from "../lib/operator-copy.js";
import { statusLabel } from "../lib/status-catalog.js";
import { formatBytes } from "../lib/format.js";
import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { Button, SelectInput } from "./ui/index.js";
import { MusicRecordingDuplicates } from "./MusicRecordingDuplicates.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

interface Candidate {
  assetId: string;
  path: string;
  deviceId: string | number;
  inode: string | number;
  linkCount: number;
}
interface Group {
  sha256: string;
  sizeBytes: number;
  candidates: Candidate[];
  potentialSavingsBytes: number;
}
interface Plan {
  id: string;
  revision: string;
  status: string;
  canonicalPath: string;
  duplicatePath: string;
  sizeBytes: number;
  retainedBytes: number;
  reclaimedBytes: number;
  reason: string | null;
}
interface DeduplicationState {
  root: string | null;
  writable: boolean;
  scan: null | {
    id: string;
    status: string;
    phase: string;
    error: string | null;
    report: null | {
      checked: number;
      complete: boolean;
      nextAfter: string | null;
      groups: Group[];
      skipped: { assetId: string; path: string; reason: string }[];
    };
  };
  plans: Plan[];
}
const active = (status: string) =>
  ["queued", "pending", "running", "executing", "retry_wait"].includes(status.toLowerCase());
const bytes = (value: number) => formatBytes(value);

/** Manual, byte-identical deduplication. Album paths remain available through hard links. */
export function MusicDeduplication() {
  const session = useSession();
  const scope = [session.data?.user.id ?? null, session.data?.user.role ?? null, session.data?.features?.adult === true];
  return <MusicDeduplicationContent key={scope.join(":")} />;
}

function MusicDeduplicationContent() {
  const [open, setOpen] = useState(false);
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: open && admin });
  const state = useQuery({
    queryKey: ["music-deduplication", session.data?.user.id ?? null, session.data?.user.role ?? null, session.data?.features?.adult === true],
    queryFn: () => api<DeduplicationState>("/music/deduplication"),
    enabled: open && admin,
    retry: false,
    refetchInterval: (query) => {
      const data = query.state.data;
      return open &&
        data &&
        ((data.scan && active(data.scan.status)) || data.plans.some((p) => active(p.status)))
        ? 2000
        : false;
    },
  });
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const latch = useRef(false);
  const [uncertain, setUncertain] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const data = state.data;
  const blocked = busy || uncertain || acknowledged || !admin || !state.isSuccess || !!state.error;
  const canWrite =
    !blocked && observe.isSuccess && !observe.error && !observe.data.observe && data?.writable;

  async function reload() {
    const result = await state.refetch();
    if (result.isSuccess) setAcknowledged(false);
    if (admin) await observe.refetch();
  }
  async function submit(path: string, body: unknown, success: string, writesMedia = false) {
    if (latch.current || blocked || (writesMedia && !canWrite)) return;
    latch.current = true;
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await api(path, { method: "POST", body: JSON.stringify(body) });
      setAcknowledged(true);
      setMessage(success);
      const result = await state.refetch();
      if (result.isSuccess) setAcknowledged(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("residual.the_request_could_not_be_completed_4c9681"));
      if (!(cause instanceof ApiRequestError) || cause.status >= 500) setUncertain(true);
    } finally {
      latch.current = false;
      setBusy(false);
    }
  }

  return (
    <details
      className="rounded-panel border border-rule p-4"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("musicDeduplication.musicDuplicates")}</summary>
      {open && (
        <div className="mt-4 grid min-w-0 gap-4 text-sm">
          <p>{t("musicDeduplication.scanRegisteredMusicFilesFor")}</p>
          <p>{t("musicDeduplication.executionRetainsARecoveryCopy")}</p>
          <p>{t("musicDeduplication.scanResultsAreASnapshot")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={blocked || !data?.root || !!(data.scan && active(data.scan.status))}
              onClick={() => void submit("/music/deduplication/scan", {}, t("residual.scan_queued_0b4781"))}
            >{t("musicDeduplication.scanMusicDuplicates")}</Button>
            <Button disabled={busy || state.isFetching} onClick={() => void reload()}>{t("musicDeduplication.reloadResults")}</Button>
          </div>
          {session.isPending && <p role="status">{t("musicDeduplication.checkingYourAccount")}</p>}
          {session.error && (
            <p role="alert">{t("musicDeduplication.couldNotVerifyYourAccount", { message: session.error.message })}
              <Button onClick={() => void session.refetch()}>{t("musicDeduplication.retryAccount")}</Button>
            </p>
          )}
          {!session.isPending && !admin && (
            <p>{t("musicDeduplication.administratorAccessIsRequiredTo")}</p>
          )}
          {admin && observe.isPending && <p role="status">{t("musicDeduplication.checkingExecutionMode")}</p>}
          {observe.error && (
            <p role="alert">{t("musicDeduplication.couldNotVerifyExecutionMode", { message: observe.error.message })}</p>
          )}
          {observe.data?.observe && (
            <p>{t("musicDeduplication.observeModeScanningAndPreviews")}</p>
          )}
          {admin && (
            <details>
              <summary className="cursor-pointer">{t("musicDeduplication.recoverInterruptedDeduplication")}</summary>
              <p className="my-2">{t("musicDeduplication.useObserveModeFirstRecovery")}</p>
              <Button
                disabled={blocked || !observe.isSuccess || !observe.data.observe || !!observe.error}
                onClick={() =>
                  void submit(
                    "/music/deduplication/recover-lock",
                    {},
                    t("residual.stopped_worker_lock_released_review_the_saved_plan_b_d3d38d")
                  )
                }
              >{t("musicDeduplication.recoverStoppedWorkerLock")}</Button>
            </details>
          )}
          {data && !data.writable && (
            <p>{t("musicDeduplication.theMusicRootIsRead")}</p>
          )}
          {data && <p className="break-all">{t("musicDeduplication.musicRoot", { root: data.root ?? t("metadataProvidersPanel.notConfigured") })}</p>}
          {state.isPending && <p role="status">{t("musicDeduplication.loadingDuplicateScans")}</p>}
          {state.error && <p role="alert">{t("musicDeduplication.couldNotLoadResults", { message: state.error.message })}</p>}
          {error && <p role="alert">{error}</p>}
          {message && <p role="status">{message}</p>}
          {acknowledged && (
            <p role="status">{t("musicDeduplication.theRequestWasAcceptedReload")}</p>
          )}
          {uncertain && (
            <p role="alert">{t("musicDeduplication.theRequestOutcomeIsUncertain")}</p>
          )}
          {data?.scan && (
            <section className="grid gap-2" aria-label={t("musicDeduplication.latestDuplicateScan")}>
              <p>{t("musicDeduplication.scan", { status: statusLabel(data.scan.status), phase: statusLabel(data.scan.phase) })}
              </p>
              {data.scan.error && <div role="alert"><p>{backgroundFailureText(data.scan.error)}</p><details className="mt-1 text-meta text-ink-3"><summary className="cursor-pointer">{t("pageCrash.details")}</summary><pre className="mt-1 whitespace-pre-wrap break-words">{data.scan.error}</pre></details></div>}
              {data.scan.report && (
                <>
                  <p>
                    {t("musicDeduplication.filesChecked", { checked: data.scan.report.checked, value: data.scan.report.complete ? t("musicDeduplication.scanComplete") : t("musicDeduplication.partialResultsMoreFilesRemain") })}
                  </p>
                  {!data.scan.report.complete && data.scan.report.nextAfter && (
                    <Button
                      disabled={blocked || active(data.scan.status)}
                      onClick={() =>
                        void submit(
                          "/music/deduplication/scan",
                          { continueJobId: data.scan!.id },
                          t("residual.next_scan_batch_queued_c39536")
                        )
                      }
                    >{t("musicDeduplication.continueScan")}</Button>
                  )}
                  {data.scan.report.groups.length === 0 && (
                    <p>{t("musicDeduplication.noIdenticalDuplicateGroupsFound")}</p>
                  )}
                  {data.scan.report.groups.map((group) => {
                    const canonical =
                      group.candidates.find((c) => c.assetId === selected[group.sha256]) ??
                      group.candidates[0];
                    if (!canonical) return null;
                    return (
                      <section
                        key={group.sha256}
                        className="grid min-w-0 gap-3 rounded-panel border border-rule p-3"
                        aria-label={t("musicDeduplication.identicalFileGroup")}
                      >
                        <p>
                          {t("musicDeduplication.pathsPerFileUpTo", { length: group.candidates.length, bytes: bytes(group.sizeBytes), bytes2: bytes(group.potentialSavingsBytes) })}</p>
                        <label className="grid min-w-0 gap-1">{t("musicDeduplication.keepThisFileAsThe")}<SelectInput
                            className="w-full min-w-0"
                            value={canonical.assetId}
                            disabled={busy}
                            onChange={(event) =>
                              setSelected((current) => ({
                                ...current,
                                [group.sha256]: event.target.value,
                              }))
                            }
                          >
                            {group.candidates.map((candidate) => (
                              <option key={candidate.assetId} value={candidate.assetId}>
                                {candidate.path}
                              </option>
                            ))}
                          </SelectInput>
                        </label>
                        {group.candidates
                          .filter((c) => c.assetId !== canonical.assetId)
                          .map((candidate) => {
                            const linked =
                              candidate.deviceId === canonical.deviceId &&
                              candidate.inode === canonical.inode;
                            return (
                              <div key={candidate.assetId} className="grid min-w-0 gap-1">
                                <p className="break-all">{candidate.path}</p>
                                {linked ? (
                                  <p>{t("musicDeduplication.alreadySharesTheSameFile")}</p>
                                ) : candidate.deviceId !== canonical.deviceId ? (
                                  <p>{t("musicDeduplication.differentFilesystemsAHardLink")}</p>
                                ) : candidate.linkCount !== 1 ? (
                                  <p>{t("musicDeduplication.thisCopyAlreadyHasOther")}</p>
                                ) : (
                                  <Button
                                    disabled={blocked}
                                    onClick={() =>
                                      void submit(
                                        "/music/deduplication/plans",
                                        {
                                          scanJobId: data.scan!.id,
                                          canonicalAssetId: canonical.assetId,
                                          duplicateAssetId: candidate.assetId,
                                        },
                                        t("residual.preview_prepared_review_the_paths_before_execution_d64792")
                                      )
                                    }
                                  >{t("musicDeduplication.previewThisPair")}</Button>
                                )}
                              </div>
                            );
                          })}
                      </section>
                    );
                  })}
                  {data.scan.report.skipped.length > 0 && (
                    <details>
                      <summary>{t("musicDeduplication.skippedFiles", { length: data.scan.report.skipped.length })}</summary>
                      <ul className="mt-2 grid gap-2">
                        {data.scan.report.skipped.map((file, index) => (
                          <li key={`${file.assetId}-${index}`} className="break-all">
                            {file.path}: {file.reason}
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </>
              )}
            </section>
          )}
          {data && (
            <section className="grid gap-3" aria-label={t("musicDeduplication.deduplicationPlans")}>
              <h3 className="font-semibold">{t("musicDeduplication.reviewedPairs")}</h3>
              {data.plans.length === 0 && <p>{t("musicDeduplication.noDeduplicationPlansYet")}</p>}
              {data.plans.map((plan) => (
                <article
                  key={plan.id}
                  className="grid min-w-0 gap-2 rounded-panel border border-rule p-3"
                >
                  <p className="break-all">{t("musicDeduplication.source", { canonicalPath: plan.canonicalPath })}</p>
                  <p className="break-all">{t("musicDeduplication.albumPathToLink", { duplicatePath: plan.duplicatePath })}</p>
                  <p>{t("musicDeduplication.statusRecoveryCopyReclaimed", { status: statusLabel(plan.status), bytes: bytes(plan.retainedBytes), bytes2: bytes(plan.reclaimedBytes) })}
                  </p>
                  {plan.reason && <p role="status">{plan.reason}</p>}
                  {["planned", "needs_review", "failed"].includes(plan.status) &&
                    plan.reclaimedBytes === 0 && (
                      <Button
                        disabled={!canWrite}
                        onClick={() =>
                          void submit(
                            `/music/deduplication/plans/${encodeURIComponent(plan.id)}/execute`,
                            { revision: plan.revision },
                            t("residual.execution_queued_5df5f3"),
                            true
                          )
                        }
                      >
                        {plan.status === "planned"
                          ? t("musicDeduplication.executeReviewedPair")
                          : t("musicDeduplication.retryReviewedPair")}
                      </Button>
                    )}
                  {plan.status === "completed" && plan.retainedBytes > 0 && (
                    <Button
                      disabled={!canWrite}
                      onClick={() =>
                        void submit(
                          `/music/deduplication/plans/${encodeURIComponent(plan.id)}/finalize`,
                          { revision: plan.revision },
                          t("residual.finalization_queued_18332a"),
                          true
                        )
                      }
                    >{t("musicDeduplication.finalizeRemoveRecoveryCopy", { bytes: bytes(plan.retainedBytes) })}</Button>
                  )}
                </article>
              ))}
            </section>
          )}
          <MusicRecordingDuplicates />
        </div>
      )}
    </details>
  );
}

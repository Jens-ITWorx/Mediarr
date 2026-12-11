import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatNumber } from "../lib/format.js";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { Button, Panel, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { rebuildDomainAnchor } from "../lib/rebuild-domain-links.js";

interface ExistingLibraryReport {
  examined: number;
  matched: number;
  registered: number;
  ownershipReconciled?: number;
  review: number;
  skipped: number;
  cursor: string | null;
  complete: boolean;
  examples: { path: string; reason: string }[];
}
interface ScanJob {
  continued: boolean;
  id: string;
  rootId: string;
  mode: "preview" | "apply";
  status: string;
  phase: string | null;
  waitingReason: string | null;
  result: ExistingLibraryReport | null;
  error: string | null;
}
interface LibraryState {
  roots: { id: string; domain: string; path: string; available: boolean }[];
  jobs: ScanJob[];
}
const active = (job: ScanJob | undefined) =>
  !!job && !["succeeded", "failed", "cancelled"].includes(job.status);
const count = (value: number) => formatNumber(value);
export const labels: Record<string, string> = {
  get music() { return t("existingLibraryPanel.music"); },
  get book() { return t("existingLibraryPanel.books"); },
  get audiobook() { return t("existingLibraryPanel.audiobooks"); },
  get comic() { return t("existingLibraryPanel.comics"); },
  get podcast() { return t("existingLibraryPanel.podcasts"); },
  get creator() { return t("existingLibraryPanel.webMedia"); },
  get rom() { return t("existingLibraryPanel.games"); },
};

/** Observe-safe inventory and registration; media remains at its existing location. */
export function ExistingLibraryPanel({ active: panelActive = true }: { active?: boolean } = {}) {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const qc = useQueryClient();
  const state = useQuery({
    queryKey: ["existing-libraries"],
    queryFn: () => api<LibraryState>("/workbench/existing-libraries"),
    enabled: admin && panelActive,
    refetchInterval: (query) => (query.state.data?.jobs.some(active) ? 2000 : 10000),
  });
  const scan = useMutation({
    mutationFn: (body: { rootId: string; mode: "preview" | "apply"; continueJobId?: string }) =>
      api<{ jobId: string }>("/workbench/existing-libraries/scan", {
        method: "POST",
        body: JSON.stringify(body),
      }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["existing-libraries"] });
    },
  });
  const cancel = useMutation({
    mutationFn: ({ jobId }: { jobId: string; rootId: string }) =>
      api(`/workbench/existing-libraries/jobs/${jobId}/cancel`, { method: "POST" }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["existing-libraries"] });
    },
  });
  return (
    <Panel
      title={t("existingLibraryPanel.findExistingLibraryFiles")}
      description={t("existingLibraryPanel.previewFilesInYourConfigured")}
    >
      <p className="mb-4 text-sm text-ink-2">{t("existingLibraryPanel.availableInShadowObserveFiles")}</p>
      {!admin ? (
        <p role="status">{t("existingLibraryPanel.administratorAccessIsRequiredTo")}</p>
      ) : state.isPending ? (
        <p role="status">{t("existingLibraryPanel.loadingLibraryFolders")}</p>
      ) : state.isError ? (
        <div role="alert">
          <p>{t("existingLibraryPanel.libraryFoldersCouldNotBe", { message: state.error.message })}</p>
          <Button className="mt-2" onClick={() => void state.refetch()}>{t("existingLibraryPanel.retryLoadingFolders")}</Button>
        </div>
      ) : !state.data?.roots.length ? (
        <p>{t("existingLibraryPanel.noLibraryFoldersAreConfigured")}</p>
      ) : (
        <div className="space-y-4">
          {state.data.roots.map((root) => {
            const job = state.data.jobs.find((item) => item.rootId === root.id);
            const busy = active(job);
            const submitting = scan.isPending && scan.variables?.rootId === root.id;
            const disabled = !root.available || busy || scan.isPending;
            const report = job?.result;
            return (
              <section
                key={root.id}
                id={rebuildDomainAnchor(root.domain)}
                aria-label={t("existingLibraryPanel.libraryAt", { domain: root.domain, path: root.path })}
                className="rounded-panel border border-rule p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="font-medium">{labels[root.domain] ?? root.domain}</h3>
                  <StateChip tone={!root.available ? "warning" : busy ? "info" : "neutral"}>
                    {!root.available
                      ? t("existingLibraryPanel.unavailable")
                      : job?.status === "queued"
                        ? t("existingLibraryPanel.queued")
                        : busy
                          ? t("existingLibraryPanel.scanning")
                          : t("existingLibraryPanel.ready")}
                  </StateChip>
                </div>
                <p className="mt-1 break-all font-mono text-xs text-ink-2">{root.path}</p>
                {!root.available && (
                  <p className="mt-2 text-sm">{t("existingLibraryPanel.thisFolderCannotBeRead")}</p>
                )}
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button
                    disabled={disabled}
                    onClick={() => scan.mutate({ rootId: root.id, mode: "preview" })}
                  >{t("existingLibraryPanel.previewFiles")}</Button>
                  <Button
                    variant="primary"
                    disabled={disabled}
                    onClick={() => scan.mutate({ rootId: root.id, mode: "apply" })}
                  >{t("existingLibraryPanel.registerExistingFiles")}</Button>
                  {job?.status === "succeeded" && report?.cursor && !report.complete && (
                    <Button
                      disabled={disabled}
                      onClick={() =>
                        scan.mutate({ rootId: root.id, mode: job.mode, continueJobId: job.id })
                      }
                    >
                      {job.mode === "preview" ? t("existingLibraryPanel.continuePreview") : t("existingLibraryPanel.continueRegistration")}
                    </Button>
                  )}
                  {busy && job && (
                    <Button
                      disabled={cancel.isPending}
                      aria-label={t("existingLibraryPanel.stopScan", { value: labels[root.domain] ?? root.domain })}
                      onClick={() => cancel.mutate({ jobId: job.id, rootId: root.id })}
                    >
                      {cancel.isPending && cancel.variables?.jobId === job.id
                        ? t("existingLibraryPanel.stopping")
                        : t("existingLibraryPanel.stopScan2")}
                    </Button>
                  )}
                </div>
                {(busy || submitting) && (
                  <p className="mt-2 text-sm" role="status">
                    {submitting
                      ? t("existingLibraryPanel.startingScan")
                      : job?.status === "queued"
                        ? t("residual.waiting_for_capacity_value0_1ddee8", { value0: job.waitingReason ? ` — ${job.waitingReason}` : "…" })
                        : t("residual.value0_files_value1_8945e6", { value0: job?.mode === "apply" ? t("residual.registering_962b94") : t("residual.previewing_31c9df"), value1: job?.phase ? ` — ${job.phase}` : "…" })}
                  </p>
                )}
                {scan.isError && scan.variables?.rootId === root.id && (
                  <p role="alert" className="mt-2 text-sm text-danger">
                    {scan.error.message}
                  </p>
                )}
                {cancel.isError && cancel.variables?.rootId === root.id && (
                  <p role="alert" className="mt-2 text-sm text-danger">
                    {cancel.error.message}
                  </p>
                )}
                {job?.status === "failed" && job.error?.startsWith("CURSOR_INVALID") ? (
                  <div role="alert" className="mt-2 space-y-1 text-sm text-danger">
                    <p>{t("existingLibraryPanel.theSavedScanPositionIs")}</p>
                    <Button
                      disabled={disabled}
                      onClick={() => scan.mutate({ rootId: root.id, mode: job.mode })}
                    >{t("existingLibraryPanel.rescanFromTheStart")}</Button>
                  </div>
                ) : (
                  job?.status === "failed" && (
                    <p role="alert" className="mt-2 text-sm text-danger">
                      {job.error ?? t("existingLibraryPanel.theScanFailedCheckFolder")}
                    </p>
                  )
                )}
                {job?.status === "cancelled" && (
                  <p className="mt-2 text-sm">{t("existingLibraryPanel.scanCancelledYouCanStart")}</p>
                )}
                {report && (
                  <div className="mt-3 space-y-2 text-sm">
                    <p>
                      {t("existingLibraryPanel.result", { value: job?.mode === "apply" ? t("existingLibraryPanel.registration") : t("existingLibraryPanel.preview"), value2: report.complete ? t("existingLibraryPanel.folderScanComplete") : t("existingLibraryPanel.partialScan") })}</p>
                    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-6">
                      {[
                        [t("ux.label.examined"), report.examined],
                        [t("ux.label.matched"), report.matched],
                        [t("ux.label.registered"), report.registered],
                        [t("residual.ownership_links_2b9dd4"), report.ownershipReconciled ?? 0],
                        [t("downloadAdoptionBatch.needsReview"), report.review],
                        [t("ux.label.skipped"), report.skipped],
                      ].map(([label, value]) => (
                        <div key={label}>
                          <dt className="text-xs text-ink-2">{label}</dt>
                          <dd className="font-medium">{count(value as number)}</dd>
                        </div>
                      ))}
                    </dl>
                    {report.complete && report.examined === 0 && !job?.continued && (
                      <p>{t("existingLibraryPanel.thisFolderContainsNoFiles")}</p>
                    )}
                    <p>{t("existingLibraryPanel.countsCoverThisScanRun", { value: !report.complete &&
                        (busy
                          ? t("residual.more_files_are_being_processed_2ae98f")
                          : job?.status === "succeeded"
                            ? t("residual.this_run_reached_its_safety_limit_of_100_000_files_o_a82921")
                            : t("residual.the_scan_stopped_before_all_files_were_examined_bdff2f")) })}
                    </p>
                    {job?.mode === "preview" && report.matched > 0 && (
                      <p>{t("existingLibraryPanel.previewHasNotAddedFiles")}</p>
                    )}
                    {report.examples.length > 0 && (
                      <details>
                        <summary className="cursor-pointer">{t("existingLibraryPanel.reviewDetailsExamples", { length: report.examples.length })}</summary>
                        <ul className="mt-2 space-y-2">
                          {report.examples.map((example, index) => (
                            <li key={`${example.path}-${index}`}>
                              <p className="break-all font-mono text-xs">{example.path}</p>
                              <p className="text-ink-2">{example.reason}</p>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </Panel>
  );
}

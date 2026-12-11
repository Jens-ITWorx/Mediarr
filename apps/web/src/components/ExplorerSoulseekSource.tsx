import { applicationReason } from "../i18n/application-message.js";
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import {
  Button,
  DiagnosticBanner,
  EmptyState,
  FormField,
  SectionLabel,
  SelectInput,
  StateChip,
} from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { confirmAction } from "./ConfirmHost.js";

export interface SoulseekExplorerCandidate {
  id: string;
  source: "soulseek";
  peer: string;
  folder: string;
  uploadSpeed: number | null;
  queueLength: number | null;
  hasFreeUploadSlot: boolean;
  audioFileCount: number;
  totalSizeBytes: number;
  completeness: {
    matchedTracks: number;
    expectedTracks: number;
    complete: boolean;
    missingTracks: string[];
  } | null;
  peerScore: number;
  decision: string;
  reason: string | null;
  capturedAt: string;
}

export interface SoulseekExplorerView {
  resourceRef: string;
  album: {
    identityId: string;
    title: string;
    releaseYear: number | null;
    trackCount: number | null;
  };
  configured: boolean;
  latest: {
    capturedAt: string;
    /** Search strategies (album, then missing-track queries) the latest run tried. */
    strategies: number;
    candidates: SoulseekExplorerCandidate[];
  } | null;
}

type DecisionFilter = "all" | "selected" | "rejected";

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

/** Whether the operator may start a guarded Soulseek search-and-acquire for this album. */
export function canStartSoulseekAcquire(state: {
  role: string | null | undefined;
  observe: boolean | null;
  configured: boolean;
  jobActive: boolean;
}): boolean {
  return state.role === "admin" && state.observe === false && state.configured && !state.jobActive;
}

export function filterSoulseekCandidates(
  candidates: SoulseekExplorerCandidate[],
  filter: DecisionFilter
): SoulseekExplorerCandidate[] {
  if (filter === "all") return candidates;
  return candidates.filter((candidate) =>
    filter === "selected" ? candidate.decision !== "rejected" : candidate.decision === "rejected"
  );
}

function decisionChip(decision: string) {
  if (decision === "selected") return <StateChip tone="success">{t("explorerSoulseekSource.selected")}</StateChip>;
  if (decision === "pending") return <StateChip tone="info">{t("explorerSoulseekSource.pending")}</StateChip>;
  return <StateChip tone="danger">{t("explorerSoulseekSource.rejected")}</StateChip>;
}

/**
 * Release Explorer's Soulseek source for an album. Soulseek is a peer/file source, so candidates
 * show peer, queue, speed and track completeness rather than torrent fields. A new search runs as
 * the guarded `music.acquire` job: Mediarr searches, ranks by the album's music quality policy and
 * downloads only the best complete match; the operator never hand-picks a peer path.
 */
export function ExplorerSoulseekSource({
  resourceRef,
  role,
  observe,
}: {
  resourceRef: string;
  role: string | null | undefined;
  observe: boolean | null;
}) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<DecisionFilter>("all");
  const [jobId, setJobId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState<{
    tone: "success" | "warning" | "danger";
    text: string;
  } | null>(null);
  const view = useQuery({
    queryKey: ["explorer-soulseek", resourceRef],
    queryFn: () =>
      api<SoulseekExplorerView>(`/search/soulseek?resourceRef=${encodeURIComponent(resourceRef)}`),
    retry: false,
  });
  const job = useQuery({
    queryKey: ["explorer-soulseek-job", jobId],
    enabled: jobId !== null,
    queryFn: () =>
      api<{ id: string; status: string; error?: { message: string } | null }>(`/jobs/${jobId}`),
    retry: false,
    refetchInterval: (query) =>
      query.state.data && TERMINAL.has(query.state.data.status) ? false : 2000,
  });
  // An unreadable job (expired, forbidden, network) is not left looking active forever.
  const jobStatus = job.isError
    ? "status unavailable"
    : (job.data?.status ?? (jobId ? "queued" : null));
  const jobActive = jobStatus !== null && !job.isError && !TERMINAL.has(jobStatus);
  const finishedJob = job.data && TERMINAL.has(job.data.status) ? job.data.id : null;
  // A finished search job persisted new snapshots: reload the source once per job.
  useEffect(() => {
    if (finishedJob)
      void queryClient.invalidateQueries({ queryKey: ["explorer-soulseek", resourceRef] });
  }, [finishedJob, queryClient, resourceRef]);

  const candidates = useMemo(
    () => filterSoulseekCandidates(view.data?.latest?.candidates ?? [], filter),
    [view.data, filter]
  );

  const start = async (): Promise<void> => {
    const data = view.data;
    if (!data) return;
    if (
      !(await confirmAction(
        t("explorerSoulseekSource.searchSoulseekForAndDownload", { title: data.album.title })
      ))
    )
      return;
    setStarting(true);
    setMessage(null);
    try {
      const result = await api<{ enqueued: boolean; jobId?: string; reason?: string }>(
        `/music/albums/${encodeURIComponent(data.album.identityId)}/acquire`,
        { method: "POST" }
      );
      if (result.enqueued && result.jobId) {
        setJobId(result.jobId);
        setMessage({
          tone: "success",
          text: t("explorerSoulseekSource.soulseekSearchQueuedJob", { slice: result.jobId.slice(0, 8) }),
        });
      } else setMessage({ tone: "warning", text: applicationReason(result) ?? t("explorerSoulseekSource.theSearchWasNotQueued") });
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409) {
        // A refused enqueue answers {enqueued:false, reason, mode} rather than an ApiError envelope.
        const refused = error.apiError as unknown as { reason?: string; message?: string };
        setMessage({
          tone: "warning",
          text: applicationReason(refused) ?? refused.message ?? t("explorerSoulseekSource.theSearchWasNotQueued"),
        });
      } else if (error instanceof ApiRequestError)
        setMessage({ tone: "danger", text: error.message });
      else setMessage({ tone: "danger", text: t("explorerSoulseekSource.theSoulseekSearchRequestFailed") });
    } finally {
      setStarting(false);
    }
  };

  if (view.isPending)
    return (
      <p role="status" className="mt-6 text-ui text-ink-2">{t("explorerSoulseekSource.loadingSoulseekSource")}</p>
    );
  if (view.isError)
    return (
      <div className="mt-6">
        <DiagnosticBanner
          code={
            view.error instanceof ApiRequestError ? view.error.apiError.code : "SOULSEEK_SOURCE"
          }
          title={t("explorerSoulseekSource.soulseekSourceUnavailable")}
        >
          {view.error instanceof ApiRequestError
            ? view.error.message
            : t("explorerSoulseekSource.theSoulseekSourceCouldNot")}
        </DiagnosticBanner>
      </div>
    );
  const data = view.data;
  const allowed = canStartSoulseekAcquire({
    role,
    observe,
    configured: data.configured,
    jobActive,
  });
  return (
    <section className="mt-8" aria-labelledby="explorer-soulseek-heading">
      <SectionLabel
        trailing={
          data.latest
            ? (Boolean(data.latest.strategies === 1) ? t("explorerSoulseekSource.peerFoldersSearchStrategy", { length: data.latest.candidates.length, strategies: data.latest.strategies }) : t("explorerSoulseekSource.peerFoldersSearchStrategies", { length: data.latest.candidates.length, strategies: data.latest.strategies }))
            : undefined
        }
      >
        <span id="explorer-soulseek-heading">{t("explorerSoulseekSource.soulseekPeers")}</span>
      </SectionLabel>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-panel border border-rule bg-raised p-3">
        <div className="min-w-0 text-ui">
          <p className="font-medium text-ink">
            {data.album.title}
            {data.album.releaseYear ? ` (${data.album.releaseYear})` : ""}
            {data.album.trackCount !== null ? t("explorerSoulseekSource.tracks", { trackCount: data.album.trackCount }) : ""}
          </p>
          <p className="text-ink-2">
            {data.latest
              ? t("explorerSoulseekSource.latestSearch", { formatDateTime: formatDateTime(data.latest.capturedAt) })
              : t("explorerSoulseekSource.noSoulseekSearchHasBeen")}{" "}
            {data.configured
              ? t("explorerSoulseekSource.soulseekSlskdIsConfigured")
              : t("explorerSoulseekSource.soulseekSlskdIsNotConfigured")}
          </p>
          {jobStatus && (
            <p className="text-meta text-ink-3" role="status">{t("explorerSoulseekSource.searchJob", { slice: jobId!.slice(0, 8), jobStatus, value: job.data?.error?.message ? ` · ${job.data.error.message}` : "" })}
            </p>
          )}
        </div>
        <Button
          variant="primary"
          onClick={() => void start()}
          disabled={!allowed || starting}
          title={
            observe
              ? t("explorerSoulseekSource.acquisitionIsDisabledWhileShadow")
              : role !== "admin"
                ? t("explorerSoulseekSource.onlyAdministratorsCanStartAn")
                : undefined
          }
        >
          {jobActive ? t("explorerSoulseekSource.searchingSoulseek") : t("explorerSoulseekSource.searchSoulseekAcquire")}
        </Button>
      </div>
      {message && (
        <p
          role="status"
          className={`mt-3 border-l-4 px-4 py-2 text-ui ${message.tone === "success" ? "border-success text-success" : message.tone === "warning" ? "border-warning text-warning" : "border-danger text-danger"}`}
        >
          {message.text}
        </p>
      )}
      {data.latest && data.latest.candidates.length > 0 ? (
        <>
          <div className="mt-3 max-w-xs">
            <FormField label={t("explorerSoulseekSource.decision")} htmlFor="soulseek-filter">
              <SelectInput
                id="soulseek-filter"
                value={filter}
                onChange={(event) => setFilter(event.target.value as DecisionFilter)}
              >
                <option value="all">{t("explorerSoulseekSource.allPeerFolders")}</option>
                <option value="selected">{t("explorerSoulseekSource.selectedPending")}</option>
                <option value="rejected">{t("explorerSoulseekSource.rejected")}</option>
              </SelectInput>
            </FormField>
          </div>
          <p className="mt-2 text-meta text-ink-3">{t("explorerSoulseekSource.mediarrKeepsTheSelectedFolder")}</p>
          <ul className="mt-3 overflow-hidden rounded-panel border border-rule">
            {candidates.map((c) => (
              <li
                key={c.id}
                className="border-b border-rule px-3 py-2.5 text-ui last:border-b-0"
              >
                <p className="flex flex-wrap items-baseline gap-2">
                  <StateChip tone="info">{t("explorerSoulseekSource.soulseek")}</StateChip>
                  <span className="font-medium">{c.peer}</span>
                  {decisionChip(c.decision)}
                  <span className="text-meta text-ink-3">{t("explorerSoulseekSource.peerScore", { peerScore: c.peerScore })}</span>
                </p>
                <p className="mt-1 break-all text-meta text-ink-2">{c.folder}</p>
                <p className="text-meta text-ink-3">
                  {t("explorerSoulseekSource.queueAudio", { value: c.hasFreeUploadSlot ? t("explorerSoulseekSource.freeSlot") : t("explorerSoulseekSource.queued"), queueLength: c.queueLength ?? "?", value2: c.uploadSpeed != null
                    ? `${formatBytes(c.uploadSpeed)}/s`
                    : "? MB/s", audioFileCount: c.audioFileCount, formatBytes: formatBytes(c.totalSizeBytes), value3: c.completeness
                    ? t("residual.tracks_value0_value1_value2_893c1c", { value0: c.completeness.matchedTracks, value1: c.completeness.expectedTracks, value2: c.completeness.complete ? t("residual.complete_5a00c3") : "" })
                    : "" })}
                </p>
                {c.completeness &&
                  !c.completeness.complete &&
                  c.completeness.missingTracks.length > 0 && (
                    <p className="text-meta text-ink-2">{(Boolean(c.completeness.missingTracks.length > 8) ? t("explorerSoulseekSource.missing", { slice: c.completeness.missingTracks.slice(0, 8).join(", ") }) : t("explorerSoulseekSource.missing2", { slice: c.completeness.missingTracks.slice(0, 8).join(", ") }))}
                    </p>
                  )}
                {c.decision === "rejected" && c.reason && (
                  <p className="text-meta text-danger">✕ {c.reason}</p>
                )}
              </li>
            ))}
            {candidates.length === 0 && (
              <li className="px-3 py-4 text-ui text-ink-2">{t("explorerSoulseekSource.noPeerFolderMatchesThis")}</li>
            )}
          </ul>
        </>
      ) : (
        <EmptyState
          title={t("explorerSoulseekSource.noSoulseekCandidatesYet")}
          description={t("explorerSoulseekSource.startASoulseekSearchTo")}
        />
      )}
    </section>
  );
}

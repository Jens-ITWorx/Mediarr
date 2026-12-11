import { useEffect, useRef, useState } from "react";
import { formatDateTime } from "../lib/format.js";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { libraryMetadataRefreshTargets } from "../lib/edit-library-metadata.js";
import {
  musicMetadataRefreshPath,
  parseMusicMetadataRefresh,
  parseMusicMetadataProposal,
  parseMusicMetadataQueueAck,
  parseMusicMetadataApplyAck,
  sameMusicMetadataReview,
  musicMetadataProposalCurrent,
  musicMetadataRefreshFailure,
  musicMetadataCandidateFields,
  type MusicMetadataRefresh,
  type MusicMetadataProposal,
} from "../lib/refresh-music-metadata.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

export function RefreshMusicMetadata({
  albumId,
  albumTitle,
  albumDetailReady,
}: {
  albumId: string;
  albumTitle: string;
  albumDetailReady: () => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  return (
    <>
      <Button
        variant="ghost"
        className="shrink-0"
        title={t("refreshMusicMetadata.refreshAlbumMetadata")}
        aria-label={t("refreshMusicMetadata.refreshMetadataFor", { albumTitle })}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <UiIcon name="refresh" />
      </Button>
      {open &&
        createPortal(
          <article aria-label={t("refreshMusicMetadata.albumMetadataRefresh")}>
            <RefreshDialog
              key={albumId}
              albumId={albumId}
              albumTitle={albumTitle}
              albumDetailReady={albumDetailReady}
              jobId={jobId}
              onJob={setJobId}
              onClose={() => setOpen(false)}
            />
          </article>,
          document.body
        )}
    </>
  );
}

function RefreshDialog({
  albumId,
  albumTitle,
  albumDetailReady,
  jobId,
  onJob,
  onClose,
}: {
  albumId: string;
  albumTitle: string;
  albumDetailReady: () => boolean;
  jobId: string | null;
  onJob: (id: string) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const session = useSession();
  const path = musicMetadataRefreshPath(albumId);
  const alive = useRef(false),
    generation = useRef(0),
    gate = useRef(false);
  const parent = useRef(albumDetailReady);
  parent.current = albumDetailReady;
  const [confirmed, setConfirmed] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [notice, setNotice] = useState<{
    error: boolean;
    text: string;
    queuedJobId?: string;
  } | null>(null);
  const [clock, setClock] = useState(Date.now());
  const polls = useRef({ jobId, count: 0, started: Date.now() });
  if (polls.current.jobId !== jobId) polls.current = { jobId, count: 0, started: Date.now() };
  const base = useQuery({
    queryKey: ["music-metadata-refresh", albumId],
    queryFn: async ({ signal }) =>
      parseMusicMetadataRefresh(await api<unknown>(path, { signal }), albumId),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const proposal = useQuery({
    queryKey: ["music-metadata-proposal", albumId, jobId],
    enabled: !!jobId,
    queryFn: async ({ signal }) => {
      polls.current.count++;
      return parseMusicMetadataProposal(
        await api<unknown>(`${path}/${jobId}`, { signal }),
        albumId,
        jobId!
      );
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      !gate.current &&
      !query.state.error &&
      ["queued", "running"].includes(query.state.data?.status ?? "") &&
      polls.current.count < 60 &&
      Date.now() - polls.current.started < 120_000
        ? 2000
        : false,
  });
  const mode = useRuntimeMode();
  const observe = useObserveMode();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current++;
    };
  }, []);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    generation.current++;
    setConfirmed(false);
  }, [
    session.data?.user.id,
    session.data?.user.role,
    mode.data?.semantics?.mode,
    observe.data?.observe,
  ]);
  useEffect(() => {
    setConfirmed(false);
  }, [base.dataUpdatedAt, proposal.dataUpdatedAt, jobId]);

  async function invalidate() {
    const targets = [
      ...libraryMetadataRefreshTargets("album", albumId),
      { queryKey: ["library-metadata", "album", albumId], exact: true },
    ];
    const results = await Promise.allSettled(
      targets.map((target) => qc.invalidateQueries(target, { throwOnError: true }))
    );
    return results.every((result) => result.status === "fulfilled");
  }
  async function freshAdmission(
    reviewed: MusicMetadataRefresh | MusicMetadataProposal,
    actor: string,
    started: number
  ) {
    const [who, runtime, observation, evidence] = await Promise.all([
      session.refetch({ throwOnError: true }),
      mode.refetch({ throwOnError: true }),
      observe.refetch({ throwOnError: true }),
      "jobId" in reviewed
        ? proposal.refetch({ throwOnError: true })
        : base.refetch({ throwOnError: true }),
    ]);
    const cached = qc.getQueryData<typeof session.data>(["session"]);
    if (
      !alive.current ||
      generation.current !== started ||
      !parent.current() ||
      !who.isSuccess ||
      who.data?.user.id !== actor ||
      who.data.user.role !== "admin" ||
      cached?.user.id !== actor ||
      cached.user.role !== "admin" ||
      !runtime.isSuccess ||
      runtime.data?.semantics?.mode !== "normal" ||
      !observation.isSuccess ||
      observation.data?.observe !== false ||
      !evidence.isSuccess ||
      !evidence.data ||
      !sameMusicMetadataReview(reviewed, evidence.data) ||
      ("jobId" in reviewed ? !musicMetadataProposalCurrent(reviewed) : !reviewed.access.canFetch)
    )
      throw new Error(t("refreshMusicMetadata.reviewOrAccessChanged"));
  }
  const mutation = useMutation({
    retry: false,
    mutationKey: ["music-metadata-refresh-write", albumId],
    mutationFn: async ({
      reviewed,
      actor,
    }: {
      reviewed: MusicMetadataRefresh | MusicMetadataProposal;
      actor: string;
    }) => {
      const started = generation.current;
      let sent = false,
        received = false,
        acknowledged = false;
      let message = "";
      let acceptedJob: string | null = null;
      try {
        await freshAdmission(reviewed, actor, started);
        sent = true;
        const applying = "jobId" in reviewed;
        const raw = await api<unknown>(applying ? `${path}/${reviewed.jobId}/apply` : path, {
          method: "POST",
          body: JSON.stringify({ expectedRevision: reviewed.revision }),
        });
        received = true;
        if (applying) {
          const ack = parseMusicMetadataApplyAck(raw, reviewed);
          message = ack.candidates.length
            ? t("residual.metadata_review_applied_retained_candidates_value0_be6df7", { value0: ack.candidates.map((name) => (name === "firstReleaseDate" ? t("refreshMusicMetadata.firstReleaseDate") : name)).join(", ") })
            : t("residual.reviewed_metadata_applied_fea9c1");
        } else {
          acceptedJob = parseMusicMetadataQueueAck(raw, albumId).jobId;
          message = "Metadata fetch queued.";
        }
        acknowledged = true;
      } catch (error) {
        message = received
          ? t("residual.the_acknowledgement_could_not_be_verified_reload_bef_d246ca")
          : error instanceof ApiRequestError
            ? musicMetadataRefreshFailure(error.status)
            : sent
              ? musicMetadataRefreshFailure()
              : t("residual.review_or_access_changed_reload_and_review_again_no__69fc5b");
      }
      const related = await invalidate();
      if (!alive.current || generation.current !== started) return;
      if (acceptedJob) onJob(acceptedJob);
      setBlocked(!acknowledged || !related);
      setNotice({
        error: !acknowledged || !related,
        ...(acceptedJob ? { queuedJobId: acceptedJob } : {}),
        text: related
          ? message
          : t("refreshMusicMetadata.relatedViewsCouldNotBe", { message }),
      });
      if (acknowledged) {
        const refreshed = await Promise.all([
          base.refetch(),
          ...("jobId" in reviewed ? [proposal.refetch()] : []),
        ]);
        if (!alive.current) return;
        if (refreshed.some((result) => !result.isSuccess || result.isError)) {
          setBlocked(true);
          setNotice({
            error: true,
            text: t("refreshMusicMetadata.proposalStatusCouldNotBe", { message }),
          });
        }
      }
    },
    onSettled: () => {
      gate.current = false;
    },
  });
  const pendingJob =
    !!jobId && (proposal.isPending || ["queued", "running"].includes(proposal.data?.status ?? ""));
  const busy = mutation.isPending || reloading;
  const reads =
    base.isFetching ||
    (!!jobId && proposal.isFetching) ||
    session.isFetching ||
    (mode.isStale && mode.isFetching) ||
    (observe.isStale && observe.isFetching);
  const allowed =
    !blocked &&
    session.isSuccess &&
    !session.isError &&
    session.data?.user.role === "admin" &&
    mode.isSuccess &&
    !mode.isError &&
    mode.data?.semantics?.mode === "normal" &&
    observe.isSuccess &&
    !observe.isError &&
    observe.data?.observe === false &&
    parent.current();
  const currentProposal = proposal.isSuccess && !proposal.isError ? proposal.data : null;
  const canApply =
    allowed && !!currentProposal && musicMetadataProposalCurrent(currentProposal, clock);
  const canFetch =
    allowed && base.isSuccess && !base.isError && base.data.access.canFetch && !pendingJob;
  const accessReason =
    session.isError || mode.isError || observe.isError
      ? t("refreshMusicMetadata.currentAccessCouldNotBe")
      : session.data?.user.role !== "admin"
        ? t("refreshMusicMetadata.administratorAccessIsRequired")
        : observe.data?.observe === true
          ? t("refreshMusicMetadata.observeModeIsActive")
          : mode.data?.semantics?.mode !== "normal"
            ? t("refreshMusicMetadata.normalOperatingModeIsRequired")
            : (currentProposal?.access.reason ?? base.data?.access.reason);
  const metadata = currentProposal?.metadata ?? (!base.isError ? base.data?.metadata : undefined);
  const candidates =
    metadata && currentProposal?.proposal
      ? musicMetadataCandidateFields(metadata, currentProposal.proposal)
      : [];
  function submit(reviewed: MusicMetadataRefresh | MusicMetadataProposal) {
    if (
      gate.current ||
      busy ||
      reads ||
      !session.data ||
      ("jobId" in reviewed ? !canApply || !confirmed : !canFetch)
    )
      return;
    gate.current = true;
    setConfirmed(false);
    setNotice(null);
    mutation.mutate({ reviewed, actor: session.data.user.id });
  }
  async function reload() {
    if (gate.current || busy) return;
    gate.current = true;
    setReloading(true);
    setConfirmed(false);
    setNotice(null);
    polls.current = { jobId, count: 0, started: Date.now() };
    try {
      const results = await Promise.all([
        session.refetch(),
        mode.refetch(),
        observe.refetch(),
        base.refetch(),
        ...(jobId ? [proposal.refetch()] : []),
      ]);
      if (!alive.current) return;
      const failed = results.some((result) => !result.isSuccess || result.isError);
      setBlocked(failed);
      if (failed)
        setNotice({ error: true, text: t("refreshMusicMetadata.currentMetadataOrAccessCould") });
    } finally {
      gate.current = false;
      if (alive.current) setReloading(false);
    }
  }
  return (
    <WorkspaceDialog
      open
      title={t("refreshMusicMetadata.refreshAlbumMetadata")}
      width="xl"
      onClose={() => {
        if (!gate.current && !busy) onClose();
      }}
    >
      <p className="mb-4 break-words text-left text-sm font-medium text-ink">{albumTitle}</p>
      {base.isPending && <p role="status">{t("refreshMusicMetadata.loadingMetadata")}</p>}
      {(base.isError || (jobId && proposal.isError)) && (
        <p role="alert" className="text-sm text-ink">{t("refreshMusicMetadata.metadataReviewCouldNotBe")}</p>
      )}
      {accessReason && (
        <p className="mb-3 break-words text-left text-sm text-ink-2">{accessReason}</p>
      )}
      {metadata && (
        <section aria-label={t("refreshMusicMetadata.metadataComparison")} className="text-left text-sm">
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 border-b border-rule pb-2 font-semibold">
            <span>{t("refreshMusicMetadata.current")}</span>
            <span>{t("refreshMusicMetadata.musicbrainz")}</span>
          </div>
          {(["title", "year", "firstReleaseDate"] as const).map((field) => (
            <div key={field} className="border-b border-rule py-3">
              <h3 className="mb-1 text-sm font-medium">
                {field === "title" ? t("refreshMusicMetadata.title") : field === "year" ? t("refreshMusicMetadata.year") : t("refreshMusicMetadata.firstReleaseDate")}
              </h3>
              <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3">
                <div className="min-w-0 break-words">
                  {metadata[field] ?? t("refreshMusicMetadata.notSet")}
                  {metadata.fields[field]?.locked && (
                    <span className="mt-1 block text-xs text-ink-2">{t("refreshMusicMetadata.manualLock")}</span>
                  )}
                  {field === "firstReleaseDate" && metadata.fields[field] && (
                    <dl className="mt-2 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-xs text-ink-2">
                      <dt>{t("refreshMusicMetadata.source")}</dt>
                      <dd className="break-words">{metadata.fields[field].sourceProvider}</dd>
                      {metadata.fields[field].sourceId && (
                        <>
                          <dt>{t("refreshMusicMetadata.sourceId")}</dt>
                          <dd className="break-all">{metadata.fields[field].sourceId}</dd>
                        </>
                      )}
                      <dt>{t("refreshMusicMetadata.fetched")}</dt>
                      <dd className="break-words">
                        {formatDateTime(metadata.fields[field].fetchedAt)}
                      </dd>
                      <dt>{t("refreshMusicMetadata.confidence")}</dt>
                      <dd>{Math.round(metadata.fields[field].confidence * 100)}%</dd>
                      {metadata.fields[field].stale && (
                        <>
                          <dt>{t("refreshMusicMetadata.status")}</dt>
                          <dd>{t("refreshMusicMetadata.staleEvidence")}</dd>
                        </>
                      )}
                    </dl>
                  )}
                </div>
                <div className="min-w-0 break-words">
                  {currentProposal?.proposal
                    ? (currentProposal.proposal[field] ??
                      t("refreshMusicMetadata.notSuppliedCurrentRetained", { value: field === "firstReleaseDate" ? t("residual.first_release_date_17a64d") : field }))
                    : t("refreshMusicMetadata.notFetched")}
                  {currentProposal?.proposal &&
                    currentProposal.proposal[field] !== undefined &&
                    candidates.includes(field) && (
                      <span className="mt-1 block text-xs text-ink-2">{t("refreshMusicMetadata.candidateOnlyCurrentValueRetained")}{field !== "title" && !metadata.fields[field]?.locked && (
                          <span className="block">{t("refreshMusicMetadata.dateAndYearWouldConflict")}</span>
                        )}
                      </span>
                    )}
                </div>
              </div>
            </div>
          ))}
        </section>
      )}
      {jobId && (
        <div className="mt-3 text-left text-sm text-ink-2" role="status">
          <p>{t("refreshMusicMetadata.fetchStatus", { status: currentProposal?.status ?? (proposal.isError ? t("residual.unavailable_ba691b") : t("residual.loading_b4a070")) })}
          </p>
          {currentProposal?.receivedAt && (
            <p>{t("refreshMusicMetadata.received")}
              <time dateTime={currentProposal.receivedAt}>
                {formatDateTime(currentProposal.receivedAt)}
              </time>
            </p>
          )}
          {currentProposal?.proposal &&
            currentProposal.status === "succeeded" &&
            !musicMetadataProposalCurrent(currentProposal, clock) &&
            !currentProposal.access.reason && <p>{t("refreshMusicMetadata.proposalExpiredFetchANew")}</p>}
          {pendingJob &&
            (polls.current.count >= 60 || clock - polls.current.started >= 120_000) && (
              <p>{t("refreshMusicMetadata.fetchStillPendingReloadTo")}</p>
            )}
        </div>
      )}
      {notice && (notice.error || !notice.queuedJobId || (pendingJob && !proposal.isError)) && (
        <p
          role={notice.error ? "alert" : "status"}
          className="mt-4 break-words text-left text-sm text-ink"
        >
          {notice.text}
        </p>
      )}
      {currentProposal?.status === "succeeded" && (
        <label className="mt-4 flex items-start gap-2 text-left text-sm">
          <input
            type="checkbox"
            checked={confirmed}
            disabled={!canApply || busy || reads}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          <span>{t("refreshMusicMetadata.confirmReviewedTitleYearAnd")}</span>
        </label>
      )}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-3">
        <Button
          variant="ghost"
          title={t("refreshMusicMetadata.reloadMetadataReview")}
          aria-label={t("refreshMusicMetadata.reloadMetadataReview")}
          disabled={busy || reads}
          onClick={() => void reload()}
        >
          <UiIcon name="refresh" />
        </Button>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            className="inline-flex items-center gap-2"
            disabled={!canFetch || busy || reads}
            onClick={() => {
              if (base.data) submit(base.data);
            }}
          >
            <UiIcon name="download" />
            {mutation.isPending ? t("refreshMusicMetadata.working") : t("refreshMusicMetadata.fetchMetadata")}
          </Button>
          <Button
            className="inline-flex items-center gap-2"
            disabled={!canApply || !confirmed || busy || reads}
            onClick={() => {
              if (currentProposal) submit(currentProposal);
            }}
          >
            <UiIcon name="check" />{t("refreshMusicMetadata.applyReviewedMetadata")}</Button>
        </div>
      </div>
    </WorkspaceDialog>
  );
}

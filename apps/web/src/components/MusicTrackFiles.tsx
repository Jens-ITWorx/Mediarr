import { MusicPlayCountDialog, captureMusicCountTarget, type CapturedMusicCountTarget } from "./MusicPlayCountDialog.js";
import { Link } from "@tanstack/react-router";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MusicTrackFilesSnapshot, MusicTitleCopyPreview, MusicTitleCopyRetirementPreview } from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatBytes, formatDateTime, formatNumber } from "../lib/format.js";
import {
  compareMusicTags,
  musicRecordedQualityLabel,
  musicTrackFilesPath,
  parseMusicTrackFiles,
  parseMusicTrackFileAck,
  isRecordedFlac,
  isRecordedMp3,
  parseMusicTitleCopyPreview,
  assertMusicTitleCopyUnchanged,
  parseMusicTitleCopyAck,
  parseMusicTrackFileJob,
  parseMusicTitleCopyRetirementPreview,
  assertMusicTitleCopyRetirementUnchanged,
  type MusicTrackFileTarget,
  type MusicTrackFileJobType,
} from "../lib/music-track-files.js";
import { SizeSort, useSizeSort } from "./SizeSort.js";
import { UiIcon } from "./UiIcon.js";
import { TrackFileReplace } from "./TrackFileReplace.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { MusicBrainzTagFacts } from "./MusicTagComparisons.js";
import { musicTagCopyFields } from "../lib/music-tag-copy-fields.js";
import { musicRetagFieldLabels } from "../lib/music-retag.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();

export function MusicTrackFiles({
  target,
  title,
  parentReady,
  onClose,
}: {
  target: MusicTrackFileTarget;
  title: string;
  parentReady: () => boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [musicCountTarget, setMusicCountTarget] = useState<CapturedMusicCountTarget | null>(null);
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const connectivityGeneration = useRef(0);
  const [connectionLost, setConnectionLost] = useState(!isOnline());
  const [offset, setOffset] = useState(0);
  const [request, setRequest] = useState<
    "analysis" | "preview" | "apply" | "recover" | "retire" | null
  >(null);
  const [replacing, setReplacing] = useState(false);
  const busy = request !== null || replacing;
  const [notice, setNotice] = useState<string | null>(null);
  const [trackedJob, setTrackedJob] = useState<{
    jobId: string;
    type: MusicTrackFileJobType;
    scope: string;
    actor: string;
    run: number;
    preview?: MusicTitleCopyPreview;
  } | null>(null);
  const [review, setReview] = useState<{
    preview: MusicTitleCopyPreview;
    actor: string;
    context: string;
    connectivity: number;
  } | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const [retirement, setRetirement] = useState<{
    preview: MusicTitleCopyRetirementPreview;
    actor: string;
    context: string;
    connectivity: number;
  } | null>(null);
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.music.trackFiles.sizeOrder");
  const alive = useRef(true),
    latch = useRef(false),
    parent = useRef(parentReady);
  parent.current = parentReady;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => onlineManager.subscribe((connected) => {
    if (connected) return;
    connectivityGeneration.current++;
    setReview(null);
    setRetirement(null);
    setConnectionLost(true);
  }), []);
  const session = useSession();
  const path = musicTrackFilesPath(target);
  const sort = sizeOrder === "default" ? "default" : sizeOrder === "asc" ? "size-asc" : "size-desc";
  const requestedPage = { offset, limit: 25, sort } as const;
  const contextIdentity = `${path}?sort=${sort}&offset=${offset}:${session.data?.user.id}:${session.data?.user.role}`;
  const contextVersion = useRef({ identity: contextIdentity, generation: 0 });
  if (contextVersion.current.identity !== contextIdentity)
    contextVersion.current = {
      identity: contextIdentity,
      generation: contextVersion.current.generation + 1,
    };
  const contextKey = `${contextIdentity}:${contextVersion.current.generation}`;
  const liveContext = useRef({
    key: contextKey,
    scope: path,
    actor: session.data?.user.id,
    role: session.data?.user.role,
  });
  liveContext.current = {
    key: contextKey,
    scope: path,
    actor: session.data?.user.id,
    role: session.data?.user.role,
  };
  const jobId = trackedJob?.scope === path ? trackedJob.jobId : null;
  const visibleReview = online && review?.context === contextKey &&
    review.connectivity === connectivityGeneration.current ? review : null;
  const visibleRetirement = online && retirement?.context === contextKey &&
    retirement.connectivity === connectivityGeneration.current ? retirement : null;
  const reviewing = !!visibleReview || !!visibleRetirement;
  function resultCurrent(context: string, actor: string) {
    return (
      alive.current &&
      liveContext.current.key === context &&
      liveContext.current.actor === actor &&
      liveContext.current.role === "admin"
    );
  }
  function stillCurrent(context: string, actor: string, connectivity: number) {
    return isOnline() && connectivityGeneration.current === connectivity &&
      parent.current() && resultCurrent(context, actor);
  }
  const files = useQuery({
    queryKey: ["music-track-files", target.albumId, target.editionId, target.trackId, offset, sort],
    queryFn: async ({ signal }) =>
      parseMusicTrackFiles(
        await api<unknown>(`${path}?sort=${sort}&offset=${offset}&limit=25`, { signal }),
        target,
        requestedPage
      ),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const pollStart = useRef(0),
    polls = useRef(0),
    jobRun = useRef(0);
  const job = useQuery({
    queryKey: ["music-track-file-job", path, trackedJob?.type, jobId, trackedJob?.run],
    enabled: online && !!jobId,
    queryFn: async ({ signal }) => {
      polls.current++;
      return parseMusicTrackFileJob(await api<unknown>(`/jobs/${jobId}`, { signal }), {
        ...target,
        jobId: jobId!,
        type: trackedJob!.type,
      });
    },
    retry: false,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      isOnline() && !query.state.error &&
      !timedOut &&
      polls.current < 60 &&
      Date.now() - pollStart.current < 120_000 &&
      ["queued", "running", "retry_wait"].includes(query.state.data?.status ?? "")
        ? 2000
        : false,
  });
  useEffect(() => {
    if (!jobId) return;
    const timer = setTimeout(
      () => setTimedOut(true),
      Math.max(0, 120_000 - (Date.now() - pollStart.current))
    );
    return () => clearTimeout(timer);
  }, [jobId]);
  const refetch = files.refetch;
  useEffect(() => {
    if (!jobId || trackedJob?.scope !== path) return;
    const label =
      trackedJob.type === "music.audio-analyze"
        ? t("musicTrackFiles.audioAnalysis")
        : trackedJob.type === "music.title-copy-retire"
          ? t("musicTrackFiles.copyRetirement")
          : trackedJob.preview?.mode
            ? t("musicTrackFiles.tagCopy")
            : t("musicTrackFiles.titleCopy");
    if (job.data?.status === "succeeded") {
      void refetch();
      setNotice(t("residual.value0_completed_3175a0", { value0: label }));
    }
    if (job.data?.status === "failed" || job.data?.status === "cancelled")
      setNotice(t("residual.value0_did_not_complete_review_the_job_in_activity_85fe69", { value0: label }));
  }, [job.data?.status, jobId, trackedJob, path, refetch]);
  const activeJob =
    !!jobId && (!job.data || ["queued", "running", "retry_wait"].includes(job.data.status));
  const current =
    online &&
    files.fetchStatus === "idle" &&
    files.isSuccess &&
    !files.isFetching &&
    !files.error &&
    parentReady();
  async function analyze(fileId: string, revision: string | null) {
    if (latch.current || !isOnline() || !current || activeJob || !revision || session.data?.user.role !== "admin")
      return;
    const actor = session.data.user.id;
    const context = contextKey;
    const connectivity = connectivityGeneration.current;
    latch.current = true;
    setRequest("analysis");
    setNotice(null);
    setConnectionLost(false);
    try {
      const actorRead = await session.refetch();
      if (!stillCurrent(context, actor, connectivity))
        throw new Error(t("musicTrackFiles.trackOrAccessChangedReload"));
      const fresh = await files.refetch();
      const file = fresh.data?.files.find((candidate) => candidate.id === fileId);
      if (
        !stillCurrent(context, actor, connectivity) ||
        actorRead.isError ||
        actorRead.data?.user.id !== actor ||
        actorRead.data.user.role !== "admin" ||
        fresh.isError ||
        !file?.access.canAnalyze ||
        file.revision !== revision
      )
        throw new Error(
          file?.access.reason ?? t("musicTrackFiles.trackOrAccessChangedReload")
        );
      const ack = parseMusicTrackFileAck(
        await api<unknown>(`${path}/${fileId}/analyze`, {
          method: "POST",
          body: JSON.stringify({ expectedRevision: revision }),
        }),
        { ...target, fileId }
      );
      if (!resultCurrent(context, actor)) return;
      pollStart.current = Date.now();
      polls.current = 0;
      setTimedOut(false);
      setTrackedJob({
        jobId: ack.jobId,
        type: "music.audio-analyze",
        scope: path,
        actor,
        run: ++jobRun.current,
      });
      setNotice(t("residual.audio_analysis_queued_61c392"));
    } catch (error) {
      if (alive.current)
        setNotice(error instanceof Error ? error.message : t("residual.could_not_request_audio_analysis_d3440d"));
    } finally {
      latch.current = false;
      if (alive.current) setRequest(null);
    }
  }
  async function titleCopy(
    fileId: string,
    revision: string,
    apply = false,
    recover = false,
    knownDerivationId?: string,
    requestedMode?: "tags" | "mp3-tags"
  ) {
    if (latch.current || !isOnline() || !current || activeJob || session.data?.user.role !== "admin") return;
    const actor = session.data.user.id,
      context = contextKey;
    const connectivity = connectivityGeneration.current;
    const reviewed = recover ? trackedJob?.preview : visibleReview?.preview;
    if (
      (apply || (recover && !knownDerivationId)) &&
      (!reviewed || (recover ? trackedJob?.actor : visibleReview?.actor) !== actor)
    )
      return;
    latch.current = true;
    setRequest(recover ? "recover" : apply ? "apply" : "preview");
    setNotice(null);
    setConnectionLost(false);
    if (!apply && !recover) setReview(null);
    let submitted = false;
    try {
      const actorRead = await session.refetch();
      if (
        !stillCurrent(context, actor, connectivity) ||
        actorRead.isError ||
        actorRead.data?.user.id !== actor ||
        actorRead.data.user.role !== "admin"
      )
        throw new Error(t("musicTrackFiles.trackOrAccessChangedReload"));
      const fresh = await files.refetch();
      const file = fresh.data?.files.find((row) => row.id === fileId);
      if (
        !stillCurrent(context, actor, connectivity) ||
        fresh.isError ||
        !fresh.data ||
        !file ||
        file.revision !== revision ||
        file.missing ||
        !(isRecordedFlac(file) || isRecordedMp3(file))
      )
        throw new Error(t("musicTrackFiles.trackOrAccessChangedReload"));
      const mode = apply
        ? reviewed?.mode
        : recover
          ? (file.titleCopy?.mode ?? reviewed?.mode)
          : requestedMode;
      const scope = { ...target, fileId, expectedRevision: revision, ...(mode ? { mode } : {}) };
      const endpoint = `${path}/${encodeURIComponent(fileId)}/title-copy`;
      if (recover) {
        if (
          knownDerivationId &&
          (!file.titleCopy?.canRecover ||
            file.titleCopy.derivationId !== knownDerivationId ||
            file.titleCopy.role !== "original")
        )
          throw new Error(t("musicTrackFiles.titleCopyRecoveryEvidenceChanged"));
        if (!knownDerivationId && !reviewed?.derivationId)
          throw new Error(t("musicTrackFiles.noVerifiedTitleCopyRecovery"));
      } else {
        const preview = parseMusicTitleCopyPreview(
          await api<unknown>(
            `${endpoint}?expectedRevision=${revision}${mode ? `&mode=${mode}` : ""}`
          ),
          scope,
          fresh.data
        );
        if (!stillCurrent(context, actor, connectivity))
          throw new Error(t("musicTrackFiles.trackOrAccessChangedReload"));
        if (!apply) {
          setReview({ preview, actor, context, connectivity });
          return;
        }
        assertMusicTitleCopyUnchanged(reviewed!, preview);
      }
      if (!stillCurrent(context, actor, connectivity))
        throw new Error(t("musicTrackFiles.trackOrAccessChangedReload"));
      submitted = true;
      const derivationId = knownDerivationId ?? reviewed!.derivationId!;
      const ack = parseMusicTitleCopyAck(
        await api<unknown>(`${endpoint}${recover ? "/recover" : ""}`, {
          method: "POST",
          body: JSON.stringify(
            recover
              ? { derivationId }
              : { expectedRevision: revision, token: reviewed!.token, ...(mode ? { mode } : {}) }
          ),
        }),
        { ...target, fileId, derivationId, ...(mode ? { mode } : {}) }
      );
      if (!resultCurrent(context, actor)) return;
      setReview(null);
      pollStart.current = Date.now();
      polls.current = 0;
      setTimedOut(false);
      setTrackedJob({
        jobId: ack.jobId,
        type: recover ? "music.title-copy-recover" : "music.title-copy",
        scope: path,
        actor,
        run: ++jobRun.current,
        ...(reviewed ? { preview: reviewed } : {}),
      });
      setNotice(
        recover
          ? t("residual.corrected_copy_recovery_queued_ebd977")
          : mode
            ? t("residual.tag_copy_queued_original_retained_a26120")
            : t("residual.title_copy_queued_original_retained_c6bc72")
      );
    } catch (error) {
      if (alive.current && liveContext.current.scope === path) {
        setReview(null);
        setNotice(
          `${error instanceof Error ? error.message : t("residual.could_not_review_title_copy_60496a")}${submitted ? t("residual.the_request_may_have_been_accepted_review_activity_b_dacd39") : ""}`
        );
      }
    } finally {
      latch.current = false;
      if (alive.current) setRequest(null);
    }
  }
  async function retire(fileId: string, revision: string, derivationId: string, apply = false) {
    if (latch.current || !isOnline() || !current || activeJob || session.data?.user.role !== "admin") return;
    const actor = session.data.user.id,
      context = contextKey;
    const connectivity = connectivityGeneration.current;
    const reviewed = visibleRetirement;
    if (apply && (!reviewed || reviewed.actor !== actor)) return;
    latch.current = true;
    setRequest("retire");
    setNotice(null);
    setConnectionLost(false);
    if (!apply) {
      setRetirement(null);
      setReview(null);
    }
    let submitted = false;
    try {
      const actorRead = await session.refetch();
      if (
        !stillCurrent(context, actor, connectivity) ||
        actorRead.isError ||
        actorRead.data?.user.id !== actor ||
        actorRead.data.user.role !== "admin"
      )
        throw new Error(t("musicTrackFiles.trackOrAccessChangedReload"));
      const fresh = await files.refetch();
      if (!stillCurrent(context, actor, connectivity) || fresh.isError || !fresh.data)
        throw new Error(t("musicTrackFiles.trackOrAccessChangedReload"));
      const scope = { ...target, fileId, expectedRevision: revision, derivationId };
      const endpoint = `${path}/${encodeURIComponent(fileId)}/title-copy/retire`;
      const preview = parseMusicTitleCopyRetirementPreview(
        await api<unknown>(
          `${endpoint}?derivationId=${encodeURIComponent(derivationId)}&expectedRevision=${revision}`
        ),
        scope,
        fresh.data
      );
      if (!stillCurrent(context, actor, connectivity))
        throw new Error(t("musicTrackFiles.trackOrAccessChangedReload"));
      if (!apply) {
        setRetirement({ preview, actor, context, connectivity });
        return;
      }
      assertMusicTitleCopyRetirementUnchanged(reviewed!.preview, preview);
      submitted = true;
      const ack = parseMusicTitleCopyAck(
        await api<unknown>(endpoint, {
          method: "POST",
          body: JSON.stringify({
            derivationId,
            expectedRevision: revision,
            revision: preview.revision,
            token: preview.token,
          }),
        }),
        { ...target, fileId, derivationId }
      );
      if (!resultCurrent(context, actor)) return;
      setRetirement(null);
      pollStart.current = Date.now();
      polls.current = 0;
      setTimedOut(false);
      setTrackedJob({
        jobId: ack.jobId,
        type: "music.title-copy-retire",
        scope: path,
        actor,
        run: ++jobRun.current,
      });
      setNotice(t("residual.copy_retirement_queued_original_and_working_copy_ret_b56a5a"));
    } catch (error) {
      if (alive.current && liveContext.current.scope === path) {
        setRetirement(null);
        setNotice(
          `${error instanceof Error ? error.message : t("residual.could_not_retire_interrupted_copy_937328")}${submitted ? t("residual.the_request_may_have_been_accepted_review_activity_b_dacd39") : ""}`
        );
      }
    } finally {
      latch.current = false;
      if (alive.current) setRequest(null);
    }
  }
  const musicCountSourceCurrent = () => { const state = qc.getQueryState<MusicTrackFilesSnapshot>(["music-track-files", target.albumId, target.editionId, target.trackId, offset, sort]); return !!musicCountTarget && current && !busy && !activeJob && !reviewing && state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && state.data?.albumId === musicCountTarget.albumId && state.data.editionId === musicCountTarget.editionId && state.data.trackId === musicCountTarget.trackId && state.data.files.some(file => file.id === musicCountTarget.fileAssetId && !file.missing); };
  const data = files.data;
  return (
    <WorkspaceDialog
      open
      onClose={() => {
        if (!latch.current) onClose();
      }}
      title={t("musicTrackFiles.trackFiles", { title })}
      width="4xl"
    >
      <div className="min-w-0 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button
            variant="secondary"
            disabled={busy || files.isFetching || reviewing}
            onClick={() => {
              void files.refetch();
              if (jobId) void job.refetch();
            }}
            title={t("musicTrackFiles.reloadTrackFiles")}
          >
            <UiIcon name="refresh" />{t("musicTrackFiles.reload")}</Button>
          {data && data.page.total > 1 && (
            <fieldset
              className="min-w-0"
              disabled={busy || files.isFetching || activeJob || reviewing}
            >
              <SizeSort
                label={t("musicTrackFiles.sortFiles")}
                value={sizeOrder}
                onChange={(order) => {
                  if (latch.current || files.isFetching || activeJob || reviewing) return;
                  setOffset(0);
                  setSizeOrder(order);
                }}
              />
            </fieldset>
          )}
        </div>
        {files.isPending && (
          <p role="status" className="text-sm text-ink-3">{t("musicTrackFiles.loadingTrackFiles")}</p>
        )}
        {files.error && (
          <p role="alert" className="break-words text-sm text-danger">{t("musicTrackFiles.couldNotLoadCurrentTrack")}</p>
        )}
        {request === "preview" && (
          <p role="status" className="text-sm text-ink-3">{t("musicTrackFiles.loadingTitleCopyPreview")}</p>
        )}
        {notice && (
          <p role="status" className="break-words border-l-2 border-info pl-3 text-sm text-ink">
            {notice}
          </p>
        )}
        {connectionLost && (
          <p role="status" className="break-words border-l-2 border-warning pl-3 text-sm text-ink">{t("musicTrackFiles.connectionLostReviewTheCurrent")}</p>
        )}
        {jobId && (
          <p className="flex flex-wrap gap-2 text-xs text-ink-2">
            <span>
              {job.error ? t("musicTrackFiles.jobStatusUnavailable") : (job.data?.status ?? t("musicTrackFiles.checkingJobStatus"))}
              {activeJob &&
                (timedOut || polls.current >= 60) &&
                t("musicTrackFiles.automaticChecksPausedReloadOr")}
            </span>
            <Link className="text-accent underline" to="/activity">{t("musicTrackFiles.activity")}</Link>
          </p>
        )}
        {jobId &&
          trackedJob?.type !== "music.audio-analyze" &&
          trackedJob &&
          trackedJob.preview &&
          ["failed", "cancelled"].includes(job.data?.status ?? "") && (
            <Button
              variant="secondary"
              disabled={
                busy ||
                !current ||
                session.data?.user.role !== "admin" ||
                session.data.user.id !== trackedJob.actor
              }
              onClick={() =>
                void titleCopy(
                  trackedJob.preview!.fileId,
                  trackedJob.preview!.expectedRevision,
                  false,
                  true
                )
              }
            >
              <UiIcon name="restart_alt" />{t("musicTrackFiles.recoverTitleCopy")}</Button>
          )}
        {visibleReview && (
          <section
            aria-label={visibleReview.preview.mode ? t("musicTrackFiles.tagCopyReview") : t("musicTrackFiles.titleCopyReview")}
            className="min-w-0 space-y-4 border-t border-rule pt-4"
          >
            <h3 className="text-sm font-semibold">
              {visibleReview.preview.mode ? t("musicTrackFiles.reviewTagCopy") : t("musicTrackFiles.reviewTitleCopy")}
            </h3>
            {visibleReview.preview.status === "held" ? (
              <p role="status" className="break-words border-l-2 border-warning pl-3 text-sm">
                {visibleReview.preview.reason}
              </p>
            ) : (
              <>
                <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
                  {[
                    [t("residual.original_title_4c198f"), visibleReview.preview.currentTitle ?? "Not recorded"],
                    [t("candidateRow.copyTitle"), visibleReview.preview.proposedTitle],
                    ...(visibleReview.preview.tags
                      ? musicTagCopyFields(visibleReview.preview.tags).filter(key => key !== "title").flatMap((key) => {
                          const label = musicRetagFieldLabels[key];
                          return [
                            [
                              t("residual.original_value0_efbf0c", { value0: label }),
                              String(visibleReview.preview.tags!.current[key] ?? t("musicTrackFiles.notRecorded")),
                            ],
                            [t("residual.copy_value0_8d6cc3", { value0: label }), String(visibleReview.preview.tags!.proposed[key] ?? t("musicTagComparison.clearValue"))],
                          ];
                        })
                      : []),
                    [t("residual.original_filename_3f57bc"), visibleReview.preview.originalFileName],
                    [t("residual.copy_filename_5cdf7f"), visibleReview.preview.proposedFileName],
                    [t("ux.label.original"), t("residual.retained_unchanged_7e989b")],
                    [
                      t("residual.additional_storage_d7a2f9"),
                      t("residual.value0_value1_bytes_full_file_copy_add199", { value0: formatBytes(visibleReview.preview.additionalBytes!), value1: formatNumber(visibleReview.preview.additionalBytes!) }),
                    ],
                    [
                      t("residual.preserved_audio_ee14d3"),
                      [
                        `${formatNumber(visibleReview.preview.audio!.sampleRate)} Hz`,
                        visibleReview.preview.audio!.bitsPerSample
                          ? t("residual.value0_bit_80f010", { value0: visibleReview.preview.audio!.bitsPerSample })
                          : null,
                        t("residual.value0_channels_491394", { value0: visibleReview.preview.audio!.channels }),
                      ]
                        .filter(Boolean)
                        .join(" / "),
                    ],
                  ].map(([label, value]) => (
                    <div key={label}>
                      <dt className="text-xs text-ink-3">{label}</dt>
                      <dd
                        className="break-words text-sm"
                      >
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
              </>
            )}
            <div className="flex min-w-0 flex-wrap gap-3">
              {visibleReview.preview.status === "ready" && (
                <Button
                  disabled={
                    busy ||
                    !current ||
                    activeJob ||
                    session.data?.user.role !== "admin" ||
                    session.data.user.id !== visibleReview.actor
                  }
                  onClick={() =>
                    void titleCopy(
                      visibleReview.preview.fileId,
                      visibleReview.preview.expectedRevision,
                      true
                    )
                  }
                >
                  <UiIcon name="file_copy" />{" "}
                  {busy
                    ? t("musicTrackFiles.recheckingReview")
                    : visibleReview.preview.mode
                      ? t("musicTrackFiles.applyTagCopy")
                      : t("musicTrackFiles.applyTitleCopy")}
                </Button>
              )}
              <Button variant="secondary" disabled={busy} onClick={() => setReview(null)}>
                <UiIcon name="arrow_back" />{t("musicTrackFiles.backToFiles")}</Button>
            </div>
          </section>
        )}
        {visibleRetirement && (
          <section
            aria-label={t("musicTrackFiles.interruptedCopyRetirement")}
            className="min-w-0 space-y-3 border-y border-rule py-4"
          >
            <h3 className="text-sm font-semibold">{t("musicTrackFiles.interruptedCopyRetirement")}</h3>
            <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <dt className="text-xs text-ink-3">{t("musicTrackFiles.originalRetained")}</dt>
                <dd className="break-all text-sm">{visibleRetirement.preview.originalFileName}</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-3">{t("musicTrackFiles.workingCopyRetained")}</dt>
                <dd className="break-all text-sm">
                  {visibleRetirement.preview.workingCopyFileName ?? t("musicTrackFiles.noRecordedWorkingCopy")}
                </dd>
              </div>
            </dl>
            {visibleRetirement.preview.reason && (
              <p role="status" className="break-words text-sm text-ink-3">
                {visibleRetirement.preview.reason}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={
                  busy ||
                  activeJob ||
                  !current ||
                  visibleRetirement.preview.status !== "ready" ||
                  session.data?.user.role !== "admin" ||
                  session.data.user.id !== visibleRetirement.actor
                }
                onClick={() =>
                  void retire(
                    visibleRetirement.preview.fileId,
                    visibleRetirement.preview.expectedRevision,
                    visibleRetirement.preview.derivationId,
                    true
                  )
                }
              >
                <UiIcon name="check" />{t("musicTrackFiles.retireInterruptedCopy")}</Button>
              <Button variant="secondary" disabled={busy} onClick={() => setRetirement(null)}>
                <UiIcon name="arrow_back" />{t("musicTrackFiles.backToFiles")}</Button>
            </div>
          </section>
        )}
        {!reviewing && (
          <>
            {data && data.files.length === 0 && (
              <p className="text-sm text-ink-3">{t("musicTrackFiles.noLibraryFileIsLinked")}</p>
            )}
            {data &&
              data.files.map((file, index) => {
                const inspection = file.inspection;
                const facts = inspection?.technical;
                const recorded = file.evidenceStatus === "recorded";
                const quality = musicRecordedQualityLabel(file, current);
                return (
                  <section
                    key={file.id}
                    aria-label={file.fileName}
                    tabIndex={index === 0 ? 0 : undefined}
                    className="min-w-0 space-y-3 border-t border-rule pt-4"
                  >
                    <header className="flex min-w-0 flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <h3 className="break-all text-sm font-semibold">{file.fileName}</h3>
                        <p className="mt-1 text-xs text-ink-3">
                          {file.sizeBytes === null ? t("musicTrackFiles.sizeUnknown") : formatBytes(file.sizeBytes)}
                        </p>
                        <p className="mt-1 text-meta text-ink-3">{t("musicTrackFiles.recordedQuality", { value: { lossless: t("musicRepresentationReadiness.lossless"), lossy: t("musicRepresentationReadiness.lossy"), unknown: t("seriesPage.unknown") }[quality] })}
                        </p>
                        {file.titleCopy && (
                          <p className="mt-1 break-words text-xs text-ink-3">
                            {file.titleCopy.role === "copy"
                              ? file.titleCopy.mode
                                ? t("musicTrackFiles.tagCorrectedCopy")
                                : t("musicTrackFiles.titleCorrectedCopy")
                              : t("musicTrackFiles.originalFile")}
                            {file.titleCopy.status !== "completed" &&
                              ` - ${file.titleCopy.retired ? "Retired" : file.titleCopy.status.replaceAll("_", " ")}`}
                            {file.titleCopy.retired &&
                              file.titleCopy.retainedBytes !== null &&
                              file.titleCopy.retainedBytes !== undefined &&
                              t("residual.retained_private_bytes_value0_c96b7c", { value0: formatBytes(file.titleCopy.retainedBytes) })}
                          </p>
                        )}
                      </div>
                      <StateChip tone={file.missing || !recorded ? "warning" : "neutral"}>
                        {file.missing
                          ? t("musicTrackFiles.missing")
                          : {
                              recorded: "Recorded",
                              stale: t("studioPage.staleEvidence"),
                              invalid: t("residual.invalid_evidence_5a954a"),
                              unavailable: t("residual.not_analyzed_42ab8d"),
                            }[file.evidenceStatus]}
                      </StateChip>
                    </header>
                    {current && <MusicBrainzTagFacts value={file.musicBrainzTags} />}
                    {inspection && (
                      <>
                        <p className="text-xs text-ink-3">{t("musicTrackFiles.recorded", { formatDateTime: formatDateTime(inspection.observedAt) })}
                        </p>
                        <dl className="grid min-w-0 grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4">
                          {[
                            [t("ux.label.container"), facts?.container],
                            [t("ux.label.codec"), facts?.codec],
                            [
                              t("residual.sample_rate_218e0d"),
                              facts?.sampleRate ? `${formatNumber(facts.sampleRate)} Hz` : null,
                            ],
                            [
                              t("residual.bit_depth_cc62f2"),
                              facts?.bitsPerSample ? t("residual.value0_bit_80f010", { value0: facts.bitsPerSample }) : null,
                            ],
                            [t("ux.label.channels"), facts?.channels],
                            [
                              t("ux.label.bitrate"),
                              facts?.bitrate ? `${Math.round(facts.bitrate / 1000)} kb/s` : null,
                            ],
                            [
                              t("ux.label.duration"),
                              facts?.durationSeconds == null
                                ? null
                                : `${facts.durationSeconds.toFixed(1)} s`,
                            ],
                            [t("residual.track_total_28a7a3"), inspection.tags.trackTotal],
                          ].map(([label, value]) => (
                            <div key={label}>
                              <dt className="text-xs text-ink-3">{label}</dt>
                              <dd className="break-words text-sm">{value ?? t("musicTrackFiles.unknown")}</dd>
                            </div>
                          ))}
                        </dl>
                        <p className="mb-2 break-words text-xs text-ink-2">{t("musicTrackFiles.libraryArtist", { artist: data.catalog.artist ?? t("seriesPage.unknown") })}
                          {current && data.artistCredits?.status === "invalid" && (
                            <span className="ml-2 font-medium">{t("musicTrackFiles.unverifiedEditionArtistCredits")}</span>
                          )}
                        </p>
                        <div
                          role="table"
                          aria-label={t("musicTrackFiles.catalogAndEmbeddedTags")}
                          className="min-w-0 border-y border-rule"
                        >
                          <div
                            role="row"
                            className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-3 bg-shell px-2 py-2 text-xs font-semibold sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)]"
                          >
                            <span role="columnheader" className="hidden sm:block">{t("musicTrackFiles.field")}</span>
                            <span role="columnheader">{t("musicTrackFiles.expectedMetadata")}</span>
                            <span role="columnheader">{t("musicTrackFiles.embeddedTag")}</span>
                          </div>
                          {compareMusicTags(
                            data.catalog,
                            inspection.tags,
                            current ? data.albumFirstReleaseDate : undefined,
                            current ? data.artistCredits : undefined
                          ).map((row) => (
                            <div
                              key={row.label}
                              role="row"
                              className="grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 border-t border-rule px-2 py-2 text-xs sm:grid-cols-[7rem_minmax(0,1fr)_minmax(0,1fr)]"
                            >
                              <span
                                role="rowheader"
                                className="col-span-2 font-medium sm:col-span-1"
                              >
                                {row.label === "Date" ? t("musicTrackFiles.catalogYear") : row.label}
                              </span>
                              <span role="cell" className="min-w-0 break-words">
                                {row.expected ?? t("musicTrackFiles.unknown")}
                              </span>
                              <span
                                role="cell"
                                className={`min-w-0 break-words ${row.status === "different" || row.status === "invalid" ? "border-l-2 border-warning pl-2 font-medium text-ink" : "text-ink-2"}`}
                              >
                                {row.actual ?? t("musicTrackFiles.notRecorded")}
                                {row.status === "different" && (
                                  <span className="ml-2 font-medium">{t("musicTrackFiles.different")}</span>
                                )}
                                {row.status === "limited_precision" && (
                                  <span className="ml-2 font-medium">{t("musicTrackFiles.limitedPrecision")}</span>
                                )}
                                {row.status === "invalid" && (
                                  <span className="ml-2 font-medium">{t("musicTrackFiles.unverifiedDate")}</span>
                                )}
                              </span>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                    <div className="flex min-w-0 flex-wrap items-center gap-3">
                      <Button variant="ghost" disabled={busy || !current || activeJob || reviewing || file.missing || !session.isSuccess || session.isFetching} onClick={() => setMusicCountTarget(captureMusicCountTarget({ fileAssetId: file.id, trackId: target.trackId, albumId: target.albumId, editionId: target.editionId, title: file.fileName }, session.data))}>{t("musicCountFile.open")}</Button>

                      <Button
                        variant="secondary"
                        disabled={
                          busy ||
                          !!visibleReview ||
                          activeJob ||
                          !current ||
                          !file.access.canAnalyze ||
                          session.data?.user.role !== "admin" ||
                          !file.revision
                        }
                        onClick={() => void analyze(file.id, file.revision)}
                        title={file.access.reason ?? t("musicTrackFiles.analyzeAudioAndEmbeddedTags")}
                      >
                        <UiIcon name="analytics" />{" "}
                        {request === "analysis" ? t("musicTrackFiles.requestingAnalysis") : t("musicTrackFiles.analyzeAudio")}
                      </Button>
                      {session.data?.user.role === "admin" && isRecordedFlac(file) && (
                        <Button
                          variant="secondary"
                          disabled={busy || activeJob || !current || file.missing || !file.revision}
                          onClick={() => void titleCopy(file.id, file.revision!)}
                          title={t("musicTrackFiles.reviewATitleCorrectedFlac")}
                        >
                          <UiIcon name="file_copy" />{" "}
                          {request === "preview" ? t("musicTrackFiles.reviewingTitleCopy") : t("musicTrackFiles.reviewTitleCopy")}
                        </Button>
                      )}
                      {session.data?.user.role === "admin" &&
                        (isRecordedFlac(file) || isRecordedMp3(file)) && (
                          <Button
                            variant="secondary"
                            disabled={
                              busy || activeJob || !current || file.missing || !file.revision
                            }
                            onClick={() =>
                              void titleCopy(
                                file.id,
                                file.revision!,
                                false,
                                false,
                                undefined,
                                isRecordedMp3(file) ? "mp3-tags" : "tags"
                              )
                            }
                            title={t("musicTrackFiles.reviewATagCorrectedCopy")}
                          >
                            <UiIcon name="edit_note" />{t("musicTrackFiles.reviewTagCopy2")}</Button>
                        )}
                      {session.data?.user.role === "admin" && file.revision && !file.missing && (
                        <TrackFileReplace
                          endpoint={`${path}/${encodeURIComponent(file.id)}/replace`}
                          revision={file.revision}
                          fileName={file.fileName}
                          disabled={busy || replacing || activeJob || !current || !!file.access.reason}
                          onBusy={setReplacing}
                          onDone={setNotice}
                        />
                      )}
                      {file.access.reason && (
                        <p className="min-w-0 break-words text-xs text-ink-3">
                          {file.access.reason}
                        </p>
                      )}
                      {file.titleCopy?.canRecover &&
                        file.titleCopy.role === "original" &&
                        trackedJob?.preview?.derivationId !== file.titleCopy.derivationId && (
                          <Button
                            variant="secondary"
                            disabled={
                              busy ||
                              activeJob ||
                              !current ||
                              file.missing ||
                              !file.revision ||
                              session.data?.user.role !== "admin"
                            }
                            onClick={() =>
                              void titleCopy(
                                file.id,
                                file.revision!,
                                false,
                                true,
                                file.titleCopy!.derivationId
                              )
                            }
                          >
                            <UiIcon name="restart_alt" />{t("musicTrackFiles.recoverTitleCopy")}</Button>
                        )}
                      {file.titleCopy?.canRetire &&
                        file.titleCopy.role === "original" &&
                        session.data?.user.role === "admin" && (
                          <Button
                            variant="secondary"
                            disabled={
                              busy || activeJob || !current || file.missing || !file.revision
                            }
                            onClick={() =>
                              void retire(file.id, file.revision!, file.titleCopy!.derivationId)
                            }
                          >
                            <UiIcon name="restart_alt" />{t("musicTrackFiles.reviewInterruptedCopy")}</Button>
                        )}
                    </div>
                  </section>
                );
              })}
            {data && data.page.total > data.page.limit && (
              <nav
                aria-label={t("musicTrackFiles.trackFilePages")}
                className="flex flex-wrap items-center justify-between gap-2 border-t border-rule pt-3"
              >
                <Button
                  variant="secondary"
                  aria-label={t("musicTrackFiles.previousFiles")}
                  title={t("musicTrackFiles.previousFiles")}
                  disabled={busy || files.isFetching || activeJob || offset === 0}
                  onClick={() => setOffset(Math.max(0, offset - data.page.limit))}
                >
                  <UiIcon name="chevron_left" />
                </Button>
                <span className="text-xs text-ink-2">
                  {t("musicTrackFiles.of", { offset: offset + 1, min: Math.min(offset + data.files.length, data.page.total), total: data.page.total })}
                </span>
                <Button
                  variant="secondary"
                  aria-label={t("musicTrackFiles.nextFiles")}
                  title={t("musicTrackFiles.nextFiles")}
                  disabled={busy || files.isFetching || activeJob || !data.page.hasMore}
                  onClick={() => setOffset(offset + data.page.limit)}
                >
                  <UiIcon name="chevron_right" />
                </Button>
              </nav>
            )}
          </>
        )}
      </div>
      <MusicPlayCountDialog target={musicCountTarget} readReady={musicCountSourceCurrent()} isSourceCurrent={musicCountSourceCurrent} onClose={() => setMusicCountTarget(null)} />
    </WorkspaceDialog>
  );
}

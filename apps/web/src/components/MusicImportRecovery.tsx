import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { formatDateTime, formatNumber, formatBytes } from "../lib/format.js";
import {
  musicContinuationEffect, musicContinuationFailure, musicContinuationPath, musicContinuationPayload,
  parseMusicContinuationAcknowledgement, parseMusicContinuationReview,
  type MusicContinuationAcknowledgement, type MusicContinuationReview,
} from "../lib/music-import-continuation.js";
import {
  MUSIC_RECOVERY_PAGE_SIZE, currentMusicRecoveryReview, musicRecoveryFailure,
  musicRecoveryPath, musicRecoveryPayload, musicRecoveryReview, parseMusicRecoveryAcknowledgement,
  parseMusicRecoveryPage, type MusicRecoveryAcknowledgement, type MusicRecoveryReview,
} from "../lib/music-import-recovery.js";
import { UiIcon } from "./UiIcon.js";
import { Button, StateChip } from "./ui/index.js";
import { t } from "../i18n/messages.js";

const subscribeOnline = (listener: () => void) => onlineManager.subscribe(listener);
const isOnline = () => onlineManager.isOnline();

export function MusicImportRecovery({ transferId }: { transferId: string }) {
  const queryClient = useQueryClient();
  const session = useSession();
  const online = useSyncExternalStore(subscribeOnline, isOnline, isOnline);
  const connectivityGeneration = useRef(0);
  const [offset, setOffset] = useState(0);
  const [review, setReview] = useState<MusicRecoveryReview | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);
  const [refreshBlocked, setRefreshBlocked] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [continuation, setContinuation] = useState<MusicContinuationReview | null>(null);
  const [continuationConfirmed, setContinuationConfirmed] = useState(false);
  const [reviewingContinuation, setReviewingContinuation] = useState(false);
  const evidenceGeneration = useRef(0);
  const alive = useRef(false);
  const submitLocked = useRef(false);
  const generation = useRef(0);
  const pendingRequests = useIsMutating({ mutationKey: ["music-import-recover", transferId] });
  const list = useQuery({
    queryKey: ["music-import-recovery", transferId, offset],
    queryFn: async ({ signal }) => parseMusicRecoveryPage(
      await api<unknown>(musicRecoveryPath(transferId, offset), { signal }), transferId, offset,
    ),
    retry: false,
  });
  const isAdmin = session.isSuccess && session.data?.user.role === "admin";
  const allowed = online && !refreshBlocked && isAdmin && list.isSuccess && list.data.access.allowed;
  const latestAllowed = useRef(allowed);
  latestAllowed.current = allowed;
  const latestList = useRef(list.data);
  latestList.current = list.data;
  const busy = pendingRequests > 0 || reloading || reviewingContinuation;
  const currentConnection = (epoch: number) =>
    onlineManager.isOnline() && connectivityGeneration.current === epoch;

  useEffect(() => onlineManager.subscribe((connected) => {
    if (connected) return;
    // Revoke even a brief disconnect/reconnect before React renders or an awaited preflight resumes.
    connectivityGeneration.current++;
    latestAllowed.current = false;
    setRefreshBlocked(true);
    setReview(null);
    setConfirmed(false);
    setContinuation(null);
    setContinuationConfirmed(false);
  }), []);

  useEffect(() => {
    evidenceGeneration.current++;
    setContinuation(null);
    setContinuationConfirmed(false);
  }, [allowed, list.dataUpdatedAt, session.data?.user.id, session.data?.user.role, review]);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; generation.current++; };
  }, [transferId]);

  useEffect(() => {
    if (!review) return;
    if (!allowed) setConfirmed(false);
    if (list.isError || !list.data || !currentMusicRecoveryReview(review, list.data)) {
      setConfirmed(false);
      setReview(null);
    }
  }, [allowed, list.data, list.isError, review]);

  async function refreshRelated() {
    if (!onlineManager.isOnline()) {
      await Promise.allSettled([
        ...["activity", "activity-detail", "music", "artist", "album", "music-track-mappings", "wanted", "media-history"]
          .map((key) => queryClient.invalidateQueries({ queryKey: [key], refetchType: "none" })),
        queryClient.invalidateQueries({ queryKey: ["music-import-recovery", transferId], refetchType: "none" }),
      ]);
      return false;
    }
    const results = await Promise.allSettled([
      ...["activity", "activity-detail", "music", "artist", "album", "music-track-mappings", "wanted", "media-history"]
        .map((key) => queryClient.invalidateQueries({ queryKey: [key] }, { throwOnError: true })),
      queryClient.invalidateQueries({ queryKey: ["music-import-recovery", transferId] }, { throwOnError: true }),
    ]);
    if (!onlineManager.isOnline()) return false;
    const refreshed = await list.refetch();
    return results.every((result) => result.status === "fulfilled") && refreshed.isSuccess && !refreshed.isError;
  }

  const recover = useMutation({
    mutationKey: ["music-import-recover", transferId],
    networkMode: "always",
    retry: false,
    mutationFn: async ({ selected, connectivity }: { selected: MusicRecoveryReview; connectivity: number }) => {
      const started = generation.current;
      let acknowledgement: MusicRecoveryAcknowledgement | null = null;
      let failure: string | null = null;
      let sent = false;
      let responseReceived = false;
      try {
        if (!currentConnection(connectivity)) throw new Error(t("musicImportRecovery.currentNetworkConnectionRequired"));
        const freshSession = await session.refetch();
        if (!currentConnection(connectivity) || !freshSession.isSuccess || freshSession.data?.user.role !== "admin")
          throw new Error(t("musicImportRecovery.currentAdministratorSessionRequired"));
        const fresh = await list.refetch();
        if (!currentConnection(connectivity) || !alive.current || generation.current !== started || !latestAllowed.current ||
            !fresh.isSuccess || fresh.isError || !fresh.data)
          throw new Error(t("musicImportRecovery.currentRecoveryEvidenceRequired"));
        const payload = musicRecoveryPayload(selected, fresh.data, true);
        sent = true;
        const raw = await api<unknown>(`/music/transfers/${transferId}/import-fulfillments/${selected.plan.planId}/recover`, {
          method: "POST", body: JSON.stringify(payload),
        });
        responseReceived = true;
        acknowledgement = parseMusicRecoveryAcknowledgement(raw, selected);
      } catch (error) {
        failure = responseReceived
          ? t("residual.recovery_acknowledgement_could_not_be_verified_refre_736135")
          : error instanceof ApiRequestError ? musicRecoveryFailure(error.status)
            : sent ? musicRecoveryFailure() : t("residual.recovery_evidence_or_access_changed_review_the_curre_d8e1ac");
      }
      // Even an unverified response may have committed. Refresh all affected views, never retry POST.
      const refreshed = await refreshRelated().catch(() => false);
      if (!alive.current || generation.current !== started) return;
      setRefreshBlocked(!refreshed);
      setReview(null);
      setConfirmed(false);
      const message = acknowledgement
        ? t("musicImportRecovery.metadataRecordedForPendingImport", { fileName: acknowledgement.fileName, remainingPending: acknowledgement.remainingPending, replaceAll: acknowledgement.transferState.replaceAll("_", " ") })
        : failure ?? musicRecoveryFailure();
      setNotice({ error: !acknowledgement || !refreshed, text: refreshed ? message
        : t("musicImportRecovery.currentRecordsCouldNotBe", { message }) });
    },
    onSettled: () => { submitLocked.current = false; },
  });

  async function reviewContinuation() {
    if (!onlineManager.isOnline() || submitLocked.current || busy || !allowed || !review || review.plan.status !== "pending" || review.plan.recoverable) return;
    const connectivity = connectivityGeneration.current;
    const selected = review;
    const started = generation.current;
    const evidence = evidenceGeneration.current;
    submitLocked.current = true;
    setReviewingContinuation(true);
    setContinuation(null);
    setContinuationConfirmed(false);
    setNotice(null);
    try {
      const result = parseMusicContinuationReview(await api<unknown>(musicContinuationPath(transferId, selected.plan.planId, "continuation-review")), transferId, selected.plan.planId);
      if (!currentConnection(connectivity) || !alive.current || generation.current !== started || evidenceGeneration.current !== evidence || !latestAllowed.current ||
          !latestList.current || !currentMusicRecoveryReview(selected, latestList.current)) return;
      setContinuation(result);
    } catch (error) {
      const refreshed = await refreshRelated().catch(() => false);
      if (alive.current && generation.current === started) {
        setRefreshBlocked(!refreshed);
        setNotice({ error: true, text: `${musicContinuationFailure(error instanceof ApiRequestError ? error.status : undefined)}${refreshed ? "" : t("residual.current_records_could_not_be_refreshed_reload_before_c25b4b")}` });
      }
    } finally {
      submitLocked.current = false;
      if (alive.current) setReviewingContinuation(false);
    }
  }

  const continueImport = useMutation({
    mutationKey: ["music-import-recover", transferId, "continue"],
    networkMode: "always",
    retry: false,
    mutationFn: async ({ selected, preview, connectivity }: { selected: MusicRecoveryReview; preview: MusicContinuationReview; connectivity: number }) => {
      const started = generation.current;
      const evidence = evidenceGeneration.current;
      const actorId = session.data?.user.id;
      let acknowledgement: MusicContinuationAcknowledgement | null = null;
      let failure: string | null = null;
      let responseReceived = false;
      try {
        if (!currentConnection(connectivity)) throw new Error(t("musicImportRecovery.currentNetworkConnectionRequired"));
        const freshSession = await session.refetch();
        if (!currentConnection(connectivity) || !freshSession.isSuccess || freshSession.isError || freshSession.data?.user.role !== "admin" || freshSession.data.user.id !== actorId)
          throw new Error(t("musicImportRecovery.currentAdministratorSessionRequired"));
        const fresh = parseMusicContinuationReview(await api<unknown>(musicContinuationPath(transferId, preview.planId, "continuation-review")), transferId, preview.planId);
        if (!currentConnection(connectivity) || !alive.current || generation.current !== started || evidenceGeneration.current !== evidence || !latestAllowed.current ||
            !latestList.current || !currentMusicRecoveryReview(selected, latestList.current))
          throw new Error(t("musicImportRecovery.currentContinuationEvidenceRequired"));
        const body = musicContinuationPayload(preview, fresh, true, true);
        const raw = await api<unknown>(musicContinuationPath(transferId, preview.planId, "continue"), { method: "POST", body: JSON.stringify(body) });
        responseReceived = true;
        acknowledgement = parseMusicContinuationAcknowledgement(raw, preview);
      } catch (error) {
        failure = responseReceived ? t("residual.continuation_acknowledgement_could_not_be_verified_r_f32bdb")
          : error instanceof ApiRequestError ? musicContinuationFailure(error.status)
            : t("residual.continuation_evidence_or_access_changed_review_the_c_6f2c42");
      }
      const refreshed = await refreshRelated().catch(() => false);
      if (!alive.current || generation.current !== started) return;
      setRefreshBlocked(!refreshed);
      setReview(null);
      setContinuation(null);
      setContinuationConfirmed(false);
      const message = acknowledgement ? t("musicImportRecovery.continuationQueuedForJobTransfer", { fileName: preview.fileName, jobId: acknowledgement.jobId })
        : failure ?? musicContinuationFailure();
      setNotice({ error: !acknowledgement || !refreshed, text: refreshed ? message : t("musicImportRecovery.currentRecordsCouldNotBe", { message }) });
    },
    onSettled: () => { submitLocked.current = false; },
  });

  function submitContinuation() {
    if (!onlineManager.isOnline() || session.fetchStatus !== "idle" || list.fetchStatus !== "idle" || submitLocked.current || busy || !allowed || !review || !continuation || !continuationConfirmed) return;
    submitLocked.current = true;
    setContinuationConfirmed(false);
    setNotice(null);
    continueImport.mutate({ selected: review, preview: continuation, connectivity: connectivityGeneration.current });
  }

  function navigate(nextOffset: number) {
    if (busy || submitLocked.current) return;
    generation.current++;
    setReview(null);
    setConfirmed(false);
    setNotice(null);
    setOffset(nextOffset);
  }
  async function reload() {
    if (!onlineManager.isOnline() || busy || submitLocked.current) return;
    const connectivity = connectivityGeneration.current;
    navigate(0);
    const started = generation.current;
    setReloading(true);
    try {
      const freshSession = await session.refetch();
      if (!currentConnection(connectivity) || !freshSession.isSuccess || freshSession.isError)
        throw new Error(t("musicImportRecovery.currentSessionRequired"));
      await queryClient.invalidateQueries({ queryKey: ["music-import-recovery", transferId] });
      await queryClient.fetchQuery({
        queryKey: ["music-import-recovery", transferId, 0], staleTime: 0,
        queryFn: async ({ signal }) => parseMusicRecoveryPage(
          await api<unknown>(musicRecoveryPath(transferId), { signal }), transferId, 0,
        ), retry: false,
      });
      if (!currentConnection(connectivity)) throw new Error(t("musicImportRecovery.currentConnectionRequired"));
      if (alive.current && generation.current === started) setRefreshBlocked(false);
    } catch {
      if (alive.current && generation.current === started) {
        setRefreshBlocked(true);
        setNotice({ error: true, text: t("musicImportRecovery.importRecordsCouldNotBe") });
      }
    } finally { if (alive.current) setReloading(false); }
  }
  function submit() {
    if (!onlineManager.isOnline() || session.fetchStatus !== "idle" || list.fetchStatus !== "idle" || submitLocked.current || busy || !confirmed || !review || !allowed) return;
    submitLocked.current = true;
    setConfirmed(false);
    setNotice(null);
    recover.mutate({ selected: review, connectivity: connectivityGeneration.current });
  }
  const accessReason = refreshBlocked ? t("musicImportRecovery.reloadCurrentRecordsBeforeAnother")
    : !session.isSuccess ? t("musicImportRecovery.accountPermissionsAreUnavailable")
    : !isAdmin ? t("musicImportRecovery.administratorAccessIsRequiredTo")
      : list.data?.access.reason ?? t("musicImportRecovery.currentRuntimeAccessDoesNot");
  const plan = review?.plan;
  return (
    <section aria-label={t("musicImportRecovery.importRecovery")} aria-busy={busy} className="w-full min-w-0 max-w-[calc(100vw-5rem)] space-y-3 border-t border-rule py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t("musicImportRecovery.importRecovery")}</h3>
        <Button variant="ghost" aria-label={t("musicImportRecovery.reloadImportRecovery")} title={t("musicImportRecovery.reloadImportRecovery")}
          disabled={!online || busy || list.isFetching} onClick={() => void reload()}><UiIcon name="refresh" /></Button>
      </div>
      {notice && <p role={notice.error ? "alert" : "status"} className="break-words text-xs text-ink-2">{notice.text}</p>}
      {!online || list.fetchStatus === "paused" ? <p role="status" className="text-xs text-ink-2">{t("musicImportRecovery.networkConnectionUnavailableReloadCurren")}</p>
        : list.isPending || list.isFetching || reloading ? <p role="status" className="text-xs text-ink-3">{t("musicImportRecovery.loadingImportRecords")}</p>
        : list.isError ? <p role="alert" className="text-xs text-ink-2">{t("musicImportRecovery.importRecordsCouldNotBe2")}</p>
          : list.data && <>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-ink-3">{t("musicImportRecovery.transfer")}</span><StateChip tone="neutral">{list.data.state.replaceAll("_", " ")}</StateChip>
            </div>
            {!allowed && <p className="break-words text-xs text-ink-2">{accessReason}</p>}
            {list.data.plans.length === 0
              ? <p className="text-xs text-ink-3">{offset ? t("musicImportRecovery.noImportPlansOnThis") : t("musicImportRecovery.noRecordedImportPlansAre")}</p>
              : <div role="region" aria-label={t("musicImportRecovery.recordedImportPlans")} tabIndex={0}
                className="max-h-72 overflow-y-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
                <ul className="divide-y divide-rule">
                  {list.data.plans.map((row) => <li key={row.planId} className="flex min-w-0 flex-wrap items-center gap-3 py-3">
                    <div className="min-w-0 flex-1 basis-48 space-y-1">
                      <p className="break-words text-xs font-medium">{row.trackTitle ?? row.fileName ?? t("musicImportRecovery.recordedFile")}</p>
                      {row.fileName && <p className="break-all text-meta text-ink-3">{row.fileName}</p>}
                      <p className="text-meta text-ink-3">{t("musicImportRecovery.journal", { replaceAll: row.journalStatus.replaceAll("_", " "), formatDateTime: formatDateTime(row.createdAt) })}</p>
                      {row.blockedReason && <p className="break-words text-xs text-ink-2">{row.blockedReason}</p>}
                    </div>
                    <StateChip tone={row.status === "completed" ? "success" : "warning"}>{row.status === "completed" ? t("musicImportRecovery.metadataRecorded") : t("musicImportRecovery.metadataPending")}</StateChip>
                    <Button variant="secondary" className="gap-1" disabled={busy || list.isFetching} onClick={() => {
                      setConfirmed(false); setNotice(null); setReview(musicRecoveryReview(list.data, row));
                    }}><UiIcon name="visibility" />{t("musicImportRecovery.review")}</Button>
                  </li>)}
                </ul>
              </div>}
            <nav aria-label={t("musicImportRecovery.importRecoveryPages")} className="flex items-center justify-between gap-2">
              <Button variant="ghost" aria-label={t("musicImportRecovery.previousImportRecoveryPage")} title={t("musicImportRecovery.previousImportRecoveryPage")}
                disabled={busy || list.isFetching || offset === 0} onClick={() => navigate(Math.max(0, offset - MUSIC_RECOVERY_PAGE_SIZE))}><UiIcon name="chevron_left" /></Button>
              <span className="text-xs text-ink-3">{t("musicImportRecovery.pageOf", { floor: Math.floor(offset / MUSIC_RECOVERY_PAGE_SIZE) + 1, max: Math.max(1, Math.ceil(list.data.page.total / MUSIC_RECOVERY_PAGE_SIZE)) })}</span>
              <Button variant="ghost" aria-label={t("musicImportRecovery.nextImportRecoveryPage")} title={t("musicImportRecovery.nextImportRecoveryPage")}
                disabled={busy || list.isFetching || !list.data.page.hasMore} onClick={() => navigate(offset + MUSIC_RECOVERY_PAGE_SIZE)}><UiIcon name="chevron_right" /></Button>
            </nav>
          </>}
      {online && list.fetchStatus === "idle" && !list.isError && !reloading && review && plan && <section aria-label={t("musicImportRecovery.reviewImportMetadata")} className="space-y-3 border-t border-rule pt-3">
        <div className="flex items-start justify-between gap-2">
          <h4 className="text-sm font-medium">{t("musicImportRecovery.reviewImportMetadata")}</h4>
          <Button variant="ghost" aria-label={t("musicImportRecovery.closeImportReview")} title={t("musicImportRecovery.closeImportReview")} disabled={busy}
            onClick={() => { setReview(null); setConfirmed(false); }}><UiIcon name="close" /></Button>
        </div>
        <dl className="grid gap-2 text-xs sm:grid-cols-2">
          <div className="min-w-0"><dt className="text-ink-3">{t("musicImportRecovery.track")}</dt><dd className="break-words">{plan.trackTitle ?? t("musicImportRecovery.notAvailable")}</dd></div>
          <div className="min-w-0"><dt className="text-ink-3">{t("musicImportRecovery.recordedFile")}</dt><dd className="break-all">{plan.fileName ?? t("musicImportRecovery.notAvailable")}</dd></div>
          <div><dt className="text-ink-3">{t("musicImportRecovery.discTrack")}</dt><dd>{plan.discNumber ?? "?"} / {plan.trackNumber ?? "?"}</dd></div>
          <div><dt className="text-ink-3">{t("musicImportRecovery.journal2")}</dt><dd>{plan.journalStatus.replaceAll("_", " ")}</dd></div>
        </dl>
        {plan.status === "completed" ? <p className="text-xs text-ink-2">{t("musicImportRecovery.metadataRecorded2", { value: plan.completedAt ? ` on ${formatDateTime(plan.completedAt)}` : "" })}</p>
          : !plan.recoverable ? <div className="space-y-3">
            <p className="break-words text-xs text-ink-2">{plan.blockedReason ?? t("musicImportRecovery.thisPlanCannotBeRecovered")}</p>
            {allowed && <Button variant="secondary" className="gap-1" disabled={busy || list.isFetching}
              onClick={() => void reviewContinuation()}><UiIcon name="visibility" />{reviewingContinuation ? t("musicImportRecovery.reviewingContinuation") : t("musicImportRecovery.reviewContinuation")}</Button>}
            {continuation && allowed && <section aria-label={t("musicImportRecovery.reviewImportContinuation")} className="space-y-3 border-t border-rule pt-3">
              <h5 className="text-sm font-medium">{t("musicImportRecovery.reviewImportContinuation")}</h5>
              <dl className="grid gap-2 text-xs sm:grid-cols-2">
                <div className="min-w-0"><dt className="text-ink-3">{t("musicImportRecovery.track")}</dt><dd className="break-words">{continuation.trackTitle ?? t("musicImportRecovery.notAvailable")}</dd></div>
                <div className="min-w-0"><dt className="text-ink-3">{t("musicImportRecovery.file")}</dt><dd className="break-all">{continuation.fileName}</dd></div>
                <div><dt className="text-ink-3">{t("musicImportRecovery.size")}</dt><dd title={t("musicImportRecovery.bytes", { sizeBytes: formatNumber(continuation.sizeBytes) })}>{formatBytes(continuation.sizeBytes)}</dd></div>
                <div><dt className="text-ink-3">{t("musicImportRecovery.operation")}</dt><dd className="capitalize">{continuation.strategy}</dd></div>
              </dl>
              <p className="text-xs text-ink-2">{musicContinuationEffect(continuation.strategy)}</p>
              <label className="flex items-start gap-2 text-xs">
                <input type="checkbox" checked={continuationConfirmed} disabled={busy || list.isFetching}
                  onChange={(event) => setContinuationConfirmed(event.target.checked)} />
                <span>{t("musicImportRecovery.confirmThisOneFileOperation")}</span>
              </label>
              <Button variant="primary" className="gap-1" disabled={!continuationConfirmed || busy || list.isFetching} onClick={submitContinuation}>
                <UiIcon name="check" />{continueImport.isPending ? t("musicImportRecovery.queuingContinuation") : t("musicImportRecovery.queueContinuation")}
              </Button>
            </section>}
          </div>
            : !allowed ? <p className="text-xs text-ink-2">{accessReason}</p>
              : <>
                <label className="flex items-start gap-2 text-xs">
                  <input type="checkbox" checked={confirmed} disabled={busy || list.isFetching}
                    onChange={(event) => setConfirmed(event.target.checked)} />
                  <span>{t("musicImportRecovery.confirmMetadataRecoveryForThis")}</span>
                </label>
                <Button variant="primary" className="gap-1" disabled={!confirmed || busy || list.isFetching} onClick={submit}>
                  <UiIcon name="check" />{busy ? t("musicImportRecovery.recoveringMetadata") : t("musicImportRecovery.recoverMetadata")}
                </Button>
              </>}
      </section>}
    </section>
  );
}

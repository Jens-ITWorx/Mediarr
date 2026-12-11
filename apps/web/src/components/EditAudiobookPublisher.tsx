import type { AudiobookDetailResponse } from "@mediarr/contracts/list-responses";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import {
  audiobookPublisherAccess,
  createAudiobookPublisherChange,
  isAudiobookPublisherMetadata,
  isCurrentAudiobookPublisherMetadata,
  resolveAudiobookPublisherMetadata,
  validateAudiobookPublisher,
  type AudiobookPublisherMetadata,
} from "../lib/audiobook-publisher.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button, TextInput } from "./ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";

type DialogStep = "edit" | "review";
type Notice = { kind: "status" | "error"; message: string };
type PublisherChange = {
  reviewed: AudiobookPublisherMetadata;
  changes: { publisher: string | null };
};
type LifecycleToken = { generation: number; editionId: string };

const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function EditAudiobookPublisher({
  editionId,
  pageDetailReady,
}: {
  editionId: string;
  pageDetailReady: boolean;
}) {
  const queryClient = useQueryClient();
  const session = useSession();
  const observe = useObserveMode();
  const detail = useQuery<AudiobookDetailResponse>({
    queryKey: ["audiobook", editionId],
    queryFn: () => api<AudiobookDetailResponse>(`/audiobooks/${editionId}`),
  });
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<DialogStep>("edit");
  const [draft, setDraft] = useState("");
  const [draftReady, setDraftReady] = useState(false);
  const [clearPublisher, setClearPublisher] = useState(false);
  const [change, setChange] = useState<PublisherChange | null>(null);
  const [pending, setPending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [writeReservations, setWriteReservations] = useState<Record<string, number>>({});
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const initializedForOpen = useRef(false);
  const pendingRef = useRef(false);
  const refreshingRef = useRef(false);
  const busyTokenSequenceRef = useRef(0);
  const pendingTokenRef = useRef<number | null>(null);
  const writeReservationsRef = useRef(new Map<string, number>());
  const refreshingTokenRef = useRef<number | null>(null);
  const lifecycleRef = useRef({ generation: 0, mounted: false, editionId });
  const priorIdentityRef = useRef(editionId);
  const metadataKey = ["audiobook", "publisher-metadata", editionId] as const;
  const endpoint = `/audiobooks/${editionId}/publisher-metadata`;
  const metadataQuery = useQuery<unknown>({
    queryKey: metadataKey,
    queryFn: () => api<unknown>(endpoint),
    enabled: open && lifecycleRef.current.editionId === editionId,
    retry: false,
    refetchOnWindowFocus: false,
  });

  function invalidateBusyUi() {
    pendingTokenRef.current = null;
    refreshingTokenRef.current = null;
    pendingRef.current = false;
    refreshingRef.current = false;
    setPending(false);
    setRefreshing(false);
  }

  useLayoutEffect(() => {
    const identityChanged = priorIdentityRef.current !== editionId;
    priorIdentityRef.current = editionId;
    const generation = lifecycleRef.current.generation + 1;
    lifecycleRef.current = { generation, mounted: true, editionId };
    if (identityChanged) {
      initializedForOpen.current = false;
      setOpen(false);
      setStep("edit");
      setDraft("");
      setDraftReady(false);
      setClearPublisher(false);
      setChange(null);
      invalidateBusyUi();
      setRefreshRequired(false);
      setNotice(null);
    }
    return () => {
      const current = lifecycleRef.current;
      if (current.editionId === editionId && current.mounted) {
        lifecycleRef.current = { ...current, generation: current.generation + 1, mounted: false };
      }
      pendingTokenRef.current = null;
      refreshingTokenRef.current = null;
      pendingRef.current = false;
      refreshingRef.current = false;
    };
  }, [editionId]);

  function captureLifecycle(): LifecycleToken {
    const current = lifecycleRef.current;
    return { generation: current.generation, editionId: current.editionId };
  }

  function isCurrentLifecycle(token: LifecycleToken): boolean {
    const current = lifecycleRef.current;
    return (
      current.mounted &&
      current.generation === token.generation &&
      current.editionId === token.editionId &&
      editionId === token.editionId
    );
  }

  const currentEdition = detail.data?.edition;
  const currentDetailReady =
    pageDetailReady &&
    detail.isSuccess &&
    !detail.isError &&
    !detail.isFetching &&
    detail.fetchStatus === "idle" &&
    UUID_PATTERN.test(editionId) &&
    currentEdition?.identityId === editionId &&
    UUID_PATTERN.test(currentEdition?.workIdentityId ?? "") &&
    isCanonicalDetailPublisher(currentEdition?.publisher);
  const sessionState = queryClient.getQueryState(["session"]);
  const observeState = queryClient.getQueryState(["operations-observe"]);
  const metadataState = queryClient.getQueryState(metadataKey);
  const sessionReady =
    session.isSuccess &&
    !session.isError &&
    !session.isFetching &&
    sessionState?.fetchStatus === "idle";
  const observeValue = observe.data?.observe;
  const observeReady =
    observe.isSuccess &&
    !observe.isError &&
    !observe.isStale &&
    observeState?.fetchStatus === "idle" &&
    typeof observeValue === "boolean";
  const isAdmin = session.data?.user.role === "admin";
  const metadataReady =
    open &&
    metadataQuery.isSuccess &&
    !metadataQuery.isError &&
    !metadataQuery.isFetching &&
    metadataQuery.fetchStatus === "idle" &&
    metadataState?.fetchStatus === "idle";
  const snapshot =
    metadataReady && currentDetailReady
      ? resolveAudiobookPublisherMetadata(metadataQuery.data, currentEdition)
      : null;
  const access = audiobookPublisherAccess({
    sessionReady,
    isAdmin,
    observeReady,
    observe: observeValue,
    detailReady: currentDetailReady,
    metadataReady,
    routeEditionId: editionId,
    detail: currentEdition,
    metadata: metadataQuery.data,
  });
  const canOpen =
    sessionReady && isAdmin && observeReady && observeValue === false && currentDetailReady;
  const baseAccessReason = !sessionReady
    ? t("editAudiobookPublisher.accountPermissionsCouldNotBe")
    : !isAdmin
      ? t("editAudiobookPublisher.administratorAccessIsRequiredTo")
      : !observeReady
        ? t("editAudiobookPublisher.runtimeObserveStateCouldNot")
        : observeValue !== false
          ? t("editAudiobookPublisher.observeModeIsActivePublisher")
          : !currentDetailReady
            ? t("editAudiobookPublisher.audiobookDetailIsLoadingRefreshing")
            : null;
  const snapshotSignature = snapshot ? JSON.stringify(snapshot) : "";
  const proposedValue = clearPublisher ? null : draft;
  const draftValidation = clearPublisher
    ? { valid: true as const, value: null }
    : validateAudiobookPublisher(draft);
  const proposedChange = snapshot ? createAudiobookPublisherChange(snapshot, proposedValue) : null;
  const changeStillCurrent = Boolean(
    change &&
    !refreshRequired &&
    access.allowed &&
    currentDetailReady &&
    metadataReady &&
    isCurrentAudiobookPublisherMetadata(
      metadataQuery.data,
      currentEdition,
      editionId,
      change.reviewed
    )
  );

  useEffect(() => {
    if (!open) {
      initializedForOpen.current = false;
      setDraftReady(false);
      return;
    }
    if (initializedForOpen.current || !snapshot) return;
    setDraft(snapshot.publisher ?? "");
    setClearPublisher(false);
    setDraftReady(true);
    initializedForOpen.current = true;
  }, [open, snapshotSignature]);

  const proofFromResults = (
    freshSession: Awaited<ReturnType<typeof session.refetch>>,
    freshObserve: Awaited<ReturnType<typeof observe.refetch>>,
    freshDetail: Awaited<ReturnType<typeof detail.refetch>>,
    freshMetadata: Awaited<ReturnType<typeof metadataQuery.refetch>>
  ) => {
    const freshEdition = freshDetail.data?.edition;
    const freshDetailReady =
      freshDetail.isSuccess &&
      !freshDetail.isError &&
      !freshDetail.isFetching &&
      freshDetail.fetchStatus === "idle" &&
      UUID_PATTERN.test(editionId) &&
      freshEdition?.identityId === editionId &&
      UUID_PATTERN.test(freshEdition?.workIdentityId ?? "") &&
      isCanonicalDetailPublisher(freshEdition?.publisher);
    const freshMetadataReady =
      freshMetadata.isSuccess &&
      !freshMetadata.isError &&
      !freshMetadata.isFetching &&
      freshMetadata.fetchStatus === "idle";
    const freshAccess = audiobookPublisherAccess({
      sessionReady:
        freshSession.isSuccess &&
        !freshSession.isError &&
        !freshSession.isFetching &&
        freshSession.fetchStatus === "idle",
      isAdmin: freshSession.data?.user.role === "admin",
      observeReady:
        freshObserve.isSuccess &&
        !freshObserve.isError &&
        !freshObserve.isFetching &&
        freshObserve.fetchStatus === "idle" &&
        typeof freshObserve.data?.observe === "boolean",
      observe: freshObserve.data?.observe,
      detailReady: freshDetailReady,
      metadataReady: freshMetadataReady,
      routeEditionId: editionId,
      detail: freshEdition,
      metadata: freshMetadata.data,
    });
    return {
      access: freshAccess,
      detail: freshEdition,
      metadata: freshMetadata.data,
      snapshot: resolveAudiobookPublisherMetadata(freshMetadata.data, freshEdition),
    };
  };

  const refreshLatest = async (
    reason: string,
    options: { resetDraft?: boolean; token?: LifecycleToken } = {}
  ): Promise<boolean> => {
    const token = options.token ?? captureLifecycle();
    if (!isCurrentLifecycle(token) || refreshingRef.current) return false;
    const busyToken = ++busyTokenSequenceRef.current;
    refreshingTokenRef.current = busyToken;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshRequired(true);
    setStep("edit");
    setChange(null);
    setNotice({
      kind: "status",
      message: t("editAudiobookPublisher.loadingCurrentPublisherMetadata", { reason }),
    });
    try {
      const [freshSession, freshObserve, freshDetail, freshMetadata] = await Promise.all([
        session.refetch(),
        observe.refetch(),
        detail.refetch(),
        metadataQuery.refetch(),
      ]);
      if (!isCurrentLifecycle(token)) return false;
      const proof = proofFromResults(freshSession, freshObserve, freshDetail, freshMetadata);
      if (
        !proof.access.allowed ||
        !proof.snapshot ||
        proof.snapshot.editionId !== token.editionId
      ) {
        setRefreshRequired(true);
        setNotice({
          kind: "error",
          message: t("editAudiobookPublisher.currentPermissionsDetailOrPublisher"),
        });
        return false;
      }
      if (options.resetDraft) {
        setDraft(proof.snapshot.publisher ?? "");
        setClearPublisher(false);
        setDraftReady(true);
        initializedForOpen.current = true;
      }
      setRefreshRequired(false);
      setNotice({
        kind: "status",
        message: t("editAudiobookPublisher.theLatestPublisherIsLoaded", { reason }),
      });
      return true;
    } catch {
      if (!isCurrentLifecycle(token)) return false;
      setRefreshRequired(true);
      setNotice({
        kind: "error",
        message: t("editAudiobookPublisher.currentPermissionsDetailOrPublisher2"),
      });
      return false;
    } finally {
      if (refreshingTokenRef.current === busyToken) {
        refreshingTokenRef.current = null;
        refreshingRef.current = false;
        if (isCurrentLifecycle(token)) setRefreshing(false);
      }
    }
  };

  const openEditor = () => {
    if (
      !canOpen ||
      pendingRef.current ||
      refreshingRef.current ||
      writeReservationsRef.current.has(editionId)
    )
      return;
    initializedForOpen.current = false;
    setStep("edit");
    setDraft("");
    setDraftReady(false);
    setClearPublisher(false);
    setChange(null);
    setRefreshRequired(false);
    setNotice(null);
    setOpen(true);
  };

  const closeDialog = () => {
    const current = lifecycleRef.current;
    lifecycleRef.current = { ...current, generation: current.generation + 1 };
    invalidateBusyUi();
    setOpen(false);
    setStep("edit");
    setChange(null);
    setNotice(null);
  };

  const reviewDraft = () => {
    if (!access.allowed || !snapshot || !draftReady || refreshRequired || pendingRef.current)
      return;
    const next = createAudiobookPublisherChange(snapshot, proposedValue);
    if (!draftValidation.valid || !next) return;
    setChange({
      reviewed: { ...snapshot },
      changes: next,
    });
    setStep("review");
    setNotice(null);
  };

  const save = async () => {
    const token = captureLifecycle();
    if (
      !isCurrentLifecycle(token) ||
      !change ||
      pendingRef.current ||
      writeReservationsRef.current.has(token.editionId) ||
      refreshingRef.current ||
      refreshRequired
    ) {
      return;
    }
    const busyToken = ++busyTokenSequenceRef.current;
    pendingTokenRef.current = busyToken;
    writeReservationsRef.current.set(token.editionId, busyToken);
    setWriteReservations((current) => ({ ...current, [token.editionId]: busyToken }));
    pendingRef.current = true;
    setPending(true);
    setNotice({
      kind: "status",
      message: t("editAudiobookPublisher.checkingCurrentPermissionsAndPublisher"),
    });
    try {
      const [freshSession, freshObserve, freshDetail, freshMetadata] = await Promise.all([
        session.refetch(),
        observe.refetch(),
        detail.refetch(),
        metadataQuery.refetch(),
      ]);
      if (!isCurrentLifecycle(token)) return;
      const proof = proofFromResults(freshSession, freshObserve, freshDetail, freshMetadata);
      if (
        !proof.access.allowed ||
        !proof.snapshot ||
        !isCurrentAudiobookPublisherMetadata(
          proof.metadata,
          proof.detail,
          editionId,
          change.reviewed
        )
      ) {
        if (proof.snapshot && isCurrentLifecycle(token)) {
          setDraft(proof.snapshot.publisher ?? "");
          setClearPublisher(false);
          setDraftReady(true);
          initializedForOpen.current = true;
        }
        setRefreshRequired(true);
        setChange(null);
        setStep("edit");
        setNotice({
          kind: "error",
          message: t("editAudiobookPublisher.publisherEditionIdentityOrAuthorization"),
        });
        return;
      }
      if (!isCurrentLifecycle(token)) return;
      setNotice({
        kind: "status",
        message: t("editAudiobookPublisher.savingTheReviewedPublisher"),
      });
      const result = await api<unknown>(endpoint, {
        method: "PUT",
        body: JSON.stringify({
          expectedRevision: change.reviewed.revision,
          changes: { publisher: change.changes.publisher },
        }),
      });
      if (!isCurrentLifecycle(token)) return;
      const responseSnapshot = isAudiobookPublisherMetadata(result) ? result : null;
      if (
        !responseSnapshot ||
        responseSnapshot.editionId !== change.reviewed.editionId ||
        responseSnapshot.workIdentityId !== change.reviewed.workIdentityId ||
        responseSnapshot.publisher !== change.changes.publisher ||
        responseSnapshot.locked !== true ||
        responseSnapshot.revision === change.reviewed.revision
      ) {
        await refreshLatest(
          t("residual.the_server_response_did_not_match_the_reviewed_publi_c89b8f"),
          {
            resetDraft: true,
            token,
          }
        );
        return;
      }
      queryClient.setQueryData<AudiobookDetailResponse>(["audiobook", editionId], (current) =>
        current && current.edition.identityId === editionId
          ? { ...current, edition: { ...current.edition, publisher: responseSnapshot.publisher } }
          : current
      );
      queryClient.setQueryData(metadataKey, result);
      setDraft(responseSnapshot.publisher ?? "");
      setClearPublisher(false);
      setDraftReady(true);
      initializedForOpen.current = true;
      setChange(null);
      setStep("edit");
      setRefreshRequired(false);
      setNotice({ kind: "status", message: t("editAudiobookPublisher.publisherUpdated") });
    } catch (error) {
      if (!isCurrentLifecycle(token)) return;
      if (error instanceof ApiRequestError && error.status === 409) {
        await refreshLatest(
          t("residual.publisher_changed_elsewhere_review_the_newly_loaded__c66891"),
          { resetDraft: true, token }
        );
      } else {
        setRefreshRequired(true);
        setNotice({
          kind: "error",
          message: t("editAudiobookPublisher.publisherSaveFailedNoAutomatic"),
        });
      }
    } finally {
      if (writeReservationsRef.current.get(token.editionId) === busyToken) {
        writeReservationsRef.current.delete(token.editionId);
        if (lifecycleRef.current.mounted) {
          setWriteReservations((current) => {
            if (current[token.editionId] !== busyToken) return current;
            const next = { ...current };
            delete next[token.editionId];
            return next;
          });
        }
      }
      if (pendingTokenRef.current === busyToken) {
        pendingTokenRef.current = null;
        pendingRef.current = false;
        if (isCurrentLifecycle(token)) setPending(false);
      }
    }
  };

  const busy = pending || refreshing;
  const publisherLabel =
    typeof currentEdition?.publisher === "string" &&
    validateAudiobookPublisher(currentEdition.publisher).valid
      ? currentEdition.publisher
      : currentEdition?.publisher === null
        ? t("editAudiobookPublisher.notReported")
        : t("editAudiobookPublisher.publisherUnavailable");
  const oldValue = change?.reviewed.publisher ?? t("editAudiobookPublisher.noPublisherReported");
  const newValue = change?.changes.publisher ?? t("editAudiobookPublisher.noPublisherReported");

  const actionSnapshot = useRef<typeof snapshot | null>(null);
  useEffect(() => { if (snapshot) actionSnapshot.current = snapshot; }, [snapshot]);
  const actionBase = snapshot ?? actionSnapshot.current;
  const actionsDirty = draftReady && !!actionBase && (clearPublisher || draft !== (actionBase.publisher ?? ""));
  const footerActions = step === "edit" ? (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={busy} label={t("editAudiobookPublisher.editAudiobookPublisher")} className="flex flex-wrap justify-end gap-2">
                <Button variant="secondary" disabled={busy} onClick={closeDialog}>
                  {t("editAudiobookPublisher.cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={
                    busy ||
                    pendingRef.current ||
                    !draftReady ||
                    refreshRequired ||
                    !access.allowed ||
                    !snapshot ||
                    metadataQuery.isFetching ||
                    !draftValidation.valid ||
                    !proposedChange
                  }
                  onClick={reviewDraft}
                >
                  {t("editAudiobookPublisher.reviewChange")}
                </Button>

    </DirtyFormActions>
  ) : (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={busy} label={t("editAudiobookPublisher.editAudiobookPublisher")} className="flex flex-wrap justify-end gap-2">
                <Button variant="secondary" disabled={busy} onClick={closeDialog}>
                  {t("editAudiobookPublisher.cancel")}
                </Button>
                <Button
                  variant="secondary"
                  disabled={busy || refreshRequired}
                  onClick={() => setStep("edit")}
                >
                  {t("editAudiobookPublisher.editDraft")}
                </Button>
                <Button
                  variant="primary"
                  disabled={
                    busy ||
                    pendingRef.current ||
                    refreshRequired ||
                    !access.allowed ||
                    !changeStillCurrent ||
                    metadataQuery.isFetching
                  }
                  onClick={() => void save()}
                >
                  {pending
                    ? t("editAudiobookPublisher.saving")
                    : t("editAudiobookPublisher.savePublisher")}
                </Button>

    </DirtyFormActions>
  );
  return (
    <section
      className="mt-5 border-y border-rule py-3"
      aria-labelledby={`audiobook-publisher-title-${editionId}`}
      role="region"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={`audiobook-publisher-title-${editionId}`} className="text-body font-semibold">
            {t("editAudiobookPublisher.publisher")}
          </h2>
          <p className="mt-1 break-words text-meta text-ink-2">{publisherLabel}</p>
          {baseAccessReason && <p className="mt-1 text-meta text-ink-3">{baseAccessReason}</p>}
        </div>
        <Button
          variant="secondary"
          disabled={!canOpen || pending || refreshing || writeReservations[editionId] !== undefined}
          title={baseAccessReason ?? undefined}
          onClick={openEditor}
        >
          {t("editAudiobookPublisher.editPublisher")}
        </Button>
      </div>

      <WorkspaceDialog
        footer={footerActions} footerActive={actionsDirty}
        open={open}
        onClose={closeDialog}
        title={t("editAudiobookPublisher.editAudiobookPublisher")}
        description={t("editAudiobookPublisher.reviewCataloguePublisherMetadataFor")}
        width="2xl"
      >
        <div className="grid gap-4 text-ui">
          {snapshot ? (
            <div className="rounded-control border border-rule bg-raised p-3">
              <p>
                {t("editAudiobookPublisher.currentPublisher")}
                <span className="font-medium">
                  {snapshot.publisher ?? t("editAudiobookPublisher.notReported")}
                </span>
              </p>
              <p className="mt-1 text-meta text-ink-3">
                {snapshot.locked
                  ? t("editAudiobookPublisher.thisPublisherIsManuallyLocked")
                  : t("editAudiobookPublisher.thisPublisherIsNotManually")}
              </p>
            </div>
          ) : metadataQuery.isError ? (
            <p role="alert" className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-danger">
              {t("editAudiobookPublisher.publisherMetadataCouldNotBe")}
            </p>
          ) : metadataReady && !snapshot ? (
            <p role="alert" className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-danger">
              {t("editAudiobookPublisher.publisherMetadataOrItsEdition")}
            </p>
          ) : !metadataReady ? (
            <p role="status" className="text-ink-2">
              {t("editAudiobookPublisher.loadingAndCheckingCurrentPublisher")}
            </p>
          ) : access.allowed === false && access.reason === "metadata-unknown" ? (
            <p role="alert" className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-danger">
              {t("editAudiobookPublisher.publisherMetadataIsUnavailableOr")}
            </p>
          ) : access.allowed === false ? (
            <p role="alert" className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-danger">
              {publisherAccessMessage(access)}
            </p>
          ) : null}

          {step === "edit" ? (
            <>
              <label
                className="grid gap-1 font-medium text-ink"
                htmlFor={`publisher-name-${editionId}`}
              >
                {t("editAudiobookPublisher.publisherName")}
                <TextInput
                  id={`publisher-name-${editionId}`}
                  value={draft}
                  maxLength={300}
                  autoComplete="off"
                  disabled={
                    !draftReady || !access.allowed || busy || refreshRequired || pendingRef.current
                  }
                  aria-invalid={!clearPublisher && draft.length > 0 && !draftValidation.valid}
                  aria-describedby={`publisher-help-${editionId}`}
                  onChange={(event) => setDraft(event.currentTarget.value)}
                />
              </label>
              <p
                id={`publisher-help-${editionId}`}
                role={!clearPublisher && !draftValidation.valid ? "alert" : undefined}
                className={
                  !clearPublisher && !draftValidation.valid
                    ? "text-meta text-danger"
                    : "text-meta text-ink-2"
                }
              >
                {clearPublisher
                  ? t("editAudiobookPublisher.savingNullExplicitlyLocksThe")
                  : draftValidation.valid
                    ? t("editAudiobookPublisher.leadingAndTrailingWhitespaceIs")
                    : publisherValidationMessage(draftValidation.reason)}
              </p>
              <label className="flex min-h-11 items-center gap-2 text-meta text-ink-2">
                <input
                  type="checkbox"
                  checked={clearPublisher}
                  disabled={
                    !draftReady || !access.allowed || busy || refreshRequired || pendingRef.current
                  }
                  aria-label={t("editAudiobookPublisher.clearPublisherSaveExplicitNull")}
                  onChange={(event) => setClearPublisher(event.currentTarget.checked)}
                />
                {t("editAudiobookPublisher.clearPublisherSaveExplicitNull")}
              </label>
              {clearPublisher && (
                <p className="text-meta text-ink-2">
                  {t("editAudiobookPublisher.theSavedValueWillBe")}
                </p>
              )}
              {notice && <NoticeMessage notice={notice} />}
              {(refreshRequired || !access.allowed) && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void refreshLatest(t("residual.refresh_requested_9b0512"), {
                      resetDraft: false,
                    })
                  }
                >
                  {t("editAudiobookPublisher.retryCurrentChecks")}
                </Button>
              )}

            </>
          ) : (
            <>
              <div className="grid gap-2 rounded-control border border-accent/40 bg-accent/5 p-3">
                <p className="font-medium text-ink">
                  {t("editAudiobookPublisher.reviewThisExactPublisherChange")}
                </p>
                <p className="break-words text-ink-2">{oldValue}</p>
                <p aria-hidden="true" className="text-center text-ink-3">
                  ↓
                </p>
                <p className="break-words font-medium text-ink">{newValue}</p>
                <p className="text-ink-2">
                  {t("editAudiobookPublisher.savingManuallyLocksThisPublisher")}
                </p>
              </div>
              {!changeStillCurrent && (
                <p
                  role="alert"
                  className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-danger"
                >
                  {t("editAudiobookPublisher.publisherEditionIdentityOrPermissions")}
                </p>
              )}
              {notice && <NoticeMessage notice={notice} />}
              {(refreshRequired || !access.allowed || !changeStillCurrent) && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void refreshLatest(t("residual.refresh_requested_9b0512"), {
                      resetDraft: false,
                    })
                  }
                >
                  {t("editAudiobookPublisher.retryCurrentChecks")}
                </Button>
              )}

            </>
          )}
          {pending && (
            <p role="status" className="text-meta text-ink-2">
              {t("editAudiobookPublisher.savingPublisherMetadataKeepThis")}
            </p>
          )}
          {refreshing && (
            <p role="status" className="text-meta text-ink-2">
              {t("editAudiobookPublisher.refreshingCurrentPermissionsEditionDetai")}
            </p>
          )}
        </div>
      </WorkspaceDialog>
    </section>
  );
}

function NoticeMessage({ notice }: { notice: Notice }) {
  return (
    <p
      role={notice.kind === "error" ? "alert" : "status"}
      className={
        notice.kind === "error"
          ? "border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
          : "border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2"
      }
    >
      {notice.message}
    </p>
  );
}

function publisherAccessMessage(access: ReturnType<typeof audiobookPublisherAccess>): string {
  if (access.allowed) return "";
  switch (access.reason) {
    case "session-unknown":
      return t("editAudiobookPublisher.accountPermissionsCouldNotBe");
    case "admin-required":
      return t("editAudiobookPublisher.administratorAccessIsRequiredTo");
    case "observe-unknown":
      return t("editAudiobookPublisher.runtimeObserveStateCouldNot");
    case "observe-active":
      return t("editAudiobookPublisher.observeModeIsActivePublisher");
    case "detail-unknown":
      return t("editAudiobookPublisher.audiobookDetailIsLoadingRefreshing");
    case "metadata-unknown":
      return t("editAudiobookPublisher.publisherMetadataIsUnavailableOr");
  }
}

function publisherValidationMessage(reason: "type" | "blank" | "too-long" | "control"): string {
  switch (reason) {
    case "type":
      return t("editAudiobookPublisher.enterAPublisherNameOr");
    case "blank":
      return t("editAudiobookPublisher.publisherCannotBeBlankChoose");
    case "too-long":
      return t("editAudiobookPublisher.useNoMoreThan300");
    case "control":
      return t("editAudiobookPublisher.controlCharactersAreNotAllowed");
  }
}

function isCanonicalDetailPublisher(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const result = validateAudiobookPublisher(value);
  return result.valid && result.value === value;
}

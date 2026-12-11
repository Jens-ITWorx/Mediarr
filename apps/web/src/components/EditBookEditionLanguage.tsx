import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import {
  bookEditionLanguageAccess,
  bookEditionLanguageRequest,
  createBookEditionLanguageChange,
  isBookEditionLanguageResponse,
  isCurrentBookEditionLanguageChange,
  resolveBookEditionLanguage,
  validateBookEditionLanguage,
  type BookEditionLanguageChange,
} from "../lib/book-edition-language.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface EditBookEditionLanguageProps {
  workId: string;
  editionId: string;
  editionLabel: string;
  work: unknown;
  edition: unknown;
  detailReady: boolean;
  refreshWorkDetail: () => Promise<{ isError: boolean }>;
}

type DialogStep = "edit" | "review";
type Notice = { kind: "status" | "error"; message: string };
type LifecycleToken = { generation: number; workId: string; editionId: string };

export function EditBookEditionLanguage(props: EditBookEditionLanguageProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<DialogStep>("edit");
  const [draft, setDraft] = useState("");
  const [draftReady, setDraftReady] = useState(false);
  const [clearLanguage, setClearLanguage] = useState(false);
  const [change, setChange] = useState<BookEditionLanguageChange | null>(null);
  const [pending, setPending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const initializedForOpen = useRef(false);
  const pendingRef = useRef(false);
  const refreshingRef = useRef(false);
  const lifecycleRef = useRef({
    generation: 0,
    mounted: false,
    workId: props.workId,
    editionId: props.editionId,
  });
  const priorIdentityRef = useRef({ workId: props.workId, editionId: props.editionId });
  const languageFieldId = `edition-language-${props.editionId}`;
  const metadataKey = [
    "books",
    "edition-language-metadata",
    props.workId,
    props.editionId,
  ] as const;
  const endpoint = `/books/works/${props.workId}/editions/${props.editionId}/language-metadata`;
  const metadataQuery = useQuery<unknown>({
    queryKey: metadataKey,
    queryFn: () => api<unknown>(endpoint),
    enabled: open,
    retry: false,
    refetchOnWindowFocus: false,
  });

  useLayoutEffect(() => {
    const identityChanged =
      priorIdentityRef.current.workId !== props.workId ||
      priorIdentityRef.current.editionId !== props.editionId;
    priorIdentityRef.current = { workId: props.workId, editionId: props.editionId };
    const generation = lifecycleRef.current.generation + 1;
    lifecycleRef.current = {
      generation,
      mounted: true,
      workId: props.workId,
      editionId: props.editionId,
    };
    if (identityChanged) {
      initializedForOpen.current = false;
      pendingRef.current = false;
      refreshingRef.current = false;
      setOpen(false);
      setStep("edit");
      setDraft("");
      setDraftReady(false);
      setClearLanguage(false);
      setChange(null);
      setPending(false);
      setRefreshing(false);
      setNotice(null);
      setRefreshRequired(false);
    }
    return () => {
      const current = lifecycleRef.current;
      if (current.generation === generation) {
        lifecycleRef.current = { ...current, generation: generation + 1, mounted: false };
      }
    };
  }, [props.workId, props.editionId]);

  function captureLifecycle(): LifecycleToken {
    const current = lifecycleRef.current;
    return { generation: current.generation, workId: current.workId, editionId: current.editionId };
  }

  function isCurrentLifecycle(token: LifecycleToken): boolean {
    const current = lifecycleRef.current;
    return (
      current.mounted &&
      current.generation === token.generation &&
      current.workId === token.workId &&
      current.editionId === token.editionId &&
      props.workId === token.workId &&
      props.editionId === token.editionId
    );
  }

  const { currentAccess: access, authorityPending } = currentFromCache();
  const snapshot =
    open && metadataQuery.isSuccess && !metadataQuery.isFetching && props.detailReady
      ? resolveBookEditionLanguage(
          props.work,
          props.edition,
          metadataQuery.data,
          props.workId,
          props.editionId
        )
      : null;
  const snapshotSignature = snapshot ? JSON.stringify(snapshot) : "";
  const proposedValue = clearLanguage ? null : draft;
  const draftValidation = validateBookEditionLanguage(proposedValue);
  const draftChange = snapshot ? createBookEditionLanguageChange(snapshot, proposedValue) : null;
  const changeStillCurrent = Boolean(
    change &&
    !refreshRequired &&
    access.allowed &&
    metadataQuery.isSuccess &&
    !metadataQuery.isFetching &&
    isCurrentBookEditionLanguageChange(
      props.work,
      props.edition,
      metadataQuery.data,
      props.workId,
      props.editionId,
      change
    )
  );

  useEffect(() => {
    if (!open) {
      initializedForOpen.current = false;
      setDraftReady(false);
      return;
    }
    if (initializedForOpen.current || metadataQuery.isFetching || !snapshot) return;
    setDraft(snapshot.language ?? "");
    setClearLanguage(false);
    setDraftReady(true);
    initializedForOpen.current = true;
  }, [open, metadataQuery.isFetching, snapshotSignature]);

  function currentFromCache() {
    const sessionState = queryClient.getQueryState(["session"]);
    const sessionData = queryClient.getQueryData<unknown>(["session"]);
    const observeState = queryClient.getQueryState(["operations-observe"]);
    const observeData = queryClient.getQueryData<unknown>(["operations-observe"]);
    const detailKey = ["books", "work", props.workId] as const;
    const detailState = queryClient.getQueryState(detailKey);
    const detailData = queryClient.getQueryData<unknown>(detailKey);
    const currentWork = isRecord(detailData) ? detailData.work : undefined;
    const currentEdition = findEdition(currentWork, props.editionId);
    const currentMetadata = queryClient.getQueryData<unknown>(metadataKey);
    const metadataState = queryClient.getQueryState(metadataKey);
    const sessionReady = sessionState?.status === "success" && sessionState.fetchStatus === "idle";
    const observeValue = isRecord(observeData) ? observeData.observe : undefined;
    const observeReady =
      observeState?.status === "success" &&
      observeState.fetchStatus === "idle" &&
      typeof observeValue === "boolean";
    const isAdmin =
      isRecord(sessionData) && isRecord(sessionData.user) && sessionData.user.role === "admin";
    const detailReady =
      detailState?.status === "success" &&
      detailState.fetchStatus === "idle" &&
      isRecord(currentWork) &&
      currentWork.identityId === props.workId;
    const currentAccess = bookEditionLanguageAccess({
      sessionReady,
      isAdmin,
      observeReady,
      observe: observeValue,
      detailReady,
      expectedWorkId: props.workId,
      expectedEditionId: props.editionId,
      work: currentWork,
      edition: currentEdition,
    });
    const currentSnapshot =
      metadataState?.status === "success" && metadataState.fetchStatus === "idle"
        ? resolveBookEditionLanguage(
            currentWork,
            currentEdition,
            currentMetadata,
            props.workId,
            props.editionId
          )
        : null;
    return {
      currentWork,
      currentEdition,
      currentMetadata,
      currentAccess,
      currentSnapshot,
      detailReady,
      authorityPending:
        detailReady &&
        isAdmin &&
        observeValue === false &&
        sessionState?.status === "success" &&
        observeState?.status === "success" &&
        !currentAccess.allowed &&
        (currentAccess.reason === "session-unknown" || currentAccess.reason === "observe-unknown"),
    };
  }

  const refreshLatest = async (
    reason: string,
    token: LifecycleToken = captureLifecycle()
  ): Promise<boolean> => {
    if (!isCurrentLifecycle(token) || refreshingRef.current) return false;
    refreshingRef.current = true;
    setRefreshing(true);
    setRefreshRequired(true);
    setStep("edit");
    setChange(null);
    setNotice({
      kind: "status",
      message: t("editBookEditionLanguage.loadingTheCurrentWorkAnd", { reason }),
    });
    try {
      const [detailResult, metadataResult] = await Promise.all([
        props.refreshWorkDetail(),
        metadataQuery.refetch(),
        queryClient.refetchQueries({ queryKey: ["session"], exact: true, type: "active" }),
        queryClient.refetchQueries({
          queryKey: ["operations-observe"],
          exact: true,
          type: "active",
        }),
      ]);
      if (!isCurrentLifecycle(token)) return false;
      const current = currentFromCache();
      if (
        detailResult.isError ||
        metadataResult.isError ||
        !current.currentAccess.allowed ||
        !current.currentSnapshot
      ) {
        setRefreshRequired(true);
        setNotice({
          kind: "error",
          message:
            t("editBookEditionLanguage.theLatestWorkDetailPermissions"),
        });
        return false;
      }
      setRefreshRequired(false);
      setNotice({
        kind: "status",
        message: t("editBookEditionLanguage.theLatestEditionLanguageIs", { reason }),
      });
      return true;
    } catch {
      if (!isCurrentLifecycle(token)) return false;
      setRefreshRequired(true);
      setNotice({
        kind: "error",
        message:
          t("editBookEditionLanguage.theLatestWorkDetailOr"),
      });
      return false;
    } finally {
      if (isCurrentLifecycle(token)) {
        refreshingRef.current = false;
        setRefreshing(false);
      }
    }
  };

  const handleSave = async () => {
    const token = captureLifecycle();
    if (!isCurrentLifecycle(token)) return;
    if (!change || pendingRef.current || refreshingRef.current || refreshRequired) return;
    const firstCheck = currentFromCache();
    const currentChange = isCurrentBookEditionLanguageChange(
      firstCheck.currentWork,
      firstCheck.currentEdition,
      firstCheck.currentMetadata,
      props.workId,
      props.editionId,
      change
    );
    const request = bookEditionLanguageRequest(change);
    if (
      !firstCheck.currentAccess.allowed ||
      !firstCheck.currentSnapshot ||
      !currentChange ||
      !request
    ) {
      await refreshLatest(
        t("residual.the_reviewed_edition_identity_permissions_or_languag_c510e3"),
        token
      );
      return;
    }

    pendingRef.current = true;
    setPending(true);
    setNotice({ kind: "status", message: t("editBookEditionLanguage.savingEditionLanguage") });
    try {
      // Force fresh permission reads while the single-flight fence is held, then recheck the
      // current parent/detail and Edition metadata snapshots before PUT.
      await Promise.all([
        queryClient.refetchQueries({ queryKey: ["session"], exact: true, type: "active" }),
        queryClient.refetchQueries({
          queryKey: ["operations-observe"],
          exact: true,
          type: "active",
        }),
      ]);
      if (!isCurrentLifecycle(token)) return;
      const preflight = currentFromCache();
      if (
        !isCurrentLifecycle(token) ||
        !preflight.currentAccess.allowed ||
        !preflight.currentSnapshot ||
        !isCurrentBookEditionLanguageChange(
          preflight.currentWork,
          preflight.currentEdition,
          preflight.currentMetadata,
          props.workId,
          props.editionId,
          change
        )
      ) {
        await refreshLatest(
          t("residual.the_edition_or_authorization_state_changed_before_th_5da3df"),
          token
        );
        return;
      }

      if (!isCurrentLifecycle(token)) return;
      const result = await api<unknown>(endpoint, {
        method: "PUT",
        body: JSON.stringify(request),
      });
      if (!isCurrentLifecycle(token)) return;
      await Promise.all([
        queryClient.refetchQueries({ queryKey: ["session"], exact: true, type: "active" }),
        queryClient.refetchQueries({
          queryKey: ["operations-observe"],
          exact: true,
          type: "active",
        }),
      ]);
      if (!isCurrentLifecycle(token)) return;
      if (!currentFromCache().currentAccess.allowed) {
        await refreshLatest(
          t("residual.the_save_response_arrived_while_authorization_or_cur_cacb72"),
          token
        );
        return;
      }
      if (!isBookEditionLanguageResponse(result, change)) {
        await refreshLatest(
          t("residual.the_server_response_did_not_match_the_reviewed_editi_e37f2c"),
          token
        );
        return;
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["books"], refetchType: "none" }),
        queryClient.invalidateQueries({ queryKey: ["wanted"], refetchType: "none" }),
      ]);
      if (!isCurrentLifecycle(token)) return;
      if (!currentFromCache().currentAccess.allowed) {
        await refreshLatest(
          t("residual.authorization_or_current_work_state_changed_after_th_611edd"),
          token
        );
        return;
      }
      const refreshed = await refreshLatest(t("residual.the_language_save_was_acknowledged_92a0a8"), token);
      if (!isCurrentLifecycle(token)) return;
      const verified = currentFromCache();
      if (
        !refreshed ||
        !verified.currentAccess.allowed ||
        verified.currentSnapshot?.language !== change.changes.language ||
        verified.currentSnapshot.field.sourceProvider !== "manual" ||
        verified.currentSnapshot.field.locked !== true
      ) {
        setRefreshRequired(true);
        setNotice({
          kind: "error",
          message:
            t("editBookEditionLanguage.theSaveResponseWasReceived"),
        });
        return;
      }
      setNotice({ kind: "status", message: t("editBookEditionLanguage.editionLanguageUpdated") });
      setOpen(false);
      setChange(null);
    } catch (error) {
      const message =
        error instanceof ApiRequestError && error.status === 409
          ? t("editBookEditionLanguage.theEditionChangedAfterReview")
          : t("editBookEditionLanguage.theEditionLanguageSaveDid");
      if (!isCurrentLifecycle(token)) return;
      await refreshLatest(message, token);
    } finally {
      if (isCurrentLifecycle(token)) {
        pendingRef.current = false;
        setPending(false);
      }
    }
  };

  const closeDialog = () => {
    if (pendingRef.current || refreshingRef.current) return;
    setOpen(false);
    setChange(null);
    setNotice(null);
    setRefreshRequired(false);
  };

  const beginEdit = () => {
    if (!access.allowed || pendingRef.current || refreshingRef.current) return;
    initializedForOpen.current = false;
    setDraftReady(false);
    setDraft("");
    setClearLanguage(false);
    setChange(null);
    setStep("edit");
    setNotice(null);
    setRefreshRequired(false);
    setOpen(true);
  };

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!open || event.key !== "Tab") return;
    const dialog =
      event.target instanceof HTMLElement ? event.target.closest('[role="dialog"]') : null;
    if (!dialog) return;
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])'
      )
    ).filter((element) => !element.hidden && element.getAttribute("aria-hidden") !== "true");
    if (!focusable.length) {
      event.preventDefault();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (!first || !last) return;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    } else if (!focusable.includes(document.activeElement as HTMLElement)) {
      event.preventDefault();
      first.focus();
    }
  };

  const accessMessage = getAccessMessage(access);
  const kind = isRecord(props.edition) ? props.edition.kind : null;
  const isEbook = kind === "ebook";
  const buttonMessage = !isEbook
    ? kind === "audiobook" || kind === "print-ref"
      ? t("editBookEditionLanguage.onlyEbookEditionLanguageCan")
      : t("editBookEditionLanguage.editionKindIsUnknownLanguage")
    : accessMessage;
  const currentLanguage = snapshot?.language ?? null;
  const currentLabel = change ? change.reviewed.language : currentLanguage;
  const saveCurrentFromCache = change
    ? (() => {
        const current = currentFromCache();
        return (
          current.currentAccess.allowed &&
          isCurrentBookEditionLanguageChange(
            current.currentWork,
            current.currentEdition,
            current.currentMetadata,
            props.workId,
            props.editionId,
            change
          )
        );
      })()
    : false;
  const busy = pending || refreshing;

  const actionSnapshot = useRef<typeof snapshot | null>(null);
  useEffect(() => { if (snapshot) actionSnapshot.current = snapshot; }, [snapshot]);
  const actionBase = snapshot ?? actionSnapshot.current;
  const actionsDirty = draftReady && !!actionBase && (clearLanguage || draft !== (actionBase.language ?? ""));
  const footerActions = step === "edit" ? (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={pending} label={t("editBookEditionLanguage.editEditionLanguage")} className="flex flex-wrap items-center justify-between gap-2">
                    <Button variant="secondary" disabled={busy} onClick={closeDialog}>{t("editBookEditionLanguage.cancel")}</Button>
                    <Button
                      variant="primary"
                      disabled={
                        busy ||
                        !draftReady ||
                        refreshRequired ||
                        !access.allowed ||
                        !snapshot ||
                        !draftValidation.valid ||
                        !draftChange ||
                        metadataQuery.isFetching
                      }
                      onClick={() => {
                        if (!draftChange || !access.allowed || refreshRequired || busy) return;
                        const current = currentFromCache();
                        if (
                          !current.currentAccess.allowed ||
                          !current.currentSnapshot ||
                          !isCurrentBookEditionLanguageChange(
                            current.currentWork,
                            current.currentEdition,
                            current.currentMetadata,
                            props.workId,
                            props.editionId,
                            draftChange
                          )
                        ) {
                          void refreshLatest(
                            t("residual.the_edition_changed_while_you_were_editing_no_change_3af5ae")
                          );
                          return;
                        }
                        setChange(draftChange);
                        setStep("review");
                        setNotice(null);
                      }}
                    >{t("editBookEditionLanguage.reviewChange")}</Button>

    </DirtyFormActions>
  ) : (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={pending} label={t("editBookEditionLanguage.editEditionLanguage")} className="flex flex-wrap items-center justify-between gap-2">
                    <Button variant="secondary" disabled={busy} onClick={closeDialog}>{t("editBookEditionLanguage.cancel")}</Button>
                    <Button
                      variant="secondary"
                      disabled={busy || refreshRequired}
                      onClick={() => setStep("edit")}
                    >{t("editBookEditionLanguage.editDraft")}</Button>
                    <Button
                      variant="primary"
                      disabled={
                        busy ||
                        !draftReady ||
                        refreshRequired ||
                        !access.allowed ||
                        !change ||
                        !changeStillCurrent ||
                        !saveCurrentFromCache ||
                        metadataQuery.isFetching
                      }
                      onClick={() => void handleSave()}
                    >
                      {pending ? t("editBookEditionLanguage.saving") : t("editBookEditionLanguage.saveEditionLanguage")}
                    </Button>

    </DirtyFormActions>
  );
    return (
    <div onKeyDownCapture={handleDialogKeyDown} className="min-w-0">
      {isEbook ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            aria-label={t("editBookEditionLanguage.editEditionLanguageFor", { editionLabel: props.editionLabel })}
            disabled={!access.allowed || busy}
            focusableWhenDisabled={authorityPending}
            title={buttonMessage ?? undefined}
            onClick={beginEdit}
          >{t("editBookEditionLanguage.editEditionLanguage")}</Button>
          {!access.allowed && accessMessage && (
            <span role="status" className="text-meta text-ink-2">
              {accessMessage}
            </span>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            disabled
            title={buttonMessage ?? undefined}
            aria-label={t("editBookEditionLanguage.editionLanguageEditingUnavailableFor", { editionLabel: props.editionLabel })}
          >{t("editBookEditionLanguage.languageEditingUnavailable")}</Button>
          {kind !== "audiobook" && kind !== "print-ref" && (
            <span role="alert" className="text-meta text-danger">
              {buttonMessage}
            </span>
          )}
        </div>
      )}
      {notice && !open && (
        <p
          role={notice.kind === "error" ? "alert" : "status"}
          className={
            notice.kind === "error" ? "mt-1 text-meta text-danger" : "mt-1 text-meta text-ink-2"
          }
        >
          {notice.message}
        </p>
      )}
      <WorkspaceDialog
        footer={footerActions} footerActive={actionsDirty}
        open={open}
        onClose={closeDialog}
        title={t("editBookEditionLanguage.editEbookEditionLanguage")}
        description={t("editBookEditionLanguage.reviewChangesFor", { editionLabel: props.editionLabel })}
        width="lg"
      >
        <div className="grid gap-4">
          <p className="text-ui text-ink-2">{t("editBookEditionLanguage.enterALanguageTagSuch")}<span className="text-ink">{t("editBookEditionLanguage.en")}</span>,{" "}
            <span className="text-ink">{t("editBookEditionLanguage.eng")}</span>{t("editBookEditionLanguage.or")}
            <span className="text-ink">{t("editBookEditionLanguage.nlBe")}</span>{t("editBookEditionLanguage.thisIsNotARegistry")}</p>
          {!access.allowed && (
            <p
              role="alert"
              className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
            >
              {accessMessage ??
                t("editBookEditionLanguage.currentAuthorizationOrObserveState")}
            </p>
          )}
          {metadataQuery.isPending && (
            <p role="status" className="text-meta text-ink-2">{t("editBookEditionLanguage.loadingCurrentEditionLanguage")}</p>
          )}
          {metadataQuery.isError && !refreshRequired && (
            <div
              role="alert"
              className="grid gap-2 border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
            >
              <p>{t("editBookEditionLanguage.currentEditionLanguageCouldNot")}</p>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => void metadataQuery.refetch()}
              >{t("editBookEditionLanguage.retryLanguageMetadataLoad")}</Button>
            </div>
          )}
          {metadataQuery.isSuccess && !metadataQuery.isFetching && !snapshot && (
            <div
              role="alert"
              className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
            >{t("editBookEditionLanguage.editionIdentityEbookKindCurrent", { value: draftReady ? t("editBookEditionLanguage.yourDraftIsRetainedAnd") : t("editBookEditionLanguage.refreshDetailBeforeEditing") })}
            </div>
          )}
          {draftReady && !snapshot && step === "edit" && (
            <div className="grid gap-3">
              <label
                htmlFor={languageFieldId}
                className="grid gap-1.5 text-ui font-medium text-ink-2"
              >{t("editBookEditionLanguage.retainedEditionLanguageDraft")}<TextInput
                  id={languageFieldId}
                  aria-label={t("editBookEditionLanguage.editionLanguageFor", { editionLabel: props.editionLabel })}
                  value={draft}
                  disabled
                  readOnly
                />
              </label>
              {clearLanguage && (
                <p className="text-meta text-ink-2">{t("editBookEditionLanguage.clearEditionLanguageIsSelected")}</p>
              )}
              {notice && open && <NoticeMessage notice={notice} />}
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => void refreshLatest(t("residual.refresh_requested_9b0512"))}
              >{t("editBookEditionLanguage.retryWorkAndEditionRefresh")}</Button>
            </div>
          )}
          {metadataQuery.isSuccess && !metadataQuery.isFetching && !snapshot && !draftReady && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void refreshLatest(t("residual.refresh_requested_9b0512"))}
            >{t("editBookEditionLanguage.retryWorkAndEditionRefresh")}</Button>
          )}
          {snapshot && (
            <>
              <div className="grid gap-1 rounded-control border border-rule bg-shell px-3 py-2 text-meta">
                <p>{t("editBookEditionLanguage.currentEditionLanguage")}
                  <span className="font-medium text-ink">
                    {snapshot.language ?? t("editBookEditionLanguage.none")}
                  </span>
                </p>
                <p className="text-ink-2">{t("editBookEditionLanguage.fieldValue", { value: snapshot.field.value ?? t("editBookEditionName.none"), value2: snapshot.field.sourceProvider === "manual" ? t("editBookEditionLanguage.manualSource") : t("editBookEditionLanguage.sourceUnknownBeforeEdit"), value3: snapshot.field.locked ? t("editBookEditionLanguage.locked") : t("editBookEditionLanguage.unlocked") })}
                </p>
              </div>
              {step === "edit" ? (
                <>
                  <label
                    htmlFor={languageFieldId}
                    className="grid gap-1.5 text-ui font-medium text-ink-2"
                  >{t("editBookEditionLanguage.editionLanguage")}<TextInput
                      id={languageFieldId}
                      aria-label={t("editBookEditionLanguage.editionLanguageFor", { editionLabel: props.editionLabel })}
                      value={draft}
                      disabled={
                        !draftReady || busy || clearLanguage || refreshRequired || !access.allowed
                      }
                      onChange={(event) => setDraft(event.currentTarget.value)}
                    />
                    {!clearLanguage && draft && draftValidation.valid === false && (
                      <span role="alert" className="text-meta font-normal text-danger">
                        {getValidationMessage(draftValidation.reason)}
                      </span>
                    )}
                    {!clearLanguage && !draft.trim() && (
                      <span className="text-meta font-normal text-ink-2">{t("editBookEditionLanguage.leaveBlankToMakeNo")}</span>
                    )}
                  </label>
                  <label className="flex min-h-11 items-center gap-2 text-meta text-ink-2">
                    <input
                      type="checkbox"
                      checked={clearLanguage}
                      disabled={!draftReady || busy || refreshRequired || !access.allowed}
                      onChange={(event) => setClearLanguage(event.currentTarget.checked)}
                      aria-label={t("editBookEditionLanguage.clearEditionLanguage")}
                    />{t("editBookEditionLanguage.clearEditionLanguageSaveExplicit")}</label>
                  {clearLanguage && (
                    <p className="text-meta text-ink-2">{t("editBookEditionLanguage.theSavedValueWillBe")}</p>
                  )}
                  {notice && open && <NoticeMessage notice={notice} />}
                  {refreshRequired && (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void refreshLatest(t("residual.refresh_requested_9b0512"))}
                    >{t("editBookEditionLanguage.retryWorkAndEditionRefresh")}</Button>
                  )}

                </>
              ) : (
                <>
                  <div className="grid gap-2 rounded-control border border-accent/40 bg-accent/5 p-3 text-ui">
                    <p className="font-medium text-ink">{t("editBookEditionLanguage.reviewThisExactLanguageChange")}</p>
                    <p className="break-words text-ink-2">
                      {currentLabel ?? t("editBookEditionLanguage.noEditionLanguage")}
                    </p>
                    <p aria-hidden="true" className="text-center text-ink-3">
                      ↓
                    </p>
                    <p className="break-words font-medium text-ink">
                      {change?.changes.language ?? t("editBookEditionLanguage.noEditionLanguage")}
                    </p>
                    <p className="text-ink-2">{t("editBookEditionLanguage.thisStoresAManualEdition")}</p>
                  </div>
                  {(!changeStillCurrent || !saveCurrentFromCache || refreshRequired) && (
                    <p
                      role="alert"
                      className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
                    >{t("editBookEditionLanguage.theReviewedEditionOrAuthorization")}</p>
                  )}
                  {notice && open && <NoticeMessage notice={notice} />}
                  {refreshRequired && (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() => void refreshLatest(t("residual.refresh_requested_9b0512"))}
                    >{t("editBookEditionLanguage.retryWorkAndEditionRefresh")}</Button>
                  )}

                </>
              )}
            </>
          )}
          {pending && (
            <p role="status" className="text-meta text-ink-2">{t("editBookEditionLanguage.savingEditionLanguageKeepThis")}</p>
          )}
          {refreshing && (
            <p role="status" className="text-meta text-ink-2">{t("editBookEditionLanguage.refreshingWorkAndEditionLanguage")}</p>
          )}
        </div>
      </WorkspaceDialog>
    </div>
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

function getAccessMessage(access: ReturnType<typeof bookEditionLanguageAccess>): string | null {
  if (access.allowed) return null;
  switch (access.reason) {
    case "session-unknown":
      return t("editBookEditionLanguage.accountPermissionsCouldNotBe");
    case "admin-required":
      return t("editBookEditionLanguage.administratorAccessIsRequiredTo");
    case "observe-unknown":
      return t("editBookEditionLanguage.observeStateCouldNotBe");
    case "observe-active":
      return t("editBookEditionLanguage.observeIsActiveEditionLanguage");
    case "detail-unknown":
      return t("editBookEditionLanguage.workDetailIsLoadingRefreshing");
    case "edition-unknown":
      return t("editBookEditionLanguage.theCurrentEbookEditionIdentity");
  }
}

function getValidationMessage(
  reason: "type" | "blank" | "too-long" | "control" | "grammar"
): string {
  switch (reason) {
    case "type":
      return t("editBookEditionLanguage.enterALanguageTagOr");
    case "blank":
      return t("editBookEditionLanguage.theLanguageCannotBeBlank");
    case "too-long":
      return t("editBookEditionLanguage.useNoMoreThan35");
    case "control":
      return t("editBookEditionLanguage.controlCharactersAreNotAllowed");
    case "grammar":
      return t("editBookEditionLanguage.useALanguageTagSuch");
  }
}

function findEdition(work: unknown, editionId: string): unknown {
  if (!isRecord(work) || !Array.isArray(work.editions)) return undefined;
  return work.editions.find((edition) => isRecord(edition) && edition.id === editionId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import {
  bookEditionNameAccess,
  bookEditionNameRequest,
  createBookEditionNameChange,
  isBookEditionNameResponse,
  isCurrentBookEditionNameChange,
  resolveBookEditionName,
  validateBookEditionName,
  type BookEditionNameChange,
} from "../lib/book-edition-name.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { Button, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface EditBookEditionNameProps {
  workId: string;
  editionId: string;
  editionLabel: string;
  work: unknown;
  edition: unknown;
  detailReady: boolean;
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  refreshWorkDetail: () => Promise<{ isError: boolean }>;
}

type DialogStep = "edit" | "review";

export function EditBookEditionName(props: EditBookEditionNameProps) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<DialogStep>("edit");
  const [draft, setDraft] = useState("");
  const [draftReady, setDraftReady] = useState(false);
  const [clearName, setClearName] = useState(false);
  const [change, setChange] = useState<BookEditionNameChange | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ kind: "status" | "error"; message: string } | null>(null);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const initializedForOpen = useRef(false);
  const pendingRef = useRef(false);
  const nameFieldId = `edition-name-${props.editionId}`;
  const metadataKey = ["books", "edition-metadata", props.workId, props.editionId] as const;
  const endpoint = `/books/works/${props.workId}/editions/${props.editionId}/metadata`;
  const metadataQuery = useQuery<unknown>({
    queryKey: metadataKey,
    queryFn: () => api<unknown>(endpoint),
    enabled: open,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const access = bookEditionNameAccess({
    sessionReady: props.sessionReady,
    isAdmin: props.isAdmin,
    observeReady: props.observeReady,
    observe: props.observe,
    detailReady: props.detailReady,
    expectedWorkId: props.workId,
    expectedEditionId: props.editionId,
    work: props.work,
    edition: props.edition,
  });
  const snapshot =
    open && metadataQuery.isSuccess && !metadataQuery.isFetching && props.detailReady
      ? resolveBookEditionName(
          props.work,
          props.edition,
          metadataQuery.data,
          props.workId,
          props.editionId
        )
      : null;
  const snapshotSignature = snapshot ? JSON.stringify(snapshot) : "";
  // A background authority read pauses review/save, not an already initialized local draft.
  // Known role/Observe denial stays read-only; neither state grants a write capability.
  const localDraftWhileChecking =
    Boolean(snapshot) &&
    draftReady &&
    !access.allowed &&
    (access.reason === "session-unknown" || access.reason === "observe-unknown") &&
    props.isAdmin &&
    props.observe === false;
  const proposedValue = clearName ? null : draft;
  const draftValidation = validateBookEditionName(proposedValue);
  const draftChange = snapshot ? createBookEditionNameChange(snapshot, proposedValue) : null;
  const changeStillCurrent = Boolean(
    change &&
    !refreshRequired &&
    access.allowed &&
    metadataQuery.isSuccess &&
    !metadataQuery.isFetching &&
    isCurrentBookEditionNameChange(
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
    setDraft(snapshot.editionName ?? "");
    setClearName(false);
    setDraftReady(true);
    initializedForOpen.current = true;
  }, [open, metadataQuery.isFetching, snapshotSignature]);

  const currentFromCache = () => {
    const detail = queryClient.getQueryData<unknown>(["books", "work", props.workId]);
    const currentWork = isRecord(detail) ? detail.work : undefined;
    const currentEdition = findEdition(currentWork, props.editionId);
    const detailState = queryClient.getQueryState(["books", "work", props.workId]);
    const currentMetadata = queryClient.getQueryData<unknown>(metadataKey);
    const currentDetailReady =
      detailState?.status === "success" && detailState.fetchStatus === "idle";
    const currentAccess = bookEditionNameAccess({
      sessionReady: props.sessionReady,
      isAdmin: props.isAdmin,
      observeReady: props.observeReady,
      observe: props.observe,
      detailReady: currentDetailReady,
      expectedWorkId: props.workId,
      expectedEditionId: props.editionId,
      work: currentWork,
      edition: currentEdition,
    });
    return {
      currentWork,
      currentEdition,
      currentMetadata,
      currentAccess,
      currentDetailReady,
    };
  };

  const refreshLatest = async (reason: string) => {
    setRefreshRequired(true);
    setStep("edit");
    setChange(null);
    setNotice({ kind: "status", message: t("editBookEditionName.loadingTheCurrentEditionAnd", { reason }) });
    const [detailResult, metadataResult] = await Promise.all([
      props.refreshWorkDetail(),
      metadataQuery.refetch(),
    ]);
    const current = currentFromCache();
    const refreshedSnapshot = resolveBookEditionName(
      current.currentWork,
      current.currentEdition,
      current.currentMetadata,
      props.workId,
      props.editionId
    );
    if (
      detailResult.isError ||
      metadataResult.isError ||
      !current.currentDetailReady ||
      !refreshedSnapshot
    ) {
      setRefreshRequired(true);
      setNotice({
        kind: "error",
        message:
          t("editBookEditionName.theLatestWorkDetailOr"),
      });
      return;
    }
    setRefreshRequired(false);
    setNotice({
      kind: "status",
      message: t("editBookEditionName.theLatestEditionStateIs", { reason }),
    });
  };

  const handleSave = async () => {
    if (!change || pendingRef.current || refreshRequired) return;
    const current = currentFromCache();
    const currentChange = isCurrentBookEditionNameChange(
      current.currentWork,
      current.currentEdition,
      current.currentMetadata,
      props.workId,
      props.editionId,
      change
    );
    const request = bookEditionNameRequest(change);
    if (!current.currentAccess.allowed || !currentChange || !request) {
      await refreshLatest(
        t("residual.the_reviewed_edition_identity_or_metadata_changed_be_ff004c")
      );
      return;
    }

    pendingRef.current = true;
    setPending(true);
    setNotice({ kind: "status", message: t("editBookEditionName.savingEditionName") });
    try {
      const result = await api<unknown>(endpoint, {
        method: "PUT",
        body: JSON.stringify(request),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["books"] }),
        queryClient.invalidateQueries({ queryKey: ["wanted"] }),
      ]);
      if (!isBookEditionNameResponse(result, change)) {
        await refreshLatest(
          t("residual.the_server_response_did_not_match_the_reviewed_editi_34fd06")
        );
        return;
      }
      setNotice({ kind: "status", message: t("editBookEditionName.editionNameUpdated") });
      setOpen(false);
      setChange(null);
    } catch (error) {
      const message =
        error instanceof ApiRequestError && error.status === 409
          ? t("editBookEditionName.theEditionChangedAfterReview")
          : t("editBookEditionName.theEditionNameSaveDid");
      await refreshLatest(message);
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  };

  const closeDialog = () => {
    if (pendingRef.current) return;
    setOpen(false);
    setChange(null);
    setNotice(null);
    setRefreshRequired(false);
  };

  const beginEdit = () => {
    if (!access.allowed || pendingRef.current) return;
    initializedForOpen.current = false;
    setDraftReady(false);
    setDraft("");
    setClearName(false);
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
      ? t("editBookEditionName.onlyEbookEditionNamesCan")
      : t("editBookEditionName.editionKindIsUnknownName")
    : accessMessage;
  const currentEditionName = snapshot?.editionName ?? null;
  const currentLabel = change ? change.reviewed.editionName : currentEditionName;
  const saveCurrentFromCache = change
    ? (() => {
        const current = currentFromCache();
        return (
          current.currentAccess.allowed &&
          isCurrentBookEditionNameChange(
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

  const actionSnapshot = useRef<typeof snapshot | null>(null);
  useEffect(() => { if (snapshot) actionSnapshot.current = snapshot; }, [snapshot]);
  const actionBase = snapshot ?? actionSnapshot.current;
  const actionsDirty = draftReady && !!actionBase && (clearName || draft !== (actionBase.editionName ?? ""));
  const footerActions = step === "edit" ? (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={pending} label={t("editBookEditionName.editEbookEditionName")} className="flex flex-wrap items-center justify-between gap-2">
                    <Button variant="secondary" disabled={pending} onClick={closeDialog}>{t("editBookEditionName.cancel")}</Button>
                    <Button
                      variant="primary"
                      disabled={
                        pending ||
                        !draftReady ||
                        refreshRequired ||
                        !access.allowed ||
                        !snapshot ||
                        !draftValidation.valid ||
                        !draftChange ||
                        metadataQuery.isFetching
                      }
                      onClick={() => {
                        if (
                          !draftChange ||
                          !access.allowed ||
                          refreshRequired ||
                          pendingRef.current
                        )
                          return;
                        const current = currentFromCache();
                        if (
                          !current.currentAccess.allowed ||
                          !isCurrentBookEditionNameChange(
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
                    >{t("editBookEditionName.reviewChange")}</Button>

    </DirtyFormActions>
  ) : (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={pending} label={t("editBookEditionName.editEbookEditionName")} className="flex flex-wrap items-center justify-between gap-2">
                    <Button variant="secondary" disabled={pending} onClick={closeDialog}>{t("editBookEditionName.cancel")}</Button>
                    <Button
                      variant="secondary"
                      disabled={pending || refreshRequired}
                      onClick={() => setStep("edit")}
                    >{t("editBookEditionName.editDraft")}</Button>
                    <Button
                      variant="primary"
                      disabled={
                        pending ||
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
                      {pending ? t("editBookEditionName.saving") : t("editBookEditionName.saveEditionName")}
                    </Button>

    </DirtyFormActions>
  );
    return (
    <div onKeyDownCapture={handleDialogKeyDown} className="min-w-0">
      {isEbook ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            aria-label={t("editBookEditionName.editEditionNameFor", { editionLabel: props.editionLabel })}
            disabled={!access.allowed || pending}
            focusableWhenDisabled={
              props.detailReady &&
              props.isAdmin &&
              props.observe === false &&
              queryClient.getQueryState(["session"])?.status === "success" &&
              queryClient.getQueryState(["operations-observe"])?.status === "success" &&
              !access.allowed &&
              (access.reason === "session-unknown" ||
                access.reason === "observe-unknown")
            }
            title={buttonMessage ?? undefined}
            onClick={beginEdit}
          >{t("editBookEditionName.editName")}</Button>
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
            aria-label={t("editBookEditionName.editionNameEditingUnavailableFor", { editionLabel: props.editionLabel })}
          >{t("editBookEditionName.nameEditingUnavailable")}</Button>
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
        title={t("editBookEditionName.editEbookEditionName")}
        description={t("editBookEditionName.thisEditsOneNameField")}
        width="lg"
      >
        <div className="grid gap-4">
          <p className="text-ui text-ink-2">
            {t("editBookEditionName.isbnAndLanguageRemainUnchanged", { editionLabel: props.editionLabel })}</p>
          {!access.allowed && (
            <p
              role="alert"
              className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
            >
              {localDraftWhileChecking
                ? t("editBookEditionName.currentAccountPermissionsOrObserve")
                : (accessMessage ??
                  t("editBookEditionName.currentAuthorizationOrObserveState"))}
            </p>
          )}
          {metadataQuery.isPending && (
            <p role="status" className="text-meta text-ink-2">{t("editBookEditionName.loadingCurrentEditionMetadata")}</p>
          )}
          {metadataQuery.isError && !refreshRequired && (
            <div
              role="alert"
              className="grid gap-2 border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
            >
              <p>{t("editBookEditionName.currentEditionMetadataCouldNot")}</p>
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() => void metadataQuery.refetch()}
              >{t("editBookEditionName.retryMetadataLoad")}</Button>
            </div>
          )}
          {metadataQuery.isSuccess && !metadataQuery.isFetching && !snapshot && (
            <div
              role="alert"
              className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
            >{t("editBookEditionName.editionIdentityKindCurrentName", { value: draftReady ? t("editBookEditionName.yourDraftIsRetainedAnd") : t("editBookEditionName.refreshDetailBeforeEditing") })}
            </div>
          )}
          {draftReady && !snapshot && step === "edit" && (
            <div className="grid gap-3">
              <label
                htmlFor={nameFieldId}
                className="grid gap-1.5 text-ui font-medium text-ink-2"
              >{t("editBookEditionName.retainedEditionNameDraft")}<TextInput
                  id={nameFieldId}
                  aria-label={t("editBookEditionName.editionNameFor", { editionLabel: props.editionLabel })}
                  value={draft}
                  maxLength={300}
                  disabled
                  readOnly
                />
              </label>
              {clearName && (
                <p className="text-meta text-ink-2">{t("editBookEditionName.clearEditionNameIsSelected")}</p>
              )}
              {notice && open && (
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
              )}
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() => void refreshLatest(t("residual.refresh_requested_9b0512"))}
              >{t("editBookEditionName.retryWorkAndEditionRefresh")}</Button>
            </div>
          )}
          {metadataQuery.isSuccess && !metadataQuery.isFetching && !snapshot && !draftReady && (
            <Button
              variant="secondary"
              disabled={pending}
              onClick={() => void refreshLatest(t("residual.refresh_requested_9b0512"))}
            >{t("editBookEditionName.retryWorkAndEditionRefresh")}</Button>
          )}
          {snapshot && (
            <>
              <div className="grid gap-1 rounded-control border border-rule bg-shell px-3 py-2 text-meta">
                <p>{t("editBookEditionName.currentEditionName")}
                  <span className="font-medium text-ink">{snapshot.editionName ?? t("editBookEditionName.none")}</span>
                </p>
                <p className="text-ink-2">{t("editBookEditionName.fieldValue", { value: snapshot.field.value ?? t("editBookEditionName.none"), value2: snapshot.field.sourceProvider === "manual" ? t("editBookEditionName.manualSource") : t("editBookEditionName.sourceUnknownBeforeEdit"), value3: snapshot.field.locked ? t("editBookEditionName.locked") : t("editBookEditionName.unlocked") })}
                </p>
              </div>
              {step === "edit" ? (
                <>
                  <label
                    htmlFor={nameFieldId}
                    className="grid gap-1.5 text-ui font-medium text-ink-2"
                  >{t("editBookEditionName.editionName")}<TextInput
                      id={nameFieldId}
                      aria-label={t("editBookEditionName.editionNameFor", { editionLabel: props.editionLabel })}
                      value={draft}
                      maxLength={300}
                      disabled={!draftReady || pending || clearName || refreshRequired}
                      readOnly={!access.allowed && !localDraftWhileChecking}
                      onChange={(event) => setDraft(event.currentTarget.value)}
                    />
                    {!clearName && draft.length > 300 && (
                      <span role="alert" className="text-meta font-normal text-danger">{t("editBookEditionName.useNoMoreThan300")}</span>
                    )}
                    {!clearName && draftValidation.valid === false && (
                      <span role="alert" className="text-meta font-normal text-danger">
                        {getValidationMessage(draftValidation.reason)}
                      </span>
                    )}
                  </label>
                  <label className="flex min-h-11 items-center gap-2 text-meta text-ink-2">
                    <input
                      type="checkbox"
                      checked={clearName}
                      disabled={!draftReady || pending || refreshRequired || !access.allowed}
                      onChange={(event) => setClearName(event.currentTarget.checked)}
                      aria-label={t("editBookEditionName.clearEditionName")}
                    />{t("editBookEditionName.clearEditionNameSaveExplicit")}</label>
                  {clearName && (
                    <p className="text-meta text-ink-2">{t("editBookEditionName.theSavedValueWillBe")}</p>
                  )}
                  {notice && open && (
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
                  )}
                  {refreshRequired && (
                    <Button
                      variant="secondary"
                      disabled={pending}
                      onClick={() => void refreshLatest(t("residual.refresh_requested_9b0512"))}
                    >{t("editBookEditionName.retryWorkAndEditionRefresh")}</Button>
                  )}

                </>
              ) : (
                <>
                  <div className="grid gap-2 rounded-control border border-accent/40 bg-accent/5 p-3 text-ui">
                    <p className="font-medium text-ink">{t("editBookEditionName.reviewThisExactChange")}</p>
                    <p className="break-words text-ink-2">{currentLabel ?? t("editBookEditionName.noEditionName")}</p>
                    <p aria-hidden="true" className="text-center text-ink-3">
                      ↓
                    </p>
                    <p className="break-words font-medium text-ink">
                      {change?.changes.editionName ?? t("editBookEditionName.noEditionName")}
                    </p>
                    <p className="text-ink-2">{t("editBookEditionName.thisChangesOnlyTheEdition")}</p>
                  </div>
                  {(!changeStillCurrent || !saveCurrentFromCache || refreshRequired) && (
                    <p
                      role="alert"
                      className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
                    >{t("editBookEditionName.theReviewedEditionOrAuthorization")}</p>
                  )}
                  {notice && open && (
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
                  )}
                  {refreshRequired && (
                    <Button
                      variant="secondary"
                      disabled={pending}
                      onClick={() => void refreshLatest(t("residual.refresh_requested_9b0512"))}
                    >{t("editBookEditionName.retryWorkAndEditionRefresh")}</Button>
                  )}

                </>
              )}
            </>
          )}
          {pending && (
            <p role="status" className="text-meta text-ink-2">{t("editBookEditionName.savingEditionNameKeepThis")}</p>
          )}
        </div>
      </WorkspaceDialog>
    </div>
  );
}

function getAccessMessage(access: ReturnType<typeof bookEditionNameAccess>): string | null {
  if (access.allowed) return null;
  switch (access.reason) {
    case "session-unknown":
      return t("editBookEditionName.accountPermissionsCouldNotBe");
    case "admin-required":
      return t("editBookEditionName.administratorAccessIsRequiredTo");
    case "observe-unknown":
      return t("editBookEditionName.observeStateCouldNotBe");
    case "observe-active":
      return t("editBookEditionName.observeIsActiveEditionNames");
    case "detail-unknown":
      return t("editBookEditionName.workDetailIsLoadingRefreshing");
    case "edition-unknown":
      return t("editBookEditionName.theCurrentEbookEditionIdentity");
  }
}

function getValidationMessage(reason: "type" | "blank" | "too-long" | "control"): string {
  switch (reason) {
    case "type":
      return t("editBookEditionName.enterAnEditionNameOr");
    case "blank":
      return t("editBookEditionName.theNameCannotBeBlank");
    case "too-long":
      return t("editBookEditionName.useNoMoreThan300");
    case "control":
      return t("editBookEditionName.controlCharactersAreNotAllowed");
  }
}

function findEdition(work: unknown, editionId: string): unknown {
  if (!isRecord(work) || !Array.isArray(work.editions)) return undefined;
  return work.editions.find((edition) => isRecord(edition) && edition.id === editionId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

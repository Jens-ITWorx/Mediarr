import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import {
  bookAuthorMetadataAccess,
  bookAuthorMetadataRefreshTargets,
  buildBookAuthorMetadataRequest,
  createBookAuthorMetadataDraft,
  isBookAuthorMetadataSnapshot,
  isCurrentBookAuthorMetadataSnapshot,
  isMatchingBookAuthorMetadataAcknowledgment,
  BookAuthorMetadataDraftError,
  type BookAuthorMetadataDraft,
  type BookAuthorMetadataSnapshot,
  type SaveBookAuthorMetadataRequest,
} from "../lib/book-author-metadata.js";
import { Button } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { t } from "../i18n/messages.js";

type RecoveryState = "ready" | "reload" | "review";

function metadataPath(authorId: string): string {
  return `/books/authors/${encodeURIComponent(authorId)}/metadata`;
}

function requestEquals(
  left: SaveBookAuthorMetadataRequest | null,
  right: SaveBookAuthorMetadataRequest
): boolean {
  return (
    left !== null &&
    left.expectedRevision === right.expectedRevision &&
    left.changes.name === right.changes.name &&
    left.changes.sortName === right.changes.sortName
  );
}

function errorStatus(error: unknown): number | undefined {
  return error instanceof ApiRequestError ? error.status : undefined;
}

export function EditBookAuthorMetadata({
  authorId,
  authorName,
  bookDetailReady,
}: {
  authorId: string;
  authorName: string;
  /** Optional parent Book query guard; omitted for flows that do not depend on a Book Work. */
  bookDetailReady?: () => boolean;
}) {
  const queryClient = useQueryClient();
  const session = useSession();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<BookAuthorMetadataDraft | null>(null);
  const [reviewedSnapshot, setReviewedSnapshot] = useState<BookAuthorMetadataSnapshot | null>(null);
  const [reviewRequest, setReviewRequest] = useState<SaveBookAuthorMetadataRequest | null>(null);
  const [reviewConfirmed, setReviewConfirmed] = useState(false);
  const [recoveryState, setRecoveryState] = useState<RecoveryState>("ready");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [pendingLockUi, setPendingLockUi] = useState(false);
  const pendingLock = useRef(false);
  const mounted = useRef(false);
  const activeIdentityId = useRef(authorId);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // Keep the latest identity visible to mutation callbacks; an identity-swapped dialog is stale.
  activeIdentityId.current = authorId;

  const metadata = useQuery<unknown>({
    queryKey: ["book-author-metadata", authorId],
    queryFn: ({ signal }) => api<unknown>(metadataPath(authorId), { signal }),
    enabled: open,
    retry: false,
    refetchInterval: open ? 30_000 : false,
  });
  const observe = useQuery<unknown>({
    queryKey: ["operations-observe"],
    queryFn: () => api<unknown>("/operations/observe"),
    enabled: open,
    retry: false,
    refetchInterval: open ? 15_000 : false,
  });

  const currentSnapshot = isBookAuthorMetadataSnapshot(metadata.data, authorId)
    ? metadata.data
    : null;
  const metadataResponseInvalid = metadata.isSuccess && currentSnapshot === null;
  const sessionReady = session.isSuccess && !session.isFetching;
  const isAdmin = sessionReady && session.data?.user.role === "admin";
  const observeRecord =
    observe.data && typeof observe.data === "object" && !Array.isArray(observe.data)
      ? (observe.data as Record<string, unknown>)
      : null;
  const observeReady =
    observe.isSuccess && !observe.isFetching && typeof observeRecord?.observe === "boolean";
  const access = bookAuthorMetadataAccess({
    sessionReady,
    isAdmin,
    observeReady,
    observe: observeRecord?.observe,
    snapshotReady: currentSnapshot !== null,
    expectedIdentityId: authorId,
    snapshot: currentSnapshot,
  });
  const permissionMessage =
    session.isError || observe.isError
      ? t("editBookAuthorMetadata.accountOrObserveStateIs")
      : !sessionReady || !observeReady
        ? t("editBookAuthorMetadata.checkingAdministratorAndObservePermissio")
        : !isAdmin
          ? t("editBookAuthorMetadata.administratorAccessIsRequiredTo")
          : observeRecord?.observe === true
            ? t("editBookAuthorMetadata.shadowObserveIsActiveAuthor")
            : !currentSnapshot
              ? t("editBookAuthorMetadata.currentAuthorMetadataIsUnavailable")
              : bookDetailReady && !bookDetailReady()
                ? t("editBookAuthorMetadata.currentBookDetailIsRefreshing")
                : null;
  const saveMutation = useMutation<unknown, Error, SaveBookAuthorMetadataRequest>({
    mutationFn: (request) => {
      if (bookDetailReady && !bookDetailReady()) {
        throw new Error(
          t("editBookAuthorMetadata.currentBookDetailIsRefreshing2")
        );
      }
      return api<unknown>(metadataPath(authorId), {
        method: "PUT",
        body: JSON.stringify(request),
      });
    },
    onSuccess: async (response, request) => {
      if (!mounted.current || activeIdentityId.current !== authorId) return;
      if (
        !reviewedSnapshot ||
        !isMatchingBookAuthorMetadataAcknowledgment(response, authorId, reviewedSnapshot, request)
      ) {
        setSavedMessage(null);
        setSaveError(
          t("editBookAuthorMetadata.theSavedAuthorResponseDid")
        );
        setRecoveryState("reload");
        setReviewConfirmed(false);
        return;
      }
      await refreshAfterAcknowledgment(response, request);
    },
    onError: (error) => {
      if (!mounted.current || activeIdentityId.current !== authorId) return;
      setSavedMessage(null);
      setSaveError(
        errorStatus(error) === 409
          ? t("editBookAuthorMetadata.authorMetadataChangedWhileYou")
          : t("editBookAuthorMetadata.reloadCurrentValuesBeforeTrying", { message: error.message || t("residual.author_metadata_could_not_be_saved_2d27b0") })
      );
      setRecoveryState("reload");
      setReviewConfirmed(false);
    },
    onSettled: () => {
      pendingLock.current = false;
      if (mounted.current) setPendingLockUi(false);
    },
  });

  // The mutation hook is declared after its callbacks; derive pending state from its stable result.
  const mutationPending = saveMutation.isPending;
  const readPending =
    metadata.isPending ||
    metadata.isFetching ||
    session.isPending ||
    session.isFetching ||
    observe.isPending ||
    observe.isFetching;
  const readError = metadata.isError || metadataResponseInvalid;
  const readErrorDetail =
    metadata.error instanceof Error && !metadataResponseInvalid ? metadata.error.message : null;
  const permissionReadError = session.isError || observe.isError;
  const snapshotStillCurrent =
    currentSnapshot !== null &&
    reviewedSnapshot !== null &&
    isCurrentBookAuthorMetadataSnapshot(currentSnapshot, reviewedSnapshot);
  const busy = pendingLockUi || pendingLock.current || mutationPending;
  const editorReady = draft !== null;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    setOpen(false);
    setDraft(null);
    setReviewedSnapshot(null);
    setReviewRequest(null);
    setReviewConfirmed(false);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(null);
  }, [authorId]);

  useEffect(() => {
    if (!open || draft || !currentSnapshot || metadata.isFetching || metadata.isError) return;
    setReviewedSnapshot(currentSnapshot);
    setDraft(createBookAuthorMetadataDraft(currentSnapshot));
  }, [currentSnapshot, draft, metadata.isError, metadata.isFetching, open]);

  useEffect(() => {
    if (
      !open ||
      !reviewedSnapshot ||
      !currentSnapshot ||
      metadata.isFetching ||
      metadata.isError ||
      busy ||
      recoveryState !== "ready" ||
      snapshotStillCurrent
    ) {
      return;
    }
    setRecoveryState("review");
    setReviewConfirmed(false);
    setSaveError(t("editBookAuthorMetadata.currentAuthorMetadataChangedReview"));
    setSavedMessage(null);
  }, [
    busy,
    currentSnapshot,
    metadata.isError,
    metadata.isFetching,
    open,
    recoveryState,
    reviewedSnapshot,
    snapshotStillCurrent,
  ]);

  useEffect(() => {
    if (!open || !editorReady || !nameInputRef.current) return;
    let innerFocus: number | undefined;
    const initialFocus = requestAnimationFrame(() => {
      innerFocus = requestAnimationFrame(() => {
        const input = nameInputRef.current;
        const dialog = input?.closest<HTMLElement>('[role="dialog"]');
        if (input && dialog && !dialog.contains(document.activeElement)) input.focus();
      });
    });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
      const dialog = nameInputRef.current?.closest<HTMLElement>('[role="dialog"]');
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]'
        )
      ).filter(
        (element) =>
          element.tabIndex >= 0 &&
          !element.matches(":disabled, [aria-disabled='true']") &&
          !element.closest('[aria-hidden="true"], [hidden], [inert]') &&
          getComputedStyle(element).visibility === "visible" &&
          element.getClientRects().length > 0
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const activeIndex =
        document.activeElement instanceof HTMLElement
          ? focusable.indexOf(document.activeElement)
          : -1;
      if (event.shiftKey && activeIndex <= 0) {
        event.preventDefault();
        focusable[focusable.length - 1]?.focus();
      } else if (!event.shiftKey && (activeIndex === -1 || activeIndex === focusable.length - 1)) {
        event.preventDefault();
        focusable[0]?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      cancelAnimationFrame(initialFocus);
      if (innerFocus !== undefined) cancelAnimationFrame(innerFocus);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [authorId, editorReady, open]);

  useEffect(() => {
    if (!open) return;
    const dialog = nameInputRef.current?.closest<HTMLElement>('[role="dialog"]');
    const closeButton = dialog?.querySelector<HTMLButtonElement>(
      // The dialog's close button is labelled through the catalog; match it in the active locale.
      `button[aria-label="${CSS.escape(t("workspaceDialog.close2", { title: t("editBookAuthorMetadata.editAuthorMetadata") }))}"]`
    );
    if (!closeButton) return;
    closeButton.disabled = busy;
    return () => {
      closeButton.disabled = false;
    };
  }, [busy, draft, open]);

  let buildError: Error | null = null;
  let draftRequest: SaveBookAuthorMetadataRequest | null = null;
  if (draft && reviewedSnapshot) {
    try {
      draftRequest = buildBookAuthorMetadataRequest(reviewedSnapshot, draft);
    } catch (error) {
      buildError = error instanceof Error ? error : new Error(t("editBookAuthorMetadata.invalidAuthorMetadataChange"));
    }
  }
  const validationField =
    buildError instanceof BookAuthorMetadataDraftError ? buildError.field : null;

  const canPrepareReview = Boolean(
    access.allowed &&
    (!bookDetailReady || bookDetailReady()) &&
    draftRequest &&
    reviewedSnapshot &&
    recoveryState === "ready" &&
    snapshotStillCurrent &&
    !readPending &&
    !readError &&
    !permissionReadError &&
    !busy
  );
  const canSave = Boolean(
    canPrepareReview &&
    reviewConfirmed &&
    reviewRequest &&
    draftRequest &&
    requestEquals(reviewRequest, draftRequest)
  );

  function closeDialog(): void {
    if (pendingLock.current || pendingLockUi || saveMutation.isPending) return;
    setOpen(false);
  }

  function clearReview(): void {
    setReviewConfirmed(false);
    setReviewRequest(null);
  }

  async function retryRead(): Promise<void> {
    if (busy) return;
    setSaveError(null);
    setSavedMessage(null);
    try {
      const result = await metadata.refetch({ throwOnError: true });
      if (!result.isSuccess || !isBookAuthorMetadataSnapshot(result.data, authorId)) {
        throw result.error ?? new Error(t("editBookAuthorMetadata.authorMetadataResponseIsInvalid"));
      }
    } catch {
      // Keep the current draft and surface the query's error state for another retry.
    }
  }

  async function reloadCurrent(): Promise<void> {
    if (busy) return;
    setSaveError(null);
    setSavedMessage(null);
    try {
      const refreshed = await metadata.refetch({ throwOnError: true });
      if (!refreshed.isSuccess || !isBookAuthorMetadataSnapshot(refreshed.data, authorId)) {
        throw refreshed.error ?? new Error(t("editBookAuthorMetadata.authorMetadataResponseIsInvalid"));
      }
      setRecoveryState("review");
      setReviewConfirmed(false);
      setReviewRequest(null);
    } catch (error) {
      setSaveError(
        error instanceof Error
          ? t("editBookAuthorMetadata.currentEditsAreRetainedRetry", { message: error.message })
          : t("editBookAuthorMetadata.currentAuthorMetadataCouldNot")
      );
      setRecoveryState("reload");
    }
  }

  function reviewLatest(): void {
    if (
      !currentSnapshot ||
      metadata.isFetching ||
      metadata.isError ||
      busy ||
      (bookDetailReady && !bookDetailReady())
    )
      return;
    setReviewedSnapshot(currentSnapshot);
    setRecoveryState("ready");
    clearReview();
    setSaveError(null);
    setSavedMessage(t("editBookAuthorMetadata.latestAuthorValuesReviewedReview"));
  }

  function prepareReview(): void {
    if (!canPrepareReview || !draftRequest || (bookDetailReady && !bookDetailReady())) return;
    const cached = queryClient.getQueryData<unknown>(["book-author-metadata", authorId]);
    if (!isCurrentBookAuthorMetadataSnapshot(cached, reviewedSnapshot!)) {
      setRecoveryState("review");
      setReviewConfirmed(false);
      setSaveError(t("editBookAuthorMetadata.currentAuthorMetadataChangedReload"));
      return;
    }
    setReviewRequest(draftRequest);
    setReviewConfirmed(true);
    setSaveError(null);
    setSavedMessage(null);
  }

  function submit(): void {
    if (!canSave || !draftRequest || !reviewedSnapshot) return;
    const latestAccess = bookAuthorMetadataAccess({
      sessionReady: session.isSuccess && !session.isFetching,
      isAdmin: session.isSuccess && !session.isFetching && session.data?.user.role === "admin",
      observeReady:
        observe.isSuccess && !observe.isFetching && typeof observeRecord?.observe === "boolean",
      observe: observeRecord?.observe,
      snapshotReady: currentSnapshot !== null,
      expectedIdentityId: authorId,
      snapshot: currentSnapshot,
    });
    const cached = queryClient.getQueryData<unknown>(["book-author-metadata", authorId]);
    if (
      !latestAccess.allowed ||
      (bookDetailReady && !bookDetailReady()) ||
      !isCurrentBookAuthorMetadataSnapshot(currentSnapshot, reviewedSnapshot) ||
      !isCurrentBookAuthorMetadataSnapshot(cached, reviewedSnapshot) ||
      !requestEquals(reviewRequest, draftRequest)
    ) {
      setReviewConfirmed(false);
      setRecoveryState("review");
      setSaveError(
        t("editBookAuthorMetadata.authorIdentityPermissionsOrMetadata")
      );
      return;
    }
    pendingLock.current = true;
    setPendingLockUi(true);
    setSaveError(null);
    setSavedMessage(null);
    saveMutation.mutate(draftRequest);
  }

  async function refreshAfterAcknowledgment(
    acknowledgment: BookAuthorMetadataSnapshot,
    request: SaveBookAuthorMetadataRequest
  ): Promise<void> {
    if (!mounted.current || activeIdentityId.current !== authorId) return;
    queryClient.setQueryData(["book-author-metadata", authorId], acknowledgment);
    setReviewedSnapshot(acknowledgment);
    setDraft({ name: acknowledgment.name, sortName: acknowledgment.sortName });
    setRecoveryState("ready");
    clearReview();
    setSaveError(null);
    setSavedMessage(null);
    try {
      await Promise.all(
        bookAuthorMetadataRefreshTargets().map(({ queryKey, exact }) =>
          queryClient.invalidateQueries(
            { queryKey, exact, refetchType: "active" },
            { throwOnError: true }
          )
        )
      );
      const refreshed = await metadata.refetch({ throwOnError: true });
      if (
        !refreshed.isSuccess ||
        !isBookAuthorMetadataSnapshot(refreshed.data, authorId) ||
        refreshed.data.revision !== acknowledgment.revision
      ) {
        throw refreshed.error ?? new Error(t("editBookAuthorMetadata.theLatestAuthorMetadataCould"));
      }
      if (!mounted.current || activeIdentityId.current !== authorId) return;
      setReviewedSnapshot(refreshed.data);
      setSavedMessage(
        t("editBookAuthorMetadata.authorSavedTheSharedBooks", { keys: Object.keys(request.changes).join(t("residual.and_e3ee91")) })
      );
    } catch (error) {
      if (!mounted.current || activeIdentityId.current !== authorId) return;
      setSavedMessage(null);
      setSaveError(
        t("residual.the_author_change_was_saved_but_refreshed_books_or_a_611e96", { value0: error instanceof Error && error.message ? `: ${error.message}` : "." })
      );
      setRecoveryState("reload");
      clearReview();
    }
  }

  function provenance(field: "name" | "sortName") {
    const resolved = currentSnapshot?.fields[field] ?? null;
    if (!resolved) {
      return (
        <p className="text-xs text-ink-2">{t("editBookAuthorMetadata.noResolvedMetadataSourceIs")}</p>
      );
    }
    return (
      <div className="space-y-1 text-xs text-ink-2">
        <p>{t("editBookAuthorMetadata.source")}
          <span className="break-words font-medium text-ink">{resolved.sourceProvider}</span>
          {resolved.sourceId ? <span className="break-all"> · {resolved.sourceId}</span> : null}
        </p>
        {currentSnapshot && resolved.value !== currentSnapshot[field] ? (
          <div className="space-y-1 rounded-control border border-warning/50 bg-warning/10 p-2">
            <p className="break-words">{t("editBookAuthorMetadata.resolvedFieldEvidence")}<span className="text-ink">{resolved.value}</span>
            </p>
            <p className="break-words">{t("editBookAuthorMetadata.currentAuthorValue")}<span className="text-ink">{currentSnapshot[field]}</span>{t("editBookAuthorMetadata.providerEvidenceIsShownFor")}</p>
          </div>
        ) : null}
        <p className="break-words">{t("editBookAuthorMetadata.fetched", { fetchedAt: resolved.fetchedAt })}</p>
        <p>{resolved.locked ? t("editBookAuthorMetadata.manuallyLocked") : t("editBookAuthorMetadata.providerMayRefreshThisField")}</p>
        {resolved.stale ? (
          <p className="border-l-2 border-warning pl-2 text-ink-2">{t("editBookAuthorMetadata.thisProviderValueIsMarked")}</p>
        ) : null}
      </div>
    );
  }

  const authorDirty = !!draft && !!reviewedSnapshot && (draft.name !== reviewedSnapshot.name || draft.sortName !== reviewedSnapshot.sortName);
  const footerActions = (
    <DirtyFormActions surface="dialog" dirty={authorDirty} busy={busy} label={t("editBookAuthorMetadata.editAuthorMetadata")} className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={closeDialog} disabled={busy}>{t("editBookAuthorMetadata.cancel")}</Button>
            {reviewConfirmed ? (
              <Button variant="primary" onClick={submit} disabled={!canSave}>
                {busy ? t("editBookAuthorMetadata.saving") : t("editBookAuthorMetadata.confirmSave")}
              </Button>
            ) : (
              <Button variant="primary" onClick={prepareReview} disabled={!canPrepareReview}>{t("editBookAuthorMetadata.reviewChanges")}</Button>
            )}

    </DirtyFormActions>
  );
    return (
    <>
      <Button
        variant="secondary"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={Boolean(bookDetailReady && !bookDetailReady())}
        title={
          bookDetailReady && !bookDetailReady()
            ? t("editBookAuthorMetadata.currentBookDetailIsRefreshing3")
            : undefined
        }
        onClick={() => {
          setDraft(null);
          setReviewedSnapshot(null);
          setReviewRequest(null);
          setReviewConfirmed(false);
          setRecoveryState("ready");
          setSaveError(null);
          setSavedMessage(null);
          setOpen(true);
        }}
      >{t("editBookAuthorMetadata.editAuthorMetadata")}</Button>
      <WorkspaceDialog
        footer={footerActions} footerActive={authorDirty}
        open={open}
        onClose={closeDialog}
        title={t("editBookAuthorMetadata.editAuthorMetadata")}
        description={authorName}
        width="2xl"
      >
        <div
          aria-busy={readPending || busy || undefined}
          className="space-y-4"
          onKeyDown={(event) => {
            if (
              event.key === "Escape" &&
              (pendingLock.current || pendingLockUi || mutationPending)
            ) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          <p className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui leading-relaxed text-ink-2">{t("editBookAuthorMetadata.thisAuthorIsSharedBy")}</p>

          {permissionMessage ? (
            <p role={permissionReadError ? "alert" : "status"} className="text-sm text-ink-2">
              {permissionMessage}
            </p>
          ) : null}

          {readPending && !readError ? (
            <p role="status" className="text-sm text-ink-2">{t("editBookAuthorMetadata.loadingCurrentAuthorMetadataAnd")}</p>
          ) : null}
          {readError ? (
            <div
              role="alert"
              className="space-y-2 border-l-4 border-danger bg-danger/10 p-3 text-sm"
            >
              <p>{t("editBookAuthorMetadata.currentAuthorMetadataCouldNot2")}</p>
              {readErrorDetail ? <p className="break-words text-ink-2">{readErrorDetail}</p> : null}
              <Button
                variant="secondary"
                onClick={() => void retryRead()}
                disabled={busy || metadata.isFetching}
              >{t("editBookAuthorMetadata.retryLoadingAuthorDetails")}</Button>
            </div>
          ) : null}

          {draft && reviewedSnapshot ? (
            <div className="space-y-4">
              <section className="space-y-2 rounded-control border border-rule bg-shell p-3">
                <label
                  htmlFor="book-author-metadata-name"
                  className="block text-ui font-medium text-ink"
                >{t("editBookAuthorMetadata.displayName")}</label>
                <input
                  ref={nameInputRef}
                  id="book-author-metadata-name"
                  aria-label={t("editBookAuthorMetadata.authorDisplayName")}
                  aria-invalid={validationField === "name" || undefined}
                  aria-describedby={buildError ? "book-author-metadata-validation" : undefined}
                  maxLength={300}
                  value={draft.name}
                  disabled={busy || !currentSnapshot || !access.allowed || metadata.isFetching}
                  onChange={(event) => {
                    setDraft((value) => value && { ...value, name: event.target.value });
                    clearReview();
                    setSaveError(null);
                    setSavedMessage(null);
                  }}
                  className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-info disabled:opacity-60"
                />
                <div
                  aria-label={t("editBookAuthorMetadata.displayNameMetadataProvenance")}
                  className="border-t border-rule pt-2"
                >
                  {provenance("name")}
                </div>
              </section>

              <section className="space-y-2 rounded-control border border-rule bg-shell p-3">
                <label
                  htmlFor="book-author-metadata-sort-name"
                  className="block text-ui font-medium text-ink"
                >{t("editBookAuthorMetadata.sortName")}</label>
                <input
                  id="book-author-metadata-sort-name"
                  aria-label={t("editBookAuthorMetadata.authorSortName")}
                  aria-invalid={validationField === "sortName" || undefined}
                  aria-describedby={buildError ? "book-author-metadata-validation" : undefined}
                  maxLength={300}
                  value={draft.sortName}
                  disabled={busy || !currentSnapshot || !access.allowed || metadata.isFetching}
                  onChange={(event) => {
                    setDraft((value) => value && { ...value, sortName: event.target.value });
                    clearReview();
                    setSaveError(null);
                    setSavedMessage(null);
                  }}
                  className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-info disabled:opacity-60"
                />
                <p className="text-xs text-ink-2">{t("editBookAuthorMetadata.thisFieldIsIndependentFrom")}</p>
                <div
                  aria-label={t("editBookAuthorMetadata.sortNameMetadataProvenance")}
                  className="border-t border-rule pt-2"
                >
                  {provenance("sortName")}
                </div>
              </section>

              {buildError ? (
                <p
                  id="book-author-metadata-validation"
                  role="alert"
                  className="text-sm text-danger"
                >
                  {buildError.message === "no-changes"
                    ? t("editBookAuthorMetadata.changeTheDisplayNameOr")
                    : t("editBookAuthorMetadata.namesMustContain1300")}
                </p>
              ) : null}

              {reviewConfirmed && reviewRequest ? (
                <section
                  aria-label={t("editBookAuthorMetadata.reviewAuthorMetadataChanges")}
                  className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink"
                >
                  <h3 className="font-semibold">{t("editBookAuthorMetadata.reviewTheseAuthorChanges")}</h3>
                  <dl className="grid min-w-0 grid-cols-[minmax(6rem,auto)_minmax(0,1fr)] gap-x-3 gap-y-2 text-ui">
                    {reviewRequest.changes.name !== undefined ? (
                      <>
                        <dt className="text-ink-2">{t("editBookAuthorMetadata.displayName")}</dt>
                        <dd className="min-w-0 break-words">
                          {reviewedSnapshot.name} → <strong>{reviewRequest.changes.name}</strong>
                        </dd>
                      </>
                    ) : null}
                    {reviewRequest.changes.sortName !== undefined ? (
                      <>
                        <dt className="text-ink-2">{t("editBookAuthorMetadata.sortName")}</dt>
                        <dd className="min-w-0 break-words">
                          {reviewedSnapshot.sortName} →{" "}
                          <strong>{reviewRequest.changes.sortName}</strong>
                        </dd>
                      </>
                    ) : null}
                  </dl>
                  <p>{t("editBookAuthorMetadata.eachChangedFieldWillBe")}</p>
                  <Button variant="ghost" onClick={clearReview} disabled={busy}>{t("editBookAuthorMetadata.editReviewedValues")}</Button>
                </section>
              ) : null}
            </div>
          ) : null}

          {recoveryState === "reload" ? (
            <div className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink">
              <p>{t("editBookAuthorMetadata.reloadCurrentAuthorValuesReview")}</p>
              <Button
                variant="secondary"
                onClick={() => void reloadCurrent()}
                disabled={busy || metadata.isFetching}
              >{t("editBookAuthorMetadata.reloadCurrentAuthorValues")}</Button>
            </div>
          ) : null}
          {recoveryState === "review" && currentSnapshot ? (
            <div className="space-y-3 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink">
              <h3 className="font-semibold">{t("editBookAuthorMetadata.currentAuthorValues")}</h3>
              <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-ui">
                <dt className="text-ink-2">{t("editBookAuthorMetadata.displayName")}</dt>
                <dd className="min-w-0 break-words">{currentSnapshot.name}</dd>
                <dt className="text-ink-2">{t("editBookAuthorMetadata.sortName")}</dt>
                <dd className="min-w-0 break-words">{currentSnapshot.sortName}</dd>
              </dl>
              <p>{t("editBookAuthorMetadata.reviewTheseLatestValuesBefore")}</p>
              <Button
                variant="secondary"
                onClick={reviewLatest}
                disabled={
                  busy ||
                  metadata.isFetching ||
                  !access.allowed ||
                  Boolean(bookDetailReady && !bookDetailReady())
                }
              >{t("editBookAuthorMetadata.reviewLatestAuthorValues")}</Button>
            </div>
          ) : null}

          {saveError ? (
            <p
              role="alert"
              className="break-words border-l-4 border-danger bg-danger/10 px-3 py-2 text-sm text-danger"
            >
              {saveError}
            </p>
          ) : null}
          {savedMessage ? (
            <p
              role="status"
              className="break-words border-l-4 border-success bg-success/10 px-3 py-2 text-sm text-ink"
            >
              {savedMessage}
            </p>
          ) : null}


        </div>
      </WorkspaceDialog>
    </>
  );
}

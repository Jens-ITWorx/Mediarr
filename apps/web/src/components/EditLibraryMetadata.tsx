import { formatDateTime, formatPercent } from "../lib/format.js";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import {
  buildSaveLibraryMetadataRequest,
  createLibraryMetadataDraft,
  isLibraryMetadataSnapshot,
  isMatchingLibraryMetadataAcknowledgment,
  isMatchingLibraryMetadataUnlockAcknowledgment,
  libraryMetadataRecoveryState,
  libraryMetadataRefreshTargets,
  sameLibraryMetadataReview,
  LibraryMetadataDraftError,
  type LibraryMetadataDomain,
  type LibraryMetadataDraft,
  type LibraryMetadataFieldName,
  type LibraryMetadataSnapshot,
  type SaveLibraryMetadataRequest,
} from "../lib/edit-library-metadata.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";

const EDIT_DIALOG_FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]';

function editDialogFocusableElements(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(EDIT_DIALOG_FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled, [aria-disabled='true']") &&
      !element.closest('[aria-hidden="true"], [hidden], [inert]') &&
      getComputedStyle(element).visibility === "visible" &&
      element.getClientRects().length > 0
  );
}

function metadataPath(domain: LibraryMetadataDomain, itemId: string): string {
  return `/library/${domain}/${itemId}/metadata`;
}

function errorStatus(error: unknown): number | undefined {
  return error instanceof ApiRequestError ? error.status : undefined;
}

/** Edit canonical library metadata and show the source currently resolved for each field. */
export function EditLibraryMetadata({
  domain,
  itemId,
  itemTitle,
  bookDetailReady,
  albumDetailReady,
}: {
  domain: LibraryMetadataDomain;
  itemId: string;
  itemTitle: string;
  /** Optional parent Book query guard; omitted for other library domains. */
  bookDetailReady?: () => boolean;
  albumDetailReady?: () => boolean;
}) {
  const queryClient = useQueryClient();
  const session = useSession();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<LibraryMetadataDraft | null>(null);
  const [reviewedSnapshot, setReviewedSnapshot] = useState<LibraryMetadataSnapshot | null>(null);
  const [recoveryState, setRecoveryState] = useState<"ready" | "reload" | "review">("ready");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const pendingLock = useRef(false);
  const focusReturnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const titleRef = useRef<HTMLInputElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const reloadButtonRef = useRef<HTMLButtonElement | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const initialFocusAppliedRef = useRef(false);
  const priorRecoveryStateRef = useRef<"ready" | "reload" | "review">("ready");
  const identityRef = useRef(`${domain}:${itemId}`);
  const mounted = useRef(true);
  const reviewedActor = useRef<string | null>(null);
  const live = useRef({ identity: `${domain}:${itemId}`, open, albumDetailReady });
  live.current = { identity: `${domain}:${itemId}`, open, albumDetailReady };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const albumOperationCurrent = () =>
    domain !== "album" ||
    (mounted.current && live.current.open && live.current.identity === `${domain}:${itemId}`);

  const metadata = useQuery<unknown>({
    queryKey: ["library-metadata", domain, itemId],
    queryFn: ({ signal }) => api<unknown>(metadataPath(domain, itemId), { signal }),
    enabled: open,
    retry: false,
    refetchInterval: open ? 30_000 : false,
  });
  const mode = useRuntimeMode({ enabled: open });
  const observe = useObserveMode({ enabled: open });

  const currentSnapshot = isLibraryMetadataSnapshot(metadata.data, domain, itemId)
    ? metadata.data
    : null;
  const metadataResponseInvalid = metadata.isSuccess && currentSnapshot === null;
  const sessionKnown = session.isSuccess && session.data !== null;
  const runtimeKnown =
    mode.isSuccess && observe.isSuccess && !mode.isStale && !observe.isStale;
  const isAdmin = session.isSuccess && session.data !== null && session.data.user.role === "admin";
  const runtimeNormal =
    runtimeKnown && mode.data.semantics.mode === "normal" && observe.data.observe === false;
  const parentBookDetailReady =
    (!bookDetailReady || bookDetailReady()) && (!albumDetailReady || albumDetailReady());
  const canMutate =
    isAdmin &&
    runtimeNormal &&
    parentBookDetailReady &&
    (domain !== "album" || currentSnapshot?.access?.canEdit === true);
  const permissionMessage =
    session.isError || mode.isError || observe.isError
      ? t("library.metadataEdit.permissionUnavailable")
      : !sessionKnown || !runtimeKnown
        ? t("library.metadataEdit.permissionChecking")
        : !isAdmin
          ? t("library.metadataEdit.permissionAdmin")
          : observe.data.observe
            ? t("library.metadataEdit.permissionObserve")
            : !runtimeNormal
              ? t("library.metadataEdit.permissionNormal")
              : !parentBookDetailReady
                ? domain === "album"
                  ? t("editLibraryMetadata.currentAlbumIsRefreshingOr")
                  : t("editLibraryMetadata.currentBookDetailIsRefreshing")
                : domain === "album" && currentSnapshot?.access?.canEdit === false
                  ? (currentSnapshot.access.reason ?? t("editLibraryMetadata.albumMetadataIsReadOnly"))
                  : null;

  function assertBookDetailReady(): void {
    if (
      domain === "album" &&
      (!albumOperationCurrent() ||
        (live.current.albumDetailReady && !live.current.albumDetailReady()))
    )
      throw new Error(t("editLibraryMetadata.currentAlbumIsUnavailableNo"));
    if (bookDetailReady && !bookDetailReady()) {
      throw new Error(
        t("editLibraryMetadata.currentBookDetailIsRefreshing2")
      );
    }
  }
  async function freshAlbumAdmission(): Promise<void> {
    if (domain !== "album") return;
    assertBookDetailReady();
    const actor = reviewedActor.current;
    if (!actor || !reviewedSnapshot) throw new Error(t("editLibraryMetadata.reloadAlbumMetadataBeforeSaving"));
    const [actorNow, modeNow, observeNow, metadataNow] = await Promise.all([
      session.refetch({ throwOnError: true }),
      mode.refetch({ throwOnError: true }),
      observe.refetch({ throwOnError: true }),
      metadata.refetch({ throwOnError: true }),
    ]);
    assertBookDetailReady();
    const cachedActor = queryClient.getQueryData<typeof session.data>(["session"]);
    if (
      !actorNow.isSuccess ||
      actorNow.data?.user.id !== actor ||
      actorNow.data.user.role !== "admin" ||
      cachedActor?.user.id !== actor ||
      cachedActor.user.role !== "admin" ||
      !modeNow.isSuccess ||
      modeNow.data?.semantics?.mode !== "normal" ||
      !observeNow.isSuccess ||
      observeNow.data?.observe !== false
    )
      throw new Error(t("editLibraryMetadata.currentAccessDoesNotPermit"));
    if (
      !metadataNow.isSuccess ||
      !isLibraryMetadataSnapshot(metadataNow.data, "album", itemId) ||
      !metadataNow.data.access?.canEdit ||
      !sameLibraryMetadataReview(reviewedSnapshot, metadataNow.data)
    )
      throw new Error(t("editLibraryMetadata.albumMetadataOrAccessChanged"));
  }
  async function invalidateAlbumEvidence(): Promise<void> {
    if (domain !== "album") return;
    await Promise.allSettled(
      libraryMetadataRefreshTargets(domain, itemId).map(({ queryKey, exact }) =>
        queryClient.invalidateQueries({ queryKey, exact })
      )
    );
  }
  const readPending =
    metadata.isPending ||
    metadata.isFetching ||
    session.isPending ||
    session.isFetching ||
    mode.isPending ||
    observe.isPending ||
    (mode.isStale && mode.isFetching) ||
    (observe.isStale && observe.isFetching);
  const readError = metadata.isError || metadataResponseInvalid;
  const readErrorDetail =
    domain !== "album" && metadata.error instanceof Error && !metadataResponseInvalid
      ? metadata.error.message
      : null;
  const yearLabel =
    domain === "book"
      ? t("library.metadataEdit.bookYearLabel")
      : t("library.metadataEdit.yearLabel");
  const yearHelp =
    domain === "book" ? t("library.metadataEdit.bookYearHelp") : t("library.metadataEdit.yearHelp");
  const currentYearLabel =
    domain === "book"
      ? t("library.metadataEdit.bookCurrentYear")
      : t("library.metadataEdit.currentYear");
  const metadataDescription =
    domain === "album"
      ? t("editLibraryMetadata.canonicalAlbumTitleYearAnd")
      : domain === "book"
        ? t("library.metadataEdit.bookDescription")
        : t("library.metadataEdit.description");
  const providerUpdatesLabel =
    domain === "book"
      ? t("library.metadataEdit.bookProviderEvidence")
      : t("library.metadataEdit.providerUpdates");
  const lockValueLabel =
    domain === "book"
      ? t("library.metadataEdit.bookLockValue")
      : t("library.metadataEdit.lockValue");
  const lockHelp =
    domain === "book" ? t("library.metadataEdit.bookLockHelp") : t("library.metadataEdit.lockHelp");

  const saveMutation = useMutation<unknown, Error, SaveLibraryMetadataRequest>({
    retry: false,
    mutationFn: async (request) => {
      await freshAlbumAdmission();
      assertBookDetailReady();
      return api<unknown>(metadataPath(domain, itemId), {
        method: "PUT",
        body: JSON.stringify(request),
      });
    },
    onSuccess: async (response, request) => {
      if (!albumOperationCurrent()) {
        await invalidateAlbumEvidence();
        return;
      }
      if (
        !isMatchingLibraryMetadataAcknowledgment(
          response,
          domain,
          itemId,
          request,
          reviewedSnapshot ?? undefined
        )
      ) {
        await invalidateAlbumEvidence();
        if (!albumOperationCurrent()) return;
        setSavedMessage(null);
        setSaveError(
          domain === "album"
            ? t("editLibraryMetadata.theMetadataChangeWasNot")
            : t("library.metadataEdit.savedRefreshFailed")
        );
        setRecoveryState("reload");
        return;
      }
      setDraft((current) =>
        current
          ? {
              ...current,
              ...(request.changes.title !== undefined ? { lockTitle: true } : {}),
              ...(request.changes.year !== undefined ? { lockYear: true } : {}),
              ...(request.changes.firstReleaseDate !== undefined
                ? { lockFirstReleaseDate: true }
                : {}),
            }
          : current
      );
      await refreshAfterAcknowledgment(
        response,
        domain === "album"
          ? t("residual.album_metadata_saved_current_views_refreshed_6b7d56")
          : t("library.metadataEdit.saved"),
        t("library.metadataEdit.savedChanged"),
        t("library.metadataEdit.savedRefreshFailed")
      );
    },
    onError: (error) => {
      void invalidateAlbumEvidence();
      if (!albumOperationCurrent()) return;
      setSavedMessage(null);
      setSaveError(
        domain === "album"
          ? t("editLibraryMetadata.albumMetadataWasNotConfirmed")
          : error.message || t("library.metadataEdit.saveError")
      );
      setRecoveryState(
        domain === "album" ? "reload" : libraryMetadataRecoveryState(errorStatus(error))
      );
    },
    onSettled: () => {
      pendingLock.current = false;
    },
  });

  const unlockMutation = useMutation<
    unknown,
    Error,
    { field: LibraryMetadataFieldName; expectedRevision: string }
  >({
    retry: false,
    mutationFn: async ({ field, expectedRevision }) => {
      await freshAlbumAdmission();
      assertBookDetailReady();
      return api<unknown>(`${metadataPath(domain, itemId)}/locks/${field}`, {
        method: "DELETE",
        body: JSON.stringify({ expectedRevision }),
      });
    },
    onSuccess: async (response, request) => {
      if (!albumOperationCurrent()) {
        await invalidateAlbumEvidence();
        return;
      }
      if (
        !reviewedSnapshot ||
        !isMatchingLibraryMetadataUnlockAcknowledgment(
          response,
          domain,
          itemId,
          reviewedSnapshot,
          request.field
        )
      ) {
        await invalidateAlbumEvidence();
        if (!albumOperationCurrent()) return;
        setSavedMessage(null);
        setSaveError(
          domain === "album"
            ? t("editLibraryMetadata.theUnlockWasNotConfirmed")
            : t("library.metadataEdit.unlockRefreshFailed")
        );
        setRecoveryState("reload");
        return;
      }
      setDraft((current) =>
        current
          ? {
              ...current,
              ...(request.field === "title"
                ? { lockTitle: false }
                : request.field === "year"
                  ? { lockYear: false }
                  : { lockFirstReleaseDate: false }),
            }
          : current
      );
      await refreshAfterAcknowledgment(
        response,
        t("library.metadataEdit.unlockSaved"),
        t("library.metadataEdit.savedChanged"),
        t("library.metadataEdit.unlockRefreshFailed")
      );
    },
    onError: (error) => {
      void invalidateAlbumEvidence();
      if (!albumOperationCurrent()) return;
      setSavedMessage(null);
      setSaveError(
        domain === "album"
          ? t("editLibraryMetadata.albumMetadataWasNotConfirmed")
          : error.message || t("library.metadataEdit.unlockError")
      );
      setRecoveryState(
        domain === "album" ? "reload" : libraryMetadataRecoveryState(errorStatus(error))
      );
    },
    onSettled: () => {
      pendingLock.current = false;
    },
  });

  const isPending = pendingLock.current || saveMutation.isPending || unlockMutation.isPending;

  async function refreshAfterAcknowledgment(
    acknowledgment: LibraryMetadataSnapshot,
    successText: string,
    changedText: string,
    refreshFailedText: string
  ): Promise<void> {
    const metadataQueryKey = ["library-metadata", domain, itemId] as const;
    queryClient.setQueryData(metadataQueryKey, acknowledgment);
    setReviewedSnapshot(acknowledgment);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(null);
    try {
      await Promise.all(
        libraryMetadataRefreshTargets(domain, itemId).map(async ({ queryKey, exact }) => {
          const activeQueries = queryClient
            .getQueryCache()
            .findAll({ queryKey, exact })
            .filter((query) => query.getObserversCount() > 0);
          const updatedAtBefore = new Map(
            activeQueries.map((query) => [query.queryHash, query.state.dataUpdatedAt])
          );
          await queryClient.invalidateQueries(
            { queryKey, exact, refetchType: "active" },
            { throwOnError: true }
          );
          for (const query of activeQueries) {
            const state = queryClient.getQueryState(query.queryKey);
            if (state?.status === "error") throw state.error;
            if (!state || state.dataUpdatedAt <= (updatedAtBefore.get(query.queryHash) ?? 0)) {
              throw new Error(t("library.metadataEdit.loadFailed"));
            }
          }
        })
      );
      const refreshed = await metadata.refetch({ throwOnError: true });
      if (!albumOperationCurrent()) return;
      if (!refreshed.isSuccess || !isLibraryMetadataSnapshot(refreshed.data, domain, itemId)) {
        throw refreshed.error ?? new Error(t("library.metadataEdit.loadFailed"));
      }
      if (
        refreshed.data.revision !== acknowledgment.revision ||
        (domain === "album" && !sameLibraryMetadataReview(refreshed.data, acknowledgment))
      ) {
        setRecoveryState("review");
        setSaveError(changedText);
        return;
      }
      setReviewedSnapshot(refreshed.data);
      setSavedMessage(successText);
    } catch {
      if (!albumOperationCurrent()) return;
      setSavedMessage(null);
      setSaveError(refreshFailedText);
      setRecoveryState("reload");
    }
  }

  useEffect(() => {
    const identity = `${domain}:${itemId}`;
    if (identityRef.current === identity) return;
    identityRef.current = identity;
    setOpen(false);
    setDraft(null);
    setReviewedSnapshot(null);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(null);
  }, [domain, itemId]);

  useEffect(() => {
    if (!open) {
      initialFocusAppliedRef.current = false;
      priorRecoveryStateRef.current = "ready";
      return;
    }
    if (draft || !currentSnapshot || metadata.isFetching || metadata.isError) return;
    if (domain === "album" && (!session.isSuccess || !session.data)) return;
    reviewedActor.current = session.data?.user.id ?? null;
    const nextDraft = createLibraryMetadataDraft(currentSnapshot);
    setReviewedSnapshot(currentSnapshot);
    setDraft(nextDraft);
  }, [
    currentSnapshot,
    draft,
    metadata.isError,
    metadata.isFetching,
    open,
    domain,
    session.isSuccess,
    session.data,
  ]);

  useEffect(() => {
    if (
      !open ||
      !draft ||
      !reviewedSnapshot ||
      !currentSnapshot ||
      metadata.isFetching ||
      metadata.isError ||
      isPending ||
      recoveryState !== "ready" ||
      (currentSnapshot.revision === reviewedSnapshot.revision &&
        (domain !== "album" || sameLibraryMetadataReview(currentSnapshot, reviewedSnapshot)))
    ) {
      return;
    }
    setRecoveryState("review");
    setSavedMessage(null);
    setSaveError(t("library.metadataEdit.revisionChanged"));
  }, [
    currentSnapshot,
    draft,
    isPending,
    metadata.isError,
    metadata.isFetching,
    open,
    recoveryState,
    reviewedSnapshot,
  ]);

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const launcher = focusReturnRef.current;
    headingRef.current?.focus();
    return () => {
      if (!pendingLock.current && launcher?.isConnected) launcher.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open || !draft || initialFocusAppliedRef.current) return;
    initialFocusAppliedRef.current = true;
    if (document.activeElement === headingRef.current) titleRef.current?.focus();
  }, [draft, open]);

  useEffect(() => {
    if (!open || isPending) return;
    if (recoveryState === "reload") reloadButtonRef.current?.focus();
    else if (recoveryState === "review") reviewButtonRef.current?.focus();
    else if (priorRecoveryStateRef.current !== "ready") saveButtonRef.current?.focus();
    priorRecoveryStateRef.current = recoveryState;
  }, [isPending, open, recoveryState]);

  useEffect(() => {
    if (!open || !isPending) return;
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (
      dialog &&
      (!(active instanceof HTMLElement) ||
        !dialog.contains(active) ||
        (active !== dialog && !editDialogFocusableElements(dialog).includes(active)))
    ) {
      dialog.focus();
    }
  }, [isPending, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!pendingLock.current && !saveMutation.isPending && !unlockMutation.isPending)
          setOpen(false);
        return;
      }
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = editDialogFocusableElements(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const active = document.activeElement;
      const activeIndex = active instanceof HTMLElement ? focusable.indexOf(active) : -1;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && activeIndex <= 0) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && activeIndex === -1) {
        event.preventDefault();
        first.focus();
      } else if (!event.shiftKey && activeIndex === focusable.length - 1) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saveMutation.isPending, unlockMutation.isPending]);

  const closeDialog = (): void => {
    if (pendingLock.current || saveMutation.isPending || unlockMutation.isPending) return;
    setOpen(false);
  };

  const retryRead = async (): Promise<void> => {
    setSaveError(null);
    setSavedMessage(null);
    try {
      await metadata.refetch({ throwOnError: true });
    } catch {
      // The query error remains visible; retaining the draft is intentional.
    }
  };

  const reloadCurrent = async (): Promise<void> => {
    if (isPending) return;
    setSaveError(null);
    setSavedMessage(null);
    try {
      const refreshed = await metadata.refetch({ throwOnError: true });
      if (!refreshed.isSuccess || !isLibraryMetadataSnapshot(refreshed.data, domain, itemId))
        throw refreshed.error ?? new Error(t("library.metadataEdit.loadFailed"));
      setRecoveryState("review");
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t("library.metadataEdit.loadFailed"));
      setRecoveryState("reload");
    }
  };

  const reviewCurrent = (): void => {
    if (
      !currentSnapshot ||
      metadata.isFetching ||
      metadata.isError ||
      !draft ||
      !parentBookDetailReady ||
      (bookDetailReady && !bookDetailReady())
    )
      return;
    setReviewedSnapshot(currentSnapshot);
    reviewedActor.current = session.data?.user.id ?? null;
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(t("library.metadataEdit.reviewed"));
  };

  const submit = (): void => {
    if (
      !canMutate ||
      !parentBookDetailReady ||
      (bookDetailReady && !bookDetailReady()) ||
      !draft ||
      !reviewedSnapshot ||
      recoveryState !== "ready" ||
      readPending ||
      readError ||
      isPending ||
      currentSnapshot?.revision !== reviewedSnapshot.revision
    ) {
      return;
    }
    let request: SaveLibraryMetadataRequest;
    try {
      request = buildSaveLibraryMetadataRequest(reviewedSnapshot, draft);
    } catch (error) {
      if (error instanceof LibraryMetadataDraftError) {
        setSaveError(validationMessage(error));
      } else {
        setSaveError(t("library.metadataEdit.saveError"));
      }
      return;
    }
    pendingLock.current = true;
    setSaveError(null);
    setSavedMessage(null);
    saveMutation.mutate(request);
  };

  const unlockField = (field: LibraryMetadataFieldName): void => {
    if (field === "firstReleaseDate" && domain !== "album") return;
    if (
      !canMutate ||
      !parentBookDetailReady ||
      (bookDetailReady && !bookDetailReady()) ||
      !reviewedSnapshot ||
      recoveryState !== "ready" ||
      readPending ||
      readError ||
      isPending ||
      currentSnapshot?.revision !== reviewedSnapshot.revision
    ) {
      return;
    }
    pendingLock.current = true;
    setSaveError(null);
    setSavedMessage(null);
    unlockMutation.mutate({ field, expectedRevision: reviewedSnapshot.revision });
  };

  const buildError = (() => {
    if (!draft || !reviewedSnapshot) return null;
    try {
      buildSaveLibraryMetadataRequest(reviewedSnapshot, draft);
      return null;
    } catch (error) {
      return error instanceof LibraryMetadataDraftError ? error : null;
    }
  })();
  const titleField = currentSnapshot?.fields.title ?? null;
  const yearField = currentSnapshot?.fields.year ?? null;
  function validationMessage(error: LibraryMetadataDraftError): string {
    if (error.code === "dateYearMismatch")
      return t("editLibraryMetadata.firstReleaseDateMustMatch");
    if (error.field === "firstReleaseDate")
      return t("editLibraryMetadata.enterARealCalendarDate");
    return t(`library.metadataEdit.validation.${error.field}` as const);
  }
  const canSave = Boolean(
    canMutate &&
    draft &&
    reviewedSnapshot &&
    !buildError &&
    recoveryState === "ready" &&
    !readPending &&
    !readError &&
    currentSnapshot?.revision === reviewedSnapshot.revision &&
    !isPending
  );

  function provenance(field: LibraryMetadataFieldName): ReactNode {
    const source = currentSnapshot?.fields[field];
    if (!source) {
      return <p className="text-xs text-ink-3">{t("library.metadataEdit.noProvenance")}</p>;
    }
    const fetchedLabel = formatDateTime(source.fetchedAt);
    return (
      <div>
        <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs text-ink-3">
          <dt>{t("library.metadataEdit.source")}</dt>
          <dd className="min-w-0 break-words text-ink-2">{source.sourceProvider}</dd>
          {source.sourceId ? (
            <>
              <dt>{t("library.metadataEdit.sourceId")}</dt>
              <dd className="min-w-0 break-all text-ink-2">{source.sourceId}</dd>
            </>
          ) : null}
          <dt>{t("library.metadataEdit.fetchedAt")}</dt>
          <dd className="min-w-0 break-words text-ink-2">{fetchedLabel}</dd>
          <dt>{t("library.metadataEdit.confidence")}</dt>
          <dd className="text-ink-2">
            {formatPercent(source.confidence)}
          </dd>
        </dl>
        {source.stale ? (
          <p
            className={domain === "album" ? "mt-2 text-xs text-ink-2" : "mt-2 text-xs text-warning"}
          >
            {t("library.metadataEdit.stale")}
          </p>
        ) : null}
        {source.locked ? (
          <p
            className={domain === "album" ? "mt-1 text-xs text-ink-2" : "mt-1 text-xs text-warning"}
          >
            {t("library.metadataEdit.locked")}
          </p>
        ) : null}
      </div>
    );
  }

  const renderDialog = (content: ReactNode) =>
    domain === "album" ? createPortal(content, document.body) : content;

  return (
    <>
      <Button
        variant={domain === "album" ? "ghost" : "secondary"}
        className={domain === "album" ? "shrink-0" : undefined}
        aria-label={domain === "album" ? t("editLibraryMetadata.editMetadataFor", { itemTitle }) : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={!parentBookDetailReady}
        title={
          domain === "album"
            ? t("editLibraryMetadata.editAlbumMetadata", { itemTitle })
            : !parentBookDetailReady
              ? t("editLibraryMetadata.currentBookDetailIsRefreshing3")
              : undefined
        }
        onClick={(event) => {
          focusReturnRef.current = event.currentTarget;
          setDraft(null);
          setReviewedSnapshot(null);
          setRecoveryState("ready");
          setSaveError(null);
          setSavedMessage(null);
          setOpen(true);
        }}
      >
        {domain === "album" ? <UiIcon name="edit" /> : t("library.metadataEdit.open")}
      </Button>
      {open
        ? renderDialog(
            <div
              className="fixed inset-0 max-sm:bottom-[var(--keyboard-inset,0px)] z-50 grid place-items-center overflow-y-auto bg-black/65 p-3 sm:p-6"
              onMouseDown={(event) => {
                if (event.target === event.currentTarget) closeDialog();
              }}
            >
              <section
                ref={dialogRef}
                role="dialog"
                aria-modal="true"
                aria-labelledby={`edit-${domain}-metadata-title`}
                aria-describedby={`edit-${domain}-metadata-description`}
                aria-busy={readPending || isPending || undefined}
                tabIndex={-1}
                className="mx-auto max-h-[92vh] max-sm:flex max-sm:max-h-[calc(100dvh_-_var(--keyboard-inset,0px)_-_2rem)] max-sm:flex-col w-full max-w-2xl overflow-hidden rounded-panel border border-rule-strong bg-canvas shadow-e4"
              >
                <header
                  role={domain === "album" ? "presentation" : undefined}
                  className="flex items-start justify-between gap-4 border-b border-rule bg-shell px-4 py-3"
                >
                  <div className="min-w-0">
                    <h2
                      ref={headingRef}
                      id={`edit-${domain}-metadata-title`}
                      tabIndex={-1}
                      className="text-base font-semibold"
                    >
                      {domain === "album" ? t("editLibraryMetadata.editAlbumMetadata2") : t("library.metadataEdit.title")}
                    </h2>
                    <p className="mt-1 truncate text-xs text-ink-3">{itemTitle}</p>
                  </div>
                  <Button
                    ref={closeButtonRef}
                    variant="ghost"
                    aria-label={t("library.metadataEdit.close")}
                    onClick={closeDialog}
                    disabled={isPending}
                  >
                    {t("library.metadataEdit.cancel")}
                  </Button>
                </header>
                <div
                  role={domain === "album" ? "region" : undefined}
                  aria-label={domain === "album" ? t("editLibraryMetadata.albumMetadataAndProvenance") : undefined}
                  tabIndex={domain === "album" ? 0 : undefined}
                  className="max-h-[calc(92vh-9rem)] max-sm:min-h-0 max-sm:max-h-none max-sm:flex-1 space-y-4 overflow-y-auto p-4"
                >
                  <p
                    id={`edit-${domain}-metadata-description`}
                    className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui leading-relaxed text-ink-2"
                  >
                    {metadataDescription}
                  </p>
                  {permissionMessage ? (
                    <p
                      role="status"
                      className={domain === "album" ? "text-sm text-ink-2" : "text-sm text-warning"}
                    >
                      {permissionMessage}
                    </p>
                  ) : null}
                  {readPending && !readError ? (
                    <p role="status" className="text-sm text-ink-3">
                      {domain === "album"
                        ? t("editLibraryMetadata.loadingAlbumMetadataAndProvenance")
                        : t("library.metadataEdit.loading")}
                    </p>
                  ) : null}
                  {readError ? (
                    <div
                      role="alert"
                      className="space-y-2 border-l-4 border-danger bg-danger/10 p-3 text-sm"
                    >
                      <p>{t("library.metadataEdit.loadFailed")}</p>
                      {readErrorDetail ? (
                        <p className="text-xs text-ink-2">{readErrorDetail}</p>
                      ) : null}
                      <Button
                        variant="secondary"
                        onClick={() => void retryRead()}
                        disabled={isPending}
                      >
                        {t("library.metadataEdit.retry")}
                      </Button>
                    </div>
                  ) : null}
                  {draft && reviewedSnapshot ? (
                    <div className="space-y-5">
                      <section className="space-y-2">
                        <label
                          htmlFor={`edit-${domain}-metadata-title-input`}
                          className="block text-label uppercase tracking-label text-ink-3"
                        >
                          {t("library.metadataEdit.titleLabel")}
                        </label>
                        <input
                          ref={titleRef}
                          id={`edit-${domain}-metadata-title-input`}
                          aria-label={t("library.metadataEdit.titleLabel")}
                          aria-invalid={buildError?.field === "title" || undefined}
                          value={draft.title}
                          maxLength={1000}
                          onChange={(event) => {
                            setDraft(
                              (current) => current && { ...current, title: event.target.value }
                            );
                            setSaveError(null);
                            setSavedMessage(null);
                          }}
                          disabled={isPending || (domain === "album" && !canMutate)}
                          className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                        />
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-ink-2">
                            <input
                              type="checkbox"
                              checked={draft.lockTitle}
                              disabled={
                                Boolean(titleField?.locked) ||
                                isPending ||
                                (domain === "album" && !canMutate)
                              }
                              onChange={(event) => {
                                setDraft(
                                  (current) =>
                                    current && { ...current, lockTitle: event.target.checked }
                                );
                                setSaveError(null);
                                setSavedMessage(null);
                              }}
                              aria-label={t("library.metadataEdit.lockTitleValue")}
                              className="size-4 accent-[var(--accent)]"
                            />
                            <span>{draft.lockTitle ? lockValueLabel : providerUpdatesLabel}</span>
                          </label>
                          {titleField?.locked ? (
                            <Button
                              variant="secondary"
                              onClick={() => unlockField("title")}
                              disabled={
                                !canMutate ||
                                isPending ||
                                readPending ||
                                readError ||
                                recoveryState !== "ready" ||
                                currentSnapshot?.revision !== reviewedSnapshot.revision
                              }
                            >
                              {t("library.metadataEdit.unlockTitle")}
                            </Button>
                          ) : null}
                        </div>
                        <p className="text-xs text-ink-3">{lockHelp}</p>
                        <section
                          aria-label={
                            domain === "album"
                              ? t("editLibraryMetadata.titleProvenance")
                              : t("library.metadataEdit.provenance")
                          }
                          className="rounded-control border border-rule bg-shell p-3"
                        >
                          <h3 className="mb-2 text-xs font-semibold">
                            {t("library.metadataEdit.provenance")}
                          </h3>
                          {provenance("title")}
                        </section>
                      </section>
                      <section className="space-y-2">
                        <label
                          htmlFor={`edit-${domain}-metadata-year-input`}
                          className="block text-label uppercase tracking-label text-ink-3"
                        >
                          {yearLabel}
                        </label>
                        <input
                          id={`edit-${domain}-metadata-year-input`}
                          aria-label={yearLabel}
                          aria-describedby={`edit-${domain}-metadata-year-help`}
                          aria-invalid={buildError?.field === "year" || undefined}
                          type="text"
                          inputMode="numeric"
                          pattern="[0-9]*"
                          value={draft.year}
                          onChange={(event) => {
                            setDraft(
                              (current) => current && { ...current, year: event.target.value }
                            );
                            setSaveError(null);
                            setSavedMessage(null);
                          }}
                          disabled={isPending || (domain === "album" && !canMutate)}
                          className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                        />
                        <p id={`edit-${domain}-metadata-year-help`} className="text-xs text-ink-3">
                          {yearHelp}
                        </p>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-ink-2">
                            <input
                              type="checkbox"
                              checked={draft.lockYear}
                              disabled={
                                Boolean(yearField?.locked) ||
                                isPending ||
                                (domain === "album" && !canMutate)
                              }
                              onChange={(event) => {
                                setDraft(
                                  (current) =>
                                    current && { ...current, lockYear: event.target.checked }
                                );
                                setSaveError(null);
                                setSavedMessage(null);
                              }}
                              aria-label={t("library.metadataEdit.lockYearValue")}
                              className="size-4 accent-[var(--accent)]"
                            />
                            <span>{draft.lockYear ? lockValueLabel : providerUpdatesLabel}</span>
                          </label>
                          {yearField?.locked ? (
                            <Button
                              variant="secondary"
                              onClick={() => unlockField("year")}
                              disabled={
                                !canMutate ||
                                isPending ||
                                readPending ||
                                readError ||
                                recoveryState !== "ready" ||
                                currentSnapshot?.revision !== reviewedSnapshot.revision
                              }
                            >
                              {t("library.metadataEdit.unlockYear")}
                            </Button>
                          ) : null}
                        </div>
                        <p className="text-xs text-ink-3">{lockHelp}</p>
                        <section
                          aria-label={
                            domain === "album"
                              ? t("editLibraryMetadata.yearProvenance")
                              : t("library.metadataEdit.provenance")
                          }
                          className="rounded-control border border-rule bg-shell p-3"
                        >
                          <h3 className="mb-2 text-xs font-semibold">
                            {t("library.metadataEdit.provenance")}
                          </h3>
                          {provenance("year")}
                        </section>
                      </section>
                      {domain === "album" ? (
                        <section className="space-y-2">
                          <label
                            htmlFor="edit-album-metadata-date-input"
                            className="block text-label uppercase tracking-label text-ink-3"
                          >{t("editLibraryMetadata.firstReleaseDate")}</label>
                          <div className="flex items-center gap-2">
                            <input
                              id="edit-album-metadata-date-input"
                              aria-label={t("editLibraryMetadata.firstReleaseDate")}
                              aria-invalid={buildError?.field === "firstReleaseDate" || undefined}
                              type="text"
                              maxLength={10}
                              value={draft.firstReleaseDate ?? ""}
                              onChange={(event) => {
                                setDraft(
                                  (current) =>
                                    current && { ...current, firstReleaseDate: event.target.value }
                                );
                                setSaveError(null);
                                setSavedMessage(null);
                              }}
                              disabled={isPending || !canMutate}
                              className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                            />
                            <Button
                              variant="ghost"
                              aria-label={t("editLibraryMetadata.clearFirstReleaseDate")}
                              title={t("editLibraryMetadata.clearFirstReleaseDate")}
                              disabled={isPending || !canMutate || !draft.firstReleaseDate}
                              onClick={() => {
                                setDraft(
                                  (current) => current && { ...current, firstReleaseDate: "" }
                                );
                                setSaveError(null);
                                setSavedMessage(null);
                              }}
                            >
                              <UiIcon name="close" />
                            </Button>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-ink-2">
                              <input
                                type="checkbox"
                                checked={draft.lockFirstReleaseDate ?? false}
                                disabled={
                                  Boolean(currentSnapshot?.fields.firstReleaseDate?.locked) ||
                                  isPending ||
                                  !canMutate
                                }
                                aria-label={t("editLibraryMetadata.lockFirstReleaseDateValue")}
                                className="size-4 accent-[var(--accent)]"
                                onChange={(event) => {
                                  setDraft(
                                    (current) =>
                                      current && {
                                        ...current,
                                        lockFirstReleaseDate: event.target.checked,
                                      }
                                  );
                                  setSaveError(null);
                                  setSavedMessage(null);
                                }}
                              />
                              <span>
                                {draft.lockFirstReleaseDate ? lockValueLabel : providerUpdatesLabel}
                              </span>
                            </label>
                            {currentSnapshot?.fields.firstReleaseDate?.locked ? (
                              <Button
                                variant="secondary"
                                onClick={() => unlockField("firstReleaseDate")}
                                disabled={
                                  !canMutate ||
                                  isPending ||
                                  readPending ||
                                  readError ||
                                  recoveryState !== "ready" ||
                                  currentSnapshot.revision !== reviewedSnapshot.revision
                                }
                              >{t("editLibraryMetadata.unlockFirstReleaseDate")}</Button>
                            ) : null}
                          </div>
                          <section
                            aria-label={t("editLibraryMetadata.firstReleaseDateProvenance")}
                            className="rounded-control border border-rule bg-shell p-3"
                          >
                            <h3 className="mb-2 text-xs font-semibold">
                              {t("library.metadataEdit.provenance")}
                            </h3>
                            {provenance("firstReleaseDate")}
                          </section>
                        </section>
                      ) : null}
                      {buildError && (domain !== "album" || buildError.code !== "noChanges") ? (
                        <p
                          role="alert"
                          className={
                            domain === "album" ? "text-sm text-ink-2" : "text-sm text-warning"
                          }
                        >
                          {validationMessage(buildError)}
                        </p>
                      ) : null}
                    </div>
                  ) : null}
                  {recoveryState === "reload" ? (
                    <div className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink-2">
                      <Button
                        ref={reloadButtonRef}
                        variant="secondary"
                        onClick={() => void reloadCurrent()}
                        disabled={isPending || metadata.isFetching}
                      >
                        {t("library.metadataEdit.reload")}
                      </Button>
                    </div>
                  ) : null}
                  {recoveryState === "review" ? (
                    <div className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink-2">
                      {currentSnapshot ? (
                        <section
                          aria-label={t("library.metadataEdit.currentValuesTitle")}
                          aria-live="polite"
                          className="rounded-control border border-rule bg-canvas p-3"
                        >
                          <h3 className="mb-2 text-xs font-semibold">
                            {t("library.metadataEdit.currentValuesTitle")}
                          </h3>
                          <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
                            <dt className="text-ink-3">{t("library.metadataEdit.currentTitle")}</dt>
                            <dd className="min-w-0 break-words text-ink">
                              {currentSnapshot.title}
                            </dd>
                            <dt className="text-ink-3">{currentYearLabel}</dt>
                            <dd className="text-ink">
                              {currentSnapshot.year === null
                                ? t("library.metadataEdit.yearNotSet")
                                : currentSnapshot.year}
                            </dd>
                            {domain === "album" ? (
                              <>
                                <dt className="text-ink-3">{t("editLibraryMetadata.firstReleaseDate")}</dt>
                                <dd className="text-ink">
                                  {currentSnapshot.firstReleaseDate ?? t("editLibraryMetadata.notSet")}
                                </dd>
                              </>
                            ) : null}
                          </dl>
                        </section>
                      ) : null}
                      <p>{t("library.metadataEdit.reviewPrompt")}</p>
                      <Button
                        ref={reviewButtonRef}
                        variant="secondary"
                        onClick={reviewCurrent}
                        disabled={
                          !currentSnapshot ||
                          metadata.isFetching ||
                          metadata.isError ||
                          isPending ||
                          !parentBookDetailReady
                        }
                      >
                        {t("library.metadataEdit.review")}
                      </Button>
                    </div>
                  ) : null}
                  {saveError ? (
                    <p
                      role="alert"
                      className="border-l-4 border-danger bg-danger/10 px-3 py-2 text-sm text-danger"
                    >
                      {saveError}
                    </p>
                  ) : null}
                  {savedMessage ? (
                    <p
                      role="status"
                      className="border-l-4 border-success bg-success/10 px-3 py-2 text-sm text-ink"
                    >
                      {savedMessage}
                    </p>
                  ) : null}
                </div>
                <footer
                  role={domain === "album" ? "presentation" : undefined}
                  className="flex flex-wrap justify-end gap-2 border-t border-rule bg-shell px-4 py-3 max-sm:shrink-0 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]"
                >
                  <Button variant="ghost" onClick={closeDialog} disabled={isPending}>
                    {t("library.metadataEdit.cancel")}
                  </Button>
                  <Button
                    ref={saveButtonRef}
                    variant="primary"
                    onClick={submit}
                    disabled={!canSave}
                  >
                    {isPending ? t("library.metadataEdit.saving") : t("library.metadataEdit.save")}
                  </Button>
                </footer>
              </section>
            </div>
          )
        : null}
    </>
  );
}

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { LibraryTagCreated, LibraryTagsSnapshot } from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import {
  buildCreateLibraryTagRequest,
  buildSaveLibraryTagsRequest,
  compareLibraryTagCatalog,
  isLibraryTagsSnapshot,
  isMatchingLibraryTagCreatedAcknowledgment,
  isMatchingLibraryTagsSaveAcknowledgment,
  libraryTagsRecoveryState,
  refreshLibraryTagsRelatedQueries,
  LibraryTagsDraftError,
  type CreateLibraryTagRequest,
  type LibraryTagsDomain,
  type SaveLibraryTagsRequest,
} from "../lib/edit-library-tags.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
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

function tagsPath(domain: LibraryTagsDomain, itemId: string): string {
  return `/library/${domain}/${itemId}/tags`;
}

function errorStatus(error: unknown): number | undefined {
  return error instanceof ApiRequestError ? error.status : undefined;
}

function tagName(snapshot: LibraryTagsSnapshot | null, id: number): string {
  return snapshot?.catalog.find((tag) => tag.id === id)?.label ?? `#${id}`;
}

function errorForDraft(error: unknown): string | null {
  if (!(error instanceof LibraryTagsDraftError)) return null;
  if (error.code === "labelInvalid") return t("library.tagsEdit.validation.label");
  if (error.code === "invalidSelection") return t("library.tagsEdit.validation.invalidSelection");
  if (error.code === "tooManySelected") return t("library.tagsEdit.validation.tooManySelected");
  return null;
}

interface SaveVariables {
  snapshot: LibraryTagsSnapshot;
  request: SaveLibraryTagsRequest;
}

interface CreateVariables {
  snapshot: LibraryTagsSnapshot;
  request: CreateLibraryTagRequest;
  selectedTagIds: number[];
}

/** Edit the tags assigned to one Movie or Series item. Catalog creation is a separate action. */
export function EditLibraryTags({
  domain,
  itemId,
  itemTitle,
}: {
  domain: LibraryTagsDomain;
  itemId: string;
  itemTitle: string;
}) {
  const queryClient = useQueryClient();
  const session = useSession();
  const [open, setOpen] = useState(false);
  const [selectedDraft, setSelectedDraft] = useState<number[] | null>(null);
  const [newTagLabel, setNewTagLabel] = useState("");
  const [reviewedSnapshot, setReviewedSnapshot] = useState<LibraryTagsSnapshot | null>(null);
  const [recoveryState, setRecoveryState] = useState<"ready" | "reload" | "review">("ready");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [reloadInProgress, setReloadInProgress] = useState(false);
  const pendingLock = useRef(false);
  const catalogRefreshPending = useRef(false);
  const focusReturnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const reloadButtonRef = useRef<HTMLButtonElement | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const initialFocusAppliedRef = useRef(false);
  const priorRecoveryStateRef = useRef<"ready" | "reload" | "review">("ready");
  const identityRef = useRef(`${domain}:${itemId}`);
  const tagQueryKey = ["library-tags", domain, itemId] as const;

  const tagsQuery = useQuery<unknown>({
    queryKey: tagQueryKey,
    queryFn: ({ signal }) => api<unknown>(tagsPath(domain, itemId), { signal }),
    enabled: open,
    retry: false,
    refetchInterval: open ? 30_000 : false,
  });
  const mode = useRuntimeMode({ enabled: open });
  const observe = useObserveMode({ enabled: open });

  const currentSnapshot = isLibraryTagsSnapshot(tagsQuery.data, domain, itemId)
    ? tagsQuery.data
    : null;
  const snapshotInvalid = tagsQuery.isSuccess && currentSnapshot === null;
  const sessionKnown = session.isSuccess && session.data !== null;
  const runtimeKnown =
    mode.isSuccess && observe.isSuccess && !mode.isStale && !observe.isStale;
  const isAdmin = session.isSuccess && session.data !== null && session.data.user.role === "admin";
  const runtimeNormal =
    runtimeKnown && mode.data.semantics.mode === "normal" && observe.data.observe === false;
  const canMutate = isAdmin && runtimeNormal;
  const permissionMessage =
    session.isError || mode.isError || observe.isError
      ? t("library.tagsEdit.permissionUnavailable")
      : !sessionKnown || !runtimeKnown
        ? t("library.tagsEdit.permissionChecking")
        : !isAdmin
          ? t("library.tagsEdit.permissionAdmin")
          : observe.data.observe
            ? t("library.tagsEdit.permissionObserve")
            : !runtimeNormal
              ? t("library.tagsEdit.permissionNormal")
              : null;
  const readPending =
    tagsQuery.isPending ||
    tagsQuery.isFetching ||
    session.isPending ||
    session.isFetching ||
    mode.isPending ||
    observe.isPending ||
    (mode.isStale && mode.isFetching) ||
    (observe.isStale && observe.isFetching);
  const readError = tagsQuery.isError || snapshotInvalid;
  const readErrorDetail =
    tagsQuery.error instanceof Error && !snapshotInvalid
      ? tagsQuery.error.message
      : snapshotInvalid
        ? t("library.tagsEdit.loadFailed")
        : null;

  const saveMutation = useMutation<unknown, Error, SaveVariables>({
    mutationFn: ({ request }) =>
      api<unknown>(tagsPath(domain, itemId), {
        method: "PUT",
        body: JSON.stringify(request),
      }),
    onSuccess: async (response, variables) => {
      if (
        !isMatchingLibraryTagsSaveAcknowledgment(
          response,
          domain,
          itemId,
          variables.snapshot,
          variables.request
        )
      ) {
        setSavedMessage(null);
        setSaveError(t("library.tagsEdit.savedRefreshFailed"));
        setRecoveryState("reload");
        return;
      }
      setSelectedDraft(response.selectedTagIds);
      await finishAcknowledgment(
        response,
        t("library.tagsEdit.saved"),
        t("library.tagsEdit.savedChanged"),
        t("library.tagsEdit.savedRefreshFailed"),
        false
      );
    },
    onError: (error) => {
      setSavedMessage(null);
      setSaveError(error.message || t("library.tagsEdit.saveError"));
      setRecoveryState(libraryTagsRecoveryState(errorStatus(error)));
    },
    onSettled: () => {
      pendingLock.current = false;
    },
  });

  const createMutation = useMutation<unknown, Error, CreateVariables>({
    mutationFn: ({ request }) =>
      api<unknown>(`${tagsPath(domain, itemId)}/catalog`, {
        method: "POST",
        body: JSON.stringify(request),
      }),
    onSuccess: async (response, variables) => {
      if (
        !isMatchingLibraryTagCreatedAcknowledgment(
          response,
          domain,
          itemId,
          variables.snapshot,
          variables.request
        )
      ) {
        catalogRefreshPending.current = true;
        setSavedMessage(null);
        setSaveError(t("library.tagsEdit.createdRefreshFailed"));
        setRecoveryState("reload");
        return;
      }
      const acknowledgment = response as LibraryTagCreated;
      const nextDraft = [
        ...new Set([...variables.selectedTagIds, acknowledgment.createdTagId]),
      ].sort((left, right) => left - right);
      setSelectedDraft(nextDraft);
      setNewTagLabel("");
      const tagAlreadyExisted = variables.snapshot.catalog.some(
        (tag) => tag.id === acknowledgment.createdTagId
      );
      if (tagAlreadyExisted) {
        queryClient.setQueryData(tagQueryKey, acknowledgment);
        setReviewedSnapshot(acknowledgment);
        setRecoveryState("ready");
        setSaveError(null);
        setSavedMessage(t("library.tagsEdit.existingCatalogDraft"));
        return;
      }
      catalogRefreshPending.current = true;
      await finishAcknowledgment(
        acknowledgment,
        t("library.tagsEdit.createdDraft"),
        t("library.tagsEdit.savedChanged"),
        t("library.tagsEdit.createdRefreshFailed"),
        true
      );
    },
    onError: (error) => {
      setSavedMessage(null);
      setSaveError(error.message || t("library.tagsEdit.createError"));
      setRecoveryState(libraryTagsRecoveryState(errorStatus(error)));
    },
    onSettled: () => {
      pendingLock.current = false;
    },
  });

  const isPending = pendingLock.current || saveMutation.isPending || createMutation.isPending;

  async function finishAcknowledgment(
    acknowledgment: LibraryTagsSnapshot,
    successText: string,
    changedText: string,
    refreshFailedText: string,
    catalogChanged: boolean
  ): Promise<void> {
    queryClient.setQueryData(tagQueryKey, acknowledgment);
    setReviewedSnapshot(acknowledgment);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(null);
    try {
      await refreshLibraryTagsRelatedQueries(queryClient, domain, itemId, catalogChanged);
      if (catalogChanged) catalogRefreshPending.current = false;
      const refreshed = await tagsQuery.refetch({ throwOnError: true });
      if (!refreshed.isSuccess || !isLibraryTagsSnapshot(refreshed.data, domain, itemId)) {
        throw refreshed.error ?? new Error(t("library.tagsEdit.loadFailed"));
      }
      if (refreshed.data.revision !== acknowledgment.revision) {
        setRecoveryState("review");
        setSaveError(changedText);
        return;
      }
      setReviewedSnapshot(refreshed.data);
      setSavedMessage(successText);
    } catch {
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
    setSelectedDraft(null);
    setNewTagLabel("");
    setReviewedSnapshot(null);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(null);
    catalogRefreshPending.current = false;
  }, [domain, itemId]);

  useEffect(() => {
    if (!open) {
      initialFocusAppliedRef.current = false;
      priorRecoveryStateRef.current = "ready";
      return;
    }
    if (selectedDraft !== null || !currentSnapshot || tagsQuery.isFetching || tagsQuery.isError) {
      return;
    }
    setReviewedSnapshot(currentSnapshot);
    setSelectedDraft(currentSnapshot.selectedTagIds);
  }, [currentSnapshot, open, selectedDraft, tagsQuery.isError, tagsQuery.isFetching]);

  useEffect(() => {
    if (
      !open ||
      selectedDraft === null ||
      !reviewedSnapshot ||
      !currentSnapshot ||
      tagsQuery.isFetching ||
      tagsQuery.isError ||
      isPending ||
      recoveryState !== "ready" ||
      currentSnapshot.revision === reviewedSnapshot.revision
    ) {
      return;
    }
    setRecoveryState("review");
    setSavedMessage(null);
    setSaveError(t("library.tagsEdit.assignmentChanged"));
  }, [
    currentSnapshot,
    isPending,
    open,
    recoveryState,
    reviewedSnapshot,
    selectedDraft,
    tagsQuery.isError,
    tagsQuery.isFetching,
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
    if (!open || initialFocusAppliedRef.current || readPending) return;
    const target = currentSnapshot && !readError ? searchRef.current : retryButtonRef.current;
    if (!target?.isConnected) return;
    initialFocusAppliedRef.current = true;
    target.focus();
  }, [currentSnapshot, open, readError, readPending, reviewedSnapshot, selectedDraft]);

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
        if (!pendingLock.current && !saveMutation.isPending && !createMutation.isPending)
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
  }, [createMutation.isPending, open, saveMutation.isPending]);

  const closeDialog = (): void => {
    if (pendingLock.current || saveMutation.isPending || createMutation.isPending) return;
    setOpen(false);
  };

  const retryRead = async (): Promise<void> => {
    setSaveError(null);
    setSavedMessage(null);
    try {
      await tagsQuery.refetch({ throwOnError: true });
    } catch {
      // Keep the last user draft and the failed-read message available for another retry.
    }
  };

  const reloadCurrent = async (): Promise<void> => {
    if (isPending || reloadInProgress) return;
    setReloadInProgress(true);
    setSaveError(null);
    setSavedMessage(null);
    try {
      const refreshed = await tagsQuery.refetch({ throwOnError: true });
      if (!refreshed.isSuccess || !isLibraryTagsSnapshot(refreshed.data, domain, itemId)) {
        throw refreshed.error ?? new Error(t("library.tagsEdit.loadFailed"));
      }
      await refreshLibraryTagsRelatedQueries(
        queryClient,
        domain,
        itemId,
        catalogRefreshPending.current
      );
      catalogRefreshPending.current = false;
      setRecoveryState("review");
      setSaveError(t("library.tagsEdit.assignmentChanged"));
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t("library.tagsEdit.loadFailed"));
      setRecoveryState("reload");
    } finally {
      setReloadInProgress(false);
    }
  };

  const reviewCurrent = (): void => {
    if (!currentSnapshot || tagsQuery.isFetching || tagsQuery.isError || selectedDraft === null)
      return;
    setReviewedSnapshot(currentSnapshot);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(t("library.tagsEdit.reviewed"));
  };

  const canReviewForMutation = Boolean(
    canMutate &&
    selectedDraft !== null &&
    reviewedSnapshot &&
    currentSnapshot &&
    recoveryState === "ready" &&
    !readPending &&
    !readError &&
    currentSnapshot.revision === reviewedSnapshot.revision &&
    !isPending
  );

  const selectedError = (() => {
    if (!reviewedSnapshot || selectedDraft === null) return null;
    try {
      buildSaveLibraryTagsRequest(reviewedSnapshot, selectedDraft);
      return null;
    } catch (error) {
      return error instanceof LibraryTagsDraftError ? error : null;
    }
  })();

  const createRequestError = (() => {
    if (!reviewedSnapshot) return null;
    try {
      buildCreateLibraryTagRequest(reviewedSnapshot, newTagLabel);
      return null;
    } catch (error) {
      return error instanceof LibraryTagsDraftError ? error : null;
    }
  })();

  const existingTag =
    reviewedSnapshot && newTagLabel.trim()
      ? (reviewedSnapshot.catalog.find((tag) => tag.label === newTagLabel.trim()) ?? null)
      : null;
  const currentRevisionMatches = Boolean(
    currentSnapshot && reviewedSnapshot && currentSnapshot.revision === reviewedSnapshot.revision
  );
  const canEditDraft = Boolean(canReviewForMutation && currentRevisionMatches);
  const canSave = Boolean(canEditDraft && !selectedError);
  const canCreate = Boolean(
    canEditDraft && !createRequestError && !existingTag && reviewedSnapshot && selectedDraft
  );
  const canSelectExisting = Boolean(
    canEditDraft && existingTag && selectedDraft && !selectedDraft.includes(existingTag.id)
  );

  const visibleCatalog = useMemo(() => {
    const byId = new Map<number, { id: number; label: string }>();
    for (const tag of reviewedSnapshot?.catalog ?? []) byId.set(tag.id, tag);
    for (const tag of currentSnapshot?.catalog ?? []) byId.set(tag.id, tag);
    return [...byId.values()].sort((left, right) => left.label.localeCompare(right.label));
  }, [currentSnapshot, reviewedSnapshot]);
  const [searchTerm, setSearchTerm] = useState("");
  const filteredCatalog = useMemo(() => {
    const normalized = searchTerm.trim().toLocaleLowerCase();
    return normalized
      ? visibleCatalog.filter((tag) => tag.label.toLocaleLowerCase().includes(normalized))
      : visibleCatalog;
  }, [searchTerm, visibleCatalog]);
  const catalogById = useMemo(
    () => new Map(visibleCatalog.map((tag) => [tag.id, tag.label])),
    [visibleCatalog]
  );
  const unavailableSelectedIds = (selectedDraft ?? []).filter((id) => !catalogById.has(id));
  const catalogDiff =
    currentSnapshot && reviewedSnapshot
      ? compareLibraryTagCatalog(reviewedSnapshot, currentSnapshot)
      : null;

  const submitSave = (): void => {
    if (!canSave || !reviewedSnapshot || selectedDraft === null) return;
    let request: SaveLibraryTagsRequest;
    try {
      request = buildSaveLibraryTagsRequest(reviewedSnapshot, selectedDraft);
    } catch (error) {
      setSaveError(errorForDraft(error) ?? t("library.tagsEdit.saveError"));
      return;
    }
    pendingLock.current = true;
    setSaveError(null);
    setSavedMessage(null);
    saveMutation.mutate({ snapshot: reviewedSnapshot, request });
  };

  const submitCreate = (): void => {
    if (!canEditDraft || !reviewedSnapshot || selectedDraft === null) return;
    if (existingTag) {
      if (!selectedDraft.includes(existingTag.id)) {
        setSelectedDraft([...selectedDraft, existingTag.id].sort((left, right) => left - right));
        setSavedMessage(t("library.tagsEdit.existingSelectedDraft"));
      }
      setSaveError(null);
      return;
    }
    if (!canCreate) return;
    let request: CreateLibraryTagRequest;
    try {
      request = buildCreateLibraryTagRequest(reviewedSnapshot, newTagLabel);
    } catch (error) {
      setSaveError(errorForDraft(error) ?? t("library.tagsEdit.createError"));
      return;
    }
    pendingLock.current = true;
    setSaveError(null);
    setSavedMessage(null);
    createMutation.mutate({ snapshot: reviewedSnapshot, request, selectedTagIds: selectedDraft });
  };

  const removeUnavailableTag = (id: number): void => {
    if (!canEditDraft || selectedDraft === null) return;
    setSelectedDraft(selectedDraft.filter((selectedId) => selectedId !== id));
    setSaveError(null);
    setSavedMessage(null);
  };

  return (
    <>
      <Button
        variant="secondary"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => {
          focusReturnRef.current = event.currentTarget;
          setSelectedDraft(null);
          setNewTagLabel("");
          setSearchTerm("");
          setReviewedSnapshot(null);
          setRecoveryState("ready");
          setSaveError(null);
          setSavedMessage(null);
          catalogRefreshPending.current = false;
          setOpen(true);
        }}
      >
        {t("library.tagsEdit.open")}
      </Button>
      {open ? (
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
            aria-labelledby={`edit-${domain}-tags-title`}
            aria-describedby={`edit-${domain}-tags-description`}
            aria-busy={readPending || isPending || reloadInProgress || undefined}
            tabIndex={-1}
            className="mx-auto max-h-[92vh] max-sm:flex max-sm:max-h-[calc(100dvh_-_var(--keyboard-inset,0px)_-_2rem)] max-sm:flex-col w-full max-w-3xl overflow-hidden rounded-panel border border-rule-strong bg-canvas shadow-e4"
          >
            <header className="flex items-start justify-between gap-4 border-b border-rule bg-shell px-4 py-3">
              <div className="min-w-0">
                <h2
                  ref={headingRef}
                  id={`edit-${domain}-tags-title`}
                  tabIndex={-1}
                  className="text-base font-semibold"
                >
                  {t("library.tagsEdit.title")}
                </h2>
                <p className="mt-1 truncate text-xs text-ink-3">{itemTitle}</p>
              </div>
              <Button
                ref={closeButtonRef}
                type="button"
                variant="ghost"
                aria-label={t("library.tagsEdit.close")}
                onClick={closeDialog}
                disabled={isPending}
              >
                {t("library.tagsEdit.cancel")}
              </Button>
            </header>
            <div className="max-h-[calc(92vh-9rem)] max-sm:min-h-0 max-sm:max-h-none max-sm:flex-1 space-y-4 overflow-y-auto p-4">
              <p
                id={`edit-${domain}-tags-description`}
                className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui leading-relaxed text-ink-2"
              >
                {t("library.tagsEdit.description")}
              </p>
              {permissionMessage ? (
                <p role="status" className="text-sm text-ink-2">
                  {permissionMessage}
                </p>
              ) : null}
              {readPending && !readError ? (
                <p role="status" className="text-sm text-ink-3">
                  {t("library.tagsEdit.loading")}
                </p>
              ) : null}
              {readError ? (
                <div
                  role="alert"
                  className="space-y-2 border-l-4 border-danger bg-danger/10 p-3 text-sm"
                >
                  <p>{t("library.tagsEdit.loadFailed")}</p>
                  {readErrorDetail ? <p className="text-xs text-ink-2">{readErrorDetail}</p> : null}
                  <Button
                    ref={retryButtonRef}
                    type="button"
                    variant="secondary"
                    onClick={() => void retryRead()}
                    disabled={isPending || tagsQuery.isFetching}
                  >
                    {t("library.tagsEdit.retry")}
                  </Button>
                </div>
              ) : null}
              {selectedDraft !== null && reviewedSnapshot ? (
                <div className="space-y-4">
                  <section className="space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <h3 className="text-label uppercase tracking-label text-ink-3">
                        {t("library.tagsEdit.catalogHeading")}
                      </h3>
                      <p className="text-xs text-ink-3" aria-live="polite">
                        {t("library.tagsEdit.selectionCount", {
                          selected: selectedDraft.length,
                          total: currentSnapshot?.catalog.length ?? reviewedSnapshot.catalog.length,
                        })}
                      </p>
                    </div>
                    <label
                      htmlFor={`edit-${domain}-tags-search`}
                      className="block text-sm text-ink-2"
                    >
                      {t("library.tagsEdit.search")}
                    </label>
                    <input
                      ref={searchRef}
                      id={`edit-${domain}-tags-search`}
                      type="search"
                      aria-label={t("library.tagsEdit.search")}
                      value={searchTerm}
                      onChange={(event) => setSearchTerm(event.target.value)}
                      disabled={isPending}
                      className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                    />
                    <fieldset
                      aria-label={t("library.tagsEdit.catalogHeading")}
                      className="max-h-72 min-w-0 overflow-y-auto rounded-control border border-rule bg-shell p-2"
                    >
                      <legend className="sr-only">{t("library.tagsEdit.catalogHeading")}</legend>
                      {filteredCatalog.length > 0 ? (
                        <ul className="space-y-1">
                          {filteredCatalog.map((tag) => (
                            <li key={tag.id}>
                              <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-3 rounded-control px-2 text-sm text-ink-2 hover:bg-canvas">
                                <input
                                  type="checkbox"
                                  checked={selectedDraft.includes(tag.id)}
                                  disabled={!canEditDraft}
                                  onChange={(event) => {
                                    setSelectedDraft((current) => {
                                      if (!current) return current;
                                      const next = event.target.checked
                                        ? [...current, tag.id]
                                        : current.filter((id) => id !== tag.id);
                                      return [...new Set(next)].sort((left, right) => left - right);
                                    });
                                    setSaveError(null);
                                    setSavedMessage(null);
                                  }}
                                  className="size-4 shrink-0 accent-[var(--accent)]"
                                />
                                <span className="min-w-0 break-words">{tag.label}</span>
                              </label>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="px-2 py-3 text-sm text-ink-3">
                          {visibleCatalog.length === 0
                            ? t("library.tagsEdit.noCatalog")
                            : t("library.tagsEdit.noMatches")}
                        </p>
                      )}
                    </fieldset>
                    {unavailableSelectedIds.map((id) => {
                      const label = tagName(reviewedSnapshot, id);
                      return (
                        <div
                          key={id}
                          className="flex flex-wrap items-center justify-between gap-2 border-l-4 border-warning bg-warning/10 p-2 text-xs text-ink-2"
                        >
                          <span>{t("library.tagsEdit.unavailableDraft", { label })}</span>
                          <Button
                            type="button"
                            variant="secondary"
                            aria-label={t("library.tagsEdit.removeUnavailable", { label })}
                            onClick={() => removeUnavailableTag(id)}
                            disabled={!canEditDraft}
                          >
                            {t("library.tagsEdit.removeUnavailable", { label })}
                          </Button>
                        </div>
                      );
                    })}
                  </section>

                  <section className="space-y-2 rounded-control border border-rule bg-shell p-3">
                    <h3 className="text-sm font-semibold">{t("library.tagsEdit.createHeading")}</h3>
                    <label
                      htmlFor={`edit-${domain}-tags-new-label`}
                      className="block text-sm text-ink-2"
                    >
                      {t("library.tagsEdit.label")}
                    </label>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <input
                        id={`edit-${domain}-tags-new-label`}
                        type="text"
                        maxLength={100}
                        aria-label={t("library.tagsEdit.label")}
                        aria-invalid={
                          (newTagLabel.length > 0 && createRequestError?.code === "labelInvalid") ||
                          undefined
                        }
                        value={newTagLabel}
                        onChange={(event) => {
                          setNewTagLabel(event.target.value);
                          setSaveError(null);
                          setSavedMessage(null);
                        }}
                        disabled={isPending}
                        className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                      />
                      <Button
                        type="button"
                        variant="secondary"
                        onClick={submitCreate}
                        disabled={existingTag ? !canSelectExisting : !canCreate}
                      >
                        {isPending && createMutation.isPending
                          ? t("library.tagsEdit.creating")
                          : existingTag
                            ? t("library.tagsEdit.selectExisting")
                            : t("library.tagsEdit.create")}
                      </Button>
                    </div>
                    {existingTag ? (
                      <p role="status" className="text-xs text-ink-3">
                        {t("library.tagsEdit.alreadyExists")}
                      </p>
                    ) : newTagLabel.length > 0 && createRequestError?.code === "labelInvalid" ? (
                      <p role="alert" className="text-xs text-danger">
                        {t("library.tagsEdit.validation.label")}
                      </p>
                    ) : null}
                  </section>

                  {selectedError && selectedError.code !== "noChanges" ? (
                    <p role="alert" className="text-sm text-danger">
                      {errorForDraft(selectedError)}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {recoveryState === "reload" ? (
                <div className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink-2">
                  <Button
                    ref={reloadButtonRef}
                    type="button"
                    variant="secondary"
                    onClick={() => void reloadCurrent()}
                    disabled={isPending || reloadInProgress || tagsQuery.isFetching}
                  >
                    {reloadInProgress
                      ? t("library.tagsEdit.loading")
                      : t("library.tagsEdit.reload")}
                  </Button>
                </div>
              ) : null}
              {recoveryState === "review" ? (
                <div className="space-y-3 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink-2">
                  {currentSnapshot ? (
                    <section
                      aria-label={t("library.tagsEdit.currentValuesTitle")}
                      aria-live="polite"
                      className="space-y-3 rounded-control border border-rule bg-canvas p-3"
                    >
                      <h3 className="text-xs font-semibold">
                        {t("library.tagsEdit.currentValuesTitle")}
                      </h3>
                      <div>
                        <h4 className="text-xs text-ink-3">
                          {t("library.tagsEdit.currentSelected")}
                        </h4>
                        {currentSnapshot.selectedTagIds.length > 0 ? (
                          <ul className="mt-1 flex flex-wrap gap-2">
                            {currentSnapshot.selectedTagIds.map((id) => (
                              <li
                                key={id}
                                className="max-w-full break-words rounded-control border border-rule px-2 py-1 text-xs text-ink"
                              >
                                {tagName(currentSnapshot, id)}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="mt-1 text-xs text-ink-3">
                            {t("library.tagsEdit.noneSelected")}
                          </p>
                        )}
                      </div>
                      {catalogDiff ? (
                        <div>
                          <h4 className="text-xs text-ink-3">
                            {t("library.tagsEdit.catalogChanges")}
                          </h4>
                          {catalogDiff.added.length +
                            catalogDiff.removed.length +
                            catalogDiff.renamed.length >
                          0 ? (
                            <ul className="mt-1 space-y-1 text-xs">
                              {catalogDiff.added.length > 0 ? (
                                <li>
                                  {t("library.tagsEdit.added", {
                                    labels: catalogDiff.added.map((tag) => tag.label).join(", "),
                                  })}
                                </li>
                              ) : null}
                              {catalogDiff.removed.length > 0 ? (
                                <li>
                                  {t("library.tagsEdit.removed", {
                                    labels: catalogDiff.removed.map((tag) => tag.label).join(", "),
                                  })}
                                </li>
                              ) : null}
                              {catalogDiff.renamed.length > 0 ? (
                                <li>
                                  {t("library.tagsEdit.renamed", {
                                    changes: catalogDiff.renamed
                                      .map((tag) => `${tag.before} → ${tag.after}`)
                                      .join(", "),
                                  })}
                                </li>
                              ) : null}
                            </ul>
                          ) : (
                            <p className="mt-1 text-xs text-ink-3">
                              {t("library.tagsEdit.noCatalogChanges")}
                            </p>
                          )}
                        </div>
                      ) : null}
                    </section>
                  ) : null}
                  <p>{t("library.tagsEdit.reviewPrompt")}</p>
                  <Button
                    ref={reviewButtonRef}
                    type="button"
                    variant="secondary"
                    onClick={reviewCurrent}
                    disabled={
                      !currentSnapshot || tagsQuery.isFetching || tagsQuery.isError || isPending
                    }
                  >
                    {t("library.tagsEdit.review")}
                  </Button>
                </div>
              ) : null}
              {saveError ? (
                <p
                  role="alert"
                  className="border-l-4 border-danger bg-danger/10 p-3 text-sm text-ink-2"
                >
                  {saveError}
                </p>
              ) : null}
              {savedMessage ? (
                <p
                  role="status"
                  className="border-l-4 border-success bg-success/10 p-3 text-sm text-ink-2"
                >
                  {savedMessage}
                </p>
              ) : null}
            </div>
            <footer className="flex flex-wrap justify-end gap-2 border-t border-rule bg-shell px-4 py-3 max-sm:shrink-0 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]">
              <Button type="button" variant="ghost" onClick={closeDialog} disabled={isPending}>
                {t("library.tagsEdit.cancel")}
              </Button>
              <Button
                ref={saveButtonRef}
                type="button"
                variant="primary"
                onClick={submitSave}
                disabled={!canSave}
              >
                {isPending && saveMutation.isPending
                  ? t("library.tagsEdit.saving")
                  : t("library.tagsEdit.save")}
              </Button>
            </footer>
          </section>
        </div>
      ) : null}
    </>
  );
}

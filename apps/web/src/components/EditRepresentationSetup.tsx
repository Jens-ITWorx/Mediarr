import type { NamedProfilesResponse, RootFoldersResponse } from "@mediarr/contracts/list-responses";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import {
  summarizeAddRepresentationProfile,
  type AddProfileReferences,
  type AddRepresentationProfile,
  type AddRepresentationProfileSummary,
} from "../lib/add-representation-profile.js";
import {
  buildEditRepresentationRequest,
  editRepresentationRecoveryState,
  hasEditRepresentationAssignmentChanged,
  isEditRepresentationSaveReady,
  type EditRepresentationRecoveryState,
} from "../lib/edit-representation-profile.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";

type EditDomain = "movie" | "series";

interface EditRepresentationItem {
  representationProfileId?: string | null;
}

interface RepresentationProfilesResponse {
  profiles: AddRepresentationProfile[];
}

type QualityProfilesResponse = NamedProfilesResponse;

type SubtitleProfilesResponse = NamedProfilesResponse;

interface EditRepresentationRequest {
  representationProfileId: string | null;
  expectedRepresentationProfileUpdatedAt?: string;
  expectedCurrentRepresentationProfileId: string | null;
}

interface EditRepresentationResponse {
  ok: true;
  representationProfileId: string | null;
}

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

function itemPath(domain: EditDomain, id: string): string {
  return `/${domain === "movie" ? "movies" : "series"}/${id}`;
}

/** Edit only the item's desired setup assignment; the API validates current compatibility. */
export function EditRepresentationSetup({
  domain,
  itemId,
  itemTitle,
}: {
  domain: EditDomain;
  itemId: string;
  itemTitle: string;
}) {
  const queryClient = useQueryClient();
  const session = useSession();
  const [open, setOpen] = useState(false);
  const [selectedProfileId, setSelectedProfileId] = useState("");
  const [draftInitialized, setDraftInitialized] = useState(false);
  const [reviewedCurrentAssignment, setReviewedCurrentAssignment] = useState<
    string | null | undefined
  >(undefined);
  const [recoveryState, setRecoveryState] = useState<EditRepresentationRecoveryState>("ready");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const pendingLock = useRef(false);
  const focusReturnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const selectRef = useRef<HTMLSelectElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const reloadButtonRef = useRef<HTMLButtonElement | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const initialFocusAppliedRef = useRef(false);
  const priorRecoveryStateRef = useRef<EditRepresentationRecoveryState>("ready");
  const identityRef = useRef(`${domain}:${itemId}`);

  const item = useQuery<EditRepresentationItem>({
    queryKey: ["edit-current-representation-item", domain, itemId],
    queryFn: () => api<EditRepresentationItem>(itemPath(domain, itemId)),
    enabled: open,
    retry: false,
  });
  const representationProfiles = useQuery<RepresentationProfilesResponse>({
    queryKey: ["edit-representation-profiles", domain],
    queryFn: () => api<RepresentationProfilesResponse>(`/representation-profiles?domain=${domain}`),
    enabled: open,
    retry: false,
  });
  const qualityProfiles = useQuery<QualityProfilesResponse>({
    queryKey: ["edit-quality-profiles", domain],
    queryFn: () => api<QualityProfilesResponse>("/policy/profiles"),
    enabled: open,
    retry: false,
  });
  const rootFolders = useQuery<RootFoldersResponse>({
    queryKey: ["edit-root-folders", domain],
    queryFn: () => api<RootFoldersResponse>(`/root-folders?domain=${domain}`),
    enabled: open,
    retry: false,
  });
  const subtitleProfiles = useQuery<SubtitleProfilesResponse>({
    queryKey: ["edit-subtitle-profiles"],
    queryFn: () => api<SubtitleProfilesResponse>("/subtitles/profiles"),
    enabled: open,
    retry: false,
  });
  const mode = useRuntimeMode({ enabled: open });
  const observe = useObserveMode({ enabled: open });

  const itemAssignmentKnown =
    item.isSuccess &&
    !item.isFetching &&
    (item.data.representationProfileId === null ||
      typeof item.data.representationProfileId === "string");
  const referencesReady =
    representationProfiles.isSuccess &&
    qualityProfiles.isSuccess &&
    rootFolders.isSuccess &&
    subtitleProfiles.isSuccess &&
    !representationProfiles.isFetching &&
    !qualityProfiles.isFetching &&
    !rootFolders.isFetching &&
    !subtitleProfiles.isFetching;
  const queriesPending =
    item.isPending ||
    item.isFetching ||
    representationProfiles.isPending ||
    qualityProfiles.isPending ||
    rootFolders.isPending ||
    subtitleProfiles.isPending ||
    representationProfiles.isFetching ||
    qualityProfiles.isFetching ||
    rootFolders.isFetching ||
    subtitleProfiles.isFetching;
  const queriesFailed =
    item.isError ||
    representationProfiles.isError ||
    qualityProfiles.isError ||
    rootFolders.isError ||
    subtitleProfiles.isError;
  const summaries = useMemo<AddRepresentationProfileSummary[]>(() => {
    if (!referencesReady) return [];
    const references: AddProfileReferences = {
      qualityProfiles: qualityProfiles.data.profiles,
      rootFolders: rootFolders.data.rootFolders,
      subtitleProfiles: subtitleProfiles.data.profiles,
    };
    return representationProfiles.data.profiles.map((profile) =>
      summarizeAddRepresentationProfile(profile, domain, references)
    );
  }, [
    domain,
    qualityProfiles.data,
    referencesReady,
    representationProfiles.data,
    rootFolders.data,
    subtitleProfiles.data,
  ]);
  const defaultSummary = summaries.find(
    (summary) => summary.profile.domain === domain && summary.profile.isDefault
  );
  const selectedSummary = selectedProfileId
    ? summaries.find((summary) => summary.profile.id === selectedProfileId)
    : defaultSummary;
  const currentProfileId = itemAssignmentKnown ? (item.data.representationProfileId ?? null) : null;
  const currentSummary = currentProfileId
    ? summaries.find((summary) => summary.profile.id === currentProfileId)
    : defaultSummary;
  const assignmentChanged = hasEditRepresentationAssignmentChanged(
    reviewedCurrentAssignment,
    itemAssignmentKnown ? currentProfileId : undefined
  );
  const sessionKnown = session.isSuccess && session.data !== null;
  const runtimeKnown = mode.isSuccess && observe.isSuccess && !mode.isStale && !observe.isStale;
  const isAdmin = session.isSuccess && session.data !== null && session.data.user.role === "admin";
  const runtimeNormal =
    runtimeKnown && mode.data.semantics.mode === "normal" && observe.data.observe === false;
  const canMutate = isAdmin && runtimeNormal;
  const permissionMessage =
    !sessionKnown || !runtimeKnown
      ? t("library.edit.permissionChecking")
      : !isAdmin
        ? t("library.edit.permissionAdmin")
        : observe.data.observe
          ? t("library.edit.permissionObserve")
          : !runtimeNormal
            ? t("library.edit.permissionRuntime")
            : null;
  const saveReady = isEditRepresentationSaveReady({
    itemReady:
      draftInitialized &&
      itemAssignmentKnown &&
      reviewedCurrentAssignment !== undefined &&
      !assignmentChanged,
    referencesReady,
    queriesPending,
    queriesFailed,
    canMutate,
    pending: pendingLock.current || false,
    recoveryState,
    selectedProfileId,
    selectedProfileSelectable: Boolean(selectedSummary?.selectable),
    inheritedDefaultSelectable:
      referencesReady && (defaultSummary ? defaultSummary.selectable : true),
  });

  const save = useMutation<EditRepresentationResponse, Error, EditRepresentationRequest>({
    mutationFn: (request) =>
      api<EditRepresentationResponse>(`/library/${domain}/${itemId}/representation-profile`, {
        method: "PUT",
        body: JSON.stringify(request),
      }),
    onSuccess: async (response, variables) => {
      const exactAcknowledgement =
        response.representationProfileId === variables.representationProfileId;
      if (exactAcknowledgement) {
        setReviewedCurrentAssignment(response.representationProfileId);
      }
      try {
        const queryKeys: readonly (readonly string[])[] =
          domain === "movie"
            ? [
                ["movie", itemId],
                ["movie-representations", itemId],
              ]
            : [["series", itemId]];
        await Promise.all(
          queryKeys.map(async (queryKey) => {
            const query = queryClient.getQueryCache().find({ queryKey, exact: true });
            const wasActive = Boolean(query && query.getObserversCount() > 0);
            const updatedAtBefore = query?.state.dataUpdatedAt ?? 0;
            await queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "active" });
            const state = queryClient.getQueryState(queryKey);
            if (state?.status === "error") throw state.error;
            if (wasActive && (!state || state.dataUpdatedAt <= updatedAtBefore)) {
              throw new Error(t("library.edit.loadFailed"));
            }
          })
        );
        const refreshedItem = await item.refetch({ throwOnError: true });
        if (!refreshedItem.isSuccess) {
          throw refreshedItem.error ?? new Error(t("library.edit.loadFailed"));
        }
        const refreshedAssignment = refreshedItem.data.representationProfileId;
        if (refreshedAssignment === undefined) {
          throw new Error(t("library.edit.loadFailed"));
        }
        if (!exactAcknowledgement || refreshedAssignment !== response.representationProfileId) {
          setRecoveryState("reload");
          setSavedMessage(null);
          setSaveError(t("library.edit.savedAssignmentChanged"));
          return;
        }
        setSavedMessage(t("library.edit.saved"));
        setSaveError(null);
      } catch {
        setRecoveryState("reload");
        setSavedMessage(null);
        setSaveError(t("library.edit.savedRefreshFailed"));
      }
    },
    onError: (error) => {
      setSavedMessage(null);
      setSaveError(error.message || t("library.edit.error"));
      const status = error instanceof ApiRequestError ? error.status : undefined;
      setRecoveryState(editRepresentationRecoveryState(status));
    },
    onSettled: () => {
      pendingLock.current = false;
    },
  });

  useEffect(() => {
    const identity = `${domain}:${itemId}`;
    if (identityRef.current === identity) return;
    identityRef.current = identity;
    setOpen(false);
    setSelectedProfileId("");
    setDraftInitialized(false);
    setReviewedCurrentAssignment(undefined);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(null);
  }, [domain, itemId]);

  useEffect(() => {
    if (!open) {
      setDraftInitialized(false);
      setReviewedCurrentAssignment(undefined);
      initialFocusAppliedRef.current = false;
      priorRecoveryStateRef.current = "ready";
      return;
    }
    if (draftInitialized || !itemAssignmentKnown) return;
    setSelectedProfileId(item.data.representationProfileId ?? "");
    setReviewedCurrentAssignment(item.data.representationProfileId ?? null);
    setDraftInitialized(true);
  }, [draftInitialized, item.data, itemAssignmentKnown, open]);

  useEffect(() => {
    if (
      !open ||
      !draftInitialized ||
      !itemAssignmentKnown ||
      reviewedCurrentAssignment === undefined ||
      pendingLock.current ||
      save.isPending ||
      recoveryState !== "ready" ||
      !assignmentChanged
    )
      return;
    setRecoveryState("reload");
    setSavedMessage(null);
    setSaveError(t("library.edit.assignmentChanged"));
  }, [
    assignmentChanged,
    draftInitialized,
    itemAssignmentKnown,
    open,
    recoveryState,
    reviewedCurrentAssignment,
    save.isPending,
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
    if (
      !open ||
      !draftInitialized ||
      !itemAssignmentKnown ||
      !referencesReady ||
      initialFocusAppliedRef.current
    )
      return;
    initialFocusAppliedRef.current = true;
    if (document.activeElement === headingRef.current) selectRef.current?.focus();
  }, [draftInitialized, itemAssignmentKnown, open, referencesReady]);

  useEffect(() => {
    if (!open || save.isPending) return;
    if (recoveryState === "reload") reloadButtonRef.current?.focus();
    else if (recoveryState === "review") reviewButtonRef.current?.focus();
    else if (priorRecoveryStateRef.current !== "ready") saveButtonRef.current?.focus();
    priorRecoveryStateRef.current = recoveryState;
  }, [open, recoveryState, save.isPending]);

  useEffect(() => {
    if (!open || !save.isPending) return;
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
  }, [open, save.isPending]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!pendingLock.current && !save.isPending) setOpen(false);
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
  }, [open, save.isPending]);

  const refreshCurrentAndReferences = async (): Promise<boolean> => {
    const results = await Promise.all([
      item.refetch(),
      representationProfiles.refetch(),
      qualityProfiles.refetch(),
      rootFolders.refetch(),
      subtitleProfiles.refetch(),
    ]);
    const succeeded = results.every((result) => result.isSuccess);
    if (succeeded && recoveryState === "reload") setRecoveryState("review");
    return succeeded;
  };

  const retryReads = async (): Promise<void> => {
    setSaveError(null);
    setSavedMessage(null);
    await refreshCurrentAndReferences();
  };

  const closeDialog = (): void => {
    if (pendingLock.current || save.isPending) return;
    setOpen(false);
  };

  const submit = (): void => {
    if (!saveReady || pendingLock.current) return;
    if (!itemAssignmentKnown || reviewedCurrentAssignment === undefined || assignmentChanged)
      return;
    let request: EditRepresentationRequest;
    try {
      request = buildEditRepresentationRequest(
        selectedProfileId,
        reviewedCurrentAssignment,
        summaries
      );
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t("library.edit.error"));
      return;
    }
    pendingLock.current = true;
    setSaveError(null);
    setSavedMessage(null);
    save.mutate(request);
  };

  const readError =
    (item.isError && item.error) ||
    (representationProfiles.isError && representationProfiles.error) ||
    (qualityProfiles.isError && qualityProfiles.error) ||
    (rootFolders.isError && rootFolders.error) ||
    (subtitleProfiles.isError && subtitleProfiles.error);
  const readErrorMessage = readError instanceof Error ? readError.message : null;
  const currentAssignmentMessage = !itemAssignmentKnown
    ? null
    : currentProfileId
      ? currentSummary
        ? currentSummary.profile.name
        : t("library.edit.currentUnknown", { id: currentProfileId })
      : defaultSummary
        ? t("library.edit.currentInherited", { name: defaultSummary.profile.name })
        : t("library.edit.currentInheritedUnavailable");
  const previewSummary = selectedProfileId ? selectedSummary : defaultSummary;
  const detailQueryReady = itemAssignmentKnown && referencesReady && draftInitialized;

  return (
    <>
      <Button
        variant="secondary"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={(event) => {
          focusReturnRef.current = event.currentTarget;
          setSelectedProfileId("");
          setDraftInitialized(false);
          setReviewedCurrentAssignment(undefined);
          setRecoveryState("ready");
          setSaveError(null);
          setSavedMessage(null);
          setOpen(true);
        }}
      >
        {t("library.edit.open")}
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
            aria-labelledby={`edit-${domain}-representation-title`}
            aria-describedby={`edit-${domain}-representation-description`}
            aria-busy={queriesPending || save.isPending || undefined}
            tabIndex={-1}
            className="mx-auto max-h-[92vh] max-sm:flex max-sm:max-h-[calc(100dvh_-_var(--keyboard-inset,0px)_-_2rem)] max-sm:flex-col w-full max-w-2xl overflow-hidden rounded-panel border border-rule-strong bg-canvas shadow-e4"
          >
            <header className="flex items-start justify-between gap-4 border-b border-rule bg-shell px-4 py-3">
              <div className="min-w-0">
                <h2
                  ref={headingRef}
                  id={`edit-${domain}-representation-title`}
                  tabIndex={-1}
                  className="text-base font-semibold"
                >
                  {t("library.edit.title")}
                </h2>
                <p className="mt-1 truncate text-xs text-ink-3">{itemTitle}</p>
              </div>
              <Button
                ref={closeButtonRef}
                variant="ghost"
                aria-label={t("library.edit.close")}
                onClick={closeDialog}
                disabled={save.isPending}
              >
                {t("editRepresentationSetup.close")}
              </Button>
            </header>
            <div className="max-h-[calc(92vh-9rem)] max-sm:min-h-0 max-sm:max-h-none max-sm:flex-1 space-y-4 overflow-y-auto p-4">
              <p
                id={`edit-${domain}-representation-description`}
                className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui leading-relaxed text-ink-2"
              >
                {t("library.edit.description")}
              </p>
              {permissionMessage ? (
                <p role="status" className="text-sm text-warning">
                  {permissionMessage}
                </p>
              ) : null}
              {queriesPending && !readError ? (
                <p role="status" className="text-sm text-ink-3">
                  {t("library.edit.loading")}
                </p>
              ) : null}
              {readError ? (
                <div
                  role="alert"
                  className="space-y-2 border-l-4 border-danger bg-danger/10 p-3 text-sm"
                >
                  <p>{t("library.edit.loadFailed")}</p>
                  {readErrorMessage ? (
                    <p className="text-xs text-ink-2">{readErrorMessage}</p>
                  ) : null}
                  <Button
                    variant="secondary"
                    onClick={() => void retryReads()}
                    disabled={save.isPending}
                  >
                    {t("library.edit.retry")}
                  </Button>
                </div>
              ) : null}
              {detailQueryReady ? (
                <div className="space-y-4">
                  <p className="text-sm">
                    <span className="font-semibold">{t("library.edit.current")}:</span>{" "}
                    {currentAssignmentMessage}
                  </p>
                  <div className="space-y-2">
                    <label
                      htmlFor={`edit-${domain}-representation-select`}
                      className="block text-label uppercase tracking-label text-ink-3"
                    >
                      {t("library.edit.selection")}
                    </label>
                    <select
                      ref={selectRef}
                      id={`edit-${domain}-representation-select`}
                      aria-label={t("library.edit.selection")}
                      value={selectedProfileId}
                      onChange={(event) => {
                        setSelectedProfileId(event.target.value);
                        setSaveError(null);
                        setSavedMessage(null);
                      }}
                      disabled={save.isPending}
                      className="min-h-11 w-full rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                    >
                      {selectedProfileId &&
                      !summaries.some((summary) => summary.profile.id === selectedProfileId) ? (
                        <option value={selectedProfileId} disabled>
                          {t("library.add.profile.unavailableOption")}
                        </option>
                      ) : null}
                      <option value="">{t("library.edit.inherit")}</option>
                      {summaries.map((summary) => (
                        <option
                          key={summary.profile.id}
                          value={summary.profile.id}
                          disabled={!summary.selectable}
                        >
                          {summary.profile.name}
                          {summary.profile.isDefault ? t("editRepresentationSetup.default") : ""}
                        </option>
                      ))}
                    </select>
                    <p className="text-xs text-ink-3">{t("library.edit.inheritHelp")}</p>
                  </div>
                  {selectedProfileId && !selectedSummary ? (
                    <p className="text-sm text-warning">{t("library.add.profile.unavailable")}</p>
                  ) : null}
                  {selectedSummary && !selectedSummary.selectable ? (
                    <div className="space-y-1 border-l-4 border-warning bg-warning/10 p-3 text-xs text-ink-2">
                      <p className="font-semibold">{t("library.edit.invalid")}</p>
                      {selectedSummary.diagnostics.map((diagnostic) => (
                        <p key={diagnostic}>{diagnostic}</p>
                      ))}
                    </div>
                  ) : null}
                  {previewSummary?.selectable ? (
                    <section
                      aria-label={t("library.edit.preview")}
                      className="border-y border-rule py-3"
                    >
                      <h3 className="mb-2 text-sm font-semibold">{t("library.edit.preview")}</h3>
                      <div className="space-y-3">
                        {previewSummary.slots.map((slot) => (
                          <div key={slot.key} className="border-l-2 border-rule-strong pl-3">
                            <h4 className="text-xs font-semibold">{slot.label}</h4>
                            <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
                              <dt className="text-ink-3">{t("library.add.profile.quality")}</dt>
                              <dd>{slot.quality}</dd>
                              <dt className="text-ink-3">{t("library.add.profile.root")}</dt>
                              <dd>{slot.root}</dd>
                              <dt className="text-ink-3">{t("library.add.profile.subtitles")}</dt>
                              <dd>{slot.subtitles}</dd>
                            </dl>
                          </div>
                        ))}
                      </div>
                    </section>
                  ) : !selectedProfileId && !defaultSummary ? (
                    <p className="text-sm text-ink-3">{t("library.edit.noDefault")}</p>
                  ) : null}
                  {!summaries.length ? (
                    <p className="text-sm text-ink-3">{t("library.edit.noKnownSetups")}</p>
                  ) : null}
                </div>
              ) : null}
              {recoveryState === "reload" ? (
                <div className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink-2">
                  {!saveError ? <p>{t("library.edit.assignmentChanged")}</p> : null}
                  <Button
                    ref={reloadButtonRef}
                    variant="secondary"
                    onClick={() => void refreshCurrentAndReferences()}
                    disabled={save.isPending}
                  >
                    {t("library.edit.reload")}
                  </Button>
                </div>
              ) : null}
              {recoveryState === "review" ? (
                <div className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink-2">
                  <p>{t("library.edit.reviewPrompt")}</p>
                  <Button
                    ref={reviewButtonRef}
                    variant="secondary"
                    onClick={() => {
                      if (!itemAssignmentKnown || !referencesReady || queriesPending) return;
                      setReviewedCurrentAssignment(currentProfileId);
                      setRecoveryState("ready");
                      setSaveError(null);
                    }}
                    disabled={!itemAssignmentKnown || !referencesReady || queriesPending}
                  >
                    {t("library.edit.review")}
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
            <footer className="flex flex-wrap justify-end gap-2 border-t border-rule bg-shell px-4 py-3 max-sm:shrink-0 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom,0px))]">
              <Button variant="ghost" onClick={closeDialog} disabled={save.isPending}>
                {t("library.edit.cancel")}
              </Button>
              <Button ref={saveButtonRef} variant="primary" onClick={submit} disabled={!saveReady}>
                {save.isPending ? t("library.edit.saving") : t("library.edit.save")}
              </Button>
            </footer>
          </section>
        </div>
      ) : null}
    </>
  );
}

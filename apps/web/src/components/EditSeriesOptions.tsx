import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SeriesOptionsSnapshot } from "@mediarr/contracts";
import { useSession } from "../auth.js";
import { ApiRequestError, api } from "../lib/api.js";
import {
  buildSaveSeriesOptionsRequest,
  createSeriesOptionsDraft,
  isMatchingSeriesOptionsAcknowledgment,
  isSeriesOptionsSnapshot,
  refreshSeriesOptionsRelatedQueries,
  seriesOptionsRecoveryState,
  SeriesOptionsDraftError,
  type EditableSeriesMonitorMode,
  type EditableSeriesType,
  type SaveSeriesOptionsRequest,
  type SeriesOptionsDraft,
} from "../lib/edit-series-options.js";
import { t } from "../i18n/messages.js";
import { Button, Toggle } from "./ui/index.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";

const EDIT_DIALOG_FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]';
const EDITABLE_MONITOR_MODES: readonly EditableSeriesMonitorMode[] = [
  "all",
  "future",
  "missing",
  "existing",
  "recent",
  "pilot",
  "firstSeason",
  "lastSeason",
  "none",
];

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

function optionsPath(itemId: string): string {
  return `/library/series/${itemId}/options`;
}

function errorStatus(error: unknown): number | undefined {
  return error instanceof ApiRequestError ? error.status : undefined;
}

function typeLabel(seriesType: EditableSeriesType): string {
  return t(`series.optionsEdit.type.${seriesType}`);
}

function monitorModeLabel(snapshot: SeriesOptionsSnapshot): string {
  if (snapshot.policyState === "legacy" || snapshot.policyState === "invalid")
    return t("series.optionsEdit.typeUnavailable");
  const mode = snapshot.storedMonitorMode;
  if (mode === null) return t("series.optionsEdit.monitorUnspecified");
  return t(`series.optionsEdit.monitorMode.${mode}`);
}

interface SaveVariables {
  identityId: string;
  dialogEpoch: number;
  snapshot: SeriesOptionsSnapshot;
  request: SaveSeriesOptionsRequest;
}

/** Edit Series type and future-sync preference without changing current monitor state. */
export function EditSeriesOptions({ itemId, itemTitle }: { itemId: string; itemTitle: string }) {
  const queryClient = useQueryClient();
  const session = useSession();
  const editorId = useId().replaceAll(":", "");
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<SeriesOptionsDraft | null>(null);
  const [reviewedSnapshot, setReviewedSnapshot] = useState<SeriesOptionsSnapshot | null>(null);
  const [recoveryState, setRecoveryState] = useState<"ready" | "reload" | "review">("ready");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [reloadInProgress, setReloadInProgress] = useState(false);
  const pendingLock = useRef(false);
  const refreshRequired = useRef(false);
  const acknowledgedRevision = useRef<string | null>(null);
  const focusReturnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const typeSelectRef = useRef<HTMLSelectElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const reloadButtonRef = useRef<HTMLButtonElement | null>(null);
  const reviewButtonRef = useRef<HTMLButtonElement | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const monitorModeTouched = useRef(false);
  const initialFocusAppliedRef = useRef(false);
  const priorRecoveryStateRef = useRef<"ready" | "reload" | "review">("ready");
  const identityRef = useRef(itemId);
  const dialogEpochRef = useRef(0);
  const isCurrentDialog = (identityId: string, epoch: number): boolean =>
    identityRef.current === identityId && dialogEpochRef.current === epoch;
  const optionsQueryKey = ["library-series-options", itemId] as const;

  const optionsQuery = useQuery<unknown>({
    queryKey: optionsQueryKey,
    queryFn: ({ signal }) => api<unknown>(optionsPath(itemId), { signal }),
    enabled: open,
    retry: false,
    refetchInterval: open ? 30_000 : false,
  });
  const mode = useRuntimeMode({ enabled: open });
  const observe = useObserveMode({ enabled: open });

  const currentSnapshot = isSeriesOptionsSnapshot(optionsQuery.data, itemId)
    ? optionsQuery.data
    : null;
  const snapshotInvalid = optionsQuery.isSuccess && currentSnapshot === null;
  const sessionKnown = session.isSuccess && session.data !== null;
  const runtimeKnown =
    mode.isSuccess && observe.isSuccess && !mode.isStale && !observe.isStale;
  const isAdmin = session.isSuccess && session.data !== null && session.data.user.role === "admin";
  const runtimeNormal =
    runtimeKnown && mode.data.semantics.mode === "normal" && observe.data.observe === false;
  const canMutate = isAdmin && runtimeNormal;
  const permissionMessage =
    session.isError || mode.isError || observe.isError
      ? t("series.optionsEdit.permissionUnavailable")
      : !sessionKnown || !runtimeKnown
        ? t("series.optionsEdit.permissionChecking")
        : !isAdmin
          ? t("series.optionsEdit.permissionAdmin")
          : observe.data.observe
            ? t("series.optionsEdit.permissionObserve")
            : !runtimeNormal
              ? t("series.optionsEdit.permissionNormal")
              : null;
  const readPending =
    optionsQuery.isPending ||
    optionsQuery.isFetching ||
    session.isPending ||
    session.isFetching ||
    mode.isPending ||
    observe.isPending ||
    (mode.isStale && mode.isFetching) ||
    (observe.isStale && observe.isFetching);
  const readError = optionsQuery.isError || snapshotInvalid;
  const readErrorDetail =
    optionsQuery.error instanceof Error && !snapshotInvalid ? optionsQuery.error.message : null;

  const saveMutation = useMutation<unknown, Error, SaveVariables>({
    mutationFn: ({ identityId, request }) =>
      api<unknown>(optionsPath(identityId), {
        method: "PUT",
        body: JSON.stringify(request),
      }),
    onSuccess: async (response, variables) => {
      if (!isCurrentDialog(variables.identityId, variables.dialogEpoch)) {
        if (
          isMatchingSeriesOptionsAcknowledgment(
            response,
            variables.identityId,
            variables.snapshot,
            variables.request
          )
        ) {
          queryClient.setQueryData(["library-series-options", variables.identityId], response);
          void refreshSeriesOptionsRelatedQueries(queryClient, variables.identityId).catch(() => {
            // Do not surface a closed item's refresh result in the newly selected item.
          });
        }
        return;
      }
      if (
        !isMatchingSeriesOptionsAcknowledgment(
          response,
          variables.identityId,
          variables.snapshot,
          variables.request
        )
      ) {
        acknowledgedRevision.current = null;
        refreshRequired.current = true;
        setSavedMessage(null);
        setSaveError(t("series.optionsEdit.acknowledgmentUnknown"));
        setRecoveryState("reload");
        return;
      }
      await finishAcknowledgment(response, variables.identityId, variables.dialogEpoch);
    },
    onError: (error, variables) => {
      if (!isCurrentDialog(variables.identityId, variables.dialogEpoch)) return;
      setSavedMessage(null);
      setSaveError(error.message || t("series.optionsEdit.saveError"));
      setRecoveryState(seriesOptionsRecoveryState(errorStatus(error)));
    },
    onSettled: () => {
      pendingLock.current = false;
    },
  });

  const isPending = pendingLock.current || saveMutation.isPending;

  async function finishAcknowledgment(
    acknowledgment: SeriesOptionsSnapshot,
    identityId: string,
    dialogEpoch: number
  ): Promise<void> {
    queryClient.setQueryData(["library-series-options", identityId], acknowledgment);
    acknowledgedRevision.current = acknowledgment.revision;
    monitorModeTouched.current = false;
    setReviewedSnapshot(acknowledgment);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(null);
    refreshRequired.current = true;
    try {
      await refreshSeriesOptionsRelatedQueries(queryClient, identityId);
      if (!isCurrentDialog(identityId, dialogEpoch)) return;
      const refreshed = await optionsQuery.refetch({ throwOnError: true });
      if (!isCurrentDialog(identityId, dialogEpoch)) return;
      if (!refreshed.isSuccess || !isSeriesOptionsSnapshot(refreshed.data, identityId)) {
        throw refreshed.error ?? new Error(t("series.optionsEdit.loadFailed"));
      }
      if (refreshed.data.revision !== acknowledgment.revision) {
        setRecoveryState("review");
        setSaveError(t("series.optionsEdit.savedChanged"));
        return;
      }
      refreshRequired.current = false;
      acknowledgedRevision.current = null;
      setReviewedSnapshot(refreshed.data);
      setSavedMessage(t("series.optionsEdit.saved"));
    } catch {
      if (!isCurrentDialog(identityId, dialogEpoch)) return;
      setSavedMessage(null);
      setSaveError(t("series.optionsEdit.savedRefreshFailed"));
      setRecoveryState("reload");
    }
  }

  useEffect(() => {
    if (identityRef.current === itemId) return;
    identityRef.current = itemId;
    dialogEpochRef.current += 1;
    setOpen(false);
    setDraft(null);
    setReviewedSnapshot(null);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(null);
    setReloadInProgress(false);
    monitorModeTouched.current = false;
    refreshRequired.current = false;
    acknowledgedRevision.current = null;
  }, [itemId]);

  useEffect(() => {
    if (!open || draft || !currentSnapshot || optionsQuery.isFetching || readError) return;
    if (!currentSnapshot.editable) return;
    try {
      monitorModeTouched.current = false;
      setReviewedSnapshot(currentSnapshot);
      setDraft(createSeriesOptionsDraft(currentSnapshot));
    } catch {
      // A malformed or noneditable policy never becomes a writable draft.
    }
  }, [currentSnapshot, draft, open, optionsQuery.isFetching, readError]);

  useEffect(() => {
    if (
      !open ||
      !draft ||
      !reviewedSnapshot ||
      !currentSnapshot ||
      optionsQuery.isFetching ||
      optionsQuery.isError ||
      isPending ||
      recoveryState !== "ready" ||
      currentSnapshot.revision === reviewedSnapshot.revision
    ) {
      return;
    }
    setRecoveryState("review");
    setSavedMessage(null);
    setSaveError(t("series.optionsEdit.revisionChanged"));
  }, [
    currentSnapshot,
    draft,
    isPending,
    open,
    optionsQuery.isError,
    optionsQuery.isFetching,
    recoveryState,
    reviewedSnapshot,
  ]);

  useEffect(() => {
    if (!open) {
      initialFocusAppliedRef.current = false;
      priorRecoveryStateRef.current = "ready";
      return;
    }
    const launcher = focusReturnRef.current;
    headingRef.current?.focus();
    return () => {
      if (!pendingLock.current && launcher?.isConnected) launcher.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open || initialFocusAppliedRef.current || readPending) return;
    if (currentSnapshot?.editable && !readError && !draft) return;
    const target =
      currentSnapshot?.editable && !readError ? typeSelectRef.current : retryButtonRef.current;
    const focusTarget = target?.isConnected ? target : closeButtonRef.current;
    if (!focusTarget?.isConnected) return;
    initialFocusAppliedRef.current = true;
    focusTarget.focus();
  }, [currentSnapshot, draft, open, readError, readPending, recoveryState]);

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
        closeDialog();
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
  }, [open, saveMutation.isPending]);

  const closeDialog = (): void => {
    if (pendingLock.current || saveMutation.isPending) return;
    dialogEpochRef.current += 1;
    setReloadInProgress(false);
    setOpen(false);
  };

  const retryRead = async (): Promise<void> => {
    setSaveError(null);
    setSavedMessage(null);
    try {
      await optionsQuery.refetch({ throwOnError: true });
    } catch {
      // Keep the existing draft and failed-read state available for another retry.
    }
  };

  const reloadCurrent = async (): Promise<void> => {
    if (isPending || reloadInProgress) return;
    const identityId = itemId;
    const dialogEpoch = dialogEpochRef.current;
    setReloadInProgress(true);
    setSaveError(null);
    setSavedMessage(null);
    try {
      const refreshed = await optionsQuery.refetch({ throwOnError: true });
      if (!isCurrentDialog(identityId, dialogEpoch)) return;
      if (!refreshed.isSuccess || !isSeriesOptionsSnapshot(refreshed.data, identityId)) {
        throw refreshed.error ?? new Error(t("series.optionsEdit.loadFailed"));
      }
      if (refreshRequired.current) {
        await refreshSeriesOptionsRelatedQueries(queryClient, identityId);
        if (!isCurrentDialog(identityId, dialogEpoch)) return;
        const latest = await optionsQuery.refetch({ throwOnError: true });
        if (!isCurrentDialog(identityId, dialogEpoch)) return;
        if (!latest.isSuccess || !isSeriesOptionsSnapshot(latest.data, identityId)) {
          throw latest.error ?? new Error(t("series.optionsEdit.loadFailed"));
        }
        if (
          acknowledgedRevision.current !== null &&
          latest.data.revision === acknowledgedRevision.current
        ) {
          refreshRequired.current = false;
          acknowledgedRevision.current = null;
          monitorModeTouched.current = false;
          setReviewedSnapshot(latest.data);
          setRecoveryState("ready");
          setSaveError(null);
          setSavedMessage(t("series.optionsEdit.saved"));
          return;
        }
      }
      setRecoveryState("review");
      setSaveError(t("series.optionsEdit.revisionChanged"));
    } catch (error) {
      if (!isCurrentDialog(identityId, dialogEpoch)) return;
      setSaveError(error instanceof Error ? error.message : t("series.optionsEdit.loadFailed"));
      setRecoveryState("reload");
    } finally {
      if (isCurrentDialog(identityId, dialogEpoch)) setReloadInProgress(false);
    }
  };

  const reviewCurrent = (): void => {
    if (
      !currentSnapshot ||
      !draft ||
      optionsQuery.isFetching ||
      optionsQuery.isError ||
      recoveryState !== "review"
    ) {
      return;
    }
    const reviewedDraft: SeriesOptionsDraft = monitorModeTouched.current
      ? draft
      : currentSnapshot.storedMonitorMode === null
        ? {
            seriesType: draft.seriesType,
            ...(draft.seasonFolder === undefined ? {} : { seasonFolder: draft.seasonFolder }),
          }
        : { ...draft, storedMonitorMode: currentSnapshot.storedMonitorMode };
    setDraft(reviewedDraft);
    setReviewedSnapshot(currentSnapshot);
    setRecoveryState("ready");
    setSaveError(null);
    setSavedMessage(t("series.optionsEdit.reviewed"));
  };

  const requestError = (() => {
    if (!draft || !reviewedSnapshot) return null;
    try {
      buildSaveSeriesOptionsRequest(reviewedSnapshot, draft);
      return null;
    } catch (error) {
      return error instanceof SeriesOptionsDraftError ? error : null;
    }
  })();

  const canSave = Boolean(
    canMutate &&
    currentSnapshot?.editable &&
    draft &&
    reviewedSnapshot &&
    !requestError &&
    recoveryState === "ready" &&
    !readPending &&
    !readError &&
    currentSnapshot.revision === reviewedSnapshot.revision &&
    !isPending
  );

  const submit = (): void => {
    if (
      !canSave ||
      !draft ||
      !reviewedSnapshot ||
      !currentSnapshot ||
      currentSnapshot.revision !== reviewedSnapshot.revision
    ) {
      return;
    }
    let request: SaveSeriesOptionsRequest;
    try {
      request = buildSaveSeriesOptionsRequest(reviewedSnapshot, draft);
    } catch (error) {
      setSaveError(
        error instanceof SeriesOptionsDraftError && error.code === "noChanges"
          ? t("series.optionsEdit.noChanges")
          : t("series.optionsEdit.saveError")
      );
      return;
    }
    pendingLock.current = true;
    acknowledgedRevision.current = null;
    setSaveError(null);
    setSavedMessage(null);
    saveMutation.mutate({
      identityId: itemId,
      dialogEpoch: dialogEpochRef.current,
      snapshot: reviewedSnapshot,
      request,
    });
  };

  return (
    <>
      <Button
        variant="secondary"
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={isPending}
        onClick={(event) => {
          focusReturnRef.current = event.currentTarget;
          dialogEpochRef.current += 1;
          setReloadInProgress(false);
          setDraft(null);
          setReviewedSnapshot(null);
          setRecoveryState("ready");
          setSaveError(null);
          setSavedMessage(null);
          refreshRequired.current = false;
          acknowledgedRevision.current = null;
          setOpen(true);
        }}
      >
        {t("series.optionsEdit.open")}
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
            aria-labelledby={`edit-${editorId}-series-options-title`}
            aria-describedby={`edit-${editorId}-series-options-description`}
            aria-busy={readPending || isPending || undefined}
            tabIndex={-1}
            className="mx-auto max-h-[92vh] max-sm:flex max-sm:max-h-[calc(100dvh_-_var(--keyboard-inset,0px)_-_2rem)] max-sm:flex-col w-full max-w-2xl overflow-hidden rounded-panel border border-rule-strong bg-canvas shadow-e4"
          >
            <header className="flex items-start justify-between gap-4 border-b border-rule bg-shell px-4 py-3">
              <div className="min-w-0">
                <h2
                  ref={headingRef}
                  id={`edit-${editorId}-series-options-title`}
                  tabIndex={-1}
                  className="text-base font-semibold"
                >
                  {t("series.optionsEdit.title")}
                </h2>
                <p className="mt-1 truncate text-xs text-ink-3">{itemTitle}</p>
              </div>
              <Button
                ref={closeButtonRef}
                variant="ghost"
                aria-label={t("series.optionsEdit.close")}
                onClick={closeDialog}
                disabled={isPending}
              >
                {t("series.optionsEdit.cancel")}
              </Button>
            </header>
            <div className="max-h-[calc(92vh-9rem)] max-sm:min-h-0 max-sm:max-h-none max-sm:flex-1 space-y-4 overflow-y-auto p-4">
              <p
                id={`edit-${editorId}-series-options-description`}
                className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui leading-relaxed text-ink-2"
              >
                {t("series.optionsEdit.description")}
              </p>
              {permissionMessage ? (
                <p role="status" className="text-sm text-warning">
                  {permissionMessage}
                </p>
              ) : null}
              {readPending && !readError ? (
                <p role="status" className="text-sm text-ink-3">
                  {t("series.optionsEdit.loading")}
                </p>
              ) : null}
              {readError ? (
                <div
                  role="alert"
                  className="space-y-2 border-l-4 border-danger bg-danger/10 p-3 text-sm"
                >
                  <p>{t("series.optionsEdit.loadFailed")}</p>
                  {readErrorDetail ? <p className="text-xs text-ink-2">{readErrorDetail}</p> : null}
                  <Button
                    variant="secondary"
                    ref={retryButtonRef}
                    onClick={() => void retryRead()}
                    disabled={isPending}
                  >
                    {t("series.optionsEdit.retry")}
                  </Button>
                </div>
              ) : null}
              {currentSnapshot ? (
                <section
                  aria-label={t("series.optionsEdit.currentSettings")}
                  className="rounded-control border border-rule bg-shell p-3"
                >
                  <h3 className="mb-2 text-xs font-semibold">
                    {t("series.optionsEdit.currentSettings")}
                  </h3>
                  <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
                    <dt className="text-ink-3">{t("series.optionsEdit.currentType")}</dt>
                    <dd className="min-w-0 break-words text-ink">
                      {currentSnapshot.seriesType
                        ? typeLabel(currentSnapshot.seriesType)
                        : t("series.optionsEdit.typeUnavailable")}
                      {currentSnapshot.policyState === "default"
                        ? ` · ${t("series.optionsEdit.inheritedDefault")}`
                        : ""}
                    </dd>
                    <dt className="text-ink-3">{t("series.optionsEdit.monitorPreference")}</dt>
                    <dd className="min-w-0 break-words text-ink">
                      {monitorModeLabel(currentSnapshot)}
                    </dd>
                  </dl>
                </section>
              ) : null}
              {currentSnapshot && !currentSnapshot.editable ? (
                <p
                  role="alert"
                  className="border-l-4 border-warning bg-warning/10 px-3 py-2 text-sm"
                >
                  {currentSnapshot.policyState === "legacy"
                    ? t("series.optionsEdit.legacyReadOnly")
                    : t("series.optionsEdit.invalidReadOnly")}
                </p>
              ) : null}
              {draft && reviewedSnapshot ? (
                <section className="space-y-2">
                  <label
                    htmlFor={`edit-${editorId}-series-type`}
                    className="block text-label uppercase tracking-label text-ink-3"
                  >
                    {t("series.optionsEdit.typeLabel")}
                  </label>
                  <select
                    ref={typeSelectRef}
                    id={`edit-${editorId}-series-type`}
                    aria-label={t("series.optionsEdit.typeLabel")}
                    value={draft.seriesType}
                    onChange={(event) => {
                      const seriesType = event.target.value as EditableSeriesType;
                      setDraft((current) => (current ? { ...current, seriesType } : current));
                      setSaveError(null);
                      setSavedMessage(null);
                    }}
                    disabled={
                      isPending ||
                      !canMutate ||
                      !currentSnapshot?.editable ||
                      recoveryState !== "ready" ||
                      readError
                    }
                    className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                  >
                    <option value="standard">{typeLabel("standard")}</option>
                    <option value="daily">{typeLabel("daily")}</option>
                    <option value="anime">{typeLabel("anime")}</option>
                  </select>
                  {draft.seasonFolder !== undefined && (
                    <>
                      <Toggle
                        id={`edit-${editorId}-season-folder`}
                        label={t("series.optionsEdit.seasonFolder")}
                        checked={draft.seasonFolder}
                        onChange={(seasonFolder) => {
                          setDraft((current) => (current ? { ...current, seasonFolder } : current));
                          setSaveError(null);
                          setSavedMessage(null);
                        }}
                        disabled={
                          isPending ||
                          !canMutate ||
                          !currentSnapshot?.editable ||
                          recoveryState !== "ready" ||
                          readError
                        }
                      />
                      <p className="text-xs leading-relaxed text-ink-3">
                        {t("series.optionsEdit.seasonFolderHint")}
                      </p>
                    </>
                  )}
                </section>
              ) : null}
              {draft && reviewedSnapshot ? (
                <section className="space-y-2">
                  <label
                    htmlFor={`edit-${editorId}-series-monitor-mode`}
                    className="block text-label uppercase tracking-label text-ink-3"
                  >
                    {t("series.optionsEdit.monitorPreference")}
                  </label>
                  <p
                    id={`edit-${editorId}-series-monitor-mode-description`}
                    className="text-xs leading-relaxed text-ink-3"
                  >
                    {t("series.optionsEdit.monitorPreferenceDescription")}
                  </p>
                  <select
                    id={`edit-${editorId}-series-monitor-mode`}
                    aria-label={t("series.optionsEdit.monitorPreference")}
                    aria-describedby={`edit-${editorId}-series-monitor-mode-description`}
                    value={draft.storedMonitorMode ?? ""}
                    onChange={(event) => {
                      const storedMonitorMode = event.target.value as EditableSeriesMonitorMode;
                      monitorModeTouched.current = true;
                      setDraft((current) =>
                        current ? { ...current, storedMonitorMode } : current
                      );
                      setSaveError(null);
                      setSavedMessage(null);
                    }}
                    disabled={
                      isPending ||
                      !canMutate ||
                      !currentSnapshot?.editable ||
                      recoveryState !== "ready" ||
                      readError
                    }
                    className="min-h-11 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm text-ink outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                  >
                    <option value="" disabled>
                      {t("series.optionsEdit.monitorKeepCurrent")}
                    </option>
                    {EDITABLE_MONITOR_MODES.map((monitorMode) => (
                      <option key={monitorMode} value={monitorMode}>
                        {t(`series.optionsEdit.monitorMode.${monitorMode}` as never)}
                      </option>
                    ))}
                  </select>
                </section>
              ) : null}
              {requestError?.code === "noChanges" ? (
                <p className="text-xs text-ink-3">{t("series.optionsEdit.noChanges")}</p>
              ) : null}
              {recoveryState === "reload" ? (
                <section className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink-2">
                  {currentSnapshot &&
                  reviewedSnapshot &&
                  currentSnapshot.revision !== reviewedSnapshot.revision ? (
                    <CurrentValues snapshot={currentSnapshot} />
                  ) : null}
                  <p role={saveError ? "alert" : undefined}>
                    {saveError ?? t("series.optionsEdit.reloadPrompt")}
                  </p>
                  <Button
                    ref={reloadButtonRef}
                    variant="secondary"
                    onClick={() => void reloadCurrent()}
                    disabled={isPending || reloadInProgress || optionsQuery.isFetching}
                  >
                    {t("series.optionsEdit.reload")}
                  </Button>
                </section>
              ) : null}
              {recoveryState === "review" ? (
                <section className="space-y-2 border-l-4 border-warning bg-warning/10 p-3 text-sm text-ink-2">
                  {currentSnapshot ? <CurrentValues snapshot={currentSnapshot} /> : null}
                  <p>{t("series.optionsEdit.reviewPrompt")}</p>
                  <Button
                    ref={reviewButtonRef}
                    variant="secondary"
                    onClick={reviewCurrent}
                    disabled={
                      !currentSnapshot ||
                      optionsQuery.isFetching ||
                      optionsQuery.isError ||
                      isPending
                    }
                  >
                    {t("series.optionsEdit.review")}
                  </Button>
                </section>
              ) : null}
              {saveError && recoveryState !== "reload" ? (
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
              <Button variant="ghost" onClick={closeDialog} disabled={isPending}>
                {t("series.optionsEdit.cancel")}
              </Button>
              <Button ref={saveButtonRef} variant="primary" onClick={submit} disabled={!canSave}>
                {isPending ? t("series.optionsEdit.saving") : t("series.optionsEdit.save")}
              </Button>
            </footer>
          </section>
        </div>
      ) : null}
    </>
  );
}

function CurrentValues({ snapshot }: { snapshot: SeriesOptionsSnapshot }) {
  return (
    <section
      aria-label={t("series.optionsEdit.currentValuesTitle")}
      aria-live="polite"
      className="rounded-control border border-rule bg-canvas p-3"
    >
      <h3 className="mb-2 text-xs font-semibold">{t("series.optionsEdit.currentValuesTitle")}</h3>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-xs">
        <dt className="text-ink-3">{t("series.optionsEdit.currentType")}</dt>
        <dd className="min-w-0 break-words text-ink">
          {snapshot.seriesType
            ? typeLabel(snapshot.seriesType)
            : t("series.optionsEdit.typeUnavailable")}
        </dd>
        <dt className="text-ink-3">{t("series.optionsEdit.monitorPreference")}</dt>
        <dd className="min-w-0 break-words text-ink">{monitorModeLabel(snapshot)}</dd>
      </dl>
    </section>
  );
}

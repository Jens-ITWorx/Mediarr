import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { ApiRequestError, api } from "../lib/api.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import {
  bookEditionIsbnAccess,
  bookEditionIsbnRequest,
  createBookEditionIsbnChange,
  isBookEditionIsbnResponse,
  isCurrentBookEditionIsbnChange,
  resolveBookEditionIsbn,
  validateBookEditionIsbn,
  type BookEditionIsbnChange,
} from "../lib/book-edition-isbn.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { UiIcon } from "./UiIcon.js";
import { Button, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface Props {
  workId: string;
  editionId: string;
  editionLabel: string;
  work: unknown;
  edition: unknown;
  detailReady: boolean;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const connected = () => onlineManager.isOnline() && navigator.onLine;
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);

export function EditBookEditionIsbn(props: Props) {
  const client = useQueryClient();
  const router = useRouter();
  const online = useSyncExternalStore(subscribeOnline, connected);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [clear, setClear] = useState(false);
  const [ready, setReady] = useState(false);
  const [change, setChange] = useState<BookEditionIsbnChange | null>(null);
  const [busy, setBusy] = useState(false);
  const [putPending, setPutPending] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [notice, setNotice] = useState("");
  const busyRef = useRef(false);
  const putRef = useRef(false);
  const reviewActor = useRef<string | null>(null);
  const lifecycle = useRef({ generation: 0, epoch: 0, alive: false });
  const metadataKey = ["books", "edition-isbn-metadata", props.workId, props.editionId] as const;
  const detailKey = ["books", "work", props.workId] as const;
  const endpoint = `/books/works/${props.workId}/editions/${props.editionId}/isbn-metadata`;
  const metadataQuery = useQuery<unknown>({
    queryKey: metadataKey,
    queryFn: () => api<unknown>(endpoint),
    enabled: false,
    retry: false,
    refetchOnWindowFocus: false,
  });
  useConfigurationNavigationGuard(false, putPending, t("residual.an_isbn_save_is_in_progress_87215e"));

  useLayoutEffect(() => {
    lifecycle.current = { generation: lifecycle.current.generation + 1, epoch: 0, alive: true };
    busyRef.current = false;
    putRef.current = false;
    setOpen(false);
    setDraft("");
    setClear(false);
    setReady(false);
    setChange(null);
    setBusy(false);
    setPutPending(false);
    setRefreshRequired(false);
    setNotice("");
    return () => {
      lifecycle.current = {
        ...lifecycle.current,
        alive: false,
        epoch: lifecycle.current.epoch + 1,
      };
    };
  }, [props.workId, props.editionId]);

  useLayoutEffect(
    () =>
      router.subscribe("onBeforeNavigate", () => {
        if (putRef.current || !busyRef.current) return;
        // A route transition can start before React retires this mounted view.
        lifecycle.current.epoch++;
        busyRef.current = false;
        setBusy(false);
        setChange(null);
        reviewActor.current = null;
        setRefreshRequired(true);
        setNotice(t("residual.navigation_cancelled_the_isbn_check_no_save_was_sent_93891a"));
      }),
    [router]
  );

  function current() {
    const data = client.getQueryData<unknown>(detailKey);
    const work = record(data) ? data.work : undefined;
    const edition =
      record(work) && Array.isArray(work.editions)
        ? work.editions.find((item) => record(item) && item.id === props.editionId)
        : undefined;
    const session = client.getQueryData<unknown>(["session"]);
    const user = record(session) && record(session.user) ? session.user : null;
    const observe = client.getQueryData<unknown>(["operations-observe"]);
    const idle = (key: readonly string[]) => {
      const state = client.getQueryState(key);
      return state?.status === "success" && state.fetchStatus === "idle";
    };
    const authority = bookEditionIsbnAccess({
      sessionReady: idle(["session"]),
      isAdmin: user?.role === "admin",
      observeReady: idle(["operations-observe"]),
      observe: record(observe) ? observe.observe : undefined,
      detailReady: props.detailReady && idle(detailKey),
      expectedWorkId: props.workId,
      expectedEditionId: props.editionId,
      work,
      edition,
    });
    const metadata = client.getQueryData<unknown>(metadataKey);
    const snapshot = idle(metadataKey)
      ? resolveBookEditionIsbn(work, edition, metadata, props.workId, props.editionId)
      : null;
    return {
      work,
      edition,
      metadata,
      snapshot,
      actor: typeof user?.id === "string" && user.id ? user.id : null,
      allowed: connected() && authority.allowed && !!user?.id,
      authorityPending:
        props.detailReady &&
        idle(detailKey) &&
        user?.role === "admin" &&
        record(observe) &&
        observe.observe === false &&
        client.getQueryState(["session"])?.status === "success" &&
        client.getQueryState(["operations-observe"])?.status === "success" &&
        !authority.allowed &&
        (authority.reason === "session-unknown" || authority.reason === "observe-unknown"),
    };
  }

  function begin() {
    lifecycle.current.epoch++;
    busyRef.current = true;
    setBusy(true);
    return { ...lifecycle.current };
  }
  type Token = ReturnType<typeof begin>;
  function alive(token: Token) {
    return (
      lifecycle.current.alive &&
      lifecycle.current.generation === token.generation &&
      lifecycle.current.epoch === token.epoch
    );
  }
  function finish(token: Token) {
    if (!alive(token)) return;
    busyRef.current = false;
    putRef.current = false;
    setBusy(false);
    setPutPending(false);
  }
  function uncertain(message: string) {
    setRefreshRequired(true);
    setChange(null);
    reviewActor.current = null;
    setNotice(message);
  }

  async function fresh(token: Token) {
    if (!connected()) throw new Error(t("editBookEditionIsbn.offlineReconnectThenRefresh"));
    // Detached reads cannot inherit an older observer request. Cancel its cache adoption first.
    for (const queryKey of [["session"], ["operations-observe"], detailKey, metadataKey]) {
      await client.cancelQueries({ queryKey, exact: true });
      if (!alive(token)) return null;
    }
    const [session, observe, detail, metadata] = await Promise.all([
      api<unknown>("/auth/session"),
      api<unknown>("/operations/observe"),
      api<unknown>(`/books/works/${props.workId}`),
      api<unknown>(endpoint),
    ]);
    if (!alive(token) || !connected()) return null;
    client.setQueryData(["session"], session);
    client.setQueryData(["operations-observe"], observe);
    client.setQueryData(detailKey, detail);
    client.setQueryData(metadataKey, metadata);
    return current();
  }

  async function refresh(initialize = false) {
    if (busyRef.current || putRef.current) return;
    const token = begin();
    setChange(null);
    reviewActor.current = null;
    setRefreshRequired(true);
    setNotice(t("residual.refreshing_isbn_2ec66a"));
    try {
      const beforeActor = current().actor;
      const latest = await fresh(token);
      if (!alive(token)) return;
      if (!latest?.allowed || !latest.snapshot || !latest.actor || latest.actor !== beforeActor) {
        uncertain(
          t("residual.current_permissions_edition_membership_or_isbn_could_f8dd30")
        );
        return;
      }
      if (initialize) {
        setDraft(latest.snapshot.isbn ?? "");
        setClear(false);
        setReady(true);
      }
      setRefreshRequired(false);
      setNotice("");
    } catch (error) {
      if (alive(token)) uncertain(errorMessage(error, "ISBN refresh failed. Draft retained."));
    } finally {
      finish(token);
    }
  }

  async function save() {
    if (!change || busyRef.current || putRef.current || refreshRequired) return;
    const selected = change;
    const actor = reviewActor.current;
    const request = bookEditionIsbnRequest(selected);
    const matches = (state: ReturnType<typeof current>) =>
      state.allowed &&
      !!actor &&
      state.actor === actor &&
      isCurrentBookEditionIsbnChange(
        state.work,
        state.edition,
        state.metadata,
        props.workId,
        props.editionId,
        selected
      );
    if (!request || !matches(current())) {
      uncertain(t("residual.the_reviewed_isbn_or_permissions_changed_no_save_was_4c856f"));
      return;
    }
    const token = begin();
    setNotice(t("residual.checking_current_isbn_and_permissions_aee2f1"));
    try {
      const preflight = await fresh(token);
      if (!alive(token)) return;
      if (!preflight || !matches(preflight) || !connected()) {
        uncertain(t("residual.the_reviewed_isbn_or_permissions_changed_no_save_was_4c856f"));
        return;
      }
      putRef.current = true;
      setPutPending(true);
      setNotice(t("residual.saving_isbn_0bb7ae"));
      const result = await api<unknown>(endpoint, { method: "PUT", body: JSON.stringify(request) });
      if (!alive(token)) return;
      if (!isBookEditionIsbnResponse(result, selected)) {
        uncertain(
          t("residual.the_save_response_did_not_match_this_isbn_review_dra_408b0c")
        );
        return;
      }
      const confirmed = await fresh(token);
      if (!alive(token)) return;
      if (
        !confirmed?.allowed ||
        confirmed.actor !== actor ||
        !confirmed.snapshot ||
        confirmed.snapshot.isbn !== selected.changes.isbn ||
        confirmed.snapshot.field.sourceProvider !== "manual" ||
        !confirmed.snapshot.field.locked ||
        !record(result) ||
        confirmed.snapshot.revision !== result.revision
      ) {
        uncertain(
          t("residual.the_save_could_not_be_confirmed_against_current_perm_cf4b4b")
        );
        return;
      }
      await client.invalidateQueries({ queryKey: ["books"], refetchType: "none" });
      if (!alive(token)) return;
      await client.invalidateQueries({ queryKey: ["wanted"], refetchType: "none" });
      if (!alive(token)) return;
      if (!current().allowed || current().actor !== actor) {
        uncertain(t("residual.permissions_changed_after_the_response_refresh_requi_7f9ace"));
        return;
      }
      setOpen(false);
      setChange(null);
      setNotice(t("residual.isbn_updated_c35aab"));
    } catch (error) {
      if (alive(token))
        uncertain(
          errorMessage(error, "ISBN save was not confirmed. Draft retained. Refresh required.")
        );
    } finally {
      finish(token);
    }
  }

  function close() {
    if (putRef.current) return;
    lifecycle.current.epoch++;
    busyRef.current = false;
    setBusy(false);
    setOpen(false);
    setChange(null);
    setNotice("");
  }

  const state = current();
  const proposed = clear ? null : draft;
  const validation = validateBookEditionIsbn(proposed);
  const candidate = state.snapshot ? createBookEditionIsbnChange(state.snapshot, proposed) : null;
  const currentReview =
    !!change &&
    state.allowed &&
    state.actor === reviewActor.current &&
    isCurrentBookEditionIsbnChange(
      state.work,
      state.edition,
      state.metadata,
      props.workId,
      props.editionId,
      change
    );
  const ebook = record(props.edition) && props.edition.kind === "ebook";
  const disabled = !state.allowed || !online || !props.detailReady;
  const inputId = `edition-isbn-${props.editionId}`;

  const actionSnapshot = useRef<typeof state.snapshot | null>(null);
  useEffect(() => { if (state.snapshot) actionSnapshot.current = state.snapshot; }, [state.snapshot]);
  const actionBase = state.snapshot ?? actionSnapshot.current;
  const actionsDirty = ready && !!actionBase && (clear || draft !== (actionBase.isbn ?? ""));
  const footerActions = (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={putPending} label={t("editBookEditionIsbn.editIsbn")} className="flex flex-wrap items-center justify-between gap-2">
            <Button variant="secondary" disabled={putPending} onClick={close}>{t("editBookEditionIsbn.cancel")}</Button>
            <Button
              variant="secondary"
              disabled={busy || !online}
              onClick={() => void refresh(!ready)}
            >{t("editBookEditionIsbn.refresh")}</Button>
            {change ? (
              <>
                <Button variant="secondary" disabled={busy} onClick={() => setChange(null)}>{t("editBookEditionIsbn.editDraft")}</Button>
                <Button
                  variant="primary"
                  disabled={
                    busy ||
                    disabled ||
                    refreshRequired ||
                    !currentReview ||
                    metadataQuery.isFetching
                  }
                  onClick={() => void save()}
                >
                  {putPending ? t("editBookEditionIsbn.saving") : t("editBookEditionIsbn.saveIsbn")}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                disabled={
                  busy ||
                  disabled ||
                  refreshRequired ||
                  !ready ||
                  !candidate ||
                  !validation.valid ||
                  metadataQuery.isFetching
                }
                onClick={() => {
                  if (!candidate || busyRef.current || refreshRequired || !current().allowed)
                    return;
                  reviewActor.current = current().actor;
                  setChange(candidate);
                  setNotice("");
                }}
              >{t("editBookEditionIsbn.reviewChange")}</Button>
            )}

    </DirtyFormActions>
  );
    return (
    <div className="min-w-0">
      {ebook && (
        <Button
          variant="secondary"
          aria-label={t("editBookEditionIsbn.editIsbnFor", { editionLabel: props.editionLabel })}
          title={
            disabled
              ? t("editBookEditionIsbn.isbnEditingUnavailableVerifyAdministrato")
              : t("editBookEditionIsbn.editIsbn")
          }
          disabled={disabled || busy}
          focusableWhenDisabled={open || (state.authorityPending && online)}
          onClick={() => {
            if (busyRef.current || disabled) return;
            setOpen(true);
            setReady(false);
            setClear(false);
            setDraft("");
            setChange(null);
            void refresh(true);
          }}
        >
          <UiIcon name="edit" />
          <span className="sr-only">{t("editBookEditionIsbn.editIsbn")}</span>
        </Button>
      )}
      {!open && notice && (
        <span role="status" className="text-meta text-ink-2">
          {notice}
        </span>
      )}
      <WorkspaceDialog
        footer={footerActions} footerActive={actionsDirty}
        open={open}
        onClose={close}
        closeDisabled={putPending}
        title={t("editBookEditionIsbn.editEditionIsbn")}
        width="lg"
      >
        <div className="grid min-w-0 gap-3" aria-busy={busy}>
          <p className="break-words text-meta font-medium text-ink">{props.editionLabel}</p>
          <dl className="grid gap-1 border-y border-rule py-2 text-meta">
            <dt className="text-ink-3">{t("editBookEditionIsbn.currentIsbn")}</dt>
            <dd
              className="whitespace-pre-wrap break-all text-ink"
              data-testid="current-isbn"
            >
              {state.snapshot?.isbn ?? (state.snapshot ? t("editBookEditionIsbn.none") : t("editBookEditionIsbn.unavailable"))}
            </dd>
          </dl>
          {!change ? (
            <>
              <label htmlFor={inputId} className="grid gap-1 text-meta text-ink-2">{t("editBookEditionIsbn.isbn")}<TextInput
                  id={inputId}
                  aria-label={t("editBookEditionIsbn.editionIsbn")}
                  value={draft}
                  disabled={!ready || busy || clear || refreshRequired || disabled}
                  onChange={(event) => setDraft(event.currentTarget.value)}
                />
              </label>
              {ready && !clear && !validation.valid && (
                <p role="alert" className="text-meta text-danger">{t("editBookEditionIsbn.enterAChecksumValidIsbn")}</p>
              )}
              <label className="flex min-h-11 items-center gap-2 text-meta text-ink-2">
                <input
                  type="checkbox"
                  aria-label={t("editBookEditionIsbn.clearIsbn")}
                  checked={clear}
                  disabled={!ready || busy || refreshRequired || disabled}
                  onChange={(event) => setClear(event.currentTarget.checked)}
                />{t("editBookEditionIsbn.clearIsbn")}</label>
            </>
          ) : (
            <dl className="grid min-w-0 gap-2 border-l-2 border-accent pl-3 text-meta">
              <dt className="font-medium text-ink">{t("editBookEditionIsbn.reviewIsbnChange")}</dt>
              <dd className="whitespace-pre-wrap break-all text-ink-2">
                {change.reviewed.isbn ?? t("editBookEditionIsbn.none")}
              </dd>
              <dt className="text-ink-3">{t("editBookEditionIsbn.newIsbn")}</dt>
              <dd className="whitespace-pre-wrap break-all text-ink">
                {change.changes.isbn ?? t("editBookEditionIsbn.noneClear")}
              </dd>
            </dl>
          )}
          {notice && (
            <p
              role={refreshRequired ? "alert" : "status"}
              className="break-words border-l-2 border-rule-strong pl-3 text-meta text-ink-2"
            >
              {notice}
            </p>
          )}
          {!online && (
            <p role="alert" className="text-meta text-danger">{t("editBookEditionIsbn.offlineReconnectThenRefresh")}</p>
          )}
          {change && !currentReview && !busy && (
            <p role="alert" className="text-meta text-danger">{t("editBookEditionIsbn.reviewIsStaleRefreshRequired")}</p>
          )}

        </div>
      </WorkspaceDialog>
    </div>
  );
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof ApiRequestError
    ? t("editBookEditionIsbn.draftRetainedRefreshRequired", { slice: error.message.slice(0, 1000), status: error.status })
    : fallback;
}

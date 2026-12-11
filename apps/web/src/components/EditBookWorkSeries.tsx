import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal, flushSync } from "react-dom";
import { onlineManager, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { API_V1 } from "@mediarr/contracts";
import { api } from "../lib/api.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import {
  bookWorkSeriesAccess,
  bookWorkSeriesRequest,
  createBookWorkSeriesChange,
  isBookWorkSeriesResponse,
  isCurrentBookWorkSeriesChange,
  parseBookWorkSeriesDraft,
  parseBookWorkSeriesSnapshot,
  resolveBookWorkSeries,
  type BookWorkSeriesChange,
} from "../lib/book-work-series.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { UiIcon } from "./UiIcon.js";
import { Button, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

interface Props {
  workId: string;
  work: unknown;
  detailReady: boolean;
}
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const connected = () => onlineManager.isOnline() && navigator.onLine;
const visible = () => document.visibilityState === "visible";
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const idle = (client: QueryClient, key: readonly string[]) => {
  const state = client.getQueryState(key);
  return state?.status === "success" && state.fetchStatus === "idle";
};

function access(client: QueryClient, workId: string, detailReady: boolean) {
  const detail = client.getQueryData<unknown>(["books", "work", workId]);
  const work = record(detail) ? detail.work : undefined;
  const author = record(detail) ? detail.author : undefined;
  const session = client.getQueryData<unknown>(["session"]);
  const user = record(session) && record(session.user) ? session.user : null;
  const observe = client.getQueryData<unknown>(["operations-observe"]);
  const allowed = bookWorkSeriesAccess({
    expectedWorkId: workId,
    work,
    author,
    detailReady: detailReady && idle(client, ["books", "work", workId]),
    sessionReady: idle(client, ["session"]),
    isAdmin: user?.role === "admin",
    observeReady: idle(client, ["operations-observe"]),
    observe: record(observe) ? observe.observe : undefined,
  }).allowed;
  return {
    work,
    author,
    actor: uuid(user?.id) ? user.id : null,
    allowed: allowed && uuid(user?.id),
  };
}

/** Keep router/dialog hooks isolated from the existing Book detail SSR surface. */
export function EditBookWorkSeries(props: Props) {
  const client = useQueryClient();
  const [opened, setOpened] = useState<{ workId: string; authorId: string } | null>(null);
  const [notice, setNotice] = useState("");
  const state = access(client, props.workId, props.detailReady);
  const sameProjection =
    record(props.work) &&
    record(state.work) &&
    props.work.identityId === state.work.identityId &&
    props.work.authorIdentityId === state.work.authorIdentityId &&
    props.work.seriesName === state.work.seriesName &&
    props.work.seriesPosition === state.work.seriesPosition;
  const canOpen = state.allowed && sameProjection;
  return (
    <>
      <Button
        variant="secondary"
        aria-label={t("editBookWorkSeries.editSeries2")}
        aria-haspopup="dialog"
        aria-expanded={opened?.workId === props.workId}
        title={t("editBookWorkSeries.editSeries2")}
        disabled={!canOpen || opened?.workId === props.workId}
        onClick={() => {
          const latest = access(client, props.workId, props.detailReady);
          if (!latest.allowed || !record(latest.work) || !uuid(latest.work.authorIdentityId))
            return;
          setNotice("");
          setOpened({ workId: props.workId, authorId: latest.work.authorIdentityId });
        }}
      >
        <UiIcon name="format_list_numbered" />{t("editBookWorkSeries.editSeries")}</Button>
      {notice && (
        <span role="status" className="self-center text-meta text-ink-2">
          {notice}
        </span>
      )}
      {opened?.workId === props.workId &&
        createPortal(
          <SeriesDialog
            key={`${opened.workId}:${opened.authorId}`}
            workId={opened.workId}
            authorId={opened.authorId}
            detailReady={props.detailReady}
            onClose={(message = "") => {
              setOpened(null);
              setNotice(message);
            }}
          />,
          document.body
        )}
    </>
  );
}

interface Token {
  generation: number;
  epoch: number;
  kind: "refresh" | "save";
}
function SeriesDialog(props: {
  workId: string;
  authorId: string;
  detailReady: boolean;
  onClose: (message?: string) => void;
}) {
  const client = useQueryClient(),
    router = useRouter();
  const online = useSyncExternalStore(subscribeOnline, connected, () => false);
  const detailKey = ["books", "work", props.workId] as const;
  const metadataKey = ["books", "work-series-metadata", props.workId] as const;
  const endpoint = `/books/works/${props.workId}/series-metadata`;
  useQuery<unknown>({
    queryKey: metadataKey,
    queryFn: () => api<unknown>(endpoint),
    enabled: false,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [name, setName] = useState(""),
    [position, setPosition] = useState("");
  const [clear, setClear] = useState(false),
    [ready, setReady] = useState(false);
  const [change, setChange] = useState<BookWorkSeriesChange | null>(null);
  const [busy, setBusy] = useState(false),
    [putPending, setPutPending] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(true),
    [notice, setNotice] = useState("");
  const lifecycle = useRef({ generation: 0, epoch: 0, alive: false });
  const active = useRef<Token | null>(null),
    putRef = useRef(false),
    blocked = useRef(true);
  const adopting = useRef(false),
    reviewActor = useRef<string | null>(null);
  useConfigurationNavigationGuard(false, putPending, "A Book series save is in progress.");

  function current() {
    const state = access(client, props.workId, props.detailReady);
    const metadata = client.getQueryData<unknown>(metadataKey);
    const snapshot = idle(client, metadataKey)
      ? resolveBookWorkSeries(state.work, state.author, metadata, props.workId)
      : null;
    return {
      ...state,
      metadata,
      snapshot,
      allowed:
        state.allowed &&
        record(state.work) &&
        state.work.authorIdentityId === props.authorId &&
        connected() &&
        visible(),
    };
  }
  function invalidate(message: string) {
    lifecycle.current.epoch++;
    blocked.current = true;
    setRefreshRequired(true);
    setChange(null);
    reviewActor.current = null;
    setNotice(message);
    if (!putRef.current) {
      active.current = null;
      setBusy(false);
    }
  }
  function begin(kind: Token["kind"]): Token {
    const token = {
      generation: lifecycle.current.generation,
      epoch: ++lifecycle.current.epoch,
      kind,
    };
    active.current = token;
    setBusy(true);
    return token;
  }
  function alive(token: Token) {
    return (
      lifecycle.current.alive &&
      lifecycle.current.generation === token.generation &&
      lifecycle.current.epoch === token.epoch &&
      connected() &&
      visible()
    );
  }
  function finish(token: Token) {
    // An invalidated ACK still owns its issued request's lock until that fetch settles.
    if (!lifecycle.current.alive || active.current !== token) return;
    active.current = null;
    putRef.current = false;
    setBusy(false);
    setPutPending(false);
  }
  async function fresh(token: Token) {
    if (!alive(token)) return null;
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
    if (!alive(token)) return null;
    const work = record(detail) ? detail.work : undefined,
      author = record(detail) ? detail.author : undefined;
    const user = record(session) && record(session.user) ? session.user : null;
    const snapshot = resolveBookWorkSeries(work, author, metadata, props.workId);
    if (
      !snapshot ||
      snapshot.authorIdentityId !== props.authorId ||
      !uuid(user?.id) ||
      !bookWorkSeriesAccess({
        expectedWorkId: props.workId,
        work,
        author,
        detailReady: true,
        sessionReady: true,
        isAdmin: user?.role === "admin",
        observeReady: true,
        observe: record(observe) ? observe.observe : undefined,
      }).allowed
    )
      throw new Error(t("editBookWorkSeries.unverifiedSeriesReview"));
    // Validate all four reads before adopting a coherent detail/metadata cache pair.
    adopting.current = true;
    try {
      for (const [key, value] of [
        [["session"], session],
        [["operations-observe"], observe],
        [detailKey, detail],
        [metadataKey, snapshot],
      ] as const) {
        if (!alive(token)) return null;
        client.setQueryData(key, value);
      }
    } finally {
      adopting.current = false;
    }
    return current();
  }
  async function refresh(initialize = false) {
    if (active.current || putRef.current || !connected() || !visible()) return;
    const actor = current().actor,
      token = begin("refresh");
    blocked.current = true;
    setRefreshRequired(true);
    setChange(null);
    reviewActor.current = null;
    setNotice(t("residual.refreshing_series_8e5d0e"));
    try {
      const latest = await fresh(token);
      if (!alive(token)) return;
      if (!latest?.allowed || !latest.snapshot || latest.actor !== actor)
        throw new Error(t("editBookWorkSeries.authorityChanged"));
      if (initialize) {
        setName(latest.snapshot.seriesName ?? "");
        setPosition(
          latest.snapshot.seriesPosition === null ? "" : String(latest.snapshot.seriesPosition)
        );
        setClear(false);
        setReady(true);
      }
      blocked.current = false;
      setRefreshRequired(false);
      setNotice("");
    } catch {
      if (alive(token))
        invalidate(t("residual.series_or_permissions_unavailable_draft_retained_ref_257021"));
    } finally {
      finish(token);
    }
  }
  useLayoutEffect(() => {
    lifecycle.current = { generation: lifecycle.current.generation + 1, epoch: 0, alive: true };
    void refresh(true);
    return () => {
      lifecycle.current.alive = false;
      lifecycle.current.epoch++;
      active.current = null;
    };
  }, [props.workId, props.authorId]);
  useLayoutEffect(() => {
    const interrupt = () =>
      invalidate(
        putRef.current
          ? t("residual.save_outcome_is_unknown_refresh_required_4aabb1")
          : t("residual.series_review_interrupted_refresh_required_f9907d")
      );
    const visibility = () => {
      if (!visible()) interrupt();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (putRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const unsubscribe = onlineManager.subscribe((value) => {
      if (!value) interrupt();
    });
    const route = router.subscribe("onBeforeNavigate", () => {
      if (!putRef.current) interrupt();
    });
    window.addEventListener("offline", interrupt);
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      unsubscribe();
      route();
      window.removeEventListener("offline", interrupt);
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [router]);
  useLayoutEffect(() => {
    const keys = [["session"], ["operations-observe"], detailKey, metadataKey];
    const watched = new Set(keys.map((key) => JSON.stringify(key)));
    const signature = () => {
      const state = current();
      const user = client.getQueryData<unknown>(["session"]),
        observe = client.getQueryData<unknown>(["operations-observe"]);
      const actor = record(user) && record(user.user) ? user.user : null;
      const work = record(state.work) ? state.work : null,
        author = record(state.author) ? state.author : null;
      return JSON.stringify([
        actor?.id,
        actor?.role,
        record(observe) ? observe.observe : null,
        work?.identityId,
        work?.authorIdentityId,
        author?.identityId,
        work?.seriesName,
        work?.seriesPosition,
        parseBookWorkSeriesSnapshot(state.metadata),
        keys.map((key) => idle(client, key)),
      ]);
    };
    let previous = signature();
    return client.getQueryCache().subscribe((event) => {
      if (!watched.has(JSON.stringify(event.query.queryKey))) return;
      const next = signature();
      if (next === previous) return;
      previous = next;
      if (!adopting.current && active.current?.kind !== "refresh")
        invalidate(
          putRef.current
            ? t("residual.save_outcome_is_unknown_refresh_required_4aabb1")
            : t("residual.series_or_permissions_changed_refresh_required_387fe5")
        );
    });
  }, [client, props.workId, props.authorId]);
  useLayoutEffect(() => {
    if (!props.detailReady)
      invalidate(t("residual.book_detail_unavailable_draft_retained_refresh_requi_259be1"));
  }, [props.detailReady]);

  function matches(
    selected: BookWorkSeriesChange,
    actor: string | null,
    state: ReturnType<typeof current>
  ) {
    return (
      state.allowed &&
      !!actor &&
      state.actor === actor &&
      isCurrentBookWorkSeriesChange(
        state.work,
        state.author,
        state.metadata,
        props.workId,
        selected
      )
    );
  }
  async function save() {
    if (!change || blocked.current || active.current || putRef.current) return;
    const selected = change,
      actor = reviewActor.current,
      request = bookWorkSeriesRequest(selected);
    if (!request || !matches(selected, actor, current())) {
      invalidate(t("residual.series_review_changed_no_save_sent_refresh_required_42b8ef"));
      return;
    }
    const token = begin("save");
    let completed = false;
    setNotice(t("residual.checking_current_series_and_permissions_68eec6"));
    try {
      const latest = await fresh(token);
      if (!alive(token)) return;
      if (!latest || !matches(selected, actor, latest) || !matches(selected, actor, current()))
        throw new Error(t("editBookWorkSeries.reviewChanged"));
      putRef.current = true;
      flushSync(() => setPutPending(true));
      if (!alive(token) || !matches(selected, actor, current()))
        throw new Error(t("editBookWorkSeries.dispatchInterrupted"));
      setNotice(t("residual.saving_series_ebf8ec"));
      const response = await fetch(`${API_V1}${endpoint}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(request),
      });
      if (!alive(token)) return;
      if (response.status !== 200) throw new Error(t("editBookWorkSeries.unconfirmedSave"));
      const result: unknown = await response.json();
      if (!alive(token)) return;
      if (!isBookWorkSeriesResponse(result, selected) || !matches(selected, actor, current()))
        throw new Error(t("editBookWorkSeries.unverifiedAcknowledgement"));
      const confirmed = await fresh(token);
      if (!alive(token)) return;
      if (
        !confirmed?.allowed ||
        confirmed.actor !== actor ||
        !confirmed.snapshot ||
        !isBookWorkSeriesResponse(confirmed.snapshot, selected) ||
        JSON.stringify(confirmed.snapshot) !== JSON.stringify(parseBookWorkSeriesSnapshot(result))
      )
        throw new Error(t("editBookWorkSeries.unconfirmedCurrentSeries"));
      for (const key of [
        ["books", "authors"],
        ["books", "wanted"],
        ["library-metadata", "book", props.workId],
        ["workbench"],
        ["books", "organization"],
      ]) {
        await client.invalidateQueries({ queryKey: key, refetchType: "none" });
        if (!alive(token)) return;
      }
      if (!current().allowed || current().actor !== actor) throw new Error(t("editBookWorkSeries.authorityChanged"));
      completed = true;
    } catch {
      if (lifecycle.current.alive && active.current === token)
        invalidate(
          putRef.current
            ? t("residual.save_outcome_is_unknown_draft_retained_refresh_requi_fb2482")
            : t("residual.series_review_changed_no_save_sent_refresh_required_42b8ef")
        );
    } finally {
      finish(token);
      if (completed && lifecycle.current.alive) props.onClose(t("residual.series_updated_ef7f9a"));
    }
  }
  function close() {
    if (putRef.current) return;
    lifecycle.current.epoch++;
    active.current = null;
    props.onClose();
  }
  const state = current(),
    validation = parseBookWorkSeriesDraft(name, position, clear);
  const candidate =
    state.snapshot && validation.valid
      ? createBookWorkSeriesChange(state.snapshot, validation.value)
      : null;
  const reviewCurrent = !!change && matches(change, reviewActor.current, state);
  const disabled = busy || refreshRequired || !state.allowed || !ready;
  const nameId = `book-series-name-${props.workId}`,
    positionId = `book-series-position-${props.workId}`;
  const errorId = `book-series-error-${props.workId}`;
  const display = (value: string | number | null | undefined) =>
    value === null ? t("policyExperience.none") : value === undefined ? t("downloadAdoptionPanel.unavailable") : String(value);
  const actionSnapshot = useRef<typeof state.snapshot | null>(null);
  useEffect(() => { if (state.snapshot) actionSnapshot.current = state.snapshot; }, [state.snapshot]);
  const actionBase = state.snapshot ?? actionSnapshot.current;
  const seriesDirty = ready && !!actionBase && (clear || name !== (actionBase.seriesName ?? "") || position !== (actionBase.seriesPosition === null ? "" : String(actionBase.seriesPosition)));
  const footerActions = (
    <DirtyFormActions surface="dialog" dirty={seriesDirty} busy={putPending} label={t("editBookWorkSeries.editBookSeries")} className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={putPending} onClick={close}>{t("editBookWorkSeries.cancel")}</Button>
          <Button
            variant="secondary"
            aria-label={t("editBookWorkSeries.refreshSeries")}
            title={t("editBookWorkSeries.refreshSeries")}
            disabled={busy || !online}
            onClick={() => void refresh(!ready)}
          >
            <UiIcon name="refresh" />
          </Button>
          {change ? (
            <>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  setChange(null);
                  reviewActor.current = null;
                }}
              >{t("editBookWorkSeries.editDraft")}</Button>
              <Button
                variant="primary"
                disabled={disabled || !reviewCurrent}
                onClick={() => void save()}
              >
                {putPending ? t("editBookWorkSeries.saving") : t("editBookWorkSeries.saveSeries")}
              </Button>
            </>
          ) : (
            <Button
              variant="primary"
              disabled={disabled || !candidate}
              onClick={() => {
                const latest = current();
                if (
                  !candidate ||
                  active.current ||
                  blocked.current ||
                  !latest.allowed ||
                  !latest.actor ||
                  !isCurrentBookWorkSeriesChange(
                    latest.work,
                    latest.author,
                    latest.metadata,
                    props.workId,
                    candidate
                  )
                )
                  return;
                reviewActor.current = latest.actor;
                setChange(candidate);
                setNotice("");
              }}
            >{t("editBookWorkSeries.reviewSeriesChange")}</Button>
          )}

    </DirtyFormActions>
  );
    return (
    <WorkspaceDialog
      footer={footerActions} footerActive={seriesDirty}
      open
      title={t("editBookWorkSeries.editBookSeries")}
      width="lg"
      onClose={close}
      closeDisabled={putPending}
    >
      <div className="grid min-w-0 gap-3" aria-busy={busy}>
        <dl className="grid min-w-0 gap-1 border-y border-rule py-2 text-meta">
          <dt className="text-ink-3">{t("editBookWorkSeries.currentSeries")}</dt>
          <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
            {display(state.snapshot?.seriesName)}
          </dd>
          <dt className="text-ink-3">{t("editBookWorkSeries.currentPosition")}</dt>
          <dd className="[overflow-wrap:anywhere]">{display(state.snapshot?.seriesPosition)}</dd>
        </dl>
        {!change ? (
          <>
            <label htmlFor={nameId} className="grid min-w-0 gap-1 text-meta">{t("editBookWorkSeries.seriesName")}<TextInput
                id={nameId}
                value={name}
                aria-invalid={ready && !validation.valid && validation.reason !== "position"}
                aria-describedby={
                  ready && !validation.valid && validation.reason !== "position"
                    ? errorId
                    : undefined
                }
                disabled={disabled || clear}
                onChange={(event) => setName(event.currentTarget.value)}
              />
            </label>
            <label htmlFor={positionId} className="grid min-w-0 gap-1 text-meta">{t("editBookWorkSeries.seriesPosition")}<TextInput
                id={positionId}
                inputMode="decimal"
                value={position}
                aria-invalid={ready && !validation.valid && validation.reason === "position"}
                aria-describedby={
                  ready && !validation.valid && validation.reason === "position"
                    ? errorId
                    : undefined
                }
                disabled={disabled || clear}
                onChange={(event) => setPosition(event.currentTarget.value)}
              />
            </label>
            <label className="flex min-h-11 items-center gap-2 text-meta">
              <input
                type="checkbox"
                checked={clear}
                disabled={disabled}
                onChange={(event) => setClear(event.currentTarget.checked)}
              />{t("editBookWorkSeries.clearSeries")}</label>
            {ready && !validation.valid && (
              <p id={errorId} role="alert" className="text-meta text-danger">
                {validation.reason === "position"
                  ? t("editBookWorkSeries.enterANonnegativeNumberOr")
                  : t("editBookWorkSeries.enterANonblankSeriesName")}
              </p>
            )}
          </>
        ) : (
          <dl className="grid min-w-0 gap-1 border-l-2 border-accent pl-3 text-meta">
            <dt className="text-ink-3">{t("editBookWorkSeries.newSeries")}</dt>
            <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">
              {display(change.changes.seriesName)}
            </dd>
            <dt className="text-ink-3">{t("editBookWorkSeries.newPosition")}</dt>
            <dd className="[overflow-wrap:anywhere]">{display(change.changes.seriesPosition)}</dd>
          </dl>
        )}
        {notice && (
          <p
            role={refreshRequired ? "alert" : "status"}
            className="break-words text-meta text-ink-2"
          >
            {notice}
          </p>
        )}
        {!online && (
          <p role="alert" className="text-meta text-danger">{t("editBookWorkSeries.offlineReconnectThenRefresh")}</p>
        )}
        {change && !reviewCurrent && !busy && (
          <p role="alert" className="text-meta text-danger">{t("editBookWorkSeries.reviewChangedRefreshRequired")}</p>
        )}

      </div>
    </WorkspaceDialog>
  );
}

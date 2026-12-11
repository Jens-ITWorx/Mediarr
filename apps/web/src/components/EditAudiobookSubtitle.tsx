import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal, flushSync } from "react-dom";
import { onlineManager, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import { API_V1 } from "@mediarr/contracts";
import { api } from "../lib/api.js";
import { useConfigurationNavigationGuard } from "../lib/configuration-navigation.js";
import {
  audiobookSubtitleAccessMessage,
  audiobookSubtitleSaveFailureMessage,
  createAudiobookSubtitleChange,
  isCurrentAudiobookSubtitleMetadata,
  parseAudiobookSubtitleAcknowledgement,
  resolveAudiobookSubtitleMetadata,
  validateAudiobookSubtitle,
  type AudiobookSubtitleMetadata,
} from "../lib/audiobook-subtitle.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { UiIcon } from "./UiIcon.js";
import { Button, TextInput } from "./ui/index.js";
import { t } from "../i18n/messages.js";

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const idle = (client: QueryClient, key: readonly string[]) => {
  const state = client.getQueryState(key);
  return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated;
};
const connected = () => onlineManager.isOnline() && navigator.onLine;
const visible = () => document.visibilityState === "visible";
const subscribeOnline = (notify: () => void) => onlineManager.subscribe(notify);
const sessionKey = ["session"] as const;
const observeKey = ["operations-observe"] as const;

function context(client: QueryClient, editionId: string, pageDetailReady: boolean) {
  const response = client.getQueryData<unknown>(["audiobook", editionId]);
  const edition = record(response) && record(response.edition) ? response.edition : null;
  const session = client.getQueryData<unknown>(sessionKey);
  const user = record(session) && record(session.user) ? session.user : null;
  const mode = client.getQueryData<unknown>(observeKey);
  const subtitle = edition?.subtitle;
  const canonical =
    subtitle === null ||
    (validateAudiobookSubtitle(subtitle).valid &&
      typeof subtitle === "string" &&
      subtitle.trim() === subtitle);
  const detailReady =
    pageDetailReady &&
    idle(client, ["audiobook", editionId]) &&
    uuid(editionId) &&
    edition?.identityId === editionId &&
    uuid(edition.workIdentityId) &&
    canonical;
  const reason =
    !idle(client, sessionKey) || !uuid(user?.id)
      ? t("editAudiobookSubtitle.currentAccountPermissionsCouldNot")
      : user.role !== "admin"
        ? t("editAudiobookSubtitle.administratorAccessIsRequiredTo")
        : !idle(client, observeKey) || !record(mode) || typeof mode.observe !== "boolean"
          ? t("editAudiobookSubtitle.runtimeObserveStateCouldNot")
          : mode.observe
            ? t("editAudiobookSubtitle.observeModeIsActiveSubtitle")
            : !detailReady
              ? t("editAudiobookSubtitle.currentAudiobookEditionDetailCould")
              : null;
  return { edition, user, actor: uuid(user?.id) ? user.id : null, mode, detailReady, reason };
}

/** Router and portal hooks mount only after an explicit, scoped open. */
export function EditAudiobookSubtitle({
  editionId,
  pageDetailReady,
}: {
  editionId: string;
  pageDetailReady: boolean;
}) {
  const client = useQueryClient();
  useQuery({
    queryKey: sessionKey,
    queryFn: () => api<unknown>("/auth/session"),
    enabled: false,
    retry: false,
  });
  useQuery({
    queryKey: observeKey,
    queryFn: () => api<unknown>("/operations/observe"),
    enabled: false,
    retry: false,
  });
  useQuery({
    queryKey: ["audiobook", editionId],
    queryFn: () => api<unknown>(`/audiobooks/${editionId}`),
    enabled: false,
    retry: false,
  });
  const [opened, setOpened] = useState<{ actorId: string; workId: string } | null>(null);
  const [notice, setNotice] = useState("");
  const state = context(client, editionId, pageDetailReady);
  const subtitle = state.edition?.subtitle;
  const display =
    subtitle === null ? t("editAudiobookSubtitle.notReported") : typeof subtitle === "string" ? subtitle : t("downloadAdoptionPanel.unavailable");
  return (
    <section aria-label={t("editAudiobookSubtitle.audiobookSubtitle")} className="mt-5 min-w-0 border-y border-rule py-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-body font-semibold">{t("editAudiobookSubtitle.subtitle")}</h2>
          <p className="mt-1 text-meta text-ink-2 [overflow-wrap:anywhere]">{display}</p>
          {state.reason && <p className="mt-1 text-meta text-ink-3">{state.reason}</p>}
          {notice && (
            <p role="status" className="mt-1 text-meta text-ink-2">
              {notice}
            </p>
          )}
        </div>
        <Button
          variant="secondary"
          aria-label={t("editAudiobookSubtitle.editSubtitle2")}
          aria-haspopup="dialog"
          aria-expanded={opened !== null}
          title={t("editAudiobookSubtitle.editSubtitle2")}
          disabled={state.reason !== null || opened !== null}
          onClick={() => {
            const latest = context(client, editionId, pageDetailReady);
            if (
              latest.reason ||
              !latest.actor ||
              !uuid(latest.edition?.workIdentityId) ||
              !connected() ||
              !visible()
            )
              return;
            setNotice("");
            setOpened({ actorId: latest.actor, workId: latest.edition.workIdentityId });
          }}
        >
          <UiIcon name="edit" />{t("editAudiobookSubtitle.editSubtitle")}</Button>
      </div>
      {opened &&
        createPortal(
          <SubtitleDialog
            key={`${editionId}:${opened.actorId}:${opened.workId}`}
            editionId={editionId}
            actorId={opened.actorId}
            workId={opened.workId}
            pageDetailReady={pageDetailReady}
            onClose={(message = "") => {
              setOpened(null);
              setNotice(message);
            }}
          />,
          document.body
        )}
    </section>
  );
}

interface Review {
  readonly metadata: AudiobookSubtitleMetadata;
  readonly actorId: string;
  readonly change: { readonly subtitle: string | null };
}
interface Token {
  generation: number;
  epoch: number;
}
function SubtitleDialog(props: {
  editionId: string;
  workId: string;
  actorId: string;
  pageDetailReady: boolean;
  onClose: (message?: string) => void;
}) {
  const client = useQueryClient(),
    router = useRouter();
  const online = useSyncExternalStore(subscribeOnline, connected, () => false);
  const detailKey = ["audiobook", props.editionId] as const;
  const metadataKey = ["audiobook", "subtitle-metadata", props.editionId] as const;
  const endpoint = `/audiobooks/${props.editionId}/subtitle-metadata`;
  useQuery({
    queryKey: metadataKey,
    queryFn: () => api<unknown>(endpoint),
    enabled: false,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [draft, setDraft] = useState(""),
    [clear, setClear] = useState(false);
  const [ready, setReady] = useState(false),
    [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState(false),
    [putPending, setPutPending] = useState(false);
  const [refreshRequired, setRefreshRequired] = useState(true),
    [notice, setNotice] = useState("");
  const lifecycle = useRef({ generation: 0, epoch: 0, mounted: false });
  const active = useRef<Token | null>(null),
    issued = useRef(false),
    blocked = useRef(true);
  const initialized = useRef(false),
    adopting = useRef(false),
    pageReady = useRef(props.pageDetailReady);
  pageReady.current = props.pageDetailReady;
  useConfigurationNavigationGuard(false, putPending, t("residual.an_audiobook_subtitle_save_is_in_progress_6d69b6"));

  function current() {
    const state = context(client, props.editionId, pageReady.current);
    const metadata = client.getQueryData<unknown>(metadataKey);
    const message = audiobookSubtitleAccessMessage(
      {
        actorId: state.actor,
        sessionReady: idle(client, sessionKey),
        isAdmin: state.user?.role === "admin",
        observeReady: idle(client, observeKey),
        observe: record(state.mode) ? state.mode.observe : undefined,
        detailReady: state.detailReady,
        metadataReady: idle(client, metadataKey),
        routeEditionId: props.editionId,
        detail: state.edition,
        metadata,
      },
      props.actorId
    );
    const snapshot = resolveAudiobookSubtitleMetadata(metadata, state.edition);
    return {
      ...state,
      metadata,
      snapshot,
      message:
        snapshot?.workIdentityId !== props.workId
          ? t("editAudiobookSubtitle.editionIdentityChangedRefreshBefore")
          : message,
    };
  }
  function invalidate(message: string) {
    lifecycle.current.epoch++;
    blocked.current = true;
    setRefreshRequired(true);
    setReview(null);
    setNotice(message);
    if (!issued.current) {
      active.current = null;
      setBusy(false);
    }
  }
  function valid(token: Token) {
    const state = context(client, props.editionId, pageReady.current);
    return (
      lifecycle.current.mounted &&
      active.current === token &&
      lifecycle.current.generation === token.generation &&
      lifecycle.current.epoch === token.epoch &&
      state.actor === props.actorId &&
      state.edition?.workIdentityId === props.workId &&
      connected() &&
      visible()
    );
  }
  function begin() {
    const token = { generation: lifecycle.current.generation, epoch: ++lifecycle.current.epoch };
    active.current = token;
    setBusy(true);
    return token;
  }
  function finish(token: Token) {
    if (!lifecycle.current.mounted || active.current !== token) return;
    active.current = null;
    issued.current = false;
    setBusy(false);
    setPutPending(false);
  }
  async function fresh(token: Token) {
    if (!valid(token)) throw new Error(t("editAudiobookSubtitle.interrupted"));
    const read = async (url: string) => {
      const result = await api<unknown>(url);
      if (!valid(token)) throw new Error(t("editAudiobookSubtitle.interrupted"));
      return result;
    };
    const [session, mode, detail, metadata] = await Promise.all([
      read("/auth/session"),
      read("/operations/observe"),
      read(`/audiobooks/${props.editionId}`),
      read(endpoint),
    ]);
    if (!valid(token)) throw new Error(t("editAudiobookSubtitle.interrupted"));
    const user = record(session) && record(session.user) ? session.user : null;
    const edition = record(detail) ? detail.edition : null;
    const snapshot = resolveAudiobookSubtitleMetadata(metadata, edition);
    const denial = audiobookSubtitleAccessMessage(
      {
        actorId: user?.id,
        sessionReady: true,
        isAdmin: user?.role === "admin",
        observeReady: true,
        observe: record(mode) ? mode.observe : undefined,
        detailReady: true,
        metadataReady: true,
        routeEditionId: props.editionId,
        detail: edition,
        metadata,
      },
      props.actorId
    );
    if (denial || !snapshot || snapshot.workIdentityId !== props.workId || !pageReady.current)
      throw new Error(t("editAudiobookSubtitle.unverifiedState"));
    // Adopt only one fully validated detail/metadata/authority projection. Other cache events revoke the token.
    adopting.current = true;
    try {
      for (const [key, data] of [
        [sessionKey, session],
        [observeKey, mode],
        [detailKey, detail],
        [metadataKey, snapshot],
      ] as const) {
        if (!valid(token)) throw new Error(t("editAudiobookSubtitle.interrupted"));
        client.setQueryData(key, data);
      }
    } finally {
      adopting.current = false;
    }
    const state = current();
    if (state.message) throw new Error(t("editAudiobookSubtitle.unverifiedCache"));
    return state;
  }
  async function refresh() {
    if (active.current || issued.current || !connected() || !visible()) return;
    const token = begin();
    blocked.current = true;
    setRefreshRequired(true);
    setReview(null);
    setNotice(t("residual.refreshing_subtitle_0c66b9"));
    try {
      const state = await fresh(token);
      if (!valid(token) || !state.snapshot) return;
      if (!initialized.current) {
        setDraft(state.snapshot.subtitle ?? "");
        setClear(false);
        setReady(true);
        initialized.current = true;
      }
      blocked.current = false;
      setRefreshRequired(false);
      setNotice("");
    } catch {
      if (lifecycle.current.mounted && active.current === token)
        invalidate(
          t("residual.current_subtitle_or_permissions_could_not_be_verifie_07386c")
        );
    } finally {
      finish(token);
    }
  }
  useLayoutEffect(() => {
    lifecycle.current = { generation: lifecycle.current.generation + 1, epoch: 0, mounted: true };
    void refresh();
    return () => {
      lifecycle.current.mounted = false;
      lifecycle.current.epoch++;
      active.current = null;
    };
  }, [props.editionId, props.workId, props.actorId]);
  useLayoutEffect(() => {
    const interrupt = () =>
      invalidate(
        issued.current
          ? t("residual.save_outcome_is_unknown_draft_retained_refresh_requi_fb2482")
          : t("residual.subtitle_review_interrupted_draft_retained_refresh_r_5185c4")
      );
    const visibility = () => {
      if (!visible()) interrupt();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (issued.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const unsubscribe = onlineManager.subscribe((value) => {
      if (!value) interrupt();
    });
    const route = router.subscribe("onBeforeNavigate", () => {
      if (!issued.current) interrupt();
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
    const keys = [sessionKey, observeKey, detailKey, metadataKey];
    const watched = new Set(keys.map((key) => JSON.stringify(key)));
    const signature = () => {
      const state = current();
      return JSON.stringify([
        state.actor,
        state.user?.role,
        record(state.mode) ? state.mode.observe : null,
        state.edition?.identityId,
        state.edition?.workIdentityId,
        state.edition?.subtitle,
        state.metadata,
        keys.map((key) => idle(client, key)),
      ]);
    };
    let previous = signature();
    return client.getQueryCache().subscribe((event) => {
      if (!watched.has(JSON.stringify(event.query.queryKey))) return;
      const next = signature();
      if (next === previous) return;
      previous = next;
      if (!adopting.current)
        invalidate(
          issued.current
            ? t("residual.save_outcome_is_unknown_draft_retained_refresh_requi_fb2482")
            : t("residual.subtitle_or_permissions_changed_draft_retained_refre_aeae34")
        );
    });
  }, [client, props.editionId, props.workId, props.actorId]);
  useLayoutEffect(() => {
    if (!props.pageDetailReady)
      invalidate(t("residual.current_edition_detail_is_unavailable_draft_retained_d1f4a2"));
  }, [props.pageDetailReady]);

  function matches(selected: Review) {
    const state = current();
    return (
      !state.message &&
      selected.actorId === props.actorId &&
      isCurrentAudiobookSubtitleMetadata(
        state.metadata,
        state.edition,
        props.editionId,
        selected.metadata
      )
    );
  }
  async function save() {
    if (!review || blocked.current || active.current || issued.current) return;
    const selected = review;
    if (!matches(selected)) {
      invalidate(t("residual.subtitle_review_changed_no_save_sent_refresh_require_4a21be"));
      return;
    }
    const token = begin();
    let dispatched = false,
      complete = false;
    let refusalMessage: string | null = null;
    setNotice(t("residual.checking_current_subtitle_and_permissions_814164"));
    try {
      await fresh(token);
      if (!valid(token) || !matches(selected)) throw new Error(t("editAudiobookSubtitle.reviewChanged"));
      issued.current = true;
      flushSync(() => setPutPending(true));
      if (!valid(token) || !matches(selected)) throw new Error(t("editAudiobookSubtitle.dispatchInterrupted"));
      dispatched = true;
      setNotice(t("residual.saving_subtitle_9156a5"));
      const response = await fetch(`${API_V1}${endpoint}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedRevision: selected.metadata.revision,
          changes: selected.change,
        }),
      });
      if (!valid(token)) return;
      if (response.status !== 200) {
        const body: unknown = await response.json().catch(() => null);
        if (!valid(token)) return;
        refusalMessage = audiobookSubtitleSaveFailureMessage(response.status, body);
        throw new Error(t("editAudiobookSubtitle.unconfirmedSave"));
      }
      const data: unknown = await response.json();
      if (!valid(token)) return;
      const ack = parseAudiobookSubtitleAcknowledgement(data, selected.metadata, selected.change);
      if (!ack || !matches(selected)) throw new Error(t("editAudiobookSubtitle.unverifiedAcknowledgement"));
      const confirmed = await fresh(token);
      if (
        !valid(token) ||
        confirmed.message ||
        !isCurrentAudiobookSubtitleMetadata(
          confirmed.metadata,
          confirmed.edition,
          props.editionId,
          ack
        )
      )
        throw new Error(t("editAudiobookSubtitle.unconfirmedCurrentState"));
      for (const queryKey of [["audiobooks"], ["workbench"]]) {
        await client.invalidateQueries({ queryKey, refetchType: "none" });
        if (!valid(token)) return;
      }
      if (current().message) throw new Error(t("editAudiobookSubtitle.authorityChanged"));
      complete = true;
    } catch {
      if (lifecycle.current.mounted && active.current === token)
        invalidate(
          refusalMessage ??
            (dispatched
              ? t("residual.save_outcome_is_unknown_draft_retained_refresh_requi_fb2482")
              : t("residual.subtitle_or_permissions_changed_no_save_sent_draft_r_4fe40e"))
        );
    } finally {
      finish(token);
      if (complete && lifecycle.current.mounted) props.onClose(t("residual.subtitle_updated_6a24e7"));
    }
  }
  function close() {
    if (issued.current) return;
    lifecycle.current.epoch++;
    active.current = null;
    props.onClose();
  }
  const state = current();
  const validation = clear ? { valid: true as const } : validateAudiobookSubtitle(draft);
  const candidate = state.snapshot
    ? createAudiobookSubtitleChange(state.snapshot, clear ? null : draft)
    : null;
  const disabled = busy || refreshRequired || !!state.message || !ready || !online;
  const inputId = `audiobook-subtitle-${props.editionId}`;
  const actionSnapshot = useRef<typeof state.snapshot | null>(null);
  useEffect(() => { if (state.snapshot) actionSnapshot.current = state.snapshot; }, [state.snapshot]);
  const actionBase = state.snapshot ?? actionSnapshot.current;
  const actionsDirty = ready && !!actionBase && (clear || draft !== (actionBase.subtitle ?? ""));
  const footerActions = (
    <DirtyFormActions surface="dialog" dirty={actionsDirty} busy={putPending} label={t("editAudiobookSubtitle.editAudiobookSubtitle")} className="flex flex-wrap items-center justify-between gap-2">
          <Button
            variant="secondary"
            title={t("editAudiobookSubtitle.refreshCurrentState")}
            aria-label={t("editAudiobookSubtitle.refreshCurrentState")}
            disabled={busy || putPending || !online}
            onClick={() => void refresh()}
          >
            <UiIcon name="refresh" />
          </Button>
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" disabled={putPending} onClick={close}>{t("editAudiobookSubtitle.cancel")}</Button>
            {review ? (
              <>
                <Button
                  variant="secondary"
                  disabled={busy || refreshRequired}
                  onClick={() => setReview(null)}
                >{t("editAudiobookSubtitle.editDraft")}</Button>
                <Button
                  variant="primary"
                  className="min-w-32"
                  disabled={disabled || !matches(review)}
                  onClick={() => void save()}
                >
                  {putPending ? t("editAudiobookSubtitle.saving") : t("editAudiobookSubtitle.saveSubtitle")}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                disabled={disabled || !validation.valid || !candidate}
                onClick={() => {
                  const latest = current();
                  if (
                    blocked.current ||
                    active.current ||
                    latest.message ||
                    !latest.snapshot ||
                    !connected() ||
                    !visible()
                  )
                    return;
                  const change = createAudiobookSubtitleChange(
                    latest.snapshot,
                    clear ? null : draft
                  );
                  if (change) {
                    setReview(
                      Object.freeze({
                        metadata: Object.freeze({ ...latest.snapshot }),
                        actorId: props.actorId,
                        change: Object.freeze({ ...change }),
                      })
                    );
                    setNotice("");
                  }
                }}
              >{t("editAudiobookSubtitle.reviewChange")}</Button>
            )}
          </div>

    </DirtyFormActions>
  );
    return (
    <WorkspaceDialog
        footer={footerActions} footerActive={actionsDirty}
      open
      title={t("editAudiobookSubtitle.editAudiobookSubtitle")}
      width="lg"
      onClose={close}
      closeDisabled={putPending}
    >
      <div className="grid min-w-0 gap-3 text-meta" aria-busy={busy}>
        <div className="min-w-0 border-b border-rule pb-3">
          <p className="[overflow-wrap:anywhere]">{t("editAudiobookSubtitle.currentSubtitle", { value: state.snapshot ? (state.snapshot.subtitle ?? t("editAudiobookSubtitle.notReported")) : t("downloadAdoptionPanel.unavailable") })}
          </p>
          <p className="mt-1 text-ink-3">
            {state.snapshot
              ? state.snapshot.locked
                ? t("editAudiobookSubtitle.manualOverride")
                : t("editAudiobookSubtitle.catalogueMetadata")
              : t("editAudiobookSubtitle.currentMetadataUnavailable")}
          </p>
        </div>
        {state.message && (
          <p role="alert" className="text-danger">
            {state.message}
          </p>
        )}
        {review ? (
          <dl className="grid min-w-0 gap-2 border-l-2 border-accent pl-3">
            <div className="min-w-0">
              <dt className="text-ink-3">{t("editAudiobookSubtitle.currentSubtitle2")}</dt>
              <dd className="[overflow-wrap:anywhere]">
                {review.metadata.subtitle ?? t("editAudiobookSubtitle.notReported")}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="text-ink-3">{t("editAudiobookSubtitle.newSubtitle")}</dt>
              <dd className="font-medium [overflow-wrap:anywhere]">
                {review.change.subtitle ?? t("editAudiobookSubtitle.notReported")}
              </dd>
            </div>
          </dl>
        ) : (
          <>
            <label htmlFor={inputId} className="grid min-w-0 gap-1 font-medium">{t("editAudiobookSubtitle.subtitle")}<TextInput
                id={inputId}
                value={draft}
                maxLength={500}
                autoComplete="off"
                disabled={disabled || clear}
                aria-invalid={!clear && draft.length > 0 && !validation.valid}
                onChange={(event) => setDraft(event.currentTarget.value)}
              />
            </label>
            <label className="flex min-h-11 items-center gap-2">
              <input
                type="checkbox"
                checked={clear}
                disabled={disabled}
                onChange={(event) => setClear(event.currentTarget.checked)}
              />{t("editAudiobookSubtitle.clearSubtitle")}</label>
            {!validation.valid && (
              <p role="alert" className="text-danger">
                {validation.reason === "too-long"
                  ? t("editAudiobookSubtitle.useNoMoreThan500")
                  : validation.reason === "control"
                    ? t("editAudiobookSubtitle.controlCharactersAreNotAllowed")
                    : t("editAudiobookSubtitle.enterASubtitleOrSelect")}
              </p>
            )}
          </>
        )}
        {notice && (
          <p
            role={refreshRequired && !busy ? "alert" : "status"}
            className={refreshRequired && !busy ? "text-danger" : "text-ink-2"}
          >
            {notice}
          </p>
        )}

      </div>
    </WorkspaceDialog>
  );
}

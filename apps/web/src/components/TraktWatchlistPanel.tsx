import { useEffect, useId, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { api, ApiRequestError } from "../lib/api.js";
import { useSettingsClientRead } from "../lib/settings-client-read.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  readTraktWatchlist,
  readTraktWatchlistPreview,
  traktWatchlistRequest,
  isTraktWatchlistSaved,
  traktWatchlistHasWork,
  type TraktWatchlistPolicy,
  type TraktWatchlistPreview,
  type TraktWatchlistStatus,
} from "../lib/trakt-watchlist.js";
import { formatDateTime } from "../lib/format.js";
import { statusLabel } from "../lib/status-catalog.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { JobFeedback } from "./JobFeedback.js";
import { Button, ExactTime, QueryErrorState, Toggle } from "./ui/index.js";
const path = "/integrations/trakt/watchlist";
export function TraktWatchlistPanel() {
  const read = useSettingsClientRead(),
    [opened, setOpened] = useState(false);
  if (!read.allowed) return null;
  return (
    <details
      className="rounded-control border border-rule p-3"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary className="min-h-11 cursor-pointer text-ui font-semibold">
        {t("traktWatchlist.title")}
      </summary>
      {opened && <WatchlistEditor key={JSON.stringify(read.scope)} />}
    </details>
  );
}
function WatchlistEditor() {
  const read = useSettingsClientRead(),
    qc = useQueryClient(),
    id = useId(),
    mode = useObserveMode(),
    write = useSettingsWrite("trakt-watchlist-policy"),
    stopWrite = useSettingsWrite("trakt-watchlist-stop"),
    syncWrite = useSettingsWrite("trakt-watchlist-sync"),
    liveWrite = useRef(false),
    alive = useRef(true),
    lock = useRef(false),
    controller = useRef<AbortController | null>(null),
    token = useRef<string | null>(null),
    pending = useRef<ReturnType<typeof traktWatchlistRequest>>(null);
  liveWrite.current =
    mode.mutationsAllowed && write.readReady && stopWrite.readReady && syncWrite.readReady;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      token.current = null;
      controller.current?.abort();
    };
  }, []);
  const key = ["trakt-watchlist", ...(read.scope ?? [])],
    current = () =>
      alive.current &&
      read.current() &&
      qc.getQueryState(["session"])?.fetchStatus === "idle" &&
      !qc.getQueryState(["session"])?.isInvalidated;
  const query = useQuery({
    queryKey: key,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const value = readTraktWatchlist(await read.read<unknown>(path, signal));
      if (!current() || !value) throw new Error();
      return value;
    },
    refetchInterval: (query) =>
      query.state.status !== "error" &&
      mode.mutationsAllowed &&
      traktWatchlistHasWork(query.state.data)
        ? 2000
        : false,
  });
  const [draft, setDraft] = useState<{ incomingEnabled: boolean; outgoingEnabled: boolean } | null>(
      null
    ),
    [baseline, setBaseline] = useState<TraktWatchlistPolicy | null>(null),
    [view, setView] = useState<Omit<TraktWatchlistPreview, "previewToken"> | null>(null),
    [reading, setReading] = useState(false),
    [expired, setExpired] = useState(false),
    [conflict, setConflict] = useState(false),
    [failed, setFailed] = useState<unknown>(null),
    [savedNotice, setSavedNotice] = useState(false),
    [job, setJob] = useState<string | null>(null);
  const known = current() && query.isSuccess && !qc.getQueryState(key)?.isInvalidated,
    readIdle = known,
    saved = baseline ?? (known ? query.data : null),
    flags =
      draft ??
      (saved
        ? { incomingEnabled: saved.incomingEnabled, outgoingEnabled: saved.outgoingEnabled }
        : null),
    enabled = flags?.incomingEnabled === true || flags?.outgoingEnabled === true,
    dirty =
      !!saved &&
      !!flags &&
      (flags.incomingEnabled !== saved.incomingEnabled ||
        flags.outgoingEnabled !== saved.outgoingEnabled);
  const clear = () => {
    token.current = null;
    setView(null);
    setExpired(false);
  };
  const set = (kind: "incomingEnabled" | "outgoingEnabled", value: boolean) => {
    if (!saved || !current()) return;
    if (!baseline) setBaseline(saved);
    setDraft((old) => ({
      ...(old ?? {
        incomingEnabled: saved.incomingEnabled,
        outgoingEnabled: saved.outgoingEnabled,
      }),
      [kind]: value,
    }));
    clear();
    setSavedNotice(false);
    setFailed(null);
  };
  const ready = () =>
    current() &&
    liveWrite.current &&
    qc.getQueryState(key)?.status === "success" &&
    !qc.getQueryState(key)?.isInvalidated;
  const request = saved && flags ? traktWatchlistRequest(saved, flags, token.current) : null;
  const save = useMutation({
    mutationFn: async () => {
      const value = pending.current;
      pending.current = null;
      if (
        !value ||
        !ready() ||
        qc.getQueryData<TraktWatchlistStatus>(key)?.revision !== value.expectedRevision
      )
        throw new Error();
      const enabled = value.incomingEnabled || value.outgoingEnabled;
      const writer = enabled ? write : stopWrite;
      return writer.request(
        path,
        { method: "PUT", body: JSON.stringify(value) },
        (input): input is TraktWatchlistPolicy =>
          isTraktWatchlistSaved(input, value.expectedRevision, value)
      );
    },
    onSuccess: () => {
      if (!current()) return;
      setDraft(null);
      setBaseline(null);
      setConflict(false);
      setSavedNotice(true);
      clear();
      void qc.invalidateQueries({ queryKey: key, exact: true });
      void qc.invalidateQueries({ queryKey: ["wanted"] });
      void qc.invalidateQueries({ queryKey: ["lists"] });
    },
    onError: (error) => {
      clear();
      setConflict(error instanceof ApiRequestError && error.status === 409);
      revalidateSessionAfterReadRefusal(qc, error, key);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const sync = useMutation({
    mutationFn: async () => {
      if (
        !ready() ||
        !readIdle ||
        dirty ||
        !query.data ||
        (!query.data.incomingEnabled && !query.data.outgoingEnabled)
      )
        throw new Error();
      return syncWrite.request(
        `${path}/sync`,
        { method: "POST", body: "{}" },
        (input): input is { jobId: string } =>
          z.object({ jobId: z.uuid() }).strict().safeParse(input).success
      );
    },
    onSuccess: (value) => {
      if (current()) setJob(value.jobId);
    },
    onError: (error) => {
      revalidateSessionAfterReadRefusal(qc, error, key);
      void qc.invalidateQueries({ queryKey: key, exact: true });
    },
  });
  const busy =
      reading ||
      save.isPending ||
      sync.isPending ||
      write.pending ||
      stopWrite.pending ||
      syncWrite.pending,
    writeBlocked = enabled ? write.uncertain : stopWrite.uncertain;
  async function preview() {
    if (lock.current || busy || !readIdle || !saved || saved.revision !== query.data?.revision)
      return;
    lock.current = true;
    setReading(true);
    clear();
    setFailed(null);
    const abort = new AbortController();
    controller.current = abort;
    const timer = setTimeout(() => abort.abort(), 30000);
    try {
      const value = readTraktWatchlistPreview(
        await api<unknown>(`${path}/preview`, { method: "POST", body: "{}", signal: abort.signal }),
        saved.revision
      );
      if (
        !current() ||
        !value ||
        qc.getQueryData<TraktWatchlistStatus>(key)?.revision !== value.revision
      )
        throw new Error();
      token.current = value.previewToken;
      const { previewToken: _, ...display } = value;
      void _;
      setView(display);
      setConflict(false);
    } catch (error) {
      if (current()) {
        setFailed(error);
        revalidateSessionAfterReadRefusal(qc, error, key);
      }
    } finally {
      clearTimeout(timer);
      controller.current = null;
      lock.current = false;
      if (alive.current) setReading(false);
    }
  }
  useEffect(() => {
    setExpired(false);
    if (!view) return;
    const ms = Date.parse(view.expiresAt) - Date.now();
    if (ms <= 0) {
      token.current = null;
      setExpired(true);
      return;
    }
    const timer = setTimeout(() => {
      token.current = null;
      setExpired(true);
    }, ms);
    return () => clearTimeout(timer);
  }, [view]);
  useEffect(() => {
    if (!current()) {
      token.current = null;
      controller.current?.abort();
      pending.current = null;
    }
  });
  return (
    <div className="space-y-3 pt-3">
      <p className="text-meta text-ink-3">{t("traktWatchlist.scope")}</p>
      <p className="text-meta text-ink-3">{t("traktWatchlist.noRemoval")}</p>
      {query.isPending && <p role="status">{t("common.loading")}</p>}
      {query.isError && (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      )}
      {saved && flags && current() && (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              lock.current ||
              busy ||
              writeBlocked ||
              !request ||
              !readIdle ||
              !ready() ||
              conflict ||
              saved.revision !== query.data?.revision ||
              (enabled && (expired || !view || view.revision !== saved.revision))
            )
              return;
            lock.current = true;
            pending.current = request;
            token.current = null;
            save.mutate();
          }}
        >
          <Toggle
            id={`${id}-incoming`}
            checked={flags.incomingEnabled}
            disabled={!readIdle || busy || stopWrite.uncertain}
            label={t("traktWatchlist.incoming")}
            onChange={(value) => set("incomingEnabled", value)}
          />
          <p className="text-meta text-ink-3">{t("traktWatchlist.incomingHint")}</p>
          <Toggle
            id={`${id}-outgoing`}
            checked={flags.outgoingEnabled}
            disabled={!readIdle || busy || stopWrite.uncertain}
            label={t("traktWatchlist.outgoing")}
            onChange={(value) => set("outgoingEnabled", value)}
          />
          <p className="text-meta text-ink-3">{t("traktWatchlist.outgoingHint")}</p>
          <Button
            variant="secondary"
            disabled={!readIdle || busy || conflict || saved.revision !== query.data?.revision}
            onClick={() => void preview()}
          >
            {t(reading ? "traktWatchlist.reading" : "traktWatchlist.review")}
          </Button>
          {view && view.revision === query.data?.revision && (
            <div className="space-y-1 text-meta">
              <p>
                {t("traktWatchlist.reviewed")}{" "}
                <ExactTime at={view.expiresAt}>{formatDateTime(view.expiresAt)}</ExactTime>
              </p>
              {view.accountChanged && (
                <p role="status" className="text-warning">
                  {t("traktWatchlist.accountChanged")}
                </p>
              )}
              {expired && (
                <p role="status" className="text-warning">
                  {t("traktWatchlist.expired")}
                </p>
              )}
            </div>
          )}
          {!enabled && (
            <p className="text-meta text-ink-3">{t("traktWatchlist.offWithoutAccount")}</p>
          )}
          {conflict && (
            <>
              <p role="alert" className="text-meta text-warning">
                {t("traktWatchlist.conflict")}
              </p>
              <Button
                variant="secondary"
                disabled={!readIdle || busy}
                onClick={() => {
                  if (!query.data || !current()) return;
                  setBaseline(query.data);
                  setConflict(false);
                  save.reset();
                  clear();
                }}
              >
                {t("traktWatchlist.rebase")}
              </Button>
            </>
          )}
          <DirtyFormActions
            dirty={dirty || view !== null}
            busy={busy || writeBlocked}
            onCancel={() => {
              if (busy) return;
              setDraft(null);
              setBaseline(null);
              setConflict(false);
              clear();
              save.reset();
            }}
          >
            <Button
              type="submit"
              disabled={
                !request ||
                !readIdle ||
                !ready() ||
                busy ||
                writeBlocked ||
                conflict ||
                (!dirty && (!enabled || !view)) ||
                (enabled && (expired || !view))
              }
            >
              {t(save.isPending ? "traktWatchlist.saving" : "traktWatchlist.save")}
            </Button>
          </DirtyFormActions>
        </form>
      )}
      {!mode.mutationsAllowed && (
        <p className="text-meta text-ink-3">{t("traktWatchlist.modeBlocked")}</p>
      )}
      {failed !== null && <QueryErrorState error={failed} />}
      {save.isError && <QueryErrorState error={save.error} />}
      {sync.isError && <QueryErrorState error={sync.error} />}
      {(write.uncertain || stopWrite.uncertain || syncWrite.uncertain) && (
        <p role="alert" className="text-meta text-warning">
          {t("traktWatchlist.uncertain")}
        </p>
      )}
      {savedNotice && (
        <p role="status" className="text-meta text-success">
          {t("traktWatchlist.saved")}
        </p>
      )}
      {known && query.data.outgoingEnabled && query.data.enabledAt && (
        <p className="text-meta text-ink-3">
          {t("traktWatchlist.window")}{" "}
          <ExactTime at={query.data.enabledAt}>{formatDateTime(query.data.enabledAt)}</ExactTime>
        </p>
      )}
      <Button
        variant="secondary"
        disabled={
          !readIdle ||
          busy ||
          dirty ||
          !ready() ||
          syncWrite.uncertain ||
          (!query.data?.incomingEnabled && !query.data?.outgoingEnabled)
        }
        onClick={() => sync.mutate()}
      >
        {t(sync.isPending ? "traktWatchlist.queueing" : "traktWatchlist.sync")}
      </Button>
      {job && current() && (
        <JobFeedback jobId={job} label={t("traktWatchlist.sync")} refreshKey="trakt-watchlist" />
      )}
      {known && (
        <section className="space-y-2 border-t border-rule pt-3">
          <h4 className="text-ui font-medium">{t("traktWatchlist.operations")}</h4>
          <p className="text-meta text-ink-3">{t("traktWatchlist.historyScope")}</p>
          {query.data.incomplete && (
            <p className="text-meta text-warning">{t("traktWatchlist.incomplete")}</p>
          )}
          {query.data.operations.length === 0 ? (
            <p className="text-meta text-ink-3">{t("traktWatchlist.empty")}</p>
          ) : (
            <ul className="divide-y divide-rule">
              {query.data.operations.map((operation) => (
                <li key={operation.id} className="space-y-1 py-2 text-meta">
                  <Link
                    to={operation.kind === "movie" ? "/movie/$id" : "/series/$id"}
                    params={{ id: operation.identityId }}
                    className="inline-flex min-h-11 items-center text-accent hover:underline md:min-h-0"
                  >
                    {t(
                      operation.kind === "movie"
                        ? "traktWatchlist.openMovie"
                        : "traktWatchlist.openSeries"
                    )}
                  </Link>
                  {" · "}
                  {statusLabel(operation.status)}
                  {" · "}
                  <ExactTime at={operation.updatedAt}>
                    {formatDateTime(operation.updatedAt)}
                  </ExactTime>
                  {operation.status === "uncertain" && (
                    <p className="text-warning">{t("traktWatchlist.uncertainOperation")}</p>
                  )}
                  {operation.reasonCode && (
                    <details className="text-ink-3">
                      <summary className="min-h-11 cursor-pointer md:min-h-0">
                        {t("traktWatchlist.details")}
                      </summary>
                      <p className="break-words font-normal">{operation.reasonCode}</p>
                    </details>
                  )}
                </li>
              ))}
            </ul>
          )}
          <Button variant="ghost" disabled={query.isFetching} onClick={() => void query.refetch()}>
            {t("traktWatchlist.readStatus")}
          </Button>
        </section>
      )}
    </div>
  );
}

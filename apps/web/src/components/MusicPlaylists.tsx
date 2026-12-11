import { useEffect, useId, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { readMusicCountConnections } from "../lib/music-play-counts.js";
import {
  readMusicPlaylists,
  readMusicPlaylistPreview,
  readMusicPlaylistStatus,
  musicPlaylistAckSchema,
  musicPlaylistBusy,
  musicPlaylistUncertain,
  type MusicPlaylistPreview,
  type MusicPlaylistRequest,
  type MusicPlaylistScope,
  type MusicPlaylistStatus,
} from "../lib/music-playlists.js";
import { fetchMusicPlaylistM3u } from "../lib/music-playlist-download.js";
import { revalidateSessionAfterReadRefusal } from "../lib/query-client.js";
import { isReadAccessRefusal } from "../lib/cached-read.js";
import { formatBytes, formatDateTime, formatNumber } from "../lib/format.js";
import { statusLabel } from "../lib/status-catalog.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { useSettingsWrite } from "./SettingsPanelProtection.js";
import { DirtyFormActions } from "./DirtyFormActions.js";
import { confirmAction } from "./ConfirmHost.js";
import { JobFeedback } from "./JobFeedback.js";
import {
  Button,
  ExactTime,
  FormField,
  QueryErrorState,
  SelectInput,
  TextInput,
  Toggle,
} from "./ui/index.js";
const library: MusicPlaylistScope = { kind: "library" };
const always = () => true;
export function MusicPlaylists({
  scope = library,
  parentReady = always,
}: {
  scope?: MusicPlaylistScope;
  parentReady?: () => boolean;
}) {
  const session = useSession(),
    actor = mixedReadScope(session.data),
    [opened, setOpened] = useState(false);
  if (!actor || session.data?.user.role !== "admin") return null;
  return (
    <details
      className="my-3 rounded-control border border-rule p-3"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary className="min-h-11 cursor-pointer text-ui font-medium">
        {t("musicPlaylists.title")}
      </summary>
      {opened && (
        <PlaylistEditor
          key={JSON.stringify([scope, ...actor])}
          scope={scope}
          actor={actor}
          parentReady={parentReady}
        />
      )}
    </details>
  );
}
export function MusicPlaylistReview({
  value,
}: {
  value: Omit<MusicPlaylistPreview, "previewToken">;
}) {
  return (
    <section className="space-y-2 border-t border-rule pt-3">
      <h4 className="text-ui font-semibold">{value.title}</h4>
      <p className="text-meta">
        {t(value.action === "create" ? "musicPlaylists.create" : "musicPlaylists.replace", {
          count: formatNumber(value.currentTrackCount),
        })}
      </p>
      <p className="text-meta text-ink-3">
        {t("musicPlaylists.selection", {
          selected: formatNumber(value.selection.trackCount),
          matched: formatNumber(value.selection.matchedTracks),
          unknown: formatNumber(value.selection.unknownTracks),
        })}
      </p>
      {value.selection.capped && (
        <p className="text-meta text-warning">{t("musicPlaylists.capped")}</p>
      )}
      {value.selection.totalSizeBytes !== null && (
        <p className="text-meta">
          {t("musicPlaylists.fileBytes", { bytes: formatBytes(value.selection.totalSizeBytes) })}
        </p>
      )}
      {value.selection.observedAtRange.oldest && (
        <p className="text-meta text-ink-3">
          {t("musicPlaylists.counterDates")}{" "}
          <ExactTime at={value.selection.observedAtRange.oldest}>
            {formatDateTime(value.selection.observedAtRange.oldest)}
          </ExactTime>
          {value.selection.observedAtRange.newest && (
            <>
              {" "}
              ·{" "}
              <ExactTime at={value.selection.observedAtRange.newest}>
                {formatDateTime(value.selection.observedAtRange.newest)}
              </ExactTime>
            </>
          )}
        </p>
      )}
      {value.reasonCodes.length > 0 && (
        <div role="status" className="text-meta text-warning">
          <p>{t("musicPlaylists.held")}</p>
          <details>
            <summary className="min-h-11 cursor-pointer">{t("musicPlaylists.reasons")}</summary>
            <ul>
              {value.reasonCodes.map((reason) => (
                <li key={reason} className="break-words font-normal">
                  {reason}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}
      {value.expiresAt && (
        <p className="text-meta">
          {t("musicPlaylists.expires")}{" "}
          <ExactTime at={value.expiresAt}>{formatDateTime(value.expiresAt)}</ExactTime>
        </p>
      )}
      <ol className="max-h-64 list-decimal overflow-y-auto pl-5 text-meta">
        {value.tracks.map((track) => (
          <li key={track.trackId} className="py-1">
            {track.title}
          </li>
        ))}
      </ol>
    </section>
  );
}
function PlaylistEditor({
  scope,
  actor,
  parentReady,
}: {
  scope: MusicPlaylistScope;
  actor: readonly [string, boolean];
  parentReady: () => boolean;
}) {
  const qc = useQueryClient(),
    id = useId(),
    mode = useObserveMode(),
    parent = useRef(parentReady),
    alive = useRef(true),
    controller = useRef<AbortController | null>(null),
    lock = useRef(false),
    token = useRef<string | null>(null),
    write = useSettingsWrite("music-playlists-publish"),
    policyWrite = useSettingsWrite("music-playlists-policy"),
    writeReady = useRef(false);
  parent.current = parentReady;
  writeReady.current = mode.mutationsAllowed && write.readReady;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      controller.current?.abort();
      token.current = null;
    };
  }, []);
  const current = () =>
    alive.current &&
    parent.current() &&
    isCurrentMixedReadScope(qc, actor) &&
    qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin" &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated;
  const connectionKey = ["music-count-connections", ...actor, "admin"];
  const connections = useQuery({
    queryKey: connectionKey,
    enabled: current(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error();
      const value = readMusicCountConnections(
        await api<unknown>("/music-play-counts/connections", { signal })
      );
      if (!current() || !value) throw new Error();
      return value;
    },
  });
  const [integrationId, setIntegrationId] = useState(""),
    [template, setTemplate] = useState<"recent" | "never-played">("recent"),
    [limit, setLimit] = useState("100"),
    [days, setDays] = useState("30"),
    [autoEnabled, setAutoEnabled] = useState(false),
    [managedId, setManagedId] = useState(""),
    [view, setView] = useState<Omit<MusicPlaylistPreview, "previewToken"> | null>(null),
    [pinned, setPinned] = useState(""),
    [reading, setReading] = useState(false),
    [downloading, setDownloading] = useState(false),
    [confirming, setConfirming] = useState(false),
    [failed, setFailed] = useState<unknown>(null),
    [expired, setExpired] = useState(false),
    [tracked, setTracked] = useState<{
      id: string;
      integrationId: string;
      operationId: string | null;
      jobId: string | null;
    } | null>(null);
  const connectionKnown = () => {
    const state =
      qc.getQueryState<NonNullable<ReturnType<typeof readMusicCountConnections>>>(connectionKey);
    return (
      current() &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated &&
      state.data?.connections.some((c) => c.id === integrationId) === true
    );
  };
  const listKey = ["music-playlists", integrationId, ...actor];
  const list = useQuery({
    queryKey: listKey,
    enabled: connectionKnown(),
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!connectionKnown()) throw new Error();
      const value = readMusicPlaylists(
        await api<unknown>(`/integrations/${integrationId}/music-playlists`, { signal })
      );
      if (!connectionKnown() || !value) throw new Error();
      return value;
    },
  });
  const request: MusicPlaylistRequest = {
      template,
      scope,
      limit: Number(limit),
      days: Number(days),
      autoEnabled,
      ...(managedId ? { playlistId: managedId } : {}),
    },
    digest = JSON.stringify([integrationId, request]);
  const valid =
    /^\d+$/.test(limit) &&
    Number(limit) >= 1 &&
    Number(limit) <= 100 &&
    /^\d+$/.test(days) &&
    Number(days) >= 1 &&
    Number(days) <= 365;
  const known = () =>
    connectionKnown() &&
    qc.getQueryState(listKey)?.status === "success" &&
    qc.getQueryState(listKey)?.fetchStatus === "idle" &&
    !qc.getQueryState(listKey)?.isInvalidated;
  const clear = () => {
    token.current = null;
    setView(null);
    setPinned("");
    setExpired(false);
    setFailed(null);
  };
  const statusKey = ["music-playlist-status", tracked?.id, tracked?.operationId, ...actor];
  const status = useQuery<MusicPlaylistStatus>({
    queryKey: statusKey,
    enabled: current() && tracked !== null,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (!current() || !tracked) throw new Error();
      const value = readMusicPlaylistStatus(
        await api<unknown>(`/music-playlists/${tracked.id}`, { signal }),
        tracked.id,
        tracked.integrationId
      );
      if (
        !current() ||
        !value ||
        (tracked.operationId && value.operation?.id !== tracked.operationId)
      )
        throw new Error();
      return value;
    },
    refetchInterval: (query) =>
      query.state.status !== "error" && musicPlaylistBusy(query.state.data) ? 2000 : false,
  });
  useEffect(() => {
    if (status.isSuccess && !musicPlaylistBusy(status.data))
      void qc.invalidateQueries({ queryKey: listKey, exact: true });
  }, [status.data?.status, status.data?.revision, qc]);
  useEffect(() => {
    setExpired(false);
    if (!view?.expiresAt) return;
    const ms = Date.parse(view.expiresAt) - Date.now();
    if (ms <= 0) {
      setExpired(true);
      token.current = null;
      return;
    }
    const timer = setTimeout(() => {
      setExpired(true);
      token.current = null;
    }, ms);
    return () => clearTimeout(timer);
  }, [view?.expiresAt]);
  useEffect(() => {
    if (!current()) {
      token.current = null;
      controller.current?.abort();
    }
  });
  const payload = useRef<
    | { kind: "publish"; token: string; playlistId: string }
    | { kind: "disable"; id: string; revision: string; retire: boolean }
    | null
  >(null);
  const save = useMutation({
    mutationFn: async () => {
      const action = payload.current;
      payload.current = null;
      if (
        !action ||
        !current() ||
        !writeReady.current ||
        (action.kind === "publish" ? write.uncertain : policyWrite.uncertain)
      )
        throw new Error();
      if (action.kind === "publish") {
        const result = await write.request(
          `/integrations/${integrationId}/music-playlists/publish`,
          { method: "POST", body: JSON.stringify({ previewToken: action.token }) },
          (value): value is { jobId: string; playlistId: string; operationId: string } => {
            const p = musicPlaylistAckSchema.safeParse(value);
            return p.success && p.data.playlistId === action.playlistId;
          }
        );
        return { kind: "publish" as const, ...result };
      }
      const result = await policyWrite.request(
        `/music-playlists/${action.id}/disable`,
        {
          method: "POST",
          body: JSON.stringify({ expectedRevision: action.revision, retire: action.retire }),
        },
        (value): value is MusicPlaylistStatus => {
          const p = readMusicPlaylistStatus(value, action.id, integrationId);
          return (
            p !== null &&
            p.autoEnabled === false &&
            p.revision !== action.revision &&
            (!action.retire || p.status === "retired")
          );
        }
      );
      return { kind: "disable" as const, value: result };
    },
    onSuccess: (result) => {
      if (!current()) return;
      if (result.kind === "publish") {
        setTracked({
          id: result.playlistId,
          integrationId,
          operationId: result.operationId,
          jobId: result.jobId,
        });
        setManagedId("");
        setAutoEnabled(false);
        setTemplate("recent");
        setLimit("100");
        setDays("30");
      } else {
        qc.setQueryData(statusKey, result.value);
      }
      clear();
      void qc.invalidateQueries({ queryKey: listKey, exact: true });
    },
    onError: (error) => {
      clear();
      setFailed(error);
      revalidateSessionAfterReadRefusal(qc, error, listKey);
      void qc.invalidateQueries({ queryKey: listKey, exact: true });
    },
    onSettled: () => {
      lock.current = false;
    },
  });
  const policyBusy =
      reading ||
      downloading ||
      confirming ||
      save.isPending ||
      write.pending ||
      policyWrite.pending ||
      policyWrite.uncertain,
    busy = policyBusy || write.uncertain,
    dirty =
      view !== null ||
      managedId !== "" ||
      template !== "recent" ||
      limit !== "100" ||
      days !== "30" ||
      autoEnabled;
  async function preview() {
    if (busy || lock.current || !known() || !valid) return;
    lock.current = true;
    setReading(true);
    clear();
    const abort = new AbortController();
    controller.current = abort;
    const timer = setTimeout(() => abort.abort(), 30000);
    try {
      const value = readMusicPlaylistPreview(
        await api<unknown>(`/integrations/${integrationId}/music-playlists/preview`, {
          method: "POST",
          body: JSON.stringify(request),
          signal: abort.signal,
        }),
        request
      );
      if (!current() || !known() || !value) throw new Error();
      token.current = value.previewToken;
      const { previewToken: _, ...display } = value;
      void _;
      setView(display);
      setPinned(digest);
    } catch (error) {
      if (current()) {
        setFailed(error);
        revalidateSessionAfterReadRefusal(qc, error, listKey);
      }
    } finally {
      clearTimeout(timer);
      controller.current = null;
      lock.current = false;
      if (alive.current) setReading(false);
    }
  }
  async function publish() {
    if (
      busy ||
      lock.current ||
      !view ||
      view.status !== "ready" ||
      pinned !== digest ||
      expired ||
      !token.current ||
      !known() ||
      !writeReady.current
    )
      return;
    lock.current = true;
    setConfirming(true);
    try {
      if (
        !(await confirmAction(t("musicPlaylists.publishConfirm"), {
          confirmLabel: t("musicPlaylists.publish"),
        }))
      )
        return;
      if (
        !known() ||
        !writeReady.current ||
        !token.current ||
        Date.parse(view.expiresAt ?? "") <= Date.now()
      )
        return;
      setTracked({ id: view.playlistId, integrationId, operationId: null, jobId: null });
      payload.current = { kind: "publish", token: token.current, playlistId: view.playlistId };
      token.current = null;
      save.mutate();
    } finally {
      setConfirming(false);
      if (!payload.current) lock.current = false;
    }
  }
  async function download() {
    if (busy || lock.current || !view || pinned !== digest || expired || !token.current || !known())
      return;
    lock.current = true;
    setDownloading(true);
    setFailed(null);
    const abort = new AbortController();
    controller.current = abort;
    const timer = setTimeout(() => abort.abort(), 30000);
    try {
      const blob = await fetchMusicPlaylistM3u(integrationId, token.current, abort.signal);
      if (!current() || !known()) throw new Error();
      const url = URL.createObjectURL(blob),
        link = document.createElement("a");
      link.href = url;
      link.download = `mediarr-${template}.m3u8`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      if (current()) {
        setFailed(error);
        if (isReadAccessRefusal(error)) clear();
        revalidateSessionAfterReadRefusal(qc, error, listKey);
      }
    } finally {
      clearTimeout(timer);
      controller.current = null;
      lock.current = false;
      if (alive.current) setDownloading(false);
    }
  }
  async function disable(retire: boolean) {
    const value = status.data;
    if (
      policyBusy ||
      lock.current ||
      !value ||
      !current() ||
      !writeReady.current ||
      status.isFetching ||
      qc.getQueryState(statusKey)?.isInvalidated
    )
      return;
    lock.current = true;
    setConfirming(true);
    try {
      if (
        !(await confirmAction(
          t(retire ? "musicPlaylists.retireConfirm" : "musicPlaylists.disableConfirm")
        ))
      )
        return;
      if (
        !current() ||
        !writeReady.current ||
        qc.getQueryData<MusicPlaylistStatus>(statusKey)?.revision !== value.revision
      )
        return;
      payload.current = { kind: "disable", id: value.id, revision: value.revision, retire };
      save.mutate();
    } finally {
      setConfirming(false);
      if (!payload.current) lock.current = false;
    }
  }
  return (
    <div className="space-y-3 pt-3">
      <p className="text-meta text-ink-3">{t("musicPlaylists.scope")}</p>
      <p className="text-meta text-ink-3">{t("musicPlaylists.privacy")}</p>
      {connections.isError && (
        <QueryErrorState error={connections.error} onRetry={() => void connections.refetch()} />
      )}
      {connections.isFetching && <p role="status">{t("common.loading")}</p>}
      {connections.isSuccess && connections.data.connections.length === 0 && (
        <p>
          {t("musicPlaylists.noConnections")}{" "}
          <Link to="/integrations" className="text-accent hover:underline">
            {t("nav.integrations")}
          </Link>
        </p>
      )}
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void preview();
        }}
      >
        <FormField htmlFor={`${id}-connection`} label={t("musicPlaylists.connection")}>
          <SelectInput
            id={`${id}-connection`}
            value={integrationId}
            disabled={!current() || busy || !connections.isSuccess || connections.isFetching}
            onChange={(event) => {
              clear();
              setIntegrationId(event.target.value);
              setManagedId("");
              setTracked(null);
            }}
          >
            <option value="">{t("musicPlaylists.choose")}</option>
            {connections.isSuccess &&
              connections.data.connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} · {c.kind}
                </option>
              ))}
          </SelectInput>
        </FormField>
        {connections.data?.incomplete && <p>{t("musicPlaylists.incompleteConnections")}</p>}
        <FormField htmlFor={`${id}-template`} label={t("musicPlaylists.template")}>
          <SelectInput
            id={`${id}-template`}
            value={template}
            disabled={busy}
            onChange={(event) => {
              clear();
              setTemplate(event.target.value === "never-played" ? "never-played" : "recent");
            }}
          >
            <option value="recent">{t("musicPlaylists.recent")}</option>
            <option value="never-played">{t("musicPlaylists.never")}</option>
          </SelectInput>
        </FormField>
        <p className="text-meta text-ink-3">
          {t(template === "recent" ? "musicPlaylists.recentHint" : "musicPlaylists.neverHint")}
        </p>
        {template === "recent" && (
          <FormField htmlFor={`${id}-days`} label={t("musicPlaylists.days")}>
            <TextInput
              id={`${id}-days`}
              type="number"
              min={1}
              max={365}
              value={days}
              disabled={busy}
              onChange={(event) => {
                clear();
                setDays(event.target.value);
              }}
            />
          </FormField>
        )}
        <FormField htmlFor={`${id}-limit`} label={t("musicPlaylists.limit")}>
          <TextInput
            id={`${id}-limit`}
            type="number"
            min={1}
            max={100}
            value={limit}
            disabled={busy}
            onChange={(event) => {
              clear();
              setLimit(event.target.value);
            }}
          />
        </FormField>
        <Toggle
          id={`${id}-auto`}
          checked={autoEnabled}
          disabled={busy}
          label={t("musicPlaylists.auto")}
          onChange={(value) => {
            clear();
            setAutoEnabled(value);
          }}
        />
        <p className="text-meta text-ink-3">{t("musicPlaylists.autoHint")}</p>
        {managedId && (
          <p role="status" className="text-meta">
            {t("musicPlaylists.editing")}
          </p>
        )}
        <DirtyFormActions
          dirty={dirty}
          busy={busy}
          onCancel={() => {
            clear();
            setManagedId("");
            setTemplate("recent");
            setLimit("100");
            setDays("30");
            setAutoEnabled(false);
          }}
        >
          <Button type="submit" disabled={!known() || !valid || busy}>
            {t(reading ? "musicPlaylists.reading" : "musicPlaylists.review")}
          </Button>
        </DirtyFormActions>
      </form>
      {list.isError && <QueryErrorState error={list.error} onRetry={() => void list.refetch()} />}
      {failed !== null && <QueryErrorState error={failed} />}
      {current() && view && pinned === digest && (
        <>
          <MusicPlaylistReview value={view} />
          {expired && (
            <p role="status" className="text-meta text-warning">
              {t("musicPlaylists.expired")}
            </p>
          )}
          {view.status === "ready" && (
            <div className="flex flex-wrap gap-2">
              <Button
                disabled={busy || expired || !known() || !token.current}
                onClick={() => void download()}
              >
                {t(downloading ? "musicPlaylists.downloading" : "musicPlaylists.download")}
              </Button>
              <Button
                disabled={busy || expired || !known() || !token.current || !writeReady.current}
                onClick={() => void publish()}
              >
                {t(save.isPending ? "musicPlaylists.queueing" : "musicPlaylists.publish")}
              </Button>
            </div>
          )}
        </>
      )}
      {!mode.mutationsAllowed && (
        <p className="text-meta text-ink-3">{t("musicPlaylists.modeBlocked")}</p>
      )}
      {write.uncertain && (
        <p role="alert" className="text-meta text-warning">
          {t("musicPlaylists.uncertain")}
        </p>
      )}
      {current() && list.isSuccess && (
        <section className="space-y-2 border-t border-rule pt-3">
          <h4 className="text-ui font-semibold">{t("musicPlaylists.managed")}</h4>
          {list.data.incomplete && (
            <p className="text-meta text-warning">{t("musicPlaylists.listIncomplete")}</p>
          )}
          {list.data.playlists.length === 0 ? (
            <p className="text-meta">{t("musicPlaylists.empty")}</p>
          ) : (
            <ul className="divide-y divide-rule">
              {list.data.playlists.map((row) => (
                <li key={row.id} className="flex flex-wrap items-center gap-2 py-2 text-meta">
                  <span>
                    {row.title} · {statusLabel(row.status)}
                  </span>
                  <span>
                    {t(row.autoEnabled ? "musicPlaylists.autoOn" : "musicPlaylists.autoOff")}
                  </span>
                  <Button
                    variant="ghost"
                    disabled={busy || !known()}
                    onClick={() => {
                      clear();
                      setManagedId(row.id);
                      setTemplate(row.template);
                      setAutoEnabled(row.autoEnabled);
                      setTracked({ id: row.id, integrationId, operationId: null, jobId: null });
                    }}
                  >
                    {t("musicPlaylists.reviewExisting")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {tracked && current() && (
        <section className="space-y-2 border-t border-rule pt-3">
          <h4 className="text-ui font-semibold">{t("musicPlaylists.status")}</h4>
          {status.isFetching && <p role="status">{t("common.loading")}</p>}
          {status.isError && (
            <QueryErrorState error={status.error} onRetry={() => void status.refetch()} />
          )}
          {status.isSuccess && (
            <>
              <p className="text-meta">
                {status.data.title} · {statusLabel(status.data.status)}
              </p>
              {musicPlaylistUncertain(status.data) && (
                <p className="text-meta text-warning">{t("musicPlaylists.uncertain")}</p>
              )}
              {status.data.operation?.reasonCode && (
                <p className="text-meta text-warning">{t("musicPlaylists.operationHeld")}</p>
              )}
              <p className="text-meta text-ink-3">{t("musicPlaylists.statusHint")}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="ghost"
                  disabled={
                    policyBusy ||
                    status.isFetching ||
                    !writeReady.current ||
                    !status.data.autoEnabled
                  }
                  onClick={() => void disable(false)}
                >
                  {t("musicPlaylists.disable")}
                </Button>
                <Button
                  variant="ghost"
                  disabled={
                    policyBusy ||
                    status.isFetching ||
                    !writeReady.current ||
                    status.data.status === "retired"
                  }
                  onClick={() => void disable(true)}
                >
                  {t("musicPlaylists.retire")}
                </Button>
                <Button
                  variant="ghost"
                  disabled={status.isFetching}
                  onClick={() => void status.refetch()}
                >
                  {t("musicPlaylists.readStatus")}
                </Button>
              </div>
            </>
          )}
          {tracked.jobId && (
            <JobFeedback
              jobId={tracked.jobId}
              label={t("musicPlaylists.publish")}
              refreshKey="music-playlists"
            />
          )}
        </section>
      )}
    </div>
  );
}

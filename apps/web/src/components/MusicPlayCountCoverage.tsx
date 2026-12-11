import { MusicPlaylists } from "./MusicPlaylists.js";
import { useEffect, useId, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime, formatNumber } from "../lib/format.js";
import {
  musicCountJobAck,
  readMusicCountConnections,
  readMusicCountCoverage,
  readMusicRefreshStatus,
  type MusicCountCoverage,
  type MusicCountScope,
  type MusicCountTrack,
} from "../lib/music-play-counts.js";
import {
  musicRepresentationReadinessPath,
  parseMusicRepresentationReadiness,
} from "../lib/music-representation-readiness.js";
import { t } from "../i18n/messages.js";
import { Button, ExactTime, FormField, QueryErrorState, SelectInput } from "./ui/index.js";
export function MusicPlayCountCoverage({
  scope,
  title,
  parentReady,
}: {
  scope: MusicCountScope;
  title: string;
  parentReady: () => boolean;
}) {
  const [open, setOpen] = useState(false),
    session = useSession(),
    actor = mixedReadScope(session.isSuccess ? session.data : undefined),
    role = session.data?.user.role;
  if (!actor || !role) return null;
  return (
    <>
      <details
        className="my-3 rounded-control border border-rule p-3"
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">
          {t("musicCounts.title", { title })}
        </summary>
        {open && (
          <ScopedMusicCounts
            key={JSON.stringify([scope, ...actor, role])}
            requestedScope={scope}
            actor={actor}
            role={role}
            parentReady={parentReady}
          />
        )}
      </details>
      <MusicPlaylists scope={scope} parentReady={parentReady} />
    </>
  );
}
export function MusicCountSummary({ value }: { value: MusicCountCoverage }) {
  const c = value.coverage;
  return (
    <div className="space-y-2 text-meta">
      <p>
        {t("musicCounts.coverage", {
          known: formatNumber(c.knownTracks),
          total: formatNumber(c.totalTracks),
          unknown: formatNumber(c.unknownTracks),
        })}
      </p>
      <p className="text-ink-3">{t("musicCounts.scope")}</p>
      {value.observedAtRange.oldest && value.observedAtRange.newest && (
        <p>
          {t("musicCounts.dates")}{" "}
          <ExactTime at={value.observedAtRange.oldest}>
            {formatDateTime(value.observedAtRange.oldest)}
          </ExactTime>{" "}
          –{" "}
          <ExactTime at={value.observedAtRange.newest}>
            {formatDateTime(value.observedAtRange.newest)}
          </ExactTime>
        </p>
      )}
      {value.totalPlayCount !== null ? (
        <p className="font-medium">
          {t("musicCounts.total", { count: formatNumber(value.totalPlayCount) })}
          {value.neverPlayed === true ? ` · ${t("musicCounts.never")}` : ""}
        </p>
      ) : (
        <p className="text-warning">{t("musicCounts.totalUnknown")}</p>
      )}
      {(c.incomplete || c.unresolvedAlbums > 0) && (
        <p role="status" className="text-warning">
          {t("musicCounts.incomplete", { albums: formatNumber(c.unresolvedAlbums) })}
        </p>
      )}
    </div>
  );
}
function TrackList({ rows }: { rows: MusicCountTrack[] }) {
  return (
    <ul className="divide-y divide-rule">
      {rows.map((row) => (
        <li key={row.trackId} className="flex flex-wrap justify-between gap-2 py-2 text-meta">
          <span className="min-w-0 break-words">{row.title}</span>
          <span>
            {row.playCount === null
              ? t("musicCounts.unknown")
              : t("musicCounts.count", { count: formatNumber(row.playCount) })}
          </span>
          {row.lastPlayedAt && row.playCount !== null && (
            <span className="basis-full text-ink-3">
              {t("musicCounts.lastPlayed")}{" "}
              <ExactTime at={row.lastPlayedAt}>{formatDateTime(row.lastPlayedAt)}</ExactTime>
            </span>
          )}
          {row.playCount === null && row.reasonCode && (
            <details className="basis-full text-ink-3">
              <summary className="min-h-11 cursor-pointer md:min-h-0">
                {t("musicCounts.reason")}
              </summary>
              <p>{row.reasonCode}</p>
            </details>
          )}
        </li>
      ))}
    </ul>
  );
}
function ScopedMusicCounts({
  requestedScope,
  actor,
  role,
  parentReady,
}: {
  requestedScope: MusicCountScope;
  actor: readonly [string, boolean];
  role: string;
  parentReady: () => boolean;
}) {
  const qc = useQueryClient(),
    id = useId(),
    parent = useRef(parentReady),
    alive = useRef(true),
    controller = useRef<AbortController | null>(null),
    lock = useRef(false);
  parent.current = parentReady;
  const [integrationId, setIntegrationId] = useState(""),
    [representationId, setRepresentationId] = useState(""),
    [value, setValue] = useState<MusicCountCoverage | null>(null),
    [offset, setOffset] = useState(0),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false),
    [watching, setWatching] = useState(false),
    [jobId, setJobId] = useState<string | null>(null);
  const current = () =>
    alive.current &&
    parent.current() &&
    isCurrentMixedReadScope(qc, actor) &&
    qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role &&
    qc.getQueryState(["session"])?.fetchStatus === "idle" &&
    !qc.getQueryState(["session"])?.isInvalidated;
  const ready = current(),
    connectionKey = ["music-count-connections", ...actor, role];
  const connections = useQuery({
    queryKey: connectionKey,
    enabled: ready,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = readMusicCountConnections(
        await api<unknown>("/music-play-counts/connections", { signal })
      );
      signal.throwIfAborted();
      if (!current() || !result) throw new Error();
      return result;
    },
  });
  const choices =
      ready && connections.isSuccess && !connections.isFetching
        ? connections.data.connections
        : null,
    selected = choices?.find((row) => row.id === integrationId);
  const representations = useQuery({
    queryKey: ["music-count-representations", ...actor, requestedScope],
    enabled: ready && requestedScope.kind === "album",
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      if (requestedScope.kind !== "album") throw new Error();
      const result = parseMusicRepresentationReadiness(
        await api<unknown>(musicRepresentationReadinessPath(requestedScope.albumId), { signal }),
        requestedScope.albumId
      );
      signal.throwIfAborted();
      if (!current()) throw new Error();
      return result;
    },
  });
  const representationChoices =
    requestedScope.kind === "album" &&
    representations.isSuccess &&
    !representations.isFetching &&
    representations.data.editionId === requestedScope.editionId
      ? representations.data.slots.filter((slot) => slot.status === "prepared")
      : [];
  const scope: MusicCountScope =
    requestedScope.kind === "album"
      ? { ...requestedScope, ...(representationId ? { representationId } : {}) }
      : requestedScope;
  const known = () => {
    const state = qc.getQueryState(connectionKey);
    return (
      current() &&
      !!selected &&
      state?.status === "success" &&
      state.fetchStatus === "idle" &&
      !state.isInvalidated &&
      (!representationId || representationChoices.some((row) => row.id === representationId))
    );
  };
  const statusKey = ["music-count-refresh-status", ...actor, integrationId, scope];
  const status = useQuery<NonNullable<ReturnType<typeof readMusicRefreshStatus>>>({
    queryKey: statusKey,
    enabled: watching && ready && !!selected,
    retry: false,
    gcTime: 0,
    refetchInterval: (query) =>
      query.state.status === "error" || query.state.data?.refreshing === false ? false : 3000,
    queryFn: async ({ signal }) => {
      if (!known()) throw new Error();
      const result = readMusicRefreshStatus(
        await api<unknown>(
          `/integrations/${encodeURIComponent(integrationId)}/music-play-count/refresh-status`,
          { method: "POST", body: JSON.stringify({ scope }), signal }
        )
      );
      signal.throwIfAborted();
      if (!known() || !result) throw new Error();
      return result;
    },
  });
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      controller.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!ready) {
      controller.current?.abort();
      setValue(null);
      setWatching(false);
    }
  }, [ready]);
  useEffect(() => {
    const oldest = value?.observedAtRange.oldest;
    if (!oldest) return;
    const timer = setTimeout(
      () => {
        setValue(null);
      },
      Math.max(0, Date.parse(oldest) + 86400000 - Date.now())
    );
    return () => clearTimeout(timer);
  }, [value]);
  function reset() {
    controller.current?.abort();
    setValue(null);
    setOffset(0);
    setWatching(false);
    setJobId(null);
    setFailed(false);
  }
  async function request(refresh: boolean, nextOffset = 0) {
    if (lock.current || busy || !known() || (refresh && role !== "admin")) return;
    lock.current = true;
    setBusy(true);
    setFailed(false);
    setValue(null);
    const abort = new AbortController();
    controller.current = abort;
    const timeout = setTimeout(() => abort.abort(), 30000);
    try {
      const input = await api<unknown>(
        `/integrations/${encodeURIComponent(integrationId)}/music-play-count/${refresh ? "refresh" : "coverage"}`,
        {
          method: "POST",
          body: JSON.stringify({ scope, ...(!refresh ? { offset: nextOffset, limit: 50 } : {}) }),
          signal: abort.signal,
        }
      );
      abort.signal.throwIfAborted();
      if (!known()) throw new Error();
      if (refresh) {
        if (!musicCountJobAck(input)) throw new Error();
        setJobId(input.jobId);
        setWatching(true);
        void qc.invalidateQueries({ queryKey: statusKey, exact: true });
      } else {
        const parsed = readMusicCountCoverage(input, integrationId, scope, nextOffset);
        if (!parsed) throw new Error();
        setValue(parsed);
        setOffset(nextOffset);
        setWatching(parsed.refreshing);
      }
    } catch {
      if (alive.current && controller.current === abort) setFailed(true);
    } finally {
      clearTimeout(timeout);
      if (alive.current && controller.current === abort) {
        controller.current = null;
        lock.current = false;
        setBusy(false);
      }
    }
  }
  return (
    <div className="mt-3 space-y-3">
      <p className="text-meta text-ink-3">{t("musicCounts.intro")}</p>
      {!ready && (
        <p role="status" className="text-warning">
          {t("musicCounts.parentRequired")}
        </p>
      )}
      {connections.isFetching && <p role="status">{t("common.loading")}</p>}
      {connections.isError && (
        <QueryErrorState
          error={null}
          code="MUSIC-COUNT-CONNECTIONS"
          onRetry={() => void connections.refetch()}
        />
      )}
      {choices?.length === 0 && <p>{t("musicCounts.noConnections")}</p>}
      {connections.data?.incomplete && (
        <p className="text-meta text-warning">{t("musicCounts.connectionsIncomplete")}</p>
      )}
      {choices && (
        <FormField htmlFor={`${id}-server`} label={t("musicCounts.connection")}>
          <SelectInput
            id={`${id}-server`}
            value={integrationId}
            disabled={busy}
            onChange={(event) => {
              if (lock.current) return;
              reset();
              setIntegrationId(event.target.value);
            }}
          >
            <option value="">{t("musicCounts.choose")}</option>
            {choices.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name} · {row.kind === "plex" ? "Plex" : "Navidrome"}
              </option>
            ))}
          </SelectInput>
        </FormField>
      )}
      {requestedScope.kind === "album" && (
        <>
          <FormField htmlFor={`${id}-representation`} label={t("musicCounts.representation")}>
            <SelectInput
              id={`${id}-representation`}
              value={representationId}
              disabled={busy || !ready || representations.isFetching}
              onChange={(event) => {
                if (lock.current) return;
                reset();
                setRepresentationId(event.target.value);
              }}
            >
              <option value="">{t("musicCounts.exactSingleFile")}</option>
              {representationChoices.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.key ?? row.profile?.name ?? t("musicCounts.unnamedRepresentation")}
                </option>
              ))}
            </SelectInput>
          </FormField>
          {representations.isError && (
            <QueryErrorState
              error={null}
              code="MUSIC-COUNT-REPRESENTATIONS"
              onRetry={() => void representations.refetch()}
            />
          )}
        </>
      )}
      <div className="flex flex-wrap gap-3">
        <Button variant="secondary" disabled={busy || !known()} onClick={() => void request(false)}>
          {t(busy ? "musicCounts.loading" : "musicCounts.readCoverage")}
        </Button>
        {role === "admin" && (
          <Button
            disabled={
              busy ||
              !known() ||
              (watching && (status.isFetching || status.data?.refreshing !== false))
            }
            onClick={() => void request(true)}
          >
            {t("musicCounts.refresh")}
          </Button>
        )}
      </div>
      {failed && <QueryErrorState error={null} code="MUSIC-COUNTS" />}
      {status.isError && (
        <QueryErrorState
          error={null}
          code="MUSIC-COUNT-REFRESH"
          onRetry={() => void status.refetch()}
        />
      )}
      {watching && known() && (
        <p role="status" className="text-meta">
          {t(
            status.data?.refreshing === false
              ? "musicCounts.refreshFinished"
              : "musicCounts.refreshing"
          )}
          {status.data?.status && <> · {t(`musicCounts.job.${status.data.status}`)}</>}
          {jobId && <span className="sr-only">{jobId}</span>}
        </p>
      )}
      {value && known() && (
        <>
          <MusicCountSummary value={value} />
          <details>
            <summary className="min-h-11 cursor-pointer text-ui md:min-h-0">
              {t(value.rankingComplete ? "musicCounts.rankings" : "musicCounts.partialRankings")}
            </summary>
            <h4 className="mt-2 font-medium">{t("musicCounts.neverTracks")}</h4>
            <TrackList rows={value.neverPlayedTracks} />
            <h4 className="mt-3 font-medium">{t("musicCounts.mostTracks")}</h4>
            <TrackList rows={value.mostPlayedTracks} />
          </details>
          <h4 className="font-medium">{t("musicCounts.tracks")}</h4>
          <TrackList rows={value.tracks.items} />
          <div className="flex flex-wrap gap-3">
            <Button
              variant="ghost"
              disabled={busy || offset === 0}
              onClick={() => void request(false, Math.max(0, offset - 50))}
            >
              {t("musicCounts.previous")}
            </Button>
            <span className="self-center text-meta">
              {t("musicCounts.page", {
                first: formatNumber(value.tracks.total ? offset + 1 : 0),
                last: formatNumber(
                  Math.min(offset + value.tracks.items.length, value.tracks.total)
                ),
                total: formatNumber(value.tracks.total),
              })}
            </span>
            <Button
              variant="ghost"
              disabled={busy || offset + value.tracks.items.length >= value.tracks.total}
              onClick={() => void request(false, offset + 50)}
            >
              {t("musicCounts.next")}
            </Button>
          </div>
          {scope.kind === "artist" && (
            <details>
              <summary className="min-h-11 cursor-pointer text-ui md:min-h-0">
                {t("musicCounts.albums")}
              </summary>
              <ul className="divide-y divide-rule">
                {value.albums.items.map((row) => (
                  <li key={row.albumId} className="py-2 text-meta">
                    <span className="font-medium">{row.title}</span>
                    <p>
                      {t("musicCounts.albumCoverage", {
                        known: formatNumber(row.knownTracks),
                        total: formatNumber(row.totalTracks),
                      })}{" "}
                      ·{" "}
                      {row.totalPlayCount === null
                        ? t("musicCounts.unknown")
                        : t("musicCounts.count", { count: formatNumber(row.totalPlayCount) })}
                      {row.neverPlayed === true ? ` · ${t("musicCounts.never")}` : ""}
                    </p>
                  </li>
                ))}
              </ul>
              {value.albums.incomplete && (
                <p className="text-warning">
                  {t("musicCounts.albumsIncomplete", {
                    shown: value.albums.items.length,
                    total: value.albums.total,
                  })}
                </p>
              )}
            </details>
          )}
        </>
      )}
      <p className="text-meta">
        <Link to="/integrations" hash="music-count-servers" className="text-accent underline">
          {t("musicCounts.configure")}
        </Link>
      </p>
    </div>
  );
}

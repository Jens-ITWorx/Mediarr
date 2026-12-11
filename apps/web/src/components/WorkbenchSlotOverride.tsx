import { ReviewCheckbox } from "./ReviewCheckbox.js";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { mixedReadScope, isCurrentMixedReadScope, useSession } from "../auth.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { Button, SelectInput, TextInput, StateChip } from "./ui/index.js";
import { RowPoster } from "./LibraryTable.js";
import { t } from "../i18n/messages.js";
import type { Candidate } from "../pages/WorkbenchPage.js";

interface LibraryTarget {
  id: string;
  title: string;
  year: number | null;
  posterUrl: string | null;
}
interface SlotRow {
  slot: string;
  label: string;
  filePath: string | null;
}
interface EpisodePage {
  series: { id: string; title: string };
  seasons: number[];
  episodes: { id: string; title: string | null; seasonNumber: number; episodeNumber: number }[];
  nextOffset: number | null;
}

export interface SlotOverride {
  representationTarget: string;
  targetPath: string;
  label: string;
  candidate: Candidate;
  evidence: { disposition: "available" | "conflict" | "unknown" | "registration" };
}
type Selection = { domain: "movie" | "series"; id: string; title: string };

/** Explicit library identities and episode numbers; naming and file evidence stay server-owned. */
export function WorkbenchSlotOverride({
  sourcePath,
  current,
  onChange,
  initialMovieId,
  initialSeriesId,
  initialInPlace = false,
}: {
  sourcePath: string;
  current: SlotOverride | null;
  onChange: (value: SlotOverride | null) => void;
  initialMovieId?: string;
  initialSeriesId?: string;
  initialInPlace?: boolean;
}) {
  const session = useSession(),
    qc = useQueryClient(),
    scope = mixedReadScope(session.data),
    role = session.data?.user.role;
  const allowed = Boolean(scope && session.isSuccess && !session.isFetching && role === "admin");
  const fresh = () =>
    Boolean(
      allowed &&
      scope &&
      isCurrentMixedReadScope(qc, scope) &&
      qc.getQueryData<typeof session.data>(["session"])?.user.role === role
    );
  const [typed, setTyped] = useState(""),
    q = useDebouncedValue(typed.trim(), 250);
  const [selection, setSelection] = useState<Selection | null>(
    initialMovieId
      ? { domain: "movie", id: initialMovieId, title: "" }
      : initialSeriesId
        ? { domain: "series", id: initialSeriesId, title: "" }
        : null
  );
  const [season, setSeason] = useState(""),
    [offset, setOffset] = useState(0),
    [episodeId, setEpisodeId] = useState(""),
    [slot, setSlot] = useState("");
  const [inPlace,setInPlace]=useState(initialInPlace);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const generation = useRef(0),
    controller = useRef<AbortController | null>(null);
  const invalidate = () => {
    generation.current++;
    controller.current?.abort();
    setBusy(false);
    setError("");
  };
  useEffect(
    () => () => {
      generation.current++;
      controller.current?.abort();
    },
    [sourcePath, scope?.[0], scope?.[1], role]
  );
  const read = async <T,>(url: string, signal: AbortSignal): Promise<T> => {
    if (!fresh()) throw new Error(t("videoLibrary.scopeChanged"));
    const result = await api<T>(url, { signal });
    if (!fresh()) throw new Error(t("videoLibrary.scopeChanged"));
    return result;
  };
  const search = useQuery({
    queryKey: ["workbench-target-search", ...(scope ?? []), role, q],
    enabled: allowed && q.length >= 2,
    queryFn: async ({ signal }) => {
      const [movies, series] = await Promise.all([
        read<{ movies: LibraryTarget[] }>(
          `/movies?q=${encodeURIComponent(q)}&limit=12&publicOnly=1`,
          signal
        ),
        read<{ series: LibraryTarget[] }>(
          `/series?q=${encodeURIComponent(q)}&limit=12&publicOnly=1`,
          signal
        ),
      ]);
      return [
        ...movies.movies.map((value) => ({ ...value, domain: "movie" as const })),
        ...series.series.map((value) => ({ ...value, domain: "series" as const })),
      ];
    },
  });
  const episodes = useQuery({
    queryKey: ["workbench-target-episodes", ...(scope ?? []), role, selection?.id, season, offset],
    enabled: allowed && selection?.domain === "series",
    queryFn: ({ signal }) =>
      read<EpisodePage>(
        `/workbench/series-episodes?${new URLSearchParams({ seriesId: selection!.id, offset: String(offset), ...(season ? { season } : {}) })}`,
        signal
      ),
  });
  const targetId = selection?.domain === "series" ? episodeId : (selection?.id ?? ""),
    targetDomain = selection?.domain === "series" ? "episode" : "movie";
  const reps = useQuery({
    queryKey: ["workbench-target-slots", ...(scope ?? []), role, targetDomain, targetId],
    enabled: allowed && !!targetId,
    queryFn: ({ signal }) =>
      read<{ movie?: { title: string }; representations: SlotRow[] }>(
        targetDomain === "episode"
          ? `/workbench/episode-slots?episodeId=${encodeURIComponent(targetId)}`
          : `/library/movie/${encodeURIComponent(targetId)}/representations`,
        signal
      ),
  });
  const choose = (value: Selection) => {
    invalidate();
    setSelection(value);
    setSeason("");
    setOffset(0);
    setEpisodeId("");
    setSlot("");
    setTyped("");
    onChange(null);
  };
  const resolve = async () => {
    if (!fresh() || !targetId || !slot || busy || !reps.isSuccess || reps.isFetching) return;
    const n = ++generation.current,
      abort = new AbortController(),
      marker = `${targetDomain}-slot:${targetId}:${slot}`;
    controller.current?.abort();
    controller.current = abort;
    setBusy(true);
    setError("");
    try {
      const value = await api<SlotOverride>(
        `/workbench/${targetDomain}-slot-review?${new URLSearchParams({ [targetDomain === "episode" ? "episodeId" : "movieId"]: targetId, slot, sourcePath, ...(inPlace ? {inPlace:"1"} : {}) })}`,
        { signal: abort.signal }
      );
      if (n !== generation.current || !fresh() || abort.signal.aborted) return;
      if (
        value.candidate?.filePath !== sourcePath ||
        value.candidate.match?.domain !== targetDomain ||
        value.representationTarget !== marker ||
        typeof value.targetPath !== "string" ||
        !value.targetPath ||
        !["available", "conflict", "unknown", "registration"].includes(value.evidence?.disposition)
      )
        throw new Error(t("workbenchReview.unavailable"));
      onChange(value);
    } catch (cause) {
      if (n === generation.current && fresh() && !abort.signal.aborted)
        setError(cause instanceof Error ? cause.message : t("workbenchReview.unavailable"));
    } finally {
      if (n === generation.current) setBusy(false);
    }
  };
  if (!allowed) return null;
  return (
    <section
      className="grid min-w-0 gap-3 rounded-panel border border-rule p-3"
      aria-label={t("workbenchReview.chooseTarget")}
    >
      <h3 className="text-ui font-medium">{t("workbenchReview.chooseTarget")}</h3>
      {current ? (
        <>
          <p className="break-words text-meta">{current.label}</p>
          <p className="break-all text-meta text-ink-3">{current.targetPath}</p>
          <Button
            variant="ghost"
            onClick={() => {
              invalidate();
              onChange(null);
            }}
          >
            {t("workbenchSlotOverride.removeOverride")}
          </Button>
        </>
      ) : null}
      <label className="grid gap-1 text-meta">
        {t("workbenchReview.searchTitle")}
        <TextInput
          value={typed}
          maxLength={200}
          onChange={(event) => {
            invalidate();
            setTyped(event.target.value);
          }}
        />
      </label>
      {search.isSuccess && q === typed.trim() && q.length >= 2 && fresh() ? (
        <ul className="grid max-h-64 gap-1 overflow-y-auto">
          {search.data.map((target) => (
            <li key={`${target.domain}:${target.id}`}>
              <Button
                variant="ghost"
                className="w-full justify-start text-left"
                onClick={() =>
                  choose({ domain: target.domain, id: target.id, title: target.title })
                }
              >
                <RowPoster url={target.posterUrl} />
                <span className="min-w-0 whitespace-normal break-words">
                  {target.title}
                  {target.year ? ` (${target.year})` : ""}
                  <span className="ml-2">
                    <StateChip tone="neutral">
                      {t(target.domain === "movie" ? "nav.movies" : "nav.series")}
                    </StateChip>
                  </span>
                </span>
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {search.isError && q.length >= 2 ? (
        <p role="alert">{t("workbenchReview.unavailable")}</p>
      ) : null}
      {selection ? (
        <p className="break-words text-meta font-medium">
          {selection.title ||
            (selection.domain === "series" && episodes.isSuccess
              ? episodes.data.series.title
              : reps.isSuccess
                ? reps.data.movie?.title
                : "") ||
            t("workbenchReview.exactTitle")}
        </p>
      ) : null}
      {selection?.domain === "series" ? (
        <>
          {episodes.isSuccess && fresh() ? (
            <>
              <label className="grid gap-1 text-meta">
                {t("workbenchReview.season")}
                <SelectInput
                  value={season}
                  onChange={(event) => {
                    invalidate();
                    setSeason(event.target.value);
                    setOffset(0);
                    setEpisodeId("");
                    setSlot("");
                    onChange(null);
                  }}
                >
                  <option value="">{t("workbenchReview.allSeasons")}</option>
                  {episodes.data.seasons.map((value) => (
                    <option key={value} value={value}>
                      {value}
                    </option>
                  ))}
                </SelectInput>
              </label>
              <label className="grid gap-1 text-meta">
                {t("workbenchReview.episode")}
                <SelectInput
                  value={episodeId}
                  onChange={(event) => {
                    invalidate();
                    setEpisodeId(event.target.value);
                    setSlot("");
                    onChange(null);
                  }}
                >
                  <option value="">{t("workbenchReview.chooseEpisode")}</option>
                  {episodes.data.episodes.map((episode) => (
                    <option key={episode.id} value={episode.id}>
                      S{episode.seasonNumber}E{episode.episodeNumber}
                      {episode.title ? ` · ${episode.title}` : ""}
                    </option>
                  ))}
                </SelectInput>
              </label>
              {!episodes.data.episodes.length ? (
                <p role="status" className="text-meta text-ink-3">
                  {t("workbenchReview.noEpisodes")}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="ghost"
                  disabled={offset === 0 || episodes.isFetching}
                  onClick={() => {
                    invalidate();
                    setOffset(Math.max(0, offset - 100));
                    setEpisodeId("");
                    setSlot("");
                    onChange(null);
                  }}
                >
                  {t("workbenchReview.previousEpisodes")}
                </Button>
                <Button
                  variant="ghost"
                  disabled={episodes.data.nextOffset === null || episodes.isFetching}
                  onClick={() => {
                    invalidate();
                    setOffset(episodes.data.nextOffset!);
                    setEpisodeId("");
                    setSlot("");
                    onChange(null);
                  }}
                >
                  {t("workbenchReview.nextEpisodes")}
                </Button>
              </div>
            </>
          ) : null}
          {episodes.isError ? <p role="alert">{t("workbenchReview.unavailable")}</p> : null}
          <div className="flex flex-wrap items-center gap-3 text-meta">
            <Button variant="ghost" onClick={() => episodes.refetch()}>
              {t("common.retry")}
            </Button>
            <Link to="/series/$id" params={{ id: selection.id }} className="text-accent underline">
              {t("workbenchReview.openSeries")}
            </Link>
          </div>
        </>
      ) : null}
      {reps.isSuccess && fresh() ? (
        <label className="grid gap-1 text-meta">
          {t("workbenchSlotOverride.version")}
          <SelectInput value={slot} onChange={(event) => {
              invalidate();
              setSlot(event.target.value);
              onChange(null);
            }}>
              <option value="">{t("workbenchSlotOverride.chooseAVersion")}</option>
              {reps.data.representations.map((row) => (
                <option key={row.slot} value={row.slot}>
                {row.label}
                {row.filePath ? ` · ${t("workbenchReview.conflict")}` : ""}
              </option>
            ))}
          </SelectInput>
        </label>
      ) : null}
      {reps.isError ? <p role="alert">{t("workbenchReview.unavailable")}</p> : null}
      <div className="text-meta"><ReviewCheckbox label={t("workbenchReview.keepInPlace")} checked={inPlace} onChange={checked=>{invalidate();setInPlace(checked);onChange(null);}}/><p className="mt-1 text-ink-3">{t("workbenchReview.keepInPlaceHint")}</p></div>
      <Button
        disabled={!fresh() || !targetId || !slot || busy || !reps.isSuccess || reps.isFetching}
        onClick={resolve}
      >
        {busy ? t("workbenchSlotOverride.resolving") : t("workbenchSlotOverride.useThisVersion")}
      </Button>
      {error ? (
        <p role="alert" className="break-words text-meta text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

import { useEffect, useId, useState, type KeyboardEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { t } from "../i18n/messages.js";
import { TextInput } from "./ui/index.js";
import type { LibraryResourceHit } from "../lib/resource-search.js";

/**
 * Find a search target by TITLE (master TODO 043/044): an operator types a movie or series name
 * and picks the item; the picker hands back the canonical resource reference. Nobody has to know
 * an identity id. Keyboard: ↑/↓ move, Enter picks, Escape clears.
 */
export interface PickedResource {
  resourceRef: string;
  memberIdentityId: string;
  label: string;
  title: string;
  year: number | null;
  domain: "movie" | "series" | "album" | "book";
}

interface MovieHit {
  id: string;
  title: string;
  year: number | null;
  monitored: boolean;
  hasFile: boolean;
}
interface SeriesHit {
  id: string;
  title: string;
  year: number | null;
  monitored: boolean;
  episodeCount: number;
  episodeFileCount: number;
}

interface AlbumHit {
  identityId: string;
  title: string;
  artistName: string;
  releaseYear: number | null;
}

const LIMIT = 6;

export function ResourcePicker({
  id,
  onPick,
  disabled,
  includeAlbums = false,
  includeBooks = false,
}: {
  id?: string;
  onPick: (picked: PickedResource) => void;
  disabled?: boolean;
  /** Music albums are Soulseek targets; only callers that can search them opt in. */
  includeAlbums?: boolean;
  /** Books require an explicit format in Explorer; opt in only for supported callers. */
  includeBooks?: boolean;
}) {
  const [typed, setTyped] = useState("");
  const [active, setActive] = useState(0);
  const q = useDebouncedValue(typed.trim(), 250);
  const listId = useId();
  const enabled = q.length >= 2 && !disabled;

  const movies = useQuery({
    queryKey: ["picker", "movies", q],
    queryFn: ({ signal }) => api<{ movies: MovieHit[] }>(`/movies?q=${encodeURIComponent(q)}&limit=${LIMIT}`, { signal }),
    enabled,
  });
  const series = useQuery({
    queryKey: ["picker", "series", q],
    queryFn: ({ signal }) =>
      api<{ series: SeriesHit[] }>(`/series?q=${encodeURIComponent(q)}&limit=${LIMIT}`, { signal }),
    enabled,
  });

  const albums = useQuery({
    queryKey: ["picker", "albums", q],
    queryFn: ({ signal }) =>
      api<{ albums: AlbumHit[] }>(`/music/albums?q=${encodeURIComponent(q)}&limit=${LIMIT}`, { signal }),
    enabled: enabled && includeAlbums,
  });

  const books = useQuery({
    queryKey: ["picker", "books", q],
    queryFn: ({ signal }) => api<{ items: LibraryResourceHit[] }>(
      `/library/resources?q=${encodeURIComponent(q)}&limit=${LIMIT}&domains=book`, { signal }
    ),
    enabled: enabled && includeBooks,
  });
  const sources = [
    { label: t("nav.movies"), query: movies },
    { label: t("nav.series"), query: series },
    ...(includeAlbums ? [{ label: t("nav.music"), query: albums }] : []),
    ...(includeBooks ? [{ label: t("nav.books"), query: books }] : []),
  ];
  const options: PickedResource[] = [
    ...(movies.data?.movies ?? []).map((m) => ({
      resourceRef: `movie:${m.id}`,
      memberIdentityId: m.id,
      label: `${m.title}${m.year ? ` (${m.year})` : ""} · ${t("calendar.domain.movie")} · ${m.hasFile ? t("library.state.available") : m.monitored ? t("library.state.wanted") : t("library.state.unmonitored")}`,
      title: m.title,
      year: m.year,
      domain: "movie" as const,
    })),
    ...(series.data?.series ?? []).map((s) => ({
      resourceRef: `series:${s.id}`,
      memberIdentityId: s.id,
      label: `${s.title}${s.year ? ` (${s.year})` : ""} · ${t("calendar.domain.episode")} · ${s.episodeFileCount}/${s.episodeCount} ${t("picker.episodes")}`,
      title: s.title,
      year: s.year,
      domain: "series" as const,
    })),
    ...(includeAlbums ? (albums.data?.albums ?? []) : []).map((a) => ({
      resourceRef: `album:${a.identityId}`,
      memberIdentityId: a.identityId,
      label: `${a.artistName} – ${a.title}${a.releaseYear ? ` (${a.releaseYear})` : ""} · ${t("picker.album")}`,
      title: a.title,
      year: a.releaseYear,
      domain: "album" as const,
    })),
    ...(includeBooks ? books.data?.items ?? [] : []).filter(b => b.domain === "book" && b.resourceRef === `book-work:${b.id}`).map(b => ({
      resourceRef: b.resourceRef!, memberIdentityId: b.id, title: b.title, year: b.year,
      label: `${b.title}${b.subtitle ? ` · ${b.subtitle}` : ""} · ${t("picker.book")}`,
      domain: "book" as const,
    })),
  ];
  const activeIndex = Math.min(active, Math.max(0, options.length - 1));

  useEffect(() => setActive(0), [q]);

  const pick = (option: PickedResource | undefined): void => {
    if (!option || disabled || typed.trim() !== q) return;
    onPick(option);
    setTyped("");
  };

  const onKey = (e: KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === "Escape") { setTyped(""); return; }
    if (!options.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (i + 1) % options.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i - 1 + options.length) % options.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(options[activeIndex]);
    }
  };

  const loading = enabled && sources.some(source => source.query.isPending);
  const failed = enabled && sources.some(source => source.query.isError);

  return (
    <div className="relative">
      <TextInput
        id={id ?? `${listId}-input`}
        maxLength={200}
        value={typed}
        onChange={(e) => setTyped(e.target.value)}
        onKeyDown={onKey}
        placeholder={t("picker.placeholder")}
        autoComplete="off"
        disabled={disabled}
        role="combobox"
        aria-expanded={enabled}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={enabled && options.length ? `${listId}-${activeIndex}` : undefined}
        aria-label={t("picker.label")}
      />
      {enabled && (
        <div className="absolute left-0 right-0 z-20 mt-1 max-h-72 overflow-auto rounded-panel border border-rule bg-raised shadow-e3">
          {sources.map(source => source.query.isPending ? (
            <p key={source.label} role="status" className="px-3 py-2 text-meta text-ink-3">{t("picker.sourceLoading", { source: source.label })}</p>
          ) : source.query.isError ? (
            <div key={source.label} role="alert" className="px-3 py-2 text-meta text-danger">
              <p>{t("picker.sourceError", { source: source.label })}</p>
              <button type="button" className="min-h-11 underline" onClick={() => void source.query.refetch()}>{t("picker.retrySource", { source: source.label })}</button>
            </div>
          ) : null)}
          {!loading && !failed && options.length === 0 && (
            <p role="status" className="px-3 py-2 text-meta text-ink-3">{t("picker.empty", { q })}</p>
          )}
            <ul id={listId} role="listbox" aria-busy={loading} aria-label={t("picker.results")}>
              {options.map((option, i) => (
                <li
                  key={option.resourceRef}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === activeIndex}
                  onMouseEnter={() => setActive(i)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(option);
                  }}
                  className={`cursor-pointer px-3 py-1.5 text-ui ${i === activeIndex ? "bg-interactive text-ink" : "text-ink-2"}`}
                >
                  {option.label}
                </li>
              ))}
            </ul>
        </div>
      )}
    </div>
  );
}

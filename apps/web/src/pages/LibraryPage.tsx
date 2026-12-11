import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import {
  Button,
  PosterCard,
  PosterGrid,
  QueryErrorState,
  SectionLabel,
  StateChip,
} from "../components/ui/index.js";
import type { MovieListRow, SeriesListRow } from "../lib/response-types.js";

type MovieRow = MovieListRow;
type SeriesRow = Pick<SeriesListRow, "id" | "title" | "year" | "monitored" | "posterUrl">;

type Density = "comfortable" | "compact";

export function LibraryPage() {
  const qc = useQueryClient();
  // P0D: this overview shows a bounded sample of each domain and says so — the full, searchable,
  // paged stacks are /movies and /series.
  const OVERVIEW_LIMIT = 24;
  const movies = useQuery({
    queryKey: ["movies", "overview"],
    queryFn: () => api<{ movies: MovieRow[]; total: number }>(`/movies?limit=${OVERVIEW_LIMIT}`),
  });
  const series = useQuery({
    queryKey: ["series", "overview"],
    queryFn: () => api<{ series: SeriesRow[]; total: number }>(`/series?limit=${OVERVIEW_LIMIT}`),
  });
  const [title, setTitle] = useState("");
  const [year, setYear] = useState("");
  const [kind, setKind] = useState<"movie" | "series">("movie");
  const [density, setDensity] = useState<Density>(() => {
    try {
      return localStorage.getItem("mediarr.library.density") === "compact" ? "compact" : "comfortable";
    } catch {
      return "comfortable";
    }
  });
  const setDensityPersisted = (next: Density): void => {
    setDensity(next);
    try {
      localStorage.setItem("mediarr.library.density", next);
    } catch {
      /* private mode / blocked storage — density just resets next load */
    }
  };

  const add = useMutation({
    mutationFn: async () => {
      const body: Record<string, unknown> = { title };
      if (year) body["year"] = Number(year);
      return api(`/${kind === "movie" ? "movies" : "series"}`, { method: "POST", body: JSON.stringify(body) });
    },
    onSuccess: () => {
      setTitle("");
      setYear("");
      void qc.invalidateQueries({ queryKey: ["movies"] });
      void qc.invalidateQueries({ queryKey: ["series"] });
    },
  });

  const onSubmit = (e: FormEvent): void => {
    e.preventDefault();
    if (title.trim()) add.mutate();
  };

  const dense = density === "compact";
  return (
    <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8">
      <header className="flex flex-wrap items-baseline justify-between gap-3 border-b-2 border-rule-strong py-6">
        <div className="flex items-center gap-3">
          <h1 className="text-body font-semibold">{t("library.title")}</h1>
          <div className="flex overflow-hidden rounded-panel border border-rule text-meta">
            {(["comfortable", "compact"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                aria-pressed={density === mode}
                onClick={() => setDensityPersisted(mode)}
                className={`px-2.5 py-1 transition-colors ${
                  density === mode ? "bg-interactive font-medium text-ink shadow-e1" : "text-ink-3 hover:text-ink"
                }`}
              >
                {t(mode === "comfortable" ? "library.density.comfortable" : "library.density.compact")}
              </button>
            ))}
          </div>
        </div>
        <form onSubmit={onSubmit} className="flex flex-wrap items-center gap-2">
          <select
            aria-label={t("library.add.kind")}
            value={kind}
            onChange={(e) => setKind(e.target.value as "movie" | "series")}
            className="rounded-panel border border-rule bg-interactive px-2 py-2 text-ui"
          >
            <option value="movie">{t("library.kind.movie")}</option>
            <option value="series">{t("library.kind.series")}</option>
          </select>
          <input
            aria-label={t("library.add.title")}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t("library.add.title")}
            className="w-44 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui outline-none focus:border-accent"
          />
          <input
            aria-label={t("library.add.year")}
            value={year}
            onChange={(e) => setYear(e.target.value.replace(/\D/g, "").slice(0, 4))}
            placeholder={t("library.add.year")}
            className="w-20 rounded-panel border border-rule bg-interactive px-3 py-2 text-ui outline-none focus:border-accent"
          />
          <Button type="submit" variant="primary" disabled={add.isPending}>
            {t("library.add.submit")}
          </Button>
        </form>
      </header>

      <section className="mt-8">
        <SectionLabel trailing={movies.data ? `${movies.data.movies.length} / ${movies.data.total}` : undefined}>
          <Link to="/movies" className="underline decoration-rule underline-offset-4 hover:decoration-accent">
            {t("library.movies")}
          </Link>
        </SectionLabel>
        <div className="mt-4">
          {movies.isPending ? (
            <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
          ) : movies.isError ? (
            <QueryErrorState error={movies.error} onRetry={() => void movies.refetch()} />
          ) : movies.data.movies.length === 0 ? (
            <p className="py-3 text-sm text-ink-3">{t("library.movies.empty")}</p>
          ) : (
            <PosterGrid dense={dense}>
              {movies.data.movies.map((m) => (
                <Link key={m.id} to="/movie/$id" params={{ id: m.id }} className="outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-panel">
                  <PosterCard
                    title={m.title}
                    subtitle={m.year ? String(m.year) : null}
                    posterUrl={m.posterUrl}
                    state={movieState(m)}
                  />
                </Link>
              ))}
            </PosterGrid>
          )}
        </div>
      </section>

      <section className="mt-12">
        <SectionLabel trailing={series.data ? `${series.data.series.length} / ${series.data.total}` : undefined}>
          <Link to="/series" className="underline decoration-rule underline-offset-4 hover:decoration-accent">
            {t("library.series")}
          </Link>
        </SectionLabel>
        <div className="mt-4">
          {series.isPending ? (
            <p className="py-3 text-sm text-ink-3">{t("common.loading")}</p>
          ) : series.isError ? (
            <QueryErrorState error={series.error} onRetry={() => void series.refetch()} />
          ) : series.data.series.length === 0 ? (
            <p className="py-3 text-sm text-ink-3">{t("library.series.empty")}</p>
          ) : (
            <PosterGrid dense={dense}>
              {series.data.series.map((s) => (
                <Link key={s.id} to="/series/$id" params={{ id: s.id }} className="outline-none focus-visible:ring-2 focus-visible:ring-accent rounded-panel">
                  <PosterCard
                    title={s.title}
                    subtitle={s.year ? String(s.year) : null}
                    posterUrl={s.posterUrl}
                    state={
                      s.monitored ? (
                        <StateChip tone="wanted">{t("library.state.monitored")}</StateChip>
                      ) : (
                        <StateChip tone="neutral">{t("library.state.unmonitored")}</StateChip>
                      )
                    }
                  />
                </Link>
              ))}
            </PosterGrid>
          )}
        </div>
      </section>
    </div>
  );
}

function movieState(m: MovieRow): ReactNode {
  if (m.hasFile) return <StateChip tone="success">{t("library.state.available")}</StateChip>;
  if (m.monitored) return <StateChip tone="wanted">{t("library.state.wanted")}</StateChip>;
  return <StateChip tone="neutral">{t("library.state.unmonitored")}</StateChip>;
}

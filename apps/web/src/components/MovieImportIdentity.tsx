import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip, TextInput } from "./ui/index.js";
import { SearchArtwork } from "./SearchArtwork.js";
import {
  movieImportSuggestPath,
  type MovieImportChoice,
  type MovieImportSuggestion,
} from "../lib/movie-import.js";

/**
 * Library import (owner decision 2026-12-16): a movie folder without an NFO can still be taken over.
 * The folder name is matched on TMDB; the operator confirms one match (or searches again), and that
 * TMDB movie becomes the identity the fenced reconstruction preview and apply use.
 */
export function MovieImportIdentity({
  candidate,
  chosen,
  onChoose,
}: {
  candidate: { id: string; rootId: string; relativePath: string };
  chosen: MovieImportChoice | null;
  onChoose: (choice: MovieImportChoice | null) => void;
}) {
  const [search, setSearch] = useState<{ q: string; year: string } | null>(null);
  const [draft, setDraft] = useState({ q: "", year: "" });
  const suggestion = useQuery({
    queryKey: [
      "recovery",
      "video",
      "movie-import",
      candidate.id,
      search?.q ?? null,
      search?.year ?? null,
    ],
    queryFn: () =>
      api<MovieImportSuggestion>(
        movieImportSuggestPath(candidate.rootId, candidate.relativePath, search)
      ),
  });
  const data = suggestion.data;
  const guess = data?.guess;

  return (
    <div className="grid gap-2 border-l-2 border-accent pl-3 text-xs">
      <p className="font-medium text-ink">{t("movieImport.title")}</p>
      <p className="text-ink-3">{t("movieImport.hint")}</p>
      {guess && (
        <p className="text-ink-2">
          {t("movieImport.folderSays", {
            title: guess.title || "—",
            year: guess.year === null ? "—" : String(guess.year),
          })}
        </p>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const q = draft.q.trim();
          setSearch(q ? { q, year: draft.year.trim() } : null);
        }}
      >
        <label className="grid gap-1 text-ink-2">
          {t("movieImport.searchTitle")}
          <TextInput
            value={draft.q}
            placeholder={guess?.title ?? ""}
            onChange={(event) => setDraft({ ...draft, q: event.target.value })}
          />
        </label>
        <label className="grid gap-1 text-ink-2">
          {t("movieImport.searchYear")}
          <TextInput
            className="w-24"
            inputMode="numeric"
            value={draft.year}
            placeholder={guess?.year ? String(guess.year) : ""}
            onChange={(event) =>
              setDraft({ ...draft, year: event.target.value.replace(/[^0-9]/g, "").slice(0, 4) })
            }
          />
        </label>
        <Button type="submit" variant="secondary">
          {t("movieImport.search")}
        </Button>
      </form>
      {suggestion.isLoading && <p className="text-ink-3">{t("movieImport.searching")}</p>}
      {suggestion.isError && <p className="text-danger">{(suggestion.error as Error).message}</p>}
      {data && !data.tmdbConfigured && <p className="text-warning">{t("movieImport.noTmdb")}</p>}
      {data && data.tmdbConfigured && data.matches.length === 0 && (
        <p className="text-ink-3">{t("movieImport.noMatches")}</p>
      )}
      <div className="grid gap-2">
        {data?.matches.map((match) => {
          const selected = chosen?.tmdbId === match.tmdbId;
          return (
            <div
              key={match.tmdbId}
              className={`flex items-start gap-3 rounded-panel border px-3 py-2 ${selected ? "border-accent bg-accent-subtle" : "border-rule bg-canvas"}`}
            >
              <SearchArtwork url={match.posterUrl} className="h-16 w-11 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-ink">
                  {match.title}
                  {match.year !== null && <span className="text-ink-3"> ({match.year})</span>}
                </span>
                {match.overview && (
                  <span className="line-clamp-2 block text-ink-3">{match.overview}</span>
                )}
                {data.tagged && <StateChip tone="info">{t("movieImport.tagged")}</StateChip>}
              </span>
              {match.libraryMovieId ? (
                <Link
                  to="/movie/$id"
                  params={{ id: match.libraryMovieId }}
                  className="shrink-0 text-accent underline"
                >
                  {t("movieImport.inLibrary")}
                </Link>
              ) : (
                <Button
                  variant={selected ? "primary" : "secondary"}
                  onClick={() =>
                    onChoose(
                      selected
                        ? null
                        : {
                            candidateId: candidate.id,
                            tmdbId: match.tmdbId,
                            title: match.title,
                            year: match.year,
                          }
                    )
                  }
                >
                  {selected ? t("movieImport.chosen") : t("movieImport.choose")}
                </Button>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

import type { Db } from "@mediarr/database";
import { CredentialMissingError, type TmdbProvider, type TmdbSearchHit } from "@mediarr/metadata";
import { parseRelease } from "@mediarr/release-engine";

/**
 * Library import (owner decision 2026-12-16): Mediarr must take over a movie folder that has no
 * NFO, the way Radarr's "import existing movies" does. The folder name is read for a title and a
 * year (or an explicit TMDB/IMDb tag), TMDB is searched, and the operator confirms one match. The
 * confirmed TMDB id then drives the same fenced reconstruction as an NFO would.
 */
export interface MovieFolderGuess {
  title: string;
  year: number | null;
  tmdbId: string | null;
  imdbId: string | null;
}

const TMDB_TAG = /[[{(]\s*tmdb(?:id)?[-=: ]\s*([1-9][0-9]{0,11})\s*[\]})]/i;
const IMDB_TAG = /\b(tt[0-9]{7,10})\b/i;
const ANY_TAG = /[[{]\s*(?:tmdb|imdb|tvdb)(?:id)?[-=: ][^\]}]*[\]}]/gi;
const TITLE_YEAR = /^(.*?)[\s._-]*\(((?:18|19|20|21)[0-9]{2})\)/;

/** The title and year a movie's folder (or, at the root, its file name) states. */
export function guessMovieFromPath(relativePath: string): MovieFolderGuess {
  const segments = relativePath.split("/").filter(Boolean);
  const file = segments[segments.length - 1] ?? "";
  const folder =
    segments.length > 1 ? segments[segments.length - 2]! : file.replace(/\.[^.]+$/, "");
  const tmdbId = TMDB_TAG.exec(folder)?.[1] ?? TMDB_TAG.exec(file)?.[1] ?? null;
  const imdbId =
    (IMDB_TAG.exec(folder)?.[1] ?? IMDB_TAG.exec(file)?.[1] ?? null)?.toLowerCase() ?? null;
  const read = (name: string) => {
    const bare = name.replace(ANY_TAG, " ").replace(IMDB_TAG, " ").trim();
    const plain = TITLE_YEAR.exec(bare);
    if (plain && clean(plain[1]!)) return { title: clean(plain[1]!), year: Number(plain[2]) };
    const parsed = parseRelease(bare);
    return { title: clean(parsed.title), year: parsed.year };
  };
  let guess = read(folder);
  if (!guess.title && folder !== file) guess = read(file.replace(/\.[^.]+$/, ""));
  return { ...guess, tmdbId, imdbId };
}

function clean(title: string): string {
  return title.replace(/[._]+/g, " ").replace(/\s+/g, " ").trim();
}

export interface MovieImportMatch {
  tmdbId: string;
  title: string;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  /** The movie already in the library under this TMDB id; bind the file to it instead. */
  libraryMovieId: string | null;
}

export interface MovieImportSuggestion {
  guess: { title: string; year: number | null };
  /** The folder name carries an explicit TMDB or IMDb id; its match is the answer. */
  tagged: boolean;
  tmdbConfigured: boolean;
  matches: MovieImportMatch[];
}

type TmdbSearch = Pick<TmdbProvider, "searchMovies" | "lookupExternal">;

export async function suggestMovieForFolder(
  db: Db,
  tmdb: TmdbSearch,
  input: { relativePath: string; q?: string | undefined; year?: number | undefined }
): Promise<MovieImportSuggestion> {
  const guess = guessMovieFromPath(input.relativePath);
  const tagged = input.q === undefined && Boolean(guess.tmdbId ?? guess.imdbId);
  let hits: TmdbSearchHit[] = [];
  try {
    if (tagged && guess.tmdbId)
      hits = await tmdb.lookupExternal(
        { provider: "tmdb", id: guess.tmdbId, kind: "movie" },
        "movie"
      );
    else if (tagged && guess.imdbId)
      hits = await tmdb.lookupExternal({ provider: "imdb", id: guess.imdbId }, "movie");
    const query = input.q ?? guess.title;
    const year = input.q !== undefined ? (input.year ?? null) : guess.year;
    if (hits.length === 0 && query) {
      hits = await tmdb.searchMovies(query, year);
      // A wrong year in a folder name is common; fall back to the title alone.
      if (hits.length === 0 && year !== null) hits = await tmdb.searchMovies(query, null);
    }
  } catch (error) {
    if (error instanceof CredentialMissingError)
      return {
        guess: { title: guess.title, year: guess.year },
        tagged,
        tmdbConfigured: false,
        matches: [],
      };
    throw error;
  }
  const top = hits.slice(0, 8);
  const owners = top.length
    ? await db
        .selectFrom("external_aliases")
        .innerJoin("movies", "movies.identity_id", "external_aliases.identity_id")
        .select(["external_aliases.value as tmdbId", "movies.identity_id as movieId"])
        .where("external_aliases.provider", "=", "tmdb")
        .where("external_aliases.namespace", "=", "movie")
        .where(
          "external_aliases.value",
          "in",
          top.map((hit) => hit.tmdbId)
        )
        .execute()
    : [];
  const ownerOf = new Map(owners.map((row) => [row.tmdbId, row.movieId]));
  return {
    guess: { title: guess.title, year: guess.year },
    tagged,
    tmdbConfigured: true,
    matches: top.map((hit) => ({
      tmdbId: hit.tmdbId,
      title: hit.title,
      year: hit.year,
      overview: hit.overview ? hit.overview.slice(0, 280) : null,
      posterUrl: hit.posterUrl,
      libraryMovieId: ownerOf.get(hit.tmdbId) ?? null,
    })),
  };
}

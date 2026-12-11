import type { MessageKey } from "../i18n/messages.js";

/**
 * ST071: the metadata fields a provider has actually supplied in this library, grouped into the
 * categories an operator thinks in. Field names nobody mapped stay visible as "other", so nothing
 * a provider delivered is hidden.
 */
export type FieldCategory = "artwork" | "plot" | "cast" | "ratings" | "episodes" | "genres" | "dates";

const CATEGORY_FIELDS: Readonly<Record<FieldCategory, readonly string[]>> = {
  artwork: ["poster", "posterurl", "backdrop", "backdropurl", "cover", "coverurl", "fanart", "artwork", "images", "logo", "banner", "thumbnail"],
  plot: ["overview", "description", "synopsis", "plot", "summary", "tagline"],
  cast: ["cast", "credits", "people", "creators", "actors", "crew", "directors", "director", "writers", "artist", "artists", "author", "authors", "narrators"],
  ratings: ["rating", "ratings", "score", "voteaverage", "votecount", "votes", "communityrating", "popularity"],
  episodes: ["episodes", "seasons", "episodecount", "seasoncount", "issuecount", "tracks", "trackcount", "parts", "chapters", "issues"],
  genres: ["genres", "genre", "tags", "keywords"],
  dates: ["year", "releasedate", "firstaired", "firstreleasedate", "publishdate", "airdate", "premiered"],
};

export const CATEGORY_ORDER: readonly FieldCategory[] = ["artwork", "plot", "cast", "ratings", "episodes", "genres", "dates"];

export const CATEGORY_LABEL: Readonly<Record<FieldCategory, MessageKey>> = {
  artwork: "st071.artwork",
  plot: "st071.plot",
  cast: "st071.cast",
  ratings: "st071.ratings",
  episodes: "st071.episodes",
  genres: "st071.genres",
  dates: "st071.dates",
};

const normalize = (field: string) => field.toLowerCase().replace(/[^a-z]/g, "");

export function fieldChips(fields: readonly string[]): { categories: FieldCategory[]; other: string[] } {
  const found = new Set<FieldCategory>();
  const other: string[] = [];
  for (const field of fields) {
    const key = normalize(field);
    const category = CATEGORY_ORDER.find((name) => CATEGORY_FIELDS[name].includes(key));
    if (category) found.add(category);
    else if (!["title", "originaltitle", "sorttitle", "alternatetitles"].includes(key)) other.push(field);
  }
  return { categories: CATEGORY_ORDER.filter((name) => found.has(name)), other };
}

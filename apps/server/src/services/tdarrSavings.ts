import type { Db } from "@mediarr/database";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";

/**
 * FE104: how much smaller the versions Tdarr made are than the file they came from, from Mediarr's
 * own records of imported Tdarr versions, plus the space-saved total Tdarr itself reports (read
 * from its statistics, best-effort). Nothing is changed on either side.
 */

export interface TdarrSavingRow {
  derivationId: string;
  movieId: string;
  title: string | null;
  slot: string;
  sourceBytes: number;
  outputBytes: number;
  /** positive = the Tdarr version is smaller */
  savedBytes: number;
  importedAt: string;
}

export interface TdarrSavings {
  version: 1;
  imported: number;
  /** imported versions whose source size is no longer known */
  unknownSize: number;
  totalSourceBytes: number;
  totalOutputBytes: number;
  totalSavedBytes: number;
  items: TdarrSavingRow[];
  /** what Tdarr's own statistics say, per configured Tdarr connection */
  tdarr: { connection: string; savedGb: number | null; transcodes: number | null; error: string | null }[];
}

const num = (value: unknown): number | null => {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
};

/** Tdarr's statistics document: `sizeDiff` is the space saved in GB, `totalTranscodeCount` the transcodes. */
export function parseTdarrStatistics(body: unknown): { savedGb: number | null; transcodes: number | null } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { savedGb: null, transcodes: null };
  const value = body as Record<string, unknown>;
  return { savedGb: num(value.sizeDiff), transcodes: num(value.totalTranscodeCount) };
}

export async function localTdarrSavings(db: Db, adult: boolean): Promise<Omit<TdarrSavings, "tdarr">> {
  const rows = await db
    .selectFrom("tdarr_derivations as d")
    .leftJoin("file_assets as f", "f.id", "d.source_file_asset_id")
    .leftJoin("movies as m", "m.identity_id", "d.movie_id")
    .select([
      "d.id",
      "d.movie_id",
      "d.slot_key",
      "d.output_size",
      "d.updated_at",
      "f.size_bytes as source_size",
      "m.title as title",
    ])
    .where("d.state", "=", "imported")
    .orderBy("d.updated_at", "desc")
    .limit(2000)
    .execute();
  // the same visibility as the movie library: adult titles only inside the adult privacy scope
  const movieIds = [...new Set(rows.map((row) => row.movie_id))];
  const visible = new Set<string>();
  for (let index = 0; index < movieIds.length; index += 500) {
    const chunk = movieIds.slice(index, index + 500);
    for (const movie of await db
      .selectFrom("movies")
      .select("identity_id")
      .where("identity_id", "in", chunk)
      .where(videoLibraryVisibilityPredicate("movie", adult))
      .execute())
      visible.add(movie.identity_id);
  }
  const items: TdarrSavingRow[] = [];
  let unknownSize = 0;
  for (const row of rows) {
    if (!visible.has(row.movie_id)) continue;
    const sourceBytes = num(row.source_size);
    const outputBytes = num(row.output_size);
    if (sourceBytes === null || outputBytes === null || sourceBytes <= 0) {
      unknownSize++;
      continue;
    }
    items.push({
      derivationId: row.id,
      movieId: row.movie_id,
      title: row.title ?? null,
      slot: row.slot_key,
      sourceBytes,
      outputBytes,
      savedBytes: sourceBytes - outputBytes,
      importedAt: row.updated_at,
    });
  }
  const totalSourceBytes = items.reduce((sum, item) => sum + item.sourceBytes, 0);
  const totalOutputBytes = items.reduce((sum, item) => sum + item.outputBytes, 0);
  return {
    version: 1,
    imported: items.length + unknownSize,
    unknownSize,
    totalSourceBytes,
    totalOutputBytes,
    totalSavedBytes: totalSourceBytes - totalOutputBytes,
    items: [...items].sort((a, b) => b.savedBytes - a.savedBytes).slice(0, 50),
  };
}

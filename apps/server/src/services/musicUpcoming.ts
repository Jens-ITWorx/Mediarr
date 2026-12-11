import { type Db } from "@mediarr/database";

/**
 * OM008 — new and upcoming releases of followed artists, from the release dates already in the
 * library (no new provider call). Only releases with a known month or day can be placed in the
 * window; a year-only date is too vague and is counted, not guessed.
 */
export const MUSIC_UPCOMING_PAST_DAYS = 30;
export const MUSIC_UPCOMING_FUTURE_DAYS = 60;

export type MusicUpcomingStatus = "present" | "wanted" | "ignored";

export interface MusicUpcomingRelease {
  albumId: string;
  artistId: string;
  artistName: string;
  title: string;
  albumType: string;
  /** partial calendar date as stored: YYYY-MM or YYYY-MM-DD */
  releaseDate: string;
  upcoming: boolean;
  status: MusicUpcomingStatus;
}

function dayOffset(today: string, days: number): string {
  const base = Date.UTC(
    Number(today.slice(0, 4)),
    Number(today.slice(5, 7)) - 1,
    Number(today.slice(8, 10))
  );
  return new Date(base + days * 86_400_000).toISOString().slice(0, 10);
}

/** Whether a partial date (YYYY-MM or YYYY-MM-DD) falls in [start, end]; year-only never does. */
export function partialDateInWindow(value: string, start: string, end: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value >= start && value <= end;
  if (/^\d{4}-\d{2}$/.test(value)) return value >= start.slice(0, 7) && value <= end.slice(0, 7);
  return false;
}

export async function listMusicUpcoming(
  db: Db,
  now: Date = new Date()
): Promise<{
  window: { start: string; end: string };
  releases: MusicUpcomingRelease[];
  yearOnly: number;
}> {
  const today = now.toISOString().slice(0, 10);
  const start = dayOffset(today, -MUSIC_UPCOMING_PAST_DAYS);
  const end = dayOffset(today, MUSIC_UPCOMING_FUTURE_DAYS);
  const rows = await db
    .selectFrom("album_groups as g")
    .innerJoin("artists as a", "a.identity_id", "g.artist_identity_id")
    .select([
      "g.identity_id as albumId",
      "g.artist_identity_id as artistId",
      "a.name as artistName",
      "g.title as title",
      "g.album_type as albumType",
      "g.first_release_date as releaseDate",
      "g.monitored as monitored",
    ])
    .where("a.monitored", "=", 1)
    .where("g.first_release_date", "is not", null)
    // string order: "2026" < "2026-01" < "2026-01-05", so the year prefix bounds every precision
    .where("g.first_release_date", ">=", start.slice(0, 4))
    .where("g.first_release_date", "<=", `${end}~`)
    .orderBy("g.first_release_date")
    .limit(2_000)
    .execute();
  let yearOnly = 0;
  const inWindow = rows.filter((row) => {
    const date = row.releaseDate!;
    if (/^\d{4}$/.test(date)) {
      if (date >= start.slice(0, 4) && date <= end.slice(0, 4)) yearOnly += 1;
      return false;
    }
    return partialDateInWindow(date, start, end);
  });
  const ids = inWindow.map((row) => row.albumId);
  const present = new Set(
    ids.length
      ? (
          await db
            .selectFrom("album_editions as e")
            .innerJoin("tracks as t", "t.album_edition_id", "e.id")
            .innerJoin("track_file_mappings as m", "m.track_id", "t.id")
            .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
            .select("e.album_group_identity_id as albumId")
            .where("e.album_group_identity_id", "in", ids)
            .where("f.missing_since", "is", null)
            .groupBy("e.album_group_identity_id")
            .execute()
        ).map((row) => row.albumId)
      : []
  );
  return {
    window: { start, end },
    yearOnly,
    releases: inWindow.map((row) => {
      const releaseDate = row.releaseDate!;
      return {
        albumId: row.albumId,
        artistId: row.artistId,
        artistName: row.artistName,
        title: row.title,
        albumType: row.albumType,
        releaseDate,
        upcoming: releaseDate.length === 10 ? releaseDate > today : releaseDate > today.slice(0, 7),
        status: present.has(row.albumId)
          ? "present"
          : Number(row.monitored) === 1
            ? "wanted"
            : "ignored",
      };
    }),
  };
}

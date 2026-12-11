import type { Db } from "@mediarr/database";

export interface BackfillChoiceEstimate {
  /** episodes in this choice that still have to be downloaded */
  episodes: number;
  /** sum of the feed-declared enclosure sizes of those episodes */
  knownBytes: number;
  /** episodes among them whose feed declares no usable size */
  unknownSize: number;
}

export interface PodcastBackfillEstimate {
  latest10: BackfillChoiceEstimate;
  thisYear: BackfillChoiceEstimate & { since: string };
  all: BackfillChoiceEstimate;
  /** episodes already on disk, never fetched again */
  alreadyDownloaded: number;
}

type Row = {
  published_at: string | null;
  enclosure_url: string | null;
  enclosure_length: number | null;
  file_asset_id: string | null;
};

function estimate(rows: readonly Row[]): BackfillChoiceEstimate {
  const pending = rows.filter((row) => row.enclosure_url && !row.file_asset_id);
  let knownBytes = 0;
  let unknownSize = 0;
  for (const row of pending) {
    const size = row.enclosure_length;
    if (typeof size === "number" && Number.isSafeInteger(size) && size > 0) knownBytes += size;
    else unknownSize += 1;
  }
  return { episodes: pending.length, knownBytes, unknownSize };
}

/**
 * OM080: what each backfill choice would fetch, from the stored episode catalogue: the newest
 * 10 episodes, this calendar year's episodes, or everything. Sizes are the feed's own declared
 * enclosure lengths; episodes without one are counted separately rather than guessed.
 */
export async function podcastBackfillEstimate(db: Db, showId: string, now = new Date()): Promise<PodcastBackfillEstimate> {
  const rows = await db
    .selectFrom("podcast_episodes")
    .select(["published_at", "enclosure_url", "enclosure_length", "file_asset_id"])
    .where("show_identity_id", "=", showId)
    .execute();
  const newestFirst = [...rows].sort((a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? ""));
  const since = `${now.getUTCFullYear()}-01-01`;
  return {
    latest10: estimate(newestFirst.slice(0, 10)),
    thisYear: { ...estimate(rows.filter((row) => (row.published_at ?? "") >= since)), since },
    all: estimate(rows),
    alreadyDownloaded: rows.filter((row) => row.file_asset_id).length,
  };
}

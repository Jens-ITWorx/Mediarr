import { sql, type Db } from "@mediarr/database";

/**
 * Recording-level duplicates (master TODO 344): the same MusicBrainz recording held as a file on more
 * than one release group — typically a single or EP that is also on the album, or a compilation
 * repeat. Read-only review: semantic sameness never authorizes deletion, so this only
 * points the operator at the releases; any removal goes through the reviewed deletion paths.
 */
const MAX_GROUPS = 200;

export interface RecordingDuplicateGroup {
  recordingId: string;
  title: string;
  artistName: string;
  /** single-on-album: a single/EP repeats an album track; compilation: a compilation repeats it */
  kind: "single-on-album" | "compilation" | "other";
  releases: {
    albumId: string;
    artistId: string;
    albumTitle: string;
    albumType: string;
    releaseYear: number | null;
    disc: number;
    track: number;
    files: number;
  }[];
}

export async function listRecordingDuplicates(
  db: Db
): Promise<{ groups: RecordingDuplicateGroup[]; truncated: boolean }> {
  const held = db
    .selectFrom("tracks as t")
    .innerJoin("track_file_mappings as m", "m.track_id", "t.id")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .where("t.recording_external_id", "is not", null)
    .where("f.missing_since", "is", null);
  const recordings = await held
    .select(["t.recording_external_id as recording"])
    .groupBy("t.recording_external_id")
    .having(sql<number>`count(distinct e.album_group_identity_id)`, ">", 1)
    .orderBy("t.recording_external_id")
    .limit(MAX_GROUPS + 1)
    .execute();
  const ids = recordings.slice(0, MAX_GROUPS).map((row) => row.recording!);
  if (ids.length === 0) return { groups: [], truncated: false };
  const rows = await held
    .innerJoin("album_groups as g", "g.identity_id", "e.album_group_identity_id")
    .innerJoin("artists as a", "a.identity_id", "g.artist_identity_id")
    .select([
      "t.recording_external_id as recording",
      "t.title as trackTitle",
      "t.disc_number as disc",
      "t.track_number as track",
      "g.identity_id as albumId",
      "g.title as albumTitle",
      "g.album_type as albumType",
      "g.release_year as releaseYear",
      "a.name as artistName",
      "g.artist_identity_id as artistId",
      "f.id as fileId",
    ])
    .where("t.recording_external_id", "in", ids)
    .execute();
  const groups = new Map<string, RecordingDuplicateGroup>();
  for (const row of rows) {
    const recordingId = row.recording!;
    let group = groups.get(recordingId);
    if (!group) {
      group = {
        recordingId,
        title: row.trackTitle,
        artistName: row.artistName,
        kind: "other",
        releases: [],
      };
      groups.set(recordingId, group);
    }
    let release = group.releases.find((entry) => entry.albumId === row.albumId);
    if (!release) {
      release = {
        albumId: row.albumId,
        artistId: row.artistId,
        albumTitle: row.albumTitle,
        albumType: row.albumType,
        releaseYear: row.releaseYear,
        disc: row.disc,
        track: row.track,
        files: 0,
      };
      group.releases.push(release);
    }
    release.files++;
  }
  for (const group of groups.values()) {
    const types = new Set(group.releases.map((release) => release.albumType));
    group.kind =
      types.has("album") && (types.has("single") || types.has("ep"))
        ? "single-on-album"
        : types.has("compilation")
          ? "compilation"
          : "other";
    // Albums first, then by year: the album copy is usually the one to keep.
    group.releases.sort(
      (a, b) =>
        Number(b.albumType === "album") - Number(a.albumType === "album") ||
        (a.releaseYear ?? 9999) - (b.releaseYear ?? 9999) ||
        a.albumTitle.localeCompare(b.albumTitle)
    );
  }
  return {
    groups: [...groups.values()].sort(
      (a, b) => a.artistName.localeCompare(b.artistName) || a.title.localeCompare(b.title)
    ),
    truncated: recordings.length > MAX_GROUPS,
  };
}

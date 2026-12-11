import { musicAudioInspectionSchema } from "@mediarr/contracts";
import { type Db } from "@mediarr/database";

/**
 * OM006 — two albums that hold the same recordings, side by side. Read-only evidence: format,
 * bitrate, track and file counts and the folders the files live in. Semantic sameness never
 * authorizes deletion; any removal stays on the reviewed deletion paths.
 */
export interface MusicAlbumComparisonSide {
  albumId: string;
  artistId: string;
  artistName: string;
  title: string;
  albumType: string;
  releaseYear: number | null;
  /** tracks of the default edition (0 when no default edition is recorded) */
  trackCount: number;
  /** present files mapped to any track of the album */
  fileCount: number;
  totalBytes: number;
  formats: { format: string; count: number }[];
  /** average over files with a recorded or derivable bitrate; null when none is known */
  averageBitrate: { bps: number; estimated: boolean; files: number } | null;
  /** highest recorded sample rate and bit depth (lossless evidence); null when unknown */
  sampleRate: number | null;
  bitsPerSample: number | null;
  /** up to five distinct folders, most files first */
  folders: { path: string; files: number }[];
  foldersTruncated: boolean;
}

export interface MusicAlbumComparison {
  left: MusicAlbumComparisonSide;
  right: MusicAlbumComparisonSide;
  /** recordings with a present file on both albums */
  sharedRecordings: number;
}

const MAX_FOLDERS = 5;

function folderOf(path: string): string {
  const cut = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return cut < 0 ? "" : path.slice(0, cut);
}

function extensionOf(path: string): string | null {
  const name = path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return null;
  const ext = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : null;
}

function inspectionOf(mediaInfo: string | null) {
  if (!mediaInfo) return null;
  try {
    const parsed: unknown = JSON.parse(mediaInfo);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const result = musicAudioInspectionSchema.safeParse(
      (parsed as Record<string, unknown>).musicAudioInspection
    );
    return result.success ? result.data.technical : null;
  } catch {
    return null;
  }
}

async function side(db: Db, albumId: string): Promise<{ side: MusicAlbumComparisonSide; recordings: Set<string> } | null> {
  const album = await db
    .selectFrom("album_groups as g")
    .innerJoin("artists as a", "a.identity_id", "g.artist_identity_id")
    .select([
      "g.identity_id as albumId",
      "g.artist_identity_id as artistId",
      "a.name as artistName",
      "g.title as title",
      "g.album_type as albumType",
      "g.release_year as releaseYear",
    ])
    .where("g.identity_id", "=", albumId)
    .executeTakeFirst();
  if (!album) return null;
  const defaultTracks = await db
    .selectFrom("tracks as t")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("e.album_group_identity_id", "=", albumId)
    .where("e.is_default", "=", 1)
    .executeTakeFirst();
  const files = await db
    .selectFrom("tracks as t")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .innerJoin("track_file_mappings as m", "m.track_id", "t.id")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select([
      "f.id as fileId",
      "f.path as path",
      "f.size_bytes as sizeBytes",
      "f.media_info as mediaInfo",
      "t.duration_seconds as trackSeconds",
      "t.recording_external_id as recording",
    ])
    .where("e.album_group_identity_id", "=", albumId)
    .where("f.missing_since", "is", null)
    .orderBy("f.id")
    .limit(5_000)
    .execute();
  const seen = new Set<string>();
  const recordings = new Set<string>();
  const formats = new Map<string, number>();
  const folders = new Map<string, number>();
  let totalBytes = 0;
  let bitrateSum = 0;
  let bitrateFiles = 0;
  let estimated = false;
  let sampleRate: number | null = null;
  let bitsPerSample: number | null = null;
  for (const file of files) {
    if (file.recording) recordings.add(file.recording);
    if (seen.has(file.fileId)) continue;
    seen.add(file.fileId);
    const size = Number(file.sizeBytes);
    if (Number.isFinite(size) && size >= 0) totalBytes += size;
    const technical = inspectionOf(file.mediaInfo);
    const format = (technical?.codec ?? extensionOf(file.path) ?? "unknown").toLowerCase();
    formats.set(format, (formats.get(format) ?? 0) + 1);
    const folder = folderOf(file.path);
    folders.set(folder, (folders.get(folder) ?? 0) + 1);
    const seconds = technical?.durationSeconds ?? file.trackSeconds ?? null;
    if (technical?.bitrate) {
      bitrateSum += technical.bitrate;
      bitrateFiles += 1;
    } else if (seconds && seconds > 0 && Number.isFinite(size) && size > 0) {
      bitrateSum += (size * 8) / seconds;
      bitrateFiles += 1;
      estimated = true;
    }
    if (technical?.sampleRate) sampleRate = Math.max(sampleRate ?? 0, technical.sampleRate);
    if (technical?.bitsPerSample)
      bitsPerSample = Math.max(bitsPerSample ?? 0, technical.bitsPerSample);
  }
  const sortedFolders = [...folders.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([path, count]) => ({ path, files: count }));
  return {
    recordings,
    side: {
      albumId: album.albumId,
      artistId: album.artistId,
      artistName: album.artistName,
      title: album.title,
      albumType: album.albumType,
      releaseYear: album.releaseYear,
      trackCount: Number(defaultTracks?.n ?? 0),
      fileCount: seen.size,
      totalBytes,
      formats: [...formats.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([format, count]) => ({ format, count })),
      averageBitrate:
        bitrateFiles > 0
          ? { bps: Math.round(bitrateSum / bitrateFiles), estimated, files: bitrateFiles }
          : null,
      sampleRate,
      bitsPerSample,
      folders: sortedFolders.slice(0, MAX_FOLDERS),
      foldersTruncated: sortedFolders.length > MAX_FOLDERS,
    },
  };
}

export async function compareMusicAlbums(
  db: Db,
  leftId: string,
  rightId: string
): Promise<MusicAlbumComparison | null> {
  const [left, right] = await Promise.all([side(db, leftId), side(db, rightId)]);
  if (!left || !right) return null;
  let shared = 0;
  for (const recording of left.recordings) if (right.recordings.has(recording)) shared += 1;
  return { left: left.side, right: right.side, sharedRecordings: shared };
}

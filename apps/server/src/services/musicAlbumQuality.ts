import path from "node:path";
import { musicAudioInspectionSchema } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";

/** OM010: an album's format badge — one shared format, or mixed when the files disagree. */
export interface MusicAlbumQuality {
  /** "FLAC 24/96", "MP3 320", "FLAC"; null when the files mix audio families */
  label: string | null;
  mixed: boolean;
  /** true when every file's label comes from a stored audio analysis, not just its extension */
  measured: boolean;
}

const FAMILY_BY_EXTENSION: Record<string, string> = {
  ".flac": "flac",
  ".mp3": "mp3",
  ".m4a": "m4a",
  ".aac": "m4a",
  ".mp4": "m4a",
  ".opus": "opus",
  ".ogg": "ogg",
  ".oga": "ogg",
  ".wav": "wav",
  ".aif": "aiff",
  ".aiff": "aiff",
  ".wv": "wavpack",
  ".ape": "ape",
  ".dsf": "dsd",
  ".dff": "dsd",
};
const FAMILY_LABEL: Record<string, string> = {
  flac: "FLAC",
  mp3: "MP3",
  m4a: "M4A",
  opus: "Opus",
  ogg: "Ogg",
  wav: "WAV",
  aiff: "AIFF",
  wavpack: "WavPack",
  ape: "APE",
  dsd: "DSD",
};

/** Same buckets as musicAlbumMixedFormatSql, so the badge and the Mixed filter agree. */
export function audioFamily(filePath: string): string {
  return FAMILY_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? "other";
}

function kHz(sampleRate: number): string {
  const value = sampleRate / 1000;
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, "");
}

/** A measured label from a stored music audio analysis, or null when there is none. */
export function measuredAudioLabel(mediaInfo: string | null): string | null {
  if (!mediaInfo) return null;
  let info: unknown;
  try {
    info = JSON.parse(mediaInfo);
  } catch {
    return null;
  }
  const parsed = musicAudioInspectionSchema.safeParse((info as { musicAudioInspection?: unknown })?.musicAudioInspection);
  if (!parsed.success) return null;
  const { codec, bitsPerSample, sampleRate, bitrate } = parsed.data.technical;
  const name = codec.toLowerCase();
  if (name === "flac" || name === "alac") {
    const base = name.toUpperCase();
    return bitsPerSample && sampleRate ? `${base} ${bitsPerSample}/${kHz(sampleRate)}` : base;
  }
  const lossy: Record<string, string> = { mp3: "MP3", aac: "AAC", opus: "Opus", vorbis: "Vorbis" };
  const label = lossy[name];
  if (!label) return null;
  return bitrate ? `${label} ${Math.round(bitrate / 1000)}` : label;
}

export function albumQualityFrom(files: readonly { path: string; mediaInfo: string | null }[]): MusicAlbumQuality | null {
  if (files.length === 0) return null;
  const families = new Set(files.map((file) => audioFamily(file.path)));
  if (families.size > 1) return { label: null, mixed: true, measured: false };
  const measured = files.map((file) => measuredAudioLabel(file.mediaInfo));
  const distinct = new Set(measured);
  if (!measured.includes(null) && distinct.size === 1) return { label: measured[0]!, mixed: false, measured: true };
  const family = [...families][0]!;
  return { label: FAMILY_LABEL[family] ?? null, mixed: false, measured: false };
}

/** Badges for one page of albums: present files of each album's default edition. */
export async function musicAlbumQualities(db: Db, albumIds: readonly string[]): Promise<Map<string, MusicAlbumQuality>> {
  const result = new Map<string, MusicAlbumQuality>();
  if (albumIds.length === 0) return result;
  const editions = await db
    .selectFrom("album_editions")
    .select(["id", "album_group_identity_id", "is_default"])
    .where("album_group_identity_id", "in", [...albumIds])
    .execute();
  const defaults = new Map<string, string>();
  for (const edition of [...editions].sort((a, b) => b.is_default - a.is_default || a.id.localeCompare(b.id)))
    if (!defaults.has(edition.album_group_identity_id)) defaults.set(edition.album_group_identity_id, edition.id);
  if (defaults.size === 0) return result;
  const rows = await db
    .selectFrom("tracks")
    .innerJoin("track_file_mappings", "track_file_mappings.track_id", "tracks.id")
    .innerJoin("file_assets", "file_assets.id", "track_file_mappings.file_asset_id")
    .select(["tracks.album_edition_id as editionId", "file_assets.id as fileId", "file_assets.path", "file_assets.media_info as mediaInfo"])
    .where("tracks.album_edition_id", "in", [...defaults.values()])
    .where("file_assets.missing_since", "is", null)
    .execute();
  const byEdition = new Map<string, Map<string, { path: string; mediaInfo: string | null }>>();
  for (const row of rows) {
    const files = byEdition.get(row.editionId) ?? new Map();
    files.set(row.fileId, { path: row.path, mediaInfo: row.mediaInfo });
    byEdition.set(row.editionId, files);
  }
  for (const [albumId, editionId] of defaults) {
    const quality = albumQualityFrom([...(byEdition.get(editionId)?.values() ?? [])]);
    if (quality) result.set(albumId, quality);
  }
  return result;
}

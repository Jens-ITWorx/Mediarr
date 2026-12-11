import { t } from "../i18n/messages.js";
import { hasPairedAlbumArtist } from "./music-tag-copy-fields.js";
import { readMusicBrainzTags } from "./music-tag-comparisons.js";
import {
  audioCodecQualityTier,
  musicArtistCreditName,
  isPartialCalendarDate,
  musicTrackFilesSnapshotSchema,
  musicTrackFileAnalyzeAckSchema,
  musicTitleCopyPreviewSchema,
  musicTitleCopyAckSchema,
  musicTitleCopyRetirementPreviewSchema,
  jobSchema,
  type MusicAudioInspection,
  type MusicTrackFilesSnapshot,
  type MusicTitleCopyPreview,
  type MusicTitleCopyRetirementPreview,
} from "@mediarr/contracts";

export type MusicTrackFileTarget = { albumId: string; editionId: string; trackId: string };
export type MusicTrackFileJobType =
  | "music.audio-analyze"
  | "music.title-copy"
  | "music.title-copy-recover"
  | "music.title-copy-retire";
export type MusicTrackFilesPageRequest = Pick<
  MusicTrackFilesSnapshot["page"],
  "offset" | "limit" | "sort"
>;
/** A recorded sole-stream inspection is not a fresh physical availability check. */
export function musicRecordedQualityLabel(
  file: MusicTrackFilesSnapshot["files"][number],
  currentRead: boolean
): "lossless" | "lossy" | "unknown" {
  if (!currentRead || file.missing || file.evidenceStatus !== "recorded" || !file.inspection)
    return "unknown";
  return audioCodecQualityTier(file.inspection.technical.codec);
}

export function musicTrackFilesPath(target: MusicTrackFileTarget): string {
  return `/music/albums/${encodeURIComponent(target.albumId)}/editions/${encodeURIComponent(target.editionId)}/tracks/${encodeURIComponent(target.trackId)}/files`;
}
export function parseMusicTrackFiles(
  value: unknown,
  target: MusicTrackFileTarget,
  expectedPage?: MusicTrackFilesPageRequest
): MusicTrackFilesSnapshot {
  const data = musicTrackFilesSnapshotSchema.parse(value);
  if (
    data.albumId !== target.albumId ||
    data.editionId !== target.editionId ||
    data.trackId !== target.trackId ||
    (expectedPage !== undefined &&
      (data.page.offset !== expectedPage.offset ||
        data.page.limit !== expectedPage.limit ||
        data.page.sort !== expectedPage.sort)) ||
    new Set(data.files.map((file) => file.id)).size !== data.files.length ||
    data.files.length > data.page.limit ||
    data.files.length > Math.max(0, data.page.total - data.page.offset) ||
    data.page.hasMore !== data.page.offset + data.files.length < data.page.total ||
    data.files.some((file) => file.evidenceStatus === "recorded" && file.inspection === null)
  )
    throw new Error(t("residual.unverified_track_files_response_6dd754"));
  return data;
}
export function parseMusicTrackFileAck(
  value: unknown,
  target: MusicTrackFileTarget & { fileId: string }
) {
  const data = musicTrackFileAnalyzeAckSchema.parse(value);
  if (
    data.albumId !== target.albumId ||
    data.editionId !== target.editionId ||
    data.trackId !== target.trackId ||
    data.fileId !== target.fileId
  )
    throw new Error(t("residual.unverified_audio_analysis_acknowledgement_c24f10"));
  return data;
}
export function isRecordedFlac(file: MusicTrackFilesSnapshot["files"][number]): boolean {
  return (
    file.evidenceStatus === "recorded" &&
    file.inspection?.technical.codec.toLowerCase() === "flac" &&
    file.inspection.technical.container?.toLowerCase() === "flac"
  );
}
export function isRecordedMp3(file: MusicTrackFilesSnapshot["files"][number]): boolean {
  return (
    file.evidenceStatus === "recorded" &&
    file.inspection?.technical.codec.toLowerCase() === "mp3" &&
    file.inspection.technical.container?.toLowerCase() === "mp3"
  );
}
export function parseMusicTitleCopyPreview(
  value: unknown,
  target: MusicTrackFileTarget & {
    fileId: string;
    expectedRevision: string;
    mode?: "tags" | "mp3-tags";
  },
  snapshot: MusicTrackFilesSnapshot
): MusicTitleCopyPreview {
  const parsed = musicTitleCopyPreviewSchema.safeParse(value);
  if (!parsed.success) throw new Error(t("residual.unverified_title_copy_preview_reload_the_current_fil_60fa6a"));
  const preview = parsed.data;
  const file = snapshot.files.find((row) => row.id === target.fileId);
  const facts = file?.inspection?.technical;
  const albumArtist = readMusicBrainzTags(file?.musicBrainzTags)?.fields.find(field => field.field === "albumArtist");
  if (
    preview.albumId !== target.albumId ||
    preview.editionId !== target.editionId ||
    preview.trackId !== target.trackId ||
    preview.fileId !== target.fileId ||
    snapshot.albumId !== target.albumId ||
    snapshot.editionId !== target.editionId ||
    snapshot.trackId !== target.trackId ||
    preview.expectedRevision !== target.expectedRevision ||
    preview.mode !== target.mode ||
    !hasPairedAlbumArtist(preview.tags) ||
    (preview.tags !== undefined && Object.hasOwn(preview.tags.proposed, "albumArtist") &&
      (preview.mode !== "mp3-tags" || preview.tags.current.albumArtist !== file?.inspection?.tags.albumArtist || !albumArtist || !albumArtist.managed || !albumArtist.writable || albumArtist.expected === null || preview.tags.proposed.albumArtist !== albumArtist.expected || albumArtist.current !== file?.inspection?.tags.albumArtist)) ||
    (preview.tags !== undefined &&
      (["title", "album", "discNumber", "trackNumber"] as const).some(
        (key) =>
          preview.tags!.current[key] !== file?.inspection?.tags[key] ||
          preview.tags!.proposed[key] !== snapshot.catalog[key]
      )) ||
    file?.revision !== target.expectedRevision ||
    preview.originalFileName !== file?.fileName ||
    !file ||
    file.missing ||
    !(target.mode === "mp3-tags" ? isRecordedMp3(file) : isRecordedFlac(file)) ||
    (preview.status === "ready" &&
      (preview.sizeBytes !== file.sizeBytes ||
        preview.currentTitle !== file.inspection?.tags.title ||
        preview.proposedTitle !== snapshot.catalog.title ||
        preview.proposedFileName === preview.originalFileName ||
        preview.audio?.sampleRate !== facts?.sampleRate ||
        preview.audio?.channels !== facts?.channels ||
        preview.audio?.bitsPerSample !== facts?.bitsPerSample))
  )
    throw new Error(t("residual.unverified_title_copy_preview_reload_the_current_fil_60fa6a"));
  return preview;
}
export function assertMusicTitleCopyUnchanged(
  reviewed: MusicTitleCopyPreview,
  fresh: MusicTitleCopyPreview
): void {
  const fields = [
    "albumId",
    "editionId",
    "trackId",
    "fileId",
    "status",
    "reason",
    "expectedRevision",
    "token",
    "derivationId",
    "originalFileName",
    "proposedFileName",
    "currentTitle",
    "proposedTitle",
    "sizeBytes",
    "additionalBytes",
    "originalRetained",
    "mode",
  ] as const;
  if (
    reviewed.status !== "ready" ||
    fresh.status !== "ready" ||
    fields.some((field) => reviewed[field] !== fresh[field]) ||
    JSON.stringify(reviewed.tags) !== JSON.stringify(fresh.tags) ||
    reviewed.audio?.sampleRate !== fresh.audio?.sampleRate ||
    reviewed.audio?.channels !== fresh.audio?.channels ||
    reviewed.audio?.bitsPerSample !== fresh.audio?.bitsPerSample
  )
    throw new Error(t("residual.title_copy_review_changed_review_a_new_preview_befor_984a02"));
}
export function parseMusicTitleCopyAck(
  value: unknown,
  target: MusicTrackFileTarget & {
    fileId: string;
    derivationId: string;
    mode?: "tags" | "mp3-tags";
  }
) {
  const ack = musicTitleCopyAckSchema.parse(value);
  if (
    ack.albumId !== target.albumId ||
    ack.editionId !== target.editionId ||
    ack.trackId !== target.trackId ||
    ack.fileId !== target.fileId ||
    ack.derivationId !== target.derivationId ||
    ack.mode !== target.mode
  )
    throw new Error(t("residual.unverified_title_copy_acknowledgement_review_activit_5da67c"));
  return ack;
}
export function parseMusicTitleCopyRetirementPreview(
  value: unknown,
  target: MusicTrackFileTarget & { fileId: string; expectedRevision: string; derivationId: string },
  snapshot: MusicTrackFilesSnapshot
): MusicTitleCopyRetirementPreview {
  const preview = musicTitleCopyRetirementPreviewSchema.parse(value);
  const file = snapshot.files.find((row) => row.id === target.fileId);
  if (
    (["albumId", "editionId", "trackId"] as const).some(
      (key) => preview[key] !== target[key] || snapshot[key] !== target[key]
    ) ||
    preview.fileId !== target.fileId ||
    preview.derivationId !== target.derivationId ||
    preview.expectedRevision !== target.expectedRevision ||
    file?.revision !== target.expectedRevision ||
    !file ||
    file.missing ||
    file.fileName !== preview.originalFileName ||
    file.titleCopy?.role !== "original" ||
    file.titleCopy.originalFileId !== file.id ||
    file.titleCopy.derivationId !== target.derivationId ||
    file.titleCopy.revision !== preview.revision ||
    (preview.status === "ready" && !file.titleCopy.canRetire)
  )
    throw new Error(t("residual.unverified_interrupted_copy_retirement_reload_the_cu_6c2787"));
  return preview;
}
export function assertMusicTitleCopyRetirementUnchanged(
  reviewed: MusicTitleCopyRetirementPreview,
  fresh: MusicTitleCopyRetirementPreview
) {
  const fields = [
    "albumId",
    "editionId",
    "trackId",
    "fileId",
    "derivationId",
    "expectedRevision",
    "revision",
    "status",
    "reason",
    "token",
    "originalFileName",
    "originalRetained",
    "retainsWorkingCopy",
    "workingCopyFileName",
  ] as const;
  if (
    reviewed.status !== "ready" ||
    fresh.status !== "ready" ||
    fields.some((key) => reviewed[key] !== fresh[key])
  )
    throw new Error(t("residual.interrupted_copy_retirement_changed_review_again_bef_37057b"));
}
export function parseMusicTrackFileJob(
  value: unknown,
  target: MusicTrackFileTarget & { jobId: string; type: MusicTrackFileJobType }
) {
  const job = jobSchema.parse(value);
  if (
    job.id !== target.jobId ||
    job.type !== target.type ||
    job.resourceRef !== `album:${target.albumId}`
  )
    throw new Error(t("residual.unverified_track_file_job_b2c1f3"));
  return job;
}
export function compareMusicTags(
  catalog: MusicTrackFilesSnapshot["catalog"],
  tags: MusicAudioInspection["tags"],
  albumFirstReleaseDate?: string | null,
  artistCredits?: MusicTrackFilesSnapshot["artistCredits"]
) {
  const fields = [
    [t("seriesPage.title"), catalog.title, tags.title],
    [
      t("musicLibraryPage.artist"),
      artistCredits?.status === "recorded" ? musicArtistCreditName(artistCredits.track) : null,
      tags.artist,
    ],
    [
      t("residual.album_artist_334ae8"),
      artistCredits?.status === "recorded" ? musicArtistCreditName(artistCredits.release) : null,
      tags.albumArtist,
    ],
    [t("musicLibraryPage.album"), catalog.album, tags.album],
    [t("calendarPage.date"), catalog.date, tags.date],
    ...(albumFirstReleaseDate !== undefined
      ? [[t("residual.album_first_release_date_4f69ed"), albumFirstReleaseDate, tags.date] as const]
      : []),
    [t("gameDetailPage.disc"), catalog.discNumber, tags.discNumber],
    [t("musicRenditionFiles.track"), catalog.trackNumber, tags.trackNumber],
  ] as const;
  return fields.map(([label, expected, actual], index) => {
    const normalized = (value: string | number) => String(value).trim().normalize("NFC");
    const status =
      index === 4 || (index === 5 && albumFirstReleaseDate !== undefined)
        ? compareMusicCalendarDate(expected as string | null, actual as string | null)
        : expected === null || actual === null
          ? ("unknown" as const)
          : normalized(expected) === normalized(actual)
            ? ("matched" as const)
            : ("different" as const);
    return {
      label,
      expected,
      actual,
      status,
    };
  });
}

function compareMusicCalendarDate(expected: string | null, actual: string | null) {
  if (actual !== null && !isPartialCalendarDate(actual)) return "invalid" as const;
  if (!isPartialCalendarDate(expected) || actual === null) return "unknown" as const;
  if (expected === actual) return "matched" as const;
  if (expected.startsWith(`${actual}-`) || actual.startsWith(`${expected}-`))
    return "limited_precision" as const;
  return "different" as const;
}

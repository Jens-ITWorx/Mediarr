import { t } from "../i18n/messages.js";
import {
  musicRetagApplyResultSchema,
  musicRetagApplySchema,
  musicRetagPreviewSchema,
  musicTaggingProfileViewSchema,
  type MusicRetagApply,
  type MusicRetagApplyResult,
  type MusicRetagField,
  type MusicRetagPreview,
  type MusicRetagProvenance,
  type MusicTaggingProfile,
} from "@mediarr/contracts";

/** Profile-driven album retag (ledger 277): read-only preview, reviewed apply of ready files only. */
export const musicRetagFieldLabels: Record<MusicRetagField, string> = {
  get title() { return t("seriesPage.title"); },
  get album() { return t("musicLibraryPage.album"); },
  get discNumber() { return t("gameDetailPage.disc"); },
  get trackNumber() { return t("musicRenditionFiles.track"); },
  get artist() { return t("musicLibraryPage.artist"); },
  get albumArtist() { return t("residual.album_artist_334ae8"); },
  get date() { return t("calendarPage.date"); },
  get musicBrainzReleaseId() { return t("residual.musicbrainz_release_0c8e91"); },
  get musicBrainzRecordingId() { return t("residual.musicbrainz_recording_4810d2"); },
};
export const musicRetagPreviewPath = (albumId: string) =>
  `/music/albums/${encodeURIComponent(albumId)}/retag`;
export const parseMusicRetagPreview = (value: unknown) => musicRetagPreviewSchema.parse(value);
export const parseMusicRetagResult = (value: unknown) => musicRetagApplyResultSchema.parse(value);
export function isMusicRetagResultForRequest(value: unknown, albumId: string, request: MusicRetagApply): value is MusicRetagApplyResult {
  const parsed = musicRetagApplyResultSchema.safeParse(value); if (!parsed.success) return false;
  const result = parsed.data;
  return result.albumId === albumId && result.results.length === request.items.length &&
    new Set(result.results.map(item => item.fileId)).size === result.results.length &&
    result.results.every(item => request.items.some(expected => expected.fileId === item.fileId && expected.trackId === item.trackId) &&
      (item.status !== "queued" || item.jobId !== null && item.derivationId !== null) && (item.status !== "reused" || item.derivationId !== null));
}
export const parseMusicTaggingProfile = (value: unknown) =>
  musicTaggingProfileViewSchema.parse(value);

export function musicRetagProvenanceLabel(provenance: MusicRetagProvenance | null): string {
  if (!provenance) return t("residual.no_source_2eca7a");
  const lock = provenance.locked ? t("residual.locked_d990ae") : "";
  if (provenance.source === "musicbrainz")
    return `MusicBrainz${provenance.reference ? ` ${provenance.reference}` : ""}${lock}`;
  if (provenance.source === "manual") return t("residual.manual_edit_value0_7d8c90", { value0: lock });
  if (provenance.source === "provider")
    return `${provenance.provider ?? t("integrationsPage.provider")}${provenance.reference ? ` ${provenance.reference}` : ""}${lock}`;
  return t("residual.library_catalog_55ff82");
}

/**
 * Only files the server marked ready, bound to their previewed revision, token and field digest.
 * The server accepts 100 files per review, so larger selections are split into batches, never cut.
 */
export function musicRetagApplyBodies(
  preview: MusicRetagPreview,
  selected: ReadonlySet<string>
): MusicRetagApply[] {
  const items = preview.tracks
    .filter((track) => track.status === "ready" && selected.has(track.fileId))
    .map((track) => ({
      editionId: track.editionId,
      trackId: track.trackId,
      fileId: track.fileId,
      expectedRevision: track.expectedRevision!,
      token: track.token!,
      fieldsDigest: track.fieldsDigest!,
    }));
  const bodies: MusicRetagApply[] = [];
  for (let index = 0; index < items.length; index += 100)
    bodies.push(
      musicRetagApplySchema.parse({
        profileRevision: preview.profileRevision,
        items: items.slice(index, index + 100),
      })
    );
  return bodies;
}

export function toggleMusicRetagField(
  profile: MusicTaggingProfile,
  field: MusicRetagField
): MusicTaggingProfile {
  const fields = profile.fields.includes(field)
    ? profile.fields.filter((item) => item !== field)
    : [...profile.fields, field];
  return { ...profile, fields: fields.length ? fields : profile.fields };
}

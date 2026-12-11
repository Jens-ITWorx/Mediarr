import { t } from "../i18n/messages.js";
import { z } from "zod";
import {
  musicRenditionSetupPreviewSchema,
  type MusicRenditionSetupPreview,
} from "@mediarr/contracts";

const uuid = z.string().uuid();
export function musicRenditionSetupPath(albumId: string) {
  return `/music/albums/${uuid.parse(albumId)}/representations/setup`;
}
export function parseRenditionSetupAlbum(raw: unknown, albumId: string) {
  const value = z
    .object({
      identityId: uuid,
      editions: z
        .array(
          z
            .object({ id: uuid, name: z.string().max(1000).nullable(), isDefault: z.boolean() })
            .passthrough()
        )
        .min(1)
        .max(64),
    })
    .passthrough()
    .parse(raw);
  if (
    value.identityId !== albumId ||
    new Set(value.editions.map((row) => row.id)).size !== value.editions.length
  )
    throw new Error(t("residual.album_edition_could_not_be_verified_cea51f"));
  const defaults = value.editions.filter((row) => row.isDefault);
  const edition =
    value.editions.length === 1 ? value.editions[0] : defaults.length === 1 ? defaults[0] : null;
  if (!edition) throw new Error(t("residual.selected_edition_requires_review_0d9521"));
  return { id: edition.id, name: edition.name };
}
export function parseRenditionSetupPreview(
  raw: unknown,
  albumId: string,
  editionId: string,
  profileId: string
): MusicRenditionSetupPreview {
  const value = musicRenditionSetupPreviewSchema.parse(raw);
  if (
    value.albumId !== albumId ||
    value.editionId !== editionId ||
    value.profile.id !== profileId ||
    new Set(value.slots.map((slot) => slot.key.toLowerCase())).size !== value.slots.length
  )
    throw new Error(t("residual.music_setup_review_changed_0ad15c"));
  return value;
}
type Review = Pick<MusicRenditionSetupPreview, "albumId" | "editionId" | "revision"> & {
  profile: Pick<MusicRenditionSetupPreview["profile"], "id">;
  access: Pick<MusicRenditionSetupPreview["access"], "canPrepare">;
};
export function reviewedRenditionSetupChange(saved: Review, current: Review) {
  if (
    !saved.access.canPrepare ||
    !current.access.canPrepare ||
    saved.albumId !== current.albumId ||
    saved.editionId !== current.editionId ||
    saved.profile.id !== current.profile.id ||
    saved.revision !== current.revision
  )
    throw new Error(t("residual.music_setup_evidence_or_access_changed_11ee38"));
  return {
    editionId: saved.editionId,
    profileId: saved.profile.id,
    expectedRevision: saved.revision,
  };
}

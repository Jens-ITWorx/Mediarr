import { artistAlbumUpgradeStatusSchema, type ArtistAlbumUpgradeStatus } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

export function readArtistAlbumUpgrades(value: unknown, artistId: string, offset: number): ArtistAlbumUpgradeStatus {
  const parsed = artistAlbumUpgradeStatusSchema.safeParse(value);
  if (!parsed.success || parsed.data.artistId !== artistId || parsed.data.offset !== offset || parsed.data.limit !== 25)
    throw new Error(t("artistUpgrades.invalidEvidence"));
  return parsed.data;
}

import { t } from "../i18n/messages.js";
import { z } from "zod";
import { musicRenditionFilesSchema, type MusicRenditionFiles } from "@mediarr/contracts";

export type MusicRenditionPage = Pick<MusicRenditionFiles["page"], "offset" | "limit" | "sort">;
const pageSchema = musicRenditionFilesSchema.shape.page.pick({
  offset: true,
  limit: true,
  sort: true,
});
export function musicRenditionFilesPath(
  albumId: string,
  representationId: string,
  page: MusicRenditionPage
): string {
  if (
    !z.string().uuid().safeParse(albumId).success ||
    !z.string().uuid().safeParse(representationId).success ||
    !pageSchema.safeParse(page).success
  )
    throw new Error(t("residual.invalid_representation_inventory_scope_caad30"));
  const query = new URLSearchParams({
    offset: String(page.offset),
    limit: String(page.limit),
    sort: page.sort,
  });
  return `/music/albums/${albumId}/representations/${representationId}/tracks?${query}`;
}

export function parseMusicRenditionFiles(
  value: unknown,
  albumId: string,
  representationId: string,
  page: MusicRenditionPage
): MusicRenditionFiles {
  const parsed = musicRenditionFilesSchema.safeParse(value);
  if (
    !parsed.success ||
    parsed.data.albumId !== albumId ||
    parsed.data.representationId !== representationId ||
    parsed.data.page.offset !== page.offset ||
    parsed.data.page.limit !== page.limit ||
    parsed.data.page.sort !== page.sort
  )
    throw new Error(t("residual.representation_inventory_could_not_be_verified_37ec8e"));
  return parsed.data;
}

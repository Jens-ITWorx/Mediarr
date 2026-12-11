import type { MusicTitleCopyPreview } from "@mediarr/contracts";
type Tags = NonNullable<MusicTitleCopyPreview["tags"]>;
export function hasPairedAlbumArtist(tags: Tags | undefined): boolean {
  return tags === undefined || Object.hasOwn(tags.current, "albumArtist") === Object.hasOwn(tags.proposed, "albumArtist");
}
/** An optional fifth field is a real reviewed write, including an explicit null clear. */
export function musicTagCopyFields(tags: Tags): Array<"title" | "album" | "discNumber" | "trackNumber" | "albumArtist"> {
  return ["title", "album", "discNumber", "trackNumber", ...(Object.hasOwn(tags.proposed, "albumArtist") ? ["albumArtist" as const] : [])];
}

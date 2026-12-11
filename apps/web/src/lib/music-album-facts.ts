import { t } from "../i18n/messages.js";

/** OM011: "52 min" or "1 h 12 min"; null when the length is unknown. */
export function albumPlayingTime(seconds: unknown): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const minutes = Math.max(1, Math.round(seconds / 60));
  const hours = Math.floor(minutes / 60);
  return hours > 0
    ? t("musicAlbumFacts.hoursMinutes", { hours, minutes: minutes % 60 })
    : t("musicAlbumFacts.minutes", { minutes });
}

/**
 * OM011: the short facts line under an album title on the artist page — first-release year,
 * total playing time and (only when more than one) the disc count. Unknown parts are left out
 * rather than guessed; an unknown length is said once so the gap is visible.
 */
export function albumRowFacts(album: {
  releaseYear: number | null;
  durationSeconds?: unknown;
  discCount?: unknown;
  trackCount: number;
}): string {
  const parts: string[] = [];
  if (typeof album.releaseYear === "number") parts.push(String(album.releaseYear));
  const time = albumPlayingTime(album.durationSeconds);
  if (time) parts.push(time);
  else if (album.trackCount > 0) parts.push(t("musicAlbumFacts.lengthUnknown"));
  if (typeof album.discCount === "number" && Number.isInteger(album.discCount) && album.discCount > 1)
    parts.push(t("musicAlbumFacts.discs", { count: album.discCount }));
  return parts.join(" · ");
}

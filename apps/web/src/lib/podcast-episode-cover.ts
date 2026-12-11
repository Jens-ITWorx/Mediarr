/**
 * OM090: an episode's own cover, shown only when the feed gives it one that differs from the
 * show's artwork. Missing or identical artwork returns null, so rows stay quiet by default.
 */
export function distinctEpisodeCover(episodeImage: unknown, showImage: unknown): string | null {
  if (typeof episodeImage !== "string" || !episodeImage.trim()) return null;
  const own = episodeImage.trim();
  return typeof showImage === "string" && showImage.trim() === own ? null : own;
}

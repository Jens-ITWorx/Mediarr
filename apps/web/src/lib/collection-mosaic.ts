/**
 * FS116: artwork for a collection card. Its own poster wins; otherwise up to four member posters
 * from Mediarr's own artwork route form a mosaic (one member poster is used as the poster itself).
 * Anything else, including an older server without the field, falls back to the designed cover.
 */
export function collectionCardArtwork(
  posterUrl: string | null | undefined,
  memberPosterUrls: unknown
): { posterUrl: string | null; mosaic: string[] } {
  if (typeof posterUrl === "string" && posterUrl) return { posterUrl, mosaic: [] };
  const urls = Array.isArray(memberPosterUrls)
    ? memberPosterUrls
        .filter((url): url is string => typeof url === "string" && url.startsWith("/api/v1/artwork/poster/"))
        .slice(0, 4)
    : [];
  if (urls.length === 1) return { posterUrl: urls[0]!, mosaic: [] };
  return { posterUrl: null, mosaic: urls };
}

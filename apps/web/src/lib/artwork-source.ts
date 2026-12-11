import { t } from "../i18n/messages.js";

/** OM021: what the server knows about where an artwork comes from. */
export interface ArtworkSource {
  source: "provider" | "local" | "none";
  provider: string | null;
  host: string | null;
  fetchedAt: string | null;
}

const PROVIDER_NAMES: Record<string, string> = {
  musicbrainz: "MusicBrainz",
  coverartarchive: "Cover Art Archive",
  tmdb: "TMDB",
  tvdb: "TheTVDB",
  openlibrary: "Open Library",
  hardcover: "Hardcover",
  comicvine: "ComicVine",
  igdb: "IGDB",
  manual: "Mediarr",
};

/** One honest sentence: the provider and host, a local file, or that the source is not known. */
export function artworkSourceLine(source: ArtworkSource | null | undefined): string {
  if (!source) return t("coverLightbox.sourceUnknown");
  if (source.source === "local") return t("coverLightbox.sourceLocal");
  if (source.source === "none") return t("coverLightbox.sourceUnknown");
  const provider = source.provider ? (PROVIDER_NAMES[source.provider.toLowerCase()] ?? source.provider) : null;
  if (provider && source.host) return t("coverLightbox.sourceProviderHost", { provider, host: source.host });
  if (provider) return t("coverLightbox.sourceProvider", { provider });
  if (source.host) return t("coverLightbox.sourceHost", { host: source.host });
  return t("coverLightbox.sourceUnknown");
}

/** "1200 × 1200 px", or that the size is not measured yet. */
export function artworkResolutionLine(size: { width: number; height: number } | null): string {
  if (!size || size.width <= 0 || size.height <= 0) return t("coverLightbox.resolutionUnknown");
  return t("coverLightbox.resolution", { width: size.width, height: size.height });
}

/** The identity id behind a same-origin `/api/v1/artwork/poster/<id>` URL, or null. */
export function artworkIdentityFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /^\/api\/v1\/artwork\/poster\/([^/?#]+)/.exec(url);
  return match ? decodeURIComponent(match[1]!) : null;
}

import { createHash } from "node:crypto";
import type { ProviderArtworkCandidate } from "@mediarr/metadata";

export const ARTWORK_SELECTION_PREFIX = "artwork-selection:v1:";
export const artworkDigest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

export function artworkSelectionSourceId(
  provider: "tmdb" | "openlibrary" | "audible",
  aliasValue: string,
  candidate: ProviderArtworkCandidate
): string {
  return `${ARTWORK_SELECTION_PREFIX}${provider}:${artworkDigest({
    aliasValue,
    id: candidate.id,
    kind: candidate.kind,
    url: candidate.url,
  })}`;
}

export function artworkSelectionUrl(row: {
  identity_id: string;
  field: string;
  value: string;
  source_provider: string;
  source_id: string | null;
  fetched_at: string;
  locked: number;
}): string | null {
  if (
    row.source_provider !== "manual" ||
    row.locked !== 1 ||
    !row.source_id ||
    !/^artwork-selection:v1:(tmdb|openlibrary|audible):[a-f0-9]{64}$/.test(row.source_id) ||
    !["poster", "backdrop"].includes(row.field)
  )
    return null;
  return `/api/v1/artwork/${row.field}/${row.identity_id}?v=${artworkDigest([
    row.value,
    row.source_id,
    row.fetched_at,
  ])}`;
}

/** One documented provider image origin, not an Amazon host wildcard or general URL proxy. */
export function approvedAudibleCover(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.hostname === "m.media-amazon.com" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/images\/I\/[A-Za-z0-9._+\-]+\.(?:jpg|jpeg|png|webp)$/.test(url.pathname)
      ? url.href
      : null;
  } catch {
    return null;
  }
}

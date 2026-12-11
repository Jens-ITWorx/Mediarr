import type { ProfileSizeLimit } from "./profile-semantic-diff.js";

/**
 * ST021 — expected size of one movie for a profile, from the size definition of the quality it
 * stops at (its cutoff). A per-minute definition is projected over a stated typical runtime; a
 * missing definition stays unknown instead of a guess.
 */
export const EXPECTED_MOVIE_RUNTIME_MINUTES = 120;

export interface ExpectedSize {
  perMovieGiB: number;
  /** "fixed" = a GiB definition; "runtime" = MiB/min × the stated runtime */
  basis: "fixed" | "runtime";
  runtimeMinutes: number | null;
  /** null when the number of movies using the profile is not known */
  totalGiB: number | null;
}

export function expectedProfileSize(
  profile: { cutoff: string; sizeLimits: Record<string, ProfileSizeLimit> },
  movies: number | null
): ExpectedSize | null {
  const limit = profile.sizeLimits[profile.cutoff];
  if (!limit) return null;
  let perMovieGiB: number | null = null;
  let basis: ExpectedSize["basis"] = "fixed";
  if (limit.unit === "MiB/min") {
    const perMinute = limit.preferred ?? (limit.min !== undefined && limit.max !== undefined ? (limit.min + limit.max) / 2 : undefined);
    if (perMinute !== undefined) {
      perMovieGiB = (perMinute * EXPECTED_MOVIE_RUNTIME_MINUTES) / 1024;
      basis = "runtime";
    }
  } else {
    perMovieGiB = limit.prefGb ?? (limit.minGb !== undefined && limit.maxGb !== undefined ? (limit.minGb + limit.maxGb) / 2 : null);
  }
  if (perMovieGiB === null || !Number.isFinite(perMovieGiB) || perMovieGiB <= 0) return null;
  const round = (value: number) => Math.round(value * 10) / 10;
  return {
    perMovieGiB: round(perMovieGiB),
    basis,
    runtimeMinutes: basis === "runtime" ? EXPECTED_MOVIE_RUNTIME_MINUTES : null,
    totalGiB: movies === null ? null : round(perMovieGiB * movies),
  };
}

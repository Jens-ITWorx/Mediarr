import type { ParsedRelease } from "./parser.js";

export type SizeLimit =
  | { unit?: "GiB"; minGb?: number; prefGb?: number; maxGb?: number }
  | { unit: "MiB/min"; min?: number; preferred?: number; max?: number };

export interface RuntimeFact {
  minutes: number;
  identityId: string;
  sourceProvider: string;
  sourceId: string | null;
  fetchedAt: string;
}

export interface DurationFacts {
  movie?: RuntimeFact;
  episodes?: {
    season: number;
    episode: number;
    absoluteEpisode?: number;
    airDate?: string;
    runtime: RuntimeFact | null;
  }[];
  seasons?: {
    season: number;
    episodes: number[];
    sourceProvider: string;
    sourceId: string | null;
    fetchedAt: string;
  }[];
}

/** Shared storage/API validation: never reinterpret a legacy whole-file limit as a rate. */
export function validateSizeLimit(value: unknown): SizeLimit {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Size limit must be an object");
  const row = value as Record<string, unknown>;
  if (row.unit !== undefined && row.unit !== "GiB" && row.unit !== "MiB/min")
    throw new Error("Size limit unit must be GiB or MiB/min");
  const keys = row.unit === "MiB/min" ? ["min", "preferred", "max"] : ["minGb", "prefGb", "maxGb"];
  if (Object.keys(row).some((key) => key !== "unit" && !keys.includes(key)))
    throw new Error("Size limit contains fields for a different or unknown unit");
  for (const key of keys) {
    if (
      row[key] !== undefined &&
      (typeof row[key] !== "number" || !Number.isFinite(row[key]) || row[key] < 0)
    )
      throw new Error("Size limits must be finite nonnegative numbers");
  }
  const [min, preferred, max] = keys.map((key) => row[key] as number | undefined);
  if (
    (min != null && preferred != null && min > preferred) ||
    (preferred != null && max != null && preferred > max) ||
    (min != null && max != null && min > max)
  )
    throw new Error("Size limits must satisfy minimum ≤ preferred ≤ maximum");
  return { ...row } as SizeLimit;
}

function candidateRuntime(
  parsed: ParsedRelease,
  domain: string,
  facts?: DurationFacts
): RuntimeFact[] | null {
  if (domain === "movie") return facts?.movie ? [facts.movie] : null;
  if (domain !== "series" && domain !== "anime") return null;
  if (!facts?.episodes || parsed.isCompleteSeries) return null;
  let covered: typeof facts.episodes;
  if (parsed.isFullSeason || parsed.isMultiSeason) {
    if (!parsed.seasons.length) return null;
    covered = [];
    for (const season of new Set(parsed.seasons)) {
      const coverage = facts.seasons?.filter((row) => row.season === season);
      if (coverage?.length !== 1 || !coverage[0]!.episodes.length) return null;
      const numbers = coverage[0]!.episodes;
      if (new Set(numbers).size !== numbers.length) return null;
      for (const episode of numbers) {
        const matches = facts.episodes.filter(
          (row) => row.season === season && row.episode === episode
        );
        if (matches.length !== 1) return null;
        covered.push(matches[0]!);
      }
    }
  } else if (parsed.episodes.length && parsed.seasons.length === 1) {
    covered = [];
    for (const episode of new Set(parsed.episodes)) {
      const matches = facts.episodes.filter(
        (row) => row.season === parsed.seasons[0] && row.episode === episode
      );
      if (matches.length !== 1) return null;
      covered.push(matches[0]!);
    }
  } else if (parsed.absoluteEpisodes.length) {
    covered = [];
    for (const absolute of new Set(parsed.absoluteEpisodes)) {
      const matches = facts.episodes.filter((row) => row.absoluteEpisode === absolute);
      if (matches.length !== 1) return null;
      covered.push(matches[0]!);
    }
  } else if (parsed.airDate) {
    covered = facts.episodes.filter((row) => row.airDate === parsed.airDate);
    if (covered.length !== 1) return null;
  } else return null;
  if (!covered.length || covered.some((row) => !row.runtime)) return null;
  return covered.map((row) => row.runtime!);
}

export function evaluateSizeLimit(
  limit: SizeLimit | undefined,
  sizeBytes: number | null,
  parsed: ParsedRelease,
  domain: string,
  facts?: DurationFacts
): { rejections: string[]; preference: number; evidence?: Record<string, unknown> } {
  if (!limit) return { rejections: [], preference: 0 };
  try {
    validateSizeLimit(limit);
  } catch (error) {
    return { rejections: [`Invalid size policy: ${(error as Error).message}`], preference: 0 };
  }
  if (limit.unit !== "MiB/min") {
    // Legacy missing-size behavior is retained for existing whole-file policies.
    if (sizeBytes == null) return { rejections: [], preference: 0 };
    const gib = sizeBytes / 1024 ** 3;
    const rejections: string[] = [];
    if (limit.minGb != null && gib < limit.minGb)
      rejections.push(`size ${gib.toFixed(1)}GB below minimum ${limit.minGb}GB`);
    if (limit.maxGb != null && gib > limit.maxGb)
      rejections.push(`size ${gib.toFixed(1)}GB above maximum ${limit.maxGb}GB`);
    return { rejections, preference: 0 };
  }
  const runtime = candidateRuntime(parsed, domain, facts);
  if (!runtime || runtime.some((row) => !Number.isFinite(row.minutes) || row.minutes <= 0))
    return {
      rejections: [
        "Cannot evaluate MiB/min size policy: runtime or complete release coverage is unknown",
      ],
      preference: 0,
    };
  const minutes = runtime.reduce((sum, row) => sum + row.minutes, 0);
  if (
    !Number.isFinite(minutes) ||
    sizeBytes == null ||
    !Number.isFinite(sizeBytes) ||
    sizeBytes <= 0
  )
    return {
      rejections: ["Cannot evaluate MiB/min size policy: release size or runtime is invalid"],
      preference: 0,
    };
  const rate = sizeBytes / 1024 ** 2 / minutes;
  if (!Number.isFinite(rate))
    return {
      rejections: ["Cannot evaluate MiB/min size policy: rate is not finite"],
      preference: 0,
    };
  const rejections: string[] = [];
  if (limit.min != null && rate < limit.min)
    rejections.push(`size rate ${rate.toFixed(2)} MiB/min below minimum ${limit.min}`);
  if (limit.max != null && rate > limit.max)
    rejections.push(`size rate ${rate.toFixed(2)} MiB/min above maximum ${limit.max}`);
  return {
    rejections,
    preference: limit.preferred == null ? 0 : 0 - Math.abs(rate - limit.preferred),
    evidence: {
      unit: "MiB/min",
      rate,
      minutes,
      limits: limit,
      runtime,
      coverage: facts?.seasons ?? [],
    },
  };
}

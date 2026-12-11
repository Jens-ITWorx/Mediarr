import type { ParsedQuality } from "./parser.js";

/**
 * Normalized quality ladder. Names preserve the donor's vocabulary (migration continuity —
 * fixtures/donor/quality-order.json), extended below SD for early rejects. Rank: higher = better.
 *
 * CUTOFF POLICY (decision log 2026-08-24, replaces the donor's fixture-proven quirk):
 * - a MISSING item grabs the best allowed candidate — cutoff is NOT a grab ceiling;
 * - an UPGRADE happens only while the current quality is below cutoff (or format score below
 *   cutoff_format_score), and stops once cutoff is met. Sonarr/Radarr semantics.
 */
export const QUALITIES = [
  "CAM",
  "TELESYNC",
  "SD",
  "DVD",
  "HDTV-720p",
  "WEBRip-720p",
  "WEBDL-720p",
  "Bluray-720p",
  "HDTV-1080p",
  "WEBRip-1080p",
  "WEBDL-1080p",
  "Bluray-1080p",
  "Remux-1080p",
  "HDTV-2160p",
  "WEBRip-2160p",
  "WEBDL-2160p",
  "Bluray-2160p",
  "Remux-2160p",
] as const;

export type QualityName = (typeof QUALITIES)[number] | "Unknown";
export type QualityGroups = (typeof QUALITIES)[number][][];

/** Complete ordered partition; null explicitly preserves the legacy global ladder. */
export function validateQualityGroups(value: unknown): QualityGroups | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > QUALITIES.length)
    throw new Error("Quality groups must be a nonempty ordered list of groups");
  const seen = new Set<string>();
  for (const group of value) {
    if (!Array.isArray(group) || group.length === 0)
      throw new Error("Quality groups cannot contain empty groups");
    for (const name of group) {
      if (typeof name !== "string" || !(QUALITIES as readonly string[]).includes(name))
        throw new Error("Quality groups contain an unknown quality");
      if (seen.has(name)) throw new Error(`Quality ${name} appears in multiple groups`);
      seen.add(name);
    }
  }
  if (seen.size !== QUALITIES.length)
    throw new Error("Quality groups must contain every known quality exactly once");
  return value.map((group) => [...group]) as QualityGroups;
}

export function qualityRank(name: QualityName, groups?: QualityGroups | null): number {
  if (groups != null)
    return groups.findIndex((group) => (group as readonly string[]).includes(name));
  const idx = (QUALITIES as readonly string[]).indexOf(name);
  return idx; // -1 for Unknown
}

/** Classifies a parsed release into the ladder. */
export function classifyQuality(parsed: ParsedQuality): QualityName {
  const { source, resolution } = parsed;
  if (source === "cam") return "CAM";
  if (source === "telesync") return "TELESYNC";
  if (source === "dvd") return "DVD";
  if (source === "sdtv") return "SD";
  if (source === "unknown") return "Unknown";

  const res =
    resolution === 2160
      ? "2160p"
      : resolution === 1080
        ? "1080p"
        : resolution === 720
          ? "720p"
          : null;
  if (!res) {
    if (resolution === 576 || resolution === 480) return "SD";
    return "Unknown";
  }
  switch (source) {
    case "remux":
      return res === "720p" ? "Bluray-720p" : (`Remux-${res}` as QualityName); // 720p remuxes are rare; treat as bluray
    case "bluray":
      return `Bluray-${res}` as QualityName;
    case "webdl":
      return `WEBDL-${res}` as QualityName;
    case "webrip":
      return `WEBRip-${res}` as QualityName;
    case "hdtv":
      return `HDTV-${res}` as QualityName;
    default:
      // Resolution alone cannot establish a source or authorize a video profile match.
      return "Unknown";
  }
}

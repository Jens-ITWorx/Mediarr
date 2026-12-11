/**
 * Sonarr's series type (standard / daily / anime) drives naming, absolute numbering and scene
 * mappings in Mediarr through `series.monitor_policy.seriesType`. The migration carries it over and,
 * for a series Mediarr already has, only fills it in where Mediarr holds no type yet: an operator's
 * own choice is never overwritten, and a legacy numeric quality id in that column is left alone.
 */
export type SonarrSeriesType = "standard" | "daily" | "anime";

export function sonarrSeriesType(value: unknown): SonarrSeriesType {
  return value === "daily" || value === "anime" ? value : "standard";
}

/** The stored policy with the type filled in, or null when it must not be changed. */
export function fillSeriesType(stored: string | null, seriesType: SonarrSeriesType): string | null {
  if (seriesType === "standard") return null;
  if (stored === null || stored.trim() === "") return JSON.stringify({ seriesType });
  let policy: unknown;
  try {
    policy = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  if ((policy as { seriesType?: unknown }).seriesType !== undefined) return null;
  return JSON.stringify({ ...(policy as Record<string, unknown>), seriesType });
}

/** The stored policy with one option filled in where it is unset, or null when it must not change. */
function fillPolicyOption(stored: string | null, key: string, value: unknown): string | null {
  // The series options editor needs a type next to the other options; "standard" is the default.
  if (stored === null || stored.trim() === "") return JSON.stringify({ seriesType: "standard", [key]: value });
  let policy: unknown;
  try {
    policy = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!policy || typeof policy !== "object" || Array.isArray(policy)) return null;
  const record = policy as Record<string, unknown>;
  if (record[key] !== undefined) return null;
  return JSON.stringify({ ...(record.seriesType === undefined ? { seriesType: "standard" } : {}), ...record, [key]: value });
}

/** The stored policy with "no season folders" filled in, or null when it must not be changed. */
export function fillSeasonFolder(stored: string | null, seasonFolder: boolean): string | null {
  return seasonFolder ? null : fillPolicyOption(stored, "seasonFolder", false);
}

/** Sonarr scene numbering (TheXEM) for a non-anime series; anime always uses it. */
export function fillSceneNumbering(stored: string | null, sceneNumbering: boolean): string | null {
  return sceneNumbering ? fillPolicyOption(stored, "sceneNumbering", true) : null;
}

/** Both Sonarr series options at once: what changes, and the resulting policy (null = nothing). */
export function fillSeriesPolicy(
  stored: string | null,
  seriesType: SonarrSeriesType,
  seasonFolder: boolean,
  sceneNumbering = false
): { policy: string; type: boolean; seasonFolder: boolean; sceneNumbering: boolean } | null {
  const typed = fillSeriesType(stored, seriesType);
  const folded = fillSeasonFolder(typed ?? stored, seasonFolder);
  const scened = fillSceneNumbering(folded ?? typed ?? stored, sceneNumbering);
  const policy = scened ?? folded ?? typed;
  return policy === null
    ? null
    : { policy, type: typed !== null, seasonFolder: folded !== null, sceneNumbering: scened !== null };
}

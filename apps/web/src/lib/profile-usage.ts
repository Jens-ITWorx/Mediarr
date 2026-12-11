/**
 * ST006 — "Used by" on a quality profile card. The library can be filtered by version setup
 * (representation profile), so a link only exists where that filtered view really exists.
 */
export interface ProfileUsageSetup {
  id: string;
  name: string;
  domain: string;
  titles: number;
}
export interface ProfileUsage {
  movies: number;
  series: number;
  lists: number;
  setups: ProfileUsageSetup[];
}

/** The filtered library view for one setup, or null when the library cannot filter that domain. */
export function setupLibraryHref(setup: Pick<ProfileUsageSetup, "id" | "domain">): string | null {
  const path = setup.domain === "movie" ? "/movies" : setup.domain === "series" ? "/series" : null;
  return path ? `${path}?${new URLSearchParams({ representationProfileId: setup.id })}` : null;
}

/** Reads the server answer defensively; anything malformed becomes "unknown" (absent). */
export function readProfileUsage(body: unknown): Record<string, ProfileUsage> {
  const usage = (body as { usage?: unknown } | null)?.usage;
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return {};
  const out: Record<string, ProfileUsage> = {};
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
  for (const [id, raw] of Object.entries(usage as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    const movies = count(entry.movies), series = count(entry.series), lists = count(entry.lists);
    if (movies === null || series === null || lists === null || !Array.isArray(entry.setups)) continue;
    const setups = entry.setups.flatMap((setup: unknown) => {
      const s = setup as Record<string, unknown> | null;
      return s && typeof s.id === "string" && typeof s.name === "string" && typeof s.domain === "string" && count(s.titles) !== null
        ? [{ id: s.id, name: s.name, domain: s.domain, titles: s.titles as number }]
        : [];
    });
    out[id] = { movies, series, lists, setups };
  }
  return out;
}

export function profileUnused(usage: ProfileUsage): boolean {
  return usage.movies === 0 && usage.series === 0 && usage.lists === 0 && usage.setups.length === 0;
}

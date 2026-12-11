import type { Db, MovieMinimumAvailability, MoviesTable } from "@mediarr/database";

/**
 * Radarr-class minimum availability (ledger #269). A monitored movie only becomes wanted and
 * automatically searched (Wanted missing/cutoff, missing and cutoff/upgrade Hunts, RSS matching)
 * once it reaches its minimum availability. Manual and interactive searches, including the search
 * an add requests (`searchForMovie` / add-and-search), are operator-invoked and not gated:
 *
 * - `announced`  — wanted as soon as it is in the library;
 * - `in_cinemas` — wanted from its earliest theatrical date, or once otherwise released;
 * - `released`   — wanted from its earliest digital or physical date (TMDB types 4/5; a TV
 *   premiere, type 6, is not a home release, as in Radarr); with no such date but a known
 *   theatrical date, from theatrical + {@link RELEASED_FALLBACK_DAYS} days (Radarr's rule).
 *
 * Release dates come from the provider `availability` metadata field (TMDB release types). For
 * the three Radarr modes dates decide when they exist; only a movie with no usable dates falls
 * back to the status rule (`released`, or `unknown` with no year / a year not in the future).
 *
 * - `legacy_status` — owner decision 2026-10-28 (DECISION_LOG "Minimum availability for existing
 *   movies"): every movie that existed before migration 0131 keeps exactly the previous
 *   behaviour. Wanted uses the status rule above (dates ignored); Hunts and RSS matching are NOT
 *   gated at all (`automaticSearch` is always true), as before 0131. The operator can switch such a
 *   movie to a Radarr mode; new movies default to `released`.
 *
 * The evaluation never consults the clock directly.
 */
/** The Radarr modes an operator can choose; `legacy_status` is only ever a migrated value. */
export const MOVIE_MINIMUM_AVAILABILITIES = ["announced", "in_cinemas", "released"] as const;
export type RadarrMinimumAvailability = (typeof MOVIE_MINIMUM_AVAILABILITIES)[number];
const STORED_MINIMUM_AVAILABILITIES: readonly string[] = [
  ...MOVIE_MINIMUM_AVAILABILITIES,
  "legacy_status",
];
export const RELEASED_FALLBACK_DAYS = 90;
export const MOVIE_SEARCH_WINDOW_KEY = "movie.searchWindow";
export interface MovieSearchWindowPolicy { daysBeforeDigitalRelease: number; region: string }
export const DEFAULT_MOVIE_SEARCH_WINDOW: MovieSearchWindowPolicy = { daysBeforeDigitalRelease: 0, region: "BE" };
export function parseMovieSearchWindowPolicy(value: string | null | undefined): MovieSearchWindowPolicy {
  try {
    const parsed = JSON.parse(value ?? "null") as MovieSearchWindowPolicy;
    if (parsed && Number.isInteger(parsed.daysBeforeDigitalRelease) && parsed.daysBeforeDigitalRelease >= 0 && parsed.daysBeforeDigitalRelease <= 90 &&
      typeof parsed.region === "string" && /^[A-Z]{2}$/.test(parsed.region)) return { daysBeforeDigitalRelease: parsed.daysBeforeDigitalRelease, region: parsed.region };
  } catch { /* an invalid opt-in never grants early acquisition */ }
  return { ...DEFAULT_MOVIE_SEARCH_WINDOW };
}

export interface MovieSearchWindow {
  daysBeforeDigitalRelease: number;
  region: string;
  digitalDate: string | null;
  searchFrom: string | null;
  source: "tmdb" | null;
  state: "open" | "scheduled" | "unknown" | "not-applicable";
  reason: "digital-date" | "source-unproven" | "date-unavailable" | "minimum-availability" | null;
}

export interface MovieReleaseDates {
  cinema: string | null;
  digital: string | null;
  physical: string | null;
  tv: string | null;
}

export type MovieAvailabilityReason =
  | "early_search_date"
  | "announced"
  | "in_cinemas"
  | "released_date"
  | "cinema_fallback"
  | "status"
  | "not_yet_in_cinemas"
  | "not_yet_released"
  | "status_not_released"
  | "legacy_status";

export interface MovieAvailability {
  /** Opt-in regional early-search proof; does not replace other minimum-availability rules. */
  searchWindow?: MovieSearchWindow;
  minimumAvailability: MovieMinimumAvailability;
  available: boolean;
  /** YYYY-MM-DD when the movie becomes (or became) available, when a date is known. */
  availableFrom: string | null;
  reason: MovieAvailabilityReason;
  /**
   * Whether Hunts and RSS may search it automatically. Equals `available` for the Radarr modes;
   * always true for `legacy_status`, which was never gated there.
   */
  automaticSearch: boolean;
  /**
   * FS044 — what each Radarr mode would mean for this movie (same dates, same clock), so a
   * detail page can show the date next to every choice. Only present when asked for.
   */
  choices?: MovieAvailabilityChoice[];
  /**
   * FS021 — the cinema, digital and physical dates for the operator's region (Belgium) when the
   * provider lists that region, otherwise the earliest per kind anywhere (region null). Detail only.
   */
  releaseDates?: RegionalReleaseDates;
}

export interface RegionalReleaseDates {
  region: string | null;
  cinema: string | null;
  digital: string | null;
  physical: string | null;
}

export interface MovieAvailabilityChoice {
  minimumAvailability: RadarrMinimumAvailability;
  available: boolean;
  availableFrom: string | null;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMPTY_DATES: MovieReleaseDates = { cinema: null, digital: null, physical: null, tv: null };

export function isMovieMinimumAvailability(value: unknown): value is MovieMinimumAvailability {
  return typeof value === "string" && STORED_MINIMUM_AVAILABILITIES.includes(value);
}

/** Earliest date per release kind across regions from the JSON `availability` metadata value. */
export function parseMovieReleaseDates(value: string | null | undefined): MovieReleaseDates {
  if (!value) return { ...EMPTY_DATES };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return { ...EMPTY_DATES };
  }
  if (!Array.isArray(parsed)) return { ...EMPTY_DATES };
  const out: MovieReleaseDates = { ...EMPTY_DATES };
  for (const item of parsed as { date?: unknown; type?: unknown }[]) {
    if (!item || typeof item !== "object") continue;
    const date = typeof item.date === "string" ? item.date.slice(0, 10) : null;
    if (!date || !DATE_RE.test(date)) continue;
    const kind =
      item.type === 2 || item.type === 3
        ? "cinema"
        : item.type === 4
          ? "digital"
          : item.type === 5
            ? "physical"
            : item.type === 6
              ? "tv"
              : null;
    if (!kind) continue;
    const prev = out[kind];
    if (!prev || date < prev) out[kind] = date;
  }
  return out;
}

/**
 * FS021 — the cinema/digital/physical dates of one region (earliest per kind) from the stored
 * availability rows; with no row for that region, the earliest per kind across all regions.
 */
export function regionalReleaseDates(
  value: string | null | undefined,
  region = "BE"
): RegionalReleaseDates {
  let parsed: unknown = null;
  try {
    parsed = value ? JSON.parse(value) : null;
  } catch {
    parsed = null;
  }
  const rows = Array.isArray(parsed)
    ? (parsed as { region?: unknown }[]).filter((row) => row && typeof row === "object")
    : [];
  const regional = rows.filter((row) => row.region === region);
  if (regional.length > 0) {
    const dates = parseMovieReleaseDates(JSON.stringify(regional));
    return { region, cinema: dates.cinema, digital: dates.digital, physical: dates.physical };
  }
  const dates = parseMovieReleaseDates(value);
  return { region: null, cinema: dates.cinema, digital: dates.digital, physical: dates.physical };
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function earliest(...dates: (string | null)[]): string | null {
  return dates.filter((d): d is string => d !== null).sort()[0] ?? null;
}

export function evaluateMovieAvailability(input: {
  status: MoviesTable["status"];
  year: number | null;
  minimumAvailability: MovieMinimumAvailability;
  dates: MovieReleaseDates;
  now: Date;
}): MovieAvailability {
  const result = evaluate(input);
  return {
    ...result,
    automaticSearch: input.minimumAvailability === "legacy_status" ? true : result.available,
  };
}

function evaluate(input: {
  status: MoviesTable["status"];
  year: number | null;
  minimumAvailability: MovieMinimumAvailability;
  dates: MovieReleaseDates;
  now: Date;
}): Omit<MovieAvailability, "automaticSearch"> {
  const today = input.now.toISOString().slice(0, 10);
  const minimumAvailability = input.minimumAvailability;
  const statusReleased =
    input.status === "released" ||
    (input.status === "unknown" &&
      (input.year === null || input.year <= input.now.getUTCFullYear()));
  // Radarr counts digital and physical releases only; a TV premiere is not a home release.
  const home = earliest(input.dates.digital, input.dates.physical);
  const cinema = input.dates.cinema;
  if (minimumAvailability === "legacy_status")
    return statusReleased
      ? { minimumAvailability, available: true, availableFrom: null, reason: "legacy_status" }
      : {
          minimumAvailability,
          available: false,
          availableFrom: null,
          reason: "status_not_released",
        };
  if (minimumAvailability === "announced")
    return { minimumAvailability, available: true, availableFrom: null, reason: "announced" };
  if (minimumAvailability === "in_cinemas") {
    const from = earliest(cinema, home);
    if (from !== null)
      return from <= today
        ? { minimumAvailability, available: true, availableFrom: from, reason: "in_cinemas" }
        : {
            minimumAvailability,
            available: false,
            availableFrom: from,
            reason: "not_yet_in_cinemas",
          };
    return statusReleased
      ? { minimumAvailability, available: true, availableFrom: null, reason: "status" }
      : {
          minimumAvailability,
          available: false,
          availableFrom: null,
          reason: "status_not_released",
        };
  }
  if (home !== null)
    return home <= today
      ? { minimumAvailability, available: true, availableFrom: home, reason: "released_date" }
      : { minimumAvailability, available: false, availableFrom: home, reason: "not_yet_released" };
  if (cinema !== null) {
    const from = addDays(cinema, RELEASED_FALLBACK_DAYS);
    return from <= today
      ? { minimumAvailability, available: true, availableFrom: from, reason: "cinema_fallback" }
      : { minimumAvailability, available: false, availableFrom: from, reason: "not_yet_released" };
  }
  return statusReleased
    ? { minimumAvailability, available: true, availableFrom: null, reason: "status" }
    : { minimumAvailability, available: false, availableFrom: null, reason: "status_not_released" };
}

/** Every Radarr mode evaluated against the same facts (FS044). */
export function movieAvailabilityChoices(input: {
  status: MoviesTable["status"];
  year: number | null;
  dates: MovieReleaseDates;
  now: Date;
}): MovieAvailabilityChoice[] {
  return MOVIE_MINIMUM_AVAILABILITIES.map((minimumAvailability) => {
    const result = evaluate({ ...input, minimumAvailability });
    return { minimumAvailability, available: result.available, availableFrom: result.availableFrom };
  });
}

export function describeMovieAvailability(a: MovieAvailability): string {
  if (a.minimumAvailability === "legacy_status")
    return a.available
      ? "Available (previous behaviour: status only)."
      : "Not released yet (previous behaviour: status only).";
  const label =
    a.minimumAvailability === "in_cinemas"
      ? "in cinemas"
      : a.minimumAvailability === "announced"
        ? "announced"
        : "released";
  if (a.available) return `Available (minimum availability: ${label}).`;
  return a.availableFrom
    ? `Not available until ${a.availableFrom} (minimum availability: ${label}).`
    : `Not released yet (minimum availability: ${label}).`;
}

const CHUNK = 400;

/** A provider day, not a year/month or a JS-normalised impossible date. TMDB uses midnight UTC. */
function exactProviderDay(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T00:00:00(?:\.000)?Z)?$/.test(value)) return null;
  const day = value.slice(0, 10), parsed = new Date(`${day}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day ? day : null;
}

/** Extra opt-in admission only. The existing baseline can still allow cinema/physical/legacy rules. */
export function applyMovieSearchWindow(baseline: MovieAvailability, policy: MovieSearchWindowPolicy, rawDates: string | null,
  providerProven: boolean, now: Date): MovieAvailability {
  if (policy.daysBeforeDigitalRelease === 0) return baseline;
  const searchWindow: MovieSearchWindow = { ...policy, digitalDate: null, searchFrom: null, source: null, state: "unknown", reason: "source-unproven" };
  const result = { ...baseline, searchWindow };
  if (baseline.minimumAvailability !== "released") {
    searchWindow.state = "not-applicable"; searchWindow.reason = "minimum-availability"; return result;
  }
  if (!providerProven) return result;
  let rows: unknown = null; try { rows = JSON.parse(rawDates ?? "null"); } catch { /* unknown */ }
  const dates = Array.isArray(rows) ? rows.filter(row => row && typeof row === "object" && row.region === policy.region && row.type === 4)
    .map(row => exactProviderDay(row.date)).filter((date): date is string => date !== null).sort() : [];
  if (!dates.length) { searchWindow.reason = "date-unavailable"; return result; }
  const digitalDate = dates[0]!, searchFrom = addDays(digitalDate, -policy.daysBeforeDigitalRelease);
  searchWindow.digitalDate = digitalDate; searchWindow.source = "tmdb";
  // Never postpone a search the original policy already admits, or pretend this new window caused it.
  if (baseline.available || (baseline.availableFrom !== null && baseline.availableFrom <= searchFrom)) {
    searchWindow.state = "not-applicable"; searchWindow.reason = "minimum-availability"; return result;
  }
  searchWindow.searchFrom = searchFrom; searchWindow.reason = "digital-date";
  searchWindow.state = searchFrom <= now.toISOString().slice(0, 10) ? "open" : "scheduled";
  if (searchWindow.state === "open") return { ...result, available: true, automaticSearch: true, availableFrom: searchFrom, reason: "early_search_date" };
  return result;
}

/** Batched availability for movie identity ids; unknown ids are absent from the result. */
export async function loadMovieAvailability(
  db: Db,
  movieIds: readonly string[],
  now: Date = new Date(),
  options: { choices?: boolean } = {}
): Promise<Map<string, MovieAvailability>> {
  const out = new Map<string, MovieAvailability>();
  const ids = [...new Set(movieIds)];
  if (!ids.length) return out;
  const storedPolicy = await db.selectFrom("app_settings").select("value").where("key", "=", MOVIE_SEARCH_WINDOW_KEY).executeTakeFirst();
  const searchPolicy = parseMovieSearchWindowPolicy(storedPolicy?.value);
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const [movies, fields] = await Promise.all([
      db
        .selectFrom("movies")
        .select(["identity_id", "status", "year", "minimum_availability"])
        .where("identity_id", "in", chunk)
        .execute(),
      db
        .selectFrom("metadata_fields")
        .select(["identity_id", "value", "source_provider", "source_id", "stale", "fetched_at", "confidence"])
        .where("field", "=", "availability")
        .where("identity_id", "in", chunk)
        .execute(),
    ]);
    const aliases = searchPolicy.daysBeforeDigitalRelease > 0 ? await db.selectFrom("external_aliases").select(["identity_id", "value", "confidence"])
      .where("identity_id", "in", chunk).where("provider", "=", "tmdb").where("namespace", "=", "movie").execute() : [];
    const conflicts = searchPolicy.daysBeforeDigitalRelease > 0 ? await db.selectFrom("identity_conflicts").select(["identity_a", "identity_b"])
      .where("provider", "=", "tmdb").where("namespace", "=", "movie").where("status", "=", "open")
      .where(eb => eb.or([eb("identity_a", "in", chunk), eb("identity_b", "in", chunk)])).execute() : [];
    const dates = new Map(fields.map((f) => [f.identity_id, parseMovieReleaseDates(f.value)]));
    const rawDates = new Map(fields.map((f) => [f.identity_id, f.value]));
    for (const m of movies) {
      const facts = {
        status: m.status,
        year: m.year,
        dates: dates.get(m.identity_id) ?? EMPTY_DATES,
        now,
      };
      const baseline = evaluateMovieAvailability({
        ...facts,
        minimumAvailability: isMovieMinimumAvailability(m.minimum_availability)
          ? m.minimum_availability
          : "released",
      });
      const source = fields.find(field => field.identity_id === m.identity_id);
      const matchingAliases = aliases.filter(alias => alias.identity_id === m.identity_id);
      const providerProven = !!source && source.source_provider === "tmdb" && source.stale === 0 && source.confidence >= 0.7 &&
        Date.parse(source.fetched_at) <= now.getTime() && matchingAliases.length === 1 && matchingAliases[0]!.confidence >= 0.7 &&
        (source.source_id === null || source.source_id === matchingAliases[0]!.value) &&
        !conflicts.some(conflict => conflict.identity_a === m.identity_id || conflict.identity_b === m.identity_id) && source.value.length <= 256 * 1024;
      const evaluated = applyMovieSearchWindow(baseline, searchPolicy, source?.value ?? null, providerProven, now);
      out.set(
        m.identity_id,
        options.choices
          ? {
              ...evaluated,
              choices: MOVIE_MINIMUM_AVAILABILITIES.map(minimumAvailability => {
                const choice = applyMovieSearchWindow(evaluateMovieAvailability({ ...facts, minimumAvailability }), searchPolicy, source?.value ?? null, providerProven, now);
                return { minimumAvailability, available: choice.available, availableFrom: choice.availableFrom };
              }),
              releaseDates: regionalReleaseDates(rawDates.get(m.identity_id)),
            }
          : evaluated
      );
    }
  }
  return out;
}

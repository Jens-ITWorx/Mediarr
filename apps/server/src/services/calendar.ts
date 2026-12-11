import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { ComicMonitoring } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { episodeDesiredState } from "./seriesDesiredState.js";
import { hiddenVideoTitles } from "./videoLibraryFilters.js";
import { bookSeriesCalendar, type BookSeriesAnnouncement } from "./bookSeriesCalendar.js";

/**
 * Calendar (master TODO 061–075): ONE read model over every domain that has a release date, with
 * a truthful per-entry status derived from file evidence and monitoring — never a cosmetic label.
 *
 * Dates are date-only strings (YYYY-MM-DD) in the domain's own calendar semantics (an air date is
 * the broadcaster's date, a store date is the publisher's). Entries that come from a real instant
 * (podcast publish time) also carry `at` so the client can bucket them by the viewer's LOCAL day
 * instead of the UTC day — the midnight-shift bug is a client concern, and the server never
 * pre-shifts.
 */
export const CALENDAR_DOMAINS = ["movie", "episode", "comic", "podcast", "audiobook", "book"] as const;
export type CalendarDomain = (typeof CALENDAR_DOMAINS)[number];

export const CALENDAR_STATUSES = ["downloaded", "missing", "unaired", "unmonitored"] as const;
export type CalendarStatus = (typeof CALENDAR_STATUSES)[number];

export type CalendarReleaseType =
  "air" | "premiere" | "cinema" | "digital" | "physical" | "tv" | "store" | "cover" | "published";

export interface CalendarEntry {
  /** identity of the dated item (episode, movie, issue, podcast episode, audiobook edition) */
  id: string;
  domain: CalendarDomain;
  /** YYYY-MM-DD in the domain's own calendar semantics */
  date: string;
  /** the real instant when one is known (podcast publish time); the client buckets by LOCAL day */
  at: string | null;
  releaseType: CalendarReleaseType;
  title: string;
  detail: string | null;
  /** parent identity (series / comic series / podcast show / movie itself) */
  parentId: string | null;
  /** web route for the most useful detail page, or null when the domain has no detail page yet */
  route: string | null;
  status: CalendarStatus;
  monitored: boolean;
  hasFile: boolean;
  /** VI023: an episode that opens (E01) or closes (the last known episode of) its season */
  milestone?: "premiere" | "finale";
  /** Comic stored preference and parent suppression; absent for other domains. */
  monitoring?: ComicMonitoring | null;
  requiresFileReview?: boolean;
  bookSeriesAnnouncement?: BookSeriesAnnouncement;
}

export interface CalendarQuery {
  start: string;
  end: string;
  domains?: CalendarDomain[] | undefined;
  statuses?: CalendarStatus[] | undefined;
  monitored?: "all" | "monitored" | "unmonitored" | undefined;
  /** The caller's privacy scope. Fail closed: without it, titles hidden from the lists are left out. */
  adult?: boolean | undefined;
}

export interface CalendarResult {
  range: { start: string; end: string };
  entries: CalendarEntry[];
  bookAnnouncementsIncomplete: boolean;
  counts: {
    total: number;
    byDomain: Record<CalendarDomain, number>;
    byStatus: Record<CalendarStatus, number>;
  };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MAX_RANGE_DAYS = 400;

/** Validates a YYYY-MM-DD pair: well-formed, ordered and bounded (a calendar is a window, not an export). */
function isCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  // Date.parse rolls "2026-02-30" over to March; a calendar date must round-trip exactly
  const d = new Date(
    Date.UTC(Number(value.slice(0, 4)), Number(value.slice(5, 7)) - 1, Number(value.slice(8, 10)))
  );
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function validateRange(start: string, end: string): { start: string; end: string } {
  if (!isCalendarDate(start) || !isCalendarDate(end)) {
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.start_and_end_must_be_eaede6ce09"), 400);
  }
  if (end < start)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.end_must_not_be_before_6e56e438d2"), 400);
  const days = (Date.parse(end) - Date.parse(start)) / 86_400_000;
  if (days > MAX_RANGE_DAYS) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.range_must_not_exceed_days_513ab363b0", { apiValue0: `${MAX_RANGE_DAYS}` }),
      400
    );
  }
  return { start, end };
}

/** Parses a comma-separated list against an allow-list; unknown values are rejected, not ignored. */
export function parseList<T extends string>(
  raw: string | undefined,
  allowed: readonly T[],
  name: string
): T[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const values = raw
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
  for (const v of values) {
    if (!(allowed as readonly string[]).includes(v)) {
      throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.unknown_607df3e2ed", { apiValue0: `${name}`, apiValue1: `${v}` }), 400);
    }
  }
  return [...new Set(values)] as T[];
}

/** TMDB release-date types (https://developer.themoviedb.org/reference/movie-release-dates). */
const TMDB_RELEASE_TYPE: Record<number, CalendarReleaseType> = {
  1: "premiere",
  2: "cinema",
  3: "cinema",
  4: "digital",
  5: "physical",
  6: "tv",
};

function statusOf(input: {
  hasFile: boolean;
  monitored: boolean;
  date: string;
  today: string;
}): CalendarStatus {
  if (input.hasFile) return "downloaded";
  if (!input.monitored) return "unmonitored";
  if (input.date > input.today) return "unaired";
  return "missing";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export class CalendarService {
  constructor(private readonly db: Db) {}

  async entries(query: CalendarQuery, now: Date = new Date()): Promise<CalendarResult> {
    const range = validateRange(query.start, query.end);
    const today = now.toISOString().slice(0, 10);
    const domains = new Set<CalendarDomain>(query.domains ?? CALENDAR_DOMAINS);
    const all: CalendarEntry[] = [];
    let bookAnnouncementsIncomplete = false;

    if (domains.has("episode")) all.push(...(await this.#episodes(range, today, now)));
    if (domains.has("movie")) all.push(...(await this.#movies(range, today)));
    if (domains.has("comic")) all.push(...(await this.#comics(range, today)));
    if (domains.has("podcast")) all.push(...(await this.#podcasts(range, today)));
    if (domains.has("audiobook")) all.push(...(await this.#audiobooks(range, today)));
    if (domains.has("book")) {
      const books = await bookSeriesCalendar(this.db, range.start, range.end, today, now);
      bookAnnouncementsIncomplete = books.incomplete;
      all.push(...books.entries.map(book => ({ id: book.id, domain: "book" as const, date: book.date, at: null,
        releaseType: "published" as const, title: book.title, detail: book.detail, parentId: book.id,
        route: `/books/${encodeURIComponent(book.id)}`, monitored: book.monitored, hasFile: false,
        status: statusOf({ hasFile: false, monitored: book.monitored, date: book.date, today }), bookSeriesAnnouncement: book.announcement })));
    }

    // AU-B6: the calendar links to the title page, so it hides what the library lists hide.
    if (query.adult !== true) {
      const parents = (domain: CalendarDomain) =>
        all.filter((e) => e.domain === domain && e.parentId).map((e) => e.parentId!);
      const hiddenMovies = await hiddenVideoTitles(this.db, "movie", parents("movie"));
      const hiddenSeries = await hiddenVideoTitles(this.db, "series", parents("episode"));
      for (let i = all.length - 1; i >= 0; i--) {
        const e = all[i]!;
        if (!e.parentId) continue;
        if ((e.domain === "movie" && hiddenMovies.has(e.parentId)) || (e.domain === "episode" && hiddenSeries.has(e.parentId)))
          all.splice(i, 1);
      }
    }

    const statuses = query.statuses ? new Set(query.statuses) : null;
    const entries = all
      .filter((e) => (statuses ? statuses.has(e.status) : true))
      .filter((e) =>
        query.monitored === "monitored"
          ? e.monitored
          : query.monitored === "unmonitored"
            ? !e.monitored
            : true
      )
      .sort((a, b) =>
        a.date === b.date ? a.title.localeCompare(b.title) : a.date < b.date ? -1 : 1
      );

    const byDomain = Object.fromEntries(CALENDAR_DOMAINS.map((d) => [d, 0])) as Record<
      CalendarDomain,
      number
    >;
    const byStatus = Object.fromEntries(CALENDAR_STATUSES.map((s) => [s, 0])) as Record<
      CalendarStatus,
      number
    >;
    for (const e of entries) {
      byDomain[e.domain] += 1;
      byStatus[e.status] += 1;
    }
    return { range, entries, bookAnnouncementsIncomplete, counts: { total: entries.length, byDomain, byStatus } };
  }

  async #episodes(
    range: { start: string; end: string },
    today: string,
    now: Date
  ): Promise<CalendarEntry[]> {
    const rows = await this.db
      .selectFrom("episodes")
      .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
      .select([
        "episodes.identity_id as id",
        "episodes.series_identity_id as series_id",
        "episodes.season_number",
        "episodes.episode_number",
        "episodes.title as episode_title",
        "episodes.air_date",
        "episodes.monitored as episode_monitored",
        "series.title as series_title",
        "series.monitored as series_monitored",
      ])
      .where("episodes.air_date", ">=", range.start)
      .where("episodes.air_date", "<=", range.end)
      .orderBy("episodes.air_date")
      .execute();
    const desiredState = await episodeDesiredState(
      this.db,
      rows.map((row) => row.id),
      now
    );
    // VI023: the last known episode number per season of the series in range
    const seriesIds = [...new Set(rows.map((row) => row.series_id))];
    const lastEpisode = new Map<string, number>();
    if (seriesIds.length > 0) {
      const lasts = await this.db
        .selectFrom("episodes")
        .select(["series_identity_id", "season_number", (eb) => eb.fn.max("episode_number").as("last")])
        .where("series_identity_id", "in", seriesIds)
        .groupBy(["series_identity_id", "season_number"])
        .execute();
      for (const row of lasts) lastEpisode.set(`${row.series_identity_id}:${row.season_number}`, Number(row.last));
    }
    const seen = new Map<string, CalendarEntry>();
    for (const r of rows) {
      const state = desiredState.get(r.id);
      const monitored = state?.monitored ?? (r.episode_monitored === 1 && r.series_monitored === 1);
      const hasFile = state?.hasFile ?? false;
      const date = r.air_date!;
      seen.set(r.id, {
        id: r.id,
        domain: "episode",
        date,
        at: null,
        releaseType: "air",
        title: `${r.series_title} S${pad2(r.season_number)}E${pad2(r.episode_number)}`,
        detail: r.episode_title,
        parentId: r.series_id,
        route: `/series/${r.series_id}`,
        status:
          state?.desired && state.missing
            ? "missing"
            : statusOf({ hasFile, monitored, date, today }),
        monitored,
        hasFile,
        ...(r.season_number > 0 && r.episode_number === 1
          ? { milestone: "premiere" as const }
          : r.season_number > 0 &&
              r.episode_number > 1 &&
              lastEpisode.get(`${r.series_id}:${r.season_number}`) === r.episode_number
            ? { milestone: "finale" as const }
            : {}),
      });
    }
    return [...seen.values()];
  }

  async #movies(range: { start: string; end: string }, today: string): Promise<CalendarEntry[]> {
    const availability = await this.db
      .selectFrom("metadata_fields")
      .innerJoin("movies", "movies.identity_id", "metadata_fields.identity_id")
      .select([
        "movies.identity_id as id",
        "movies.title",
        "movies.monitored",
        "metadata_fields.value",
      ])
      .where("metadata_fields.field", "=", "availability")
      .execute();
    if (availability.length === 0) return [];
    const out: CalendarEntry[] = [];
    for (const row of availability) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      // earliest date per release type across regions — one movie yields at most one entry per type
      const earliest = new Map<CalendarReleaseType, string>();
      for (const item of parsed as { date?: unknown; type?: unknown }[]) {
        const releaseType =
          typeof item.type === "number" ? TMDB_RELEASE_TYPE[item.type] : undefined;
        const date = typeof item.date === "string" ? item.date.slice(0, 10) : null;
        if (!releaseType || !date || !DATE_RE.test(date)) continue;
        const prev = earliest.get(releaseType);
        if (!prev || date < prev) earliest.set(releaseType, date);
      }
      const monitored = row.monitored === 1;
      for (const [releaseType, date] of earliest) {
        if (date < range.start || date > range.end) continue;
        out.push({
          id: `${row.id}:${releaseType}`,
          domain: "movie",
          date,
          at: null,
          releaseType,
          title: row.title,
          detail: null,
          parentId: row.id,
          route: `/movie/${row.id}`,
          status: statusOf({ hasFile: false, monitored, date, today }),
          monitored,
          hasFile: false,
        });
      }
    }
    // File evidence only for the movies in range, and only for files still present (AU-B6: a movie
    // whose file vanished read as downloaded).
    const inRange = [...new Set(out.map((entry) => entry.parentId!))];
    const withFile = new Set<string>();
    for (let i = 0; i < inRange.length; i += 500) {
      const rows = await this.db
        .selectFrom("movie_editions")
        .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
        .innerJoin("file_assets", "file_assets.id", "movie_edition_files.file_asset_id")
        .select("movie_editions.movie_identity_id")
        .where("movie_editions.movie_identity_id", "in", inRange.slice(i, i + 500))
        .where("file_assets.missing_since", "is", null)
        .execute();
      for (const row of rows) withFile.add(row.movie_identity_id);
    }
    return out.map((entry) =>
      withFile.has(entry.parentId!)
        ? {
            ...entry,
            hasFile: true,
            status: statusOf({ hasFile: true, monitored: entry.monitored, date: entry.date, today }),
          }
        : entry
    );
  }

  async #comics(range: { start: string; end: string }, today: string): Promise<CalendarEntry[]> {
    const rows = await this.db
      .selectFrom("comic_issues")
      .innerJoin("comic_series", "comic_series.identity_id", "comic_issues.series_identity_id")
      .leftJoin("file_assets as comic_asset", "comic_asset.id", "comic_issues.file_asset_id")
      .select([
        "comic_issues.identity_id as id",
        "comic_issues.series_identity_id as series_id",
        "comic_issues.issue_identifier",
        "comic_issues.title as issue_title",
        "comic_issues.store_date",
        "comic_issues.cover_date",
        "comic_issues.monitored as issue_monitored",
        "comic_issues.wanted as issue_wanted",
        "comic_issues.file_asset_id",
        "comic_asset.id as registered_asset_id",
        "comic_asset.missing_since as asset_missing_since",
        "comic_series.title as series_title",
        "comic_series.monitored as series_monitored",
      ])
      .where((eb) =>
        eb.or([
          eb.and([
            eb("comic_issues.store_date", ">=", range.start),
            eb("comic_issues.store_date", "<=", range.end),
          ]),
          eb.and([
            eb("comic_issues.store_date", "is", null),
            eb("comic_issues.cover_date", ">=", range.start),
            eb("comic_issues.cover_date", "<=", range.end),
          ]),
        ])
      )
      .execute();
    return rows.map((r) => {
      const date = (r.store_date ?? r.cover_date)!;
      const monitored = r.issue_monitored === 1 && r.series_monitored === 1;
      const hasFile = r.registered_asset_id != null && r.asset_missing_since == null;
      return {
        id: r.id,
        domain: "comic" as const,
        date,
        at: null,
        releaseType: r.store_date ? ("store" as const) : ("cover" as const),
        title: `${r.series_title} #${r.issue_identifier}`,
        detail: r.issue_title,
        parentId: r.series_id,
        route: `/comics/${r.series_id}`,
        requiresFileReview: !hasFile && r.file_asset_id !== null && (r.registered_asset_id == null || r.issue_wanted !== 1),
        monitoring: [0, 1].includes(r.issue_monitored) && [0, 1].includes(r.series_monitored)
          ? { issue: r.issue_monitored === 1, series: r.series_monitored === 1, effective: monitored }
          : null,
        status: statusOf({ hasFile, monitored, date, today }),
        monitored,
        hasFile,
      };
    });
  }

  async #podcasts(range: { start: string; end: string }, today: string): Promise<CalendarEntry[]> {
    const rows = await this.db
      .selectFrom("podcast_episodes")
      .innerJoin("podcast_shows", "podcast_shows.identity_id", "podcast_episodes.show_identity_id")
      .select([
        "podcast_episodes.identity_id as id",
        "podcast_episodes.show_identity_id as show_id",
        "podcast_episodes.title as episode_title",
        "podcast_episodes.published_at",
        "podcast_episodes.monitored as episode_monitored",
        "podcast_episodes.file_asset_id",
        "podcast_shows.title as show_title",
        "podcast_shows.monitored as show_monitored",
      ])
      // published_at is an ISO instant; a date-only bound compares correctly because the string
      // prefix is the UTC date. The client re-buckets by local day using `at`.
      .where("podcast_episodes.published_at", ">=", range.start)
      .where("podcast_episodes.published_at", "<=", `${range.end}T23:59:59.999Z`)
      .execute();
    return rows.map((r) => {
      const at = r.published_at!;
      const date = at.slice(0, 10);
      const monitored = r.episode_monitored === 1 && r.show_monitored === 1;
      const hasFile = r.file_asset_id != null;
      return {
        id: r.id,
        domain: "podcast" as const,
        date,
        at,
        releaseType: "published" as const,
        title: r.show_title,
        detail: r.episode_title,
        parentId: r.show_id,
        route: `/podcasts`,
        status: statusOf({ hasFile, monitored, date, today }),
        monitored,
        hasFile,
      };
    });
  }

  async #audiobooks(
    range: { start: string; end: string },
    today: string
  ): Promise<CalendarEntry[]> {
    const rows = await this.db
      .selectFrom("audiobook_editions")
      .innerJoin("works", "works.identity_id", "audiobook_editions.work_identity_id")
      .select([
        "audiobook_editions.identity_id as id",
        "audiobook_editions.publication_date",
        "audiobook_editions.monitored",
        "audiobook_editions.subtitle",
        "works.title as work_title",
      ])
      .where("audiobook_editions.publication_date", ">=", range.start)
      .where("audiobook_editions.publication_date", "<=", range.end)
      .execute();
    if (rows.length === 0) return [];
    const withFile = new Set(
      (
        await this.db
          .selectFrom("audiobook_representations")
          .innerJoin(
            "audiobook_parts",
            "audiobook_parts.representation_id",
            "audiobook_representations.id"
          )
          .select("audiobook_representations.edition_identity_id")
          .where(
            "audiobook_representations.edition_identity_id",
            "in",
            rows.map((r) => r.id)
          )
          .where("audiobook_parts.file_asset_id", "is not", null)
          .execute()
      ).map((r) => r.edition_identity_id)
    );
    return rows.map((r) => {
      const date = r.publication_date!.slice(0, 10);
      const monitored = r.monitored === 1;
      const hasFile = withFile.has(r.id);
      return {
        id: r.id,
        domain: "audiobook" as const,
        date,
        at: null,
        releaseType: "published" as const,
        title: r.work_title,
        detail: r.subtitle,
        parentId: r.id,
        route: `/audiobooks/${r.id}`,
        status: statusOf({ hasFile, monitored, date, today }),
        monitored,
        hasFile,
      };
    });
  }
}

// -- iCalendar --------------------------------------------------------------

function icsEscape(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

/** RFC 5545 content lines are folded at 75 octets; we fold at 70 characters, which is always safe. */
function fold(line: string): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > 70) {
    out.push(rest.slice(0, 70));
    rest = " " + rest.slice(70);
  }
  out.push(rest);
  return out;
}

const DOMAIN_LABEL: Record<CalendarDomain, string> = {
  movie: "Movie",
  episode: "Episode",
  comic: "Comic",
  podcast: "Podcast",
  audiobook: "Audiobook",
  book: "Book",
};

/** Renders entries as an iCalendar document. Date-only entries become all-day events. */
export function renderIcs(
  entries: CalendarEntry[],
  options: { name?: string; stamp?: Date } = {}
): string {
  const stamp = (options.stamp ?? new Date())
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Mediarr//Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsEscape(options.name ?? "Mediarr")}`,
  ];
  for (const e of entries) {
    const summary = e.detail ? `${e.title} — ${e.detail}` : e.title;
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${e.domain}-${e.id}@mediarr`);
    lines.push(`DTSTAMP:${stamp}`);
    if (e.at) {
      lines.push(`DTSTART:${e.at.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`);
    } else {
      const d = e.date.replace(/-/g, "");
      lines.push(`DTSTART;VALUE=DATE:${d}`);
      // an all-day event's DTEND is exclusive: the next day
      const next = new Date(
        Date.UTC(
          Number(e.date.slice(0, 4)),
          Number(e.date.slice(5, 7)) - 1,
          Number(e.date.slice(8, 10)) + 1
        )
      );
      lines.push(`DTEND;VALUE=DATE:${next.toISOString().slice(0, 10).replace(/-/g, "")}`);
    }
    lines.push(`SUMMARY:${icsEscape(summary)}`);
    lines.push(`CATEGORIES:${DOMAIN_LABEL[e.domain]},${e.status}`);
    lines.push(
      `DESCRIPTION:${icsEscape(`${DOMAIN_LABEL[e.domain]} · ${e.releaseType} · ${e.status}${e.monitored ? "" : " (not monitored)"}`)}`
    );
    lines.push("END:VEVENT");
  }
  lines.push("END:VCALENDAR");
  return lines.flatMap(fold).join("\r\n") + "\r\n";
}

/**
 * VI015 — the resource reference whose poster represents a calendar entry on Home's week strip:
 * the movie itself, the series of an episode, the comic series, podcast show or audiobook edition.
 * Null when the entry names no parent that could carry a poster.
 */
export function calendarPosterRef(
  entry: Pick<CalendarEntry, "domain" | "id" | "parentId">
): string | null {
  switch (entry.domain) {
    case "movie":
      return `movie:${entry.parentId ?? entry.id}`;
    case "episode":
      return entry.parentId ? `series:${entry.parentId}` : null;
    case "comic":
      return entry.parentId ? `comic-series:${entry.parentId}` : null;
    case "podcast":
      return entry.parentId ? `podcast:${entry.parentId}` : null;
    case "audiobook":
      return `audiobook-edition:${entry.id}`;
    case "book":
      return `book:${entry.id}`;
    default:
      return null;
  }
}

import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import {
  isPartialCalendarDate,
  musicArtistCreditsSchema,
  musicEditionCreditsSchema,
  type MusicArtistCredits,
  type MusicEditionCredits,
} from "@mediarr/contracts";
import { MetadataNoMatchError, RateLimitError, type ProviderGovernor } from "../governance.js";
import type { MetadataLookup, MetadataProvider, ProviderFieldValues } from "../orchestrator.js";

/**
 * MusicBrainz metadata provider (music domain). Resolves release-groups (albums) — the
 * acquisition-relevant music identity — by MBID (from an alias) or title search.
 *
 * MusicBrainz usage policy (https://musicbrainz.org/doc/MusicBrainz_API/Rate_Limiting) requires:
 *  - an IDENTIFIED User-Agent (application name + version + contact) — anonymous clients are
 *    throttled/blocked. This adapter always sends one; the deployer sets the contact via
 *    MUSICBRAINZ_CONTACT (a URL or email they control — never a Mediarr user's PII).
 *  - at most ~1 request/second from that client. The 1 req/s spacing is enforced by the
 *    ProviderGovernor (PROVIDER_DESCRIPTORS.musicbrainz: minIntervalMs 1000); this adapter just
 *    fetches + maps and raises RateLimitError on 429/503 so the governor backs off. Compound
 *    automatic track resolution receives that shared governor to pace each HTTP request.
 */

const ENDPOINT = "https://musicbrainz.org/ws/2";
const VERSION = "0.1";
const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function releaseArtistCredits(value: unknown): MusicArtistCredits | null {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > 32)
    throw new Error("musicbrainz: invalid artist credits");
  const credits = value.map((credit: unknown) => {
    if (!isRecord(credit) || (credit.artist != null && !isRecord(credit.artist)))
      throw new Error("musicbrainz: invalid artist credits");
    const artist = credit.artist as Record<string, unknown> | undefined;
    return {
      name: credit.name,
      joinphrase: credit.joinphrase ?? "",
      artistMbid: typeof artist?.id === "string" ? artist.id.toLowerCase() : (artist?.id ?? null),
    };
  });
  const parsed = musicArtistCreditsSchema.safeParse(credits);
  if (!parsed.success) throw new Error("musicbrainz: invalid artist credits");
  return parsed.data;
}
const HTTP_WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const HTTP_WEEKDAYS_LONG = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;
const HTTP_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;
const IMF_FIXDATE_RE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:([0-9]{2})| ([0-9])) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

interface ArtistCredit {
  name: string;
  joinphrase?: string;
  artist?: { id: string; name: string };
}
interface NamedCount {
  name: string;
  count?: number;
}
interface ReleaseGroup {
  id: string;
  title: string;
  "first-release-date"?: string;
  "primary-type"?: string | null;
  "artist-credit"?: ArtistCredit[];
  genres?: NamedCount[];
  tags?: NamedCount[];
  score?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function displayText(value: unknown): string {
  if (typeof value !== "string" || value.length > 1000 || !value.trim() || /\p{Cc}/u.test(value))
    throw new Error("musicbrainz: invalid display text");
  return value.trim();
}

/** Provider precision is evidence: do not fill unknown month/day or derive years from junk. */
function validatedPartialDate(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (!isPartialCalendarDate(value)) throw new Error("musicbrainz: invalid release date");
  return value;
}

function validatedReleaseList(
  body: unknown,
  limit: number
): Array<Omit<MbRelease, "date"> & { date: string | null }> {
  if (!isRecord(body)) throw new Error("musicbrainz: invalid release-list evidence");
  if (body.releases === undefined) return [];
  if (!Array.isArray(body.releases) || body.releases.length > limit)
    throw new Error("musicbrainz: invalid release-list evidence");
  const identities = new Set<string>();
  return body.releases.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || !MBID_RE.test(entry.id))
      throw new Error("musicbrainz: invalid release-list evidence");
    const identity = entry.id.toLowerCase();
    if (identities.has(identity)) throw new Error("musicbrainz: invalid release-list evidence");
    identities.add(identity);
    return { ...entry, id: entry.id, date: validatedPartialDate(entry.date) };
  });
}

function validatedReleaseGroup(raw: unknown): ReleaseGroup {
  if (!isRecord(raw) || typeof raw.id !== "string" || !MBID_RE.test(raw.id))
    throw new Error("musicbrainz: invalid release-group identity");
  const rg: ReleaseGroup = { id: raw.id, title: displayText(raw.title) };
  const date = validatedPartialDate(raw["first-release-date"]);
  if (date !== null) rg["first-release-date"] = date;
  if (raw["primary-type"] != null) rg["primary-type"] = displayText(raw["primary-type"]);
  if (raw.score !== undefined) {
    if (
      typeof raw.score !== "number" ||
      !Number.isFinite(raw.score) ||
      raw.score < 0 ||
      raw.score > 100
    )
      throw new Error("musicbrainz: invalid search score");
    rg.score = raw.score;
  }
  if (raw["artist-credit"] !== undefined) {
    const credits = raw["artist-credit"];
    if (!Array.isArray(credits) || credits.length > 64)
      throw new Error("musicbrainz: invalid artist credits");
    rg["artist-credit"] = credits.map((credit: unknown) => {
      if (!isRecord(credit)) throw new Error("musicbrainz: invalid artist credit");
      const result: ArtistCredit = { name: displayText(credit.name) };
      if (credit.joinphrase !== undefined) {
        if (
          typeof credit.joinphrase !== "string" ||
          credit.joinphrase.length > 1000 ||
          /\p{Cc}/u.test(credit.joinphrase)
        )
          throw new Error("musicbrainz: invalid artist join phrase");
        // Spaces and a final suffix are part of the provider's credit, not separators to normalize.
        result.joinphrase = credit.joinphrase;
      }
      if (credit.artist !== undefined) {
        const artist = credit.artist;
        if (!isRecord(artist) || typeof artist.id !== "string" || !MBID_RE.test(artist.id))
          throw new Error("musicbrainz: invalid artist identity");
        result.artist = { id: artist.id, name: displayText(artist.name) };
      }
      return result;
    });
  }
  for (const key of ["genres", "tags"] as const) {
    const list = raw[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > 256)
      throw new Error("musicbrainz: invalid genre evidence");
    rg[key] = list.map((entry: unknown) => {
      if (!isRecord(entry)) throw new Error("musicbrainz: invalid genre evidence");
      const result: NamedCount = { name: displayText(entry.name) };
      if (entry.count !== undefined) {
        if (typeof entry.count !== "number" || !Number.isSafeInteger(entry.count))
          throw new Error("musicbrainz: invalid genre count");
        result.count = entry.count;
      }
      return result;
    });
  }
  return rg;
}

export class MusicBrainzProvider implements MetadataProvider {
  readonly key = "musicbrainz";
  readonly domains = ["music"];
  readonly #endpoint: string;
  readonly #userAgent: string;

  /**
   * `contact` (a URL or email the DEPLOYER controls) makes the User-Agent compliant; it defaults
   * to MUSICBRAINZ_CONTACT and then to a neutral non-PII identifier. `endpoint` override is for
   * tests. Never pass a Mediarr user's email here.
   */
  constructor(
    private readonly http: HttpRequester,
    opts: { contact?: string; endpoint?: string } = {}
  ) {
    this.#endpoint = opts.endpoint ?? process.env.MUSICBRAINZ_ENDPOINT ?? ENDPOINT;
    const contact = opts.contact ?? process.env.MUSICBRAINZ_CONTACT ?? "https://mediarr.example";
    this.#userAgent = `Mediarr/${VERSION} ( ${contact} )`;
  }

  #retryAfterMs(value: unknown): number {
    const fallbackMs = 1000;
    if (typeof value !== "string" || value.length > 128) return fallbackMs;

    const header = value.replace(/^[\t ]+|[\t ]+$/g, "");
    if (!header || /[\u0000-\u001f\u007f]/.test(header)) return fallbackMs;

    if (/^[0-9]+$/.test(header)) {
      const delayMs = Number(header) * 1000;
      return Number.isFinite(delayMs) ? delayMs : fallbackMs;
    }

    let weekday: string;
    let dayText: string;
    let month: string;
    let year: number;
    let hourText: string;
    let minuteText: string;
    let secondText: string;
    let rfc850 = false;

    let match = IMF_FIXDATE_RE.exec(header);
    if (!match) {
      match = RFC850_DATE_RE.exec(header);
      rfc850 = match !== null;
    }
    if (match) {
      weekday = match[1]!;
      dayText = match[2]!;
      month = match[3]!;
      year = Number(match[4]);
      hourText = match[5]!;
      minuteText = match[6]!;
      secondText = match[7]!;
    } else if ((match = ASCTIME_DATE_RE.exec(header))) {
      weekday = match[1]!;
      month = match[2]!;
      dayText = match[3] ?? match[4]!;
      hourText = match[5]!;
      minuteText = match[6]!;
      secondText = match[7]!;
      year = Number(match[8]);
    } else {
      return fallbackMs;
    }

    const weekdayIndex = HTTP_WEEKDAYS.indexOf(weekday as (typeof HTTP_WEEKDAYS)[number]);
    const expectedWeekday =
      weekdayIndex >= 0
        ? weekdayIndex
        : HTTP_WEEKDAYS_LONG.indexOf(weekday as (typeof HTTP_WEEKDAYS_LONG)[number]);
    const monthIndex = HTTP_MONTHS.indexOf(month as (typeof HTTP_MONTHS)[number]);
    const day = Number(dayText);
    const hour = Number(hourText);
    const minute = Number(minuteText);
    const second = Number(secondText);
    if (
      expectedWeekday < 0 ||
      monthIndex < 0 ||
      day < 1 ||
      day > 31 ||
      hour > 23 ||
      minute > 59 ||
      second > 60 ||
      (second === 60 && (hour !== 23 || minute !== 59))
    )
      return fallbackMs;

    const parseDate = (candidateYear: number): number | null => {
      const parsedSecond = Math.min(second, 59);
      const canonical = `${HTTP_WEEKDAYS[expectedWeekday]}, ${dayText.padStart(2, "0")} ${month} ${String(candidateYear).padStart(4, "0")} ${hourText}:${minuteText}:${String(parsedSecond).padStart(2, "0")} GMT`;
      const timestamp = Date.parse(canonical);
      if (!Number.isFinite(timestamp)) return null;
      const parsed = new Date(timestamp);
      if (
        parsed.getUTCFullYear() !== candidateYear ||
        parsed.getUTCMonth() !== monthIndex ||
        parsed.getUTCDate() !== day ||
        parsed.getUTCHours() !== hour ||
        parsed.getUTCMinutes() !== minute ||
        parsed.getUTCSeconds() !== parsedSecond ||
        parsed.getUTCDay() !== expectedWeekday
      )
        return null;
      return timestamp + (second === 60 ? 1000 : 0);
    };

    if (rfc850) {
      const now = new Date(Date.now());
      const futureLimit = new Date(now);
      const originalDay = futureLimit.getUTCDate();
      futureLimit.setUTCFullYear(futureLimit.getUTCFullYear() + 50);
      if (futureLimit.getUTCDate() !== originalDay) futureLimit.setUTCDate(0);
      const pastLimit = new Date(now);
      pastLimit.setUTCFullYear(pastLimit.getUTCFullYear() - 50);
      if (pastLimit.getUTCDate() !== originalDay) pastLimit.setUTCDate(0);

      const currentCentury = Math.floor(now.getUTCFullYear() / 100) * 100;
      year = currentCentury + year;
      const compareTo = (limit: Date): number => {
        const candidate = [year, monthIndex, day, hour, minute, second];
        const boundary = [
          limit.getUTCFullYear(),
          limit.getUTCMonth(),
          limit.getUTCDate(),
          limit.getUTCHours(),
          limit.getUTCMinutes(),
          limit.getUTCSeconds(),
        ];
        for (let index = 0; index < candidate.length; index += 1) {
          if (candidate[index] !== boundary[index])
            return candidate[index]! < boundary[index]! ? -1 : 1;
        }
        return 0;
      };
      if (compareTo(futureLimit) > 0) {
        year -= 100;
      } else if (compareTo(pastLimit) < 0) {
        year += 100;
      }
      const timestamp = parseDate(year);
      if (timestamp === null) return fallbackMs;
      return Math.max(0, timestamp - Date.now());
    }

    const timestamp = parseDate(year);
    return timestamp === null ? fallbackMs : Math.max(0, timestamp - Date.now());
  }

  async fetch(
    lookup: MetadataLookup,
    opts?: { signal?: AbortSignal }
  ): Promise<ProviderFieldValues> {
    if (!this.domains.includes(lookup.domain)) throw new Error("musicbrainz: unsupported domain");
    const byMbid = lookup.aliasValue !== undefined;
    if (byMbid && (typeof lookup.aliasValue !== "string" || !MBID_RE.test(lookup.aliasValue)))
      throw new Error("musicbrainz: invalid release-group MBID");
    let url: string;
    if (byMbid) {
      url = `${this.#endpoint}/release-group/${lookup.aliasValue}?inc=artist-credits+genres+tags&fmt=json`;
    } else if (lookup.title) {
      const query = encodeURIComponent(displayText(lookup.title));
      url = `${this.#endpoint}/release-group?query=${query}&fmt=json&limit=1`;
    } else {
      throw new Error("musicbrainz: need a MusicBrainz MBID or a title");
    }

    let res;
    try {
      res = await this.http.request(url, {
        method: "GET",
        // MusicBrainz REQUIRES an identified User-Agent; accept JSON.
        headers: { "user-agent": this.#userAgent, accept: "application/json" },
        maxResponseBytes: 262144,
        ...(opts?.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      if (err instanceof HttpRequestError && (err.statusCode === 429 || err.statusCode === 503)) {
        throw new RateLimitError(
          "musicbrainz",
          this.#retryAfterMs(err.headers?.["retry-after"]),
          "http-transport",
          err.statusCode
        );
      }
      throw err;
    }

    const body: unknown = res.json();
    let raw: unknown = body;
    if (!byMbid) {
      if (
        !isRecord(body) ||
        !Array.isArray(body["release-groups"]) ||
        body["release-groups"].length > 1
      )
        throw new Error("musicbrainz: invalid release-group search response");
      raw = body["release-groups"][0];
      if (raw === undefined) throw new MetadataNoMatchError("musicbrainz");
    }
    const rg = validatedReleaseGroup(raw);
    if (byMbid && rg.id.toLowerCase() !== lookup.aliasValue!.toLowerCase())
      throw new Error("musicbrainz: response does not match requested release-group MBID");

    const artistCredit = rg["artist-credit"] ?? [];
    const joinedArtist = artistCredit.map((c) => c.name + (c.joinphrase ?? "")).join("");
    if (joinedArtist) displayText(joinedArtist);
    const artistName = joinedArtist || undefined;
    const firstArtist = artistCredit.find((c) => c.artist)?.artist;
    // genres are curated; fall back to folksonomy tags. Both are count-ranked.
    const rankedNames = (list: NamedCount[] | undefined): string[] =>
      (list ?? [])
        .slice()
        .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
        .map((g) => g.name)
        .filter(Boolean);
    const genres =
      rankedNames(rg.genres).length > 0 ? rankedNames(rg.genres) : rankedNames(rg.tags);

    const fields: Record<string, unknown> = { title: rg.title };
    if (artistName) fields.artist = artistName;
    if (rg["primary-type"]) fields.albumType = rg["primary-type"];
    if (genres.length > 0) fields.genres = genres;
    const year = parseYear(rg["first-release-date"]);
    if (year != null) fields.year = year;
    if (rg["first-release-date"]) fields.firstReleaseDate = rg["first-release-date"];

    const aliases = [{ namespace: "music", value: rg.id }];
    if (firstArtist?.id) aliases.push({ namespace: "musicbrainz-artist", value: firstArtist.id });

    // by-MBID matches are authoritative; search matches carry MusicBrainz's own 0..100 score.
    const confidence = byMbid ? 0.97 : Math.min(0.95, Math.max(0.5, (rg.score ?? 70) / 100));
    return { fields, aliases, confidence };
  }

  // -- catalogue browsing (master TODO 092–096) -----------------------------------------------
  // Artist search with MusicBrainz's own disambiguation, an artist's release groups, and the
  // track list of a release group's canonical release. Callers pace these through the
  // ProviderGovernor exactly like fetch(); the adapter only builds requests and maps responses.

  async #get<T>(url: string, signal?: AbortSignal): Promise<T> {
    try {
      const res = await this.http.request(url, {
        method: "GET",
        headers: { "user-agent": this.#userAgent, accept: "application/json" },
        ...(signal ? { signal } : {}),
      });
      return res.json() as T;
    } catch (err) {
      if (err instanceof HttpRequestError && (err.statusCode === 429 || err.statusCode === 503)) {
        throw new RateLimitError(
          "musicbrainz",
          this.#retryAfterMs(err.headers?.["retry-after"]),
          "http-transport",
          err.statusCode
        );
      }
      throw err;
    }
  }

  /** Lookup an explicitly selected artist; release groups are a bounded identity-review sample. */
  async lookupArtist(mbid: string, signal?: AbortSignal): Promise<MusicBrainzArtistIdentity> {
    if (!MBID_RE.test(mbid)) throw new Error("musicbrainz: invalid artist MBID");
    const raw = await this.#get<Record<string, unknown>>(
      `${this.#endpoint}/artist/${mbid}?inc=release-groups&fmt=json`,
      signal
    );
    if (
      !raw ||
      typeof raw.id !== "string" ||
      raw.id.toLowerCase() !== mbid.toLowerCase() ||
      typeof raw.name !== "string" ||
      !raw.name.trim()
    )
      throw new Error("musicbrainz: artist lookup did not return the requested identity");
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value : null);
    return {
      mbid: mbid.toLowerCase(),
      name: raw.name,
      sortName: text(raw["sort-name"]) ?? raw.name,
      disambiguation: text(raw.disambiguation),
      country: text(raw.country),
      type: text(raw.type),
      releaseGroups: Array.isArray(raw["release-groups"])
        ? raw["release-groups"]
            .slice(0, 25)
            .flatMap((value) =>
              value && typeof value === "object" && typeof value.title === "string"
                ? [value.title]
                : []
            )
        : [],
    };
  }

  /**
   * OM019/OM020: an artist's facts and band-member relations (who plays in this band, which bands
   * this artist plays in). MusicBrainz offers no biography text; only these recorded facts.
   */
  async artistProfile(mbid: string, signal?: AbortSignal): Promise<MusicBrainzArtistProfile> {
    if (!MBID_RE.test(mbid)) throw new Error("musicbrainz: invalid artist MBID");
    const raw = await this.#get<Record<string, unknown>>(
      `${this.#endpoint}/artist/${mbid}?inc=artist-rels+tags&fmt=json`,
      signal
    );
    if (!raw || typeof raw.id !== "string" || raw.id.toLowerCase() !== mbid.toLowerCase() || typeof raw.name !== "string")
      throw new Error("musicbrainz: artist lookup did not return the requested identity");
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
    const span = (value: unknown) => {
      const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
      return { begin: text(record.begin), end: text(record.end), ended: record.ended === true };
    };
    const members: MusicBrainzArtistRelation[] = [];
    const memberOf: MusicBrainzArtistRelation[] = [];
    for (const relation of Array.isArray(raw.relations) ? raw.relations.slice(0, 200) : []) {
      if (!relation || typeof relation !== "object") continue;
      const rel = relation as Record<string, unknown>;
      if (rel.type !== "member of band") continue;
      const artist = rel.artist && typeof rel.artist === "object" ? (rel.artist as Record<string, unknown>) : null;
      if (!artist || typeof artist.id !== "string" || !MBID_RE.test(artist.id) || typeof artist.name !== "string") continue;
      const entry: MusicBrainzArtistRelation = {
        mbid: artist.id.toLowerCase(),
        name: artist.name,
        begin: text(rel.begin),
        end: text(rel.end),
        ended: rel.ended === true,
      };
      // "backward": the related artist is a member of this band; "forward": this artist is a member of it.
      if (rel.direction === "backward") members.push(entry);
      else if (rel.direction === "forward") memberOf.push(entry);
    }
    const dedupe = (list: MusicBrainzArtistRelation[]) =>
      [...new Map(list.map((entry) => [entry.mbid, entry])).values()].slice(0, 50);
    return {
      mbid: mbid.toLowerCase(),
      name: raw.name,
      type: text(raw.type),
      country: text(raw.country),
      area: text((raw.area as { name?: unknown } | null | undefined)?.name),
      disambiguation: text(raw.disambiguation),
      ...span(raw["life-span"]),
      tags: Array.isArray(raw.tags)
        ? (raw.tags as NamedCount[])
            .filter((tag) => typeof tag?.name === "string")
            .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
            .slice(0, 5)
            .map((tag) => tag.name)
        : [],
      members: dedupe(members),
      memberOf: dedupe(memberOf),
    };
  }

  async searchArtists(
    query: string,
    limit = 10,
    signal?: AbortSignal
  ): Promise<MusicBrainzArtistHit[]> {
    const url = `${this.#endpoint}/artist?query=${encodeURIComponent(query)}&fmt=json&limit=${Math.max(1, Math.min(25, limit))}`;
    const body = await this.#get<{ artists?: MbArtist[] }>(url, signal);
    return (body.artists ?? [])
      .filter((a) => a.id && a.name)
      .map((a) => ({
        mbid: a.id.toLowerCase(),
        name: a.name,
        sortName: a["sort-name"] ?? a.name,
        disambiguation: a.disambiguation || null,
        type: a.type ?? null,
        country: a.country ?? a.area?.name ?? null,
        begin: a["life-span"]?.begin ?? null,
        end: a["life-span"]?.end ?? null,
        ended: a["life-span"]?.ended ?? false,
        tags: (a.tags ?? [])
          .slice()
          .sort((x, y) => (y.count ?? 0) - (x.count ?? 0))
          .slice(0, 5)
          .map((t) => t.name),
        score: a.score ?? 0,
      }));
  }

  /** Exactly one page/request. The caller governs every page and owns any durable scan cursor. */
  async listReleaseGroupsPage(
    artistMbid: string,
    offset = 0,
    signal?: AbortSignal
  ): Promise<MusicBrainzReleaseGroupPage> {
    if (!MBID_RE.test(artistMbid)) throw new Error("musicbrainz: invalid artist MBID");
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new Error("musicbrainz: invalid release-group offset");
    const url = `${this.#endpoint}/release-group?artist=${artistMbid}&fmt=json&limit=100&offset=${offset}`;
    const body = await this.#get<unknown>(url, signal);
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Error("musicbrainz: invalid release-group page");
    const page = body as Record<string, unknown>;
    const total = page["release-group-count"];
    const groups = page["release-groups"];
    const returnedOffset = page["release-group-offset"];
    if (
      typeof total !== "number" ||
      !Number.isSafeInteger(total) ||
      total < 0 ||
      !Array.isArray(groups) ||
      groups.length > 100 ||
      offset > total ||
      offset + groups.length > total ||
      (returnedOffset !== undefined && returnedOffset !== offset) ||
      (groups.length === 0 && offset < total)
    ) {
      throw new Error(
        "musicbrainz: inconsistent release-group page count or offset; refresh the catalog"
      );
    }
    const out: MusicBrainzReleaseGroup[] = [];
    for (const value of groups) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const rg = value as Record<string, unknown>;
      const primary = rg["primary-type"] ?? null;
      const secondary = rg["secondary-types"] ?? [];
      let date: string | null;
      try {
        date = validatedPartialDate(rg["first-release-date"]);
      } catch {
        continue;
      }
      if (
        typeof rg.id !== "string" ||
        !MBID_RE.test(rg.id) ||
        typeof rg.title !== "string" ||
        !rg.title.trim() ||
        (primary !== null && (typeof primary !== "string" || !primary.trim())) ||
        !Array.isArray(secondary) ||
        !secondary.every((type: unknown) => typeof type === "string" && type.trim())
      )
        continue;
      out.push({
        mbid: rg.id.toLowerCase(),
        title: rg.title,
        primaryType: primary as string | null,
        secondaryTypes: secondary as string[],
        firstReleaseDate: date || null,
        year: parseYear(date ?? undefined),
        albumType: mapAlbumType(primary as string | null, secondary as string[]),
      });
    }
    const next = offset + groups.length;
    return {
      releaseGroups: out,
      offset,
      total,
      nextOffset: next < total ? next : null,
      skipped: groups.length - out.length,
    };
  }

  /** The official releases of a release group (editions to choose from), earliest first. */
  async releasesForGroup(
    releaseGroupMbid: string,
    signal?: AbortSignal
  ): Promise<MusicBrainzReleaseCandidate[]> {
    if (!MBID_RE.test(releaseGroupMbid)) throw new Error("musicbrainz: invalid release-group MBID");
    const list = await this.#get<unknown>(
      `${this.#endpoint}/release?release-group=${releaseGroupMbid}&status=official&inc=media&fmt=json&limit=50`,
      signal
    );
    return validatedReleaseList(list, 50)
      .sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"))
      .map((r) => ({
        releaseMbid: r.id,
        title: r.title ?? "",
        date: r.date ?? null,
        country: r.country ?? null,
        status: r.status ?? null,
        formats: (r.media ?? []).map((m) => m.format ?? "").filter(Boolean),
        discCount: Math.max(1, (r.media ?? []).length),
        trackCount: (r.media ?? []).reduce(
          (n, m) => n + (m["track-count"] ?? m.tracks?.length ?? 0),
          0
        ),
        disambiguation: r.disambiguation || null,
      }));
  }

  /** One release's media + recordings as a track list (the edition the operator chose). */
  async releaseTracks(
    releaseMbid: string,
    signal?: AbortSignal
  ): Promise<MusicBrainzReleaseTracks> {
    return (await this.#readCompleteReleaseTracks(releaseMbid, signal)).view;
  }

  async #readCompleteReleaseTracks(
    releaseMbid: string,
    signal?: AbortSignal
  ): Promise<{ raw: MbRelease; view: MusicBrainzReleaseTracks }> {
    if (!MBID_RE.test(releaseMbid)) throw new Error("musicbrainz: invalid release MBID");
    const detail = await this.#get<MbRelease>(
      `${this.#endpoint}/release/${releaseMbid}?inc=media+recordings+release-groups+artist-credits&fmt=json`,
      signal
    );
    if (
      !detail ||
      typeof detail.id !== "string" ||
      detail.id.toLowerCase() !== releaseMbid.toLowerCase()
    )
      throw new Error("musicbrainz: response does not prove the requested release identity");
    const groupId = detail["release-group"]?.id;
    if (!Array.isArray(detail.media) || detail.media.length === 0 || detail.media.length > 64)
      throw new Error("musicbrainz: release does not contain a complete track list");
    const discs = new Set<number>();
    let trackCount = 0;
    for (const medium of detail.media) {
      const count = medium?.["track-count"];
      const position = medium?.position;
      if (
        !Number.isSafeInteger(count) ||
        count! < 1 ||
        !Array.isArray(medium?.tracks) ||
        medium.tracks.length !== count ||
        !Number.isSafeInteger(position) ||
        position! < 1 ||
        position! > detail.media.length ||
        discs.has(position!)
      )
        throw new Error("musicbrainz: release does not contain a complete track list");
      discs.add(position!);
      trackCount += count!;
      if (trackCount > 10_000)
        throw new Error("musicbrainz: release exceeds the complete track list limit");
      const positions = new Set<number>();
      for (const track of medium.tracks) {
        if (
          !Number.isSafeInteger(track?.position) ||
          track.position! < 1 ||
          track.position! > count! ||
          positions.has(track.position!)
        )
          throw new Error("musicbrainz: release does not contain a complete track list");
        positions.add(track.position!);
      }
    }
    const tracks: MusicBrainzReleaseTracks["tracks"] = [];
    (detail.media ?? []).forEach((medium, mi) => {
      (medium.tracks ?? []).forEach((t, ti) => {
        if (t.recording != null && !isRecord(t.recording))
          throw new Error("musicbrainz: invalid recording evidence");
        const recordingId = t.recording?.id ?? null;
        if (recordingId !== null && (typeof recordingId !== "string" || !MBID_RE.test(recordingId)))
          throw new Error("musicbrainz: invalid recording identity");
        const durationMs = t.length ?? t.recording?.length ?? null;
        if (durationMs !== null && (!Number.isSafeInteger(durationMs) || durationMs < 0))
          throw new Error("musicbrainz: invalid track duration");
        tracks.push({
          disc: medium.position ?? mi + 1,
          track: t.position ?? ti + 1,
          title: displayText(t.title || t.recording?.title),
          recordingId,
          durationSeconds: durationMs === null ? null : Math.round(durationMs / 1000),
          artistCredits: releaseArtistCredits(t["artist-credit"]),
        });
      });
    });
    const artistCredits = releaseArtistCredits(detail["artist-credit"]);
    const releaseGroupMbid =
      typeof groupId === "string" && MBID_RE.test(groupId) ? groupId.toLowerCase() : null;
    const editionCredits =
      releaseGroupMbid === null
        ? null
        : musicEditionCreditsSchema.parse({
            version: 1,
            releaseMbid: releaseMbid.toLowerCase(),
            releaseGroupMbid,
            release: artistCredits,
            tracks: tracks.map((track) => ({
              disc: track.disc,
              track: track.track,
              title: track.title,
              recordingId: track.recordingId?.toLowerCase() ?? null,
              credits: track.artistCredits ?? null,
            })),
          });
    return {
      raw: detail,
      view: {
        releaseMbid,
        releaseGroupMbid,
        artistCredits,
        editionCredits,
        title: detail.title ?? "",
        date: validatedPartialDate(detail.date),
        country: detail.country ?? null,
        formats: (detail.media ?? []).map((m) => m.format ?? "").filter(Boolean),
        discCount: Math.max(1, (detail.media ?? []).length),
        candidates: [],
        tracks,
      },
    };
  }

  /** Two requests: pass the shared governor here, never wrap the whole operation in its queue. */
  async tracksForReleaseGroup(
    releaseGroupMbid: string,
    signal?: AbortSignal,
    governor?: ProviderGovernor
  ): Promise<MusicBrainzReleaseTracks | null> {
    if (!MBID_RE.test(releaseGroupMbid)) throw new Error("musicbrainz: invalid release-group MBID");
    const readList = () =>
      this.#get<unknown>(
        `${this.#endpoint}/release?release-group=${releaseGroupMbid}&status=official&fmt=json&limit=25`,
        signal
      );
    const list = governor
      ? await governor.schedule(this.key, "background", readList, signal)
      : await readList();
    const releases = validatedReleaseList(list, 25);
    if (releases.length === 0) return null;
    const ranked = releases
      .slice()
      .sort((a, b) => (a.date ?? "9999").localeCompare(b.date ?? "9999"));
    const chosen = ranked[0]!;
    const readDetail = () => this.#readCompleteReleaseTracks(chosen.id, signal);
    const { raw: detail, view } = governor
      ? await governor.schedule(this.key, "background", readDetail, signal)
      : await readDetail();
    if (
      detail["release-group"] !== undefined &&
      view.releaseGroupMbid !== releaseGroupMbid.toLowerCase()
    )
      throw new Error("musicbrainz: response does not prove the requested release-group identity");
    return {
      ...view,
      title: detail.title ?? chosen.title ?? "",
      date: detail.date === undefined ? chosen.date : view.date,
      country: detail.country ?? chosen.country ?? null,
      candidates: ranked.slice(0, 25).map((r) => ({
        releaseMbid: r.id,
        title: r.title ?? "",
        date: r.date ?? null,
        country: r.country ?? null,
        status: r.status ?? null,
      })),
    };
  }
}

function parseYear(date: string | undefined): number | null {
  if (!date) return null;
  const year = Number(date.slice(0, 4));
  return Number.isInteger(year) && year > 0 ? year : null;
}

export interface MusicBrainzArtistHit {
  mbid: string;
  name: string;
  sortName: string;
  disambiguation: string | null;
  type: string | null;
  country: string | null;
  begin: string | null;
  end: string | null;
  ended: boolean;
  tags: string[];
  score: number;
}
export type MusicBrainzAlbumType = "album" | "ep" | "single" | "compilation" | "live";
export interface MusicBrainzReleaseGroup {
  mbid: string;
  title: string;
  primaryType: string | null;
  secondaryTypes: string[];
  firstReleaseDate: string | null;
  year: number | null;
  albumType: MusicBrainzAlbumType;
}
export interface MusicBrainzReleaseGroupPage {
  releaseGroups: MusicBrainzReleaseGroup[];
  offset: number;
  total: number;
  nextOffset: number | null;
  skipped: number;
}
export interface MusicBrainzReleaseCandidate {
  releaseMbid: string;
  title: string;
  date: string | null;
  country: string | null;
  status: string | null;
  formats: string[];
  discCount: number;
  trackCount: number;
  disambiguation: string | null;
}
export interface MusicBrainzReleaseTracks {
  releaseMbid: string;
  artistCredits?: MusicArtistCredits | null;
  editionCredits?: MusicEditionCredits | null;
  /** Explicit release lookup evidence; absent legacy automatic results are not selection authority. */
  releaseGroupMbid?: string | null;
  title: string;
  date: string | null;
  country: string | null;
  formats: string[];
  discCount: number;
  candidates: {
    releaseMbid: string;
    title: string;
    date: string | null;
    country: string | null;
    status: string | null;
  }[];
  tracks: {
    disc: number;
    track: number;
    title: string;
    recordingId: string | null;
    durationSeconds: number | null;
    artistCredits?: MusicArtistCredits | null;
  }[];
}

function mapAlbumType(
  primary: string | null | undefined,
  secondary: string[]
): MusicBrainzAlbumType {
  const sec = secondary.map((s) => s.toLowerCase());
  if (sec.includes("compilation")) return "compilation";
  if (sec.includes("live")) return "live";
  const p = (primary ?? "").toLowerCase();
  if (p === "ep") return "ep";
  if (p === "single") return "single";
  return "album";
}

interface MbArtist {
  id: string;
  name: string;
  "sort-name"?: string;
  disambiguation?: string;
  type?: string | null;
  country?: string | null;
  area?: { name?: string } | null;
  "life-span"?: { begin?: string | null; end?: string | null; ended?: boolean | null };
  tags?: NamedCount[];
  score?: number;
}
interface MbRelease {
  id: string;
  "artist-credit"?: unknown;
  "release-group"?: { id?: string };
  title?: string;
  date?: string;
  country?: string;
  status?: string;
  disambiguation?: string;
  media?: {
    position?: number;
    format?: string;
    "track-count"?: number;
    tracks?: {
      "artist-credit"?: unknown;
      position?: number;
      title?: string;
      length?: number | null;
      recording?: { id?: string; title?: string; length?: number | null };
    }[];
  }[];
}

export interface MusicBrainzArtistRelation {
  mbid: string;
  name: string;
  begin: string | null;
  end: string | null;
  ended: boolean;
}

export interface MusicBrainzArtistProfile {
  mbid: string;
  name: string;
  type: string | null;
  country: string | null;
  area: string | null;
  disambiguation: string | null;
  begin: string | null;
  end: string | null;
  ended: boolean;
  tags: string[];
  members: MusicBrainzArtistRelation[];
  memberOf: MusicBrainzArtistRelation[];
}

export interface MusicBrainzArtistIdentity {
  mbid: string;
  name: string;
  sortName: string;
  disambiguation: string | null;
  country: string | null;
  type: string | null;
  releaseGroups: string[];
}

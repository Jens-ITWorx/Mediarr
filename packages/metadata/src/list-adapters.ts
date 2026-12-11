import type { ListSourcesTable } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";
import type { ListSourceAdapter, RemoteListItem } from "./lists.js";

/**
 * List source adapters (§9).
 *
 * Only sources genuinely backed by code live here. Inventing an integration — writing a Trakt or
 * IMDb adapter from memory of its API — produces something that looks supported in the UI and fails
 * at the first real request, which is worse than not offering it. So this ships ONE honest source
 * type plus the descriptor shape a future one plugs into.
 *
 * The URL adapter fetches a list the operator already has: a JSON array, a `{ items: [...] }`
 * envelope, or a plain newline-delimited text file. Every request goes through the SafeHttpClient,
 * so SSRF protection and host allow-listing apply exactly as they do everywhere else.
 */

export interface ListSourceDescriptor {
  kind: string;
  label: string;
  /** what the operator must supply */
  requires: ("url" | "credentials")[];
  domains: string[];
  description: string;
  /** honest statement of what this adapter can and cannot do */
  limitations: string;
}

export const LIST_SOURCE_DESCRIPTORS: Record<string, ListSourceDescriptor> = {
  "letterboxd-watchlist": {
    kind: "letterboxd-watchlist",
    label: "Letterboxd public watchlist",
    requires: ["url", "credentials"],
    domains: ["movie"],
    description: "Reads an unfiltered public Letterboxd watchlist through its official API using your approved application credentials.",
    limitations: "Letterboxd must grant API application access. Private watchlists, diary RSS, incomplete pagination and lists exceeding 5,000 films are refused. Matching uses existing title/year review; a Letterboxd film ID is source identity, not an automatic library identity match.",
  },
  url: {
    kind: "url",
    label: "URL list",
    requires: ["url"],
    domains: ["movie", "series", "book"],
    description:
      "Fetches a list you host or that a service exposes as plain JSON or newline-delimited text.",
    limitations:
      "Matching is by title (and year when present), not by a provider id, so ambiguous titles are reported as AMBIGUOUS rather than guessed.",
  },
};

interface JsonItem {
  title?: string;
  name?: string;
  year?: number | string;
  id?: string;
  key?: string;
  externalKey?: string;
}

/** Normalize a title into a stable key when the source supplies no id of its own. */
function keyFor(item: JsonItem, title: string): string {
  const explicit = item.externalKey ?? item.id ?? item.key;
  if (explicit) return String(explicit);
  const year = item.year ? `-${String(item.year).slice(0, 4)}` : "";
  return `title:${title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "")}${year}`;
}

function parseYear(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const m = /(1[5-9]\d{2}|20\d{2})/.exec(value);
    if (m) return Number(m[1]);
  }
  return undefined;
}

export class UrlListAdapter implements ListSourceAdapter {
  readonly kind = "url";

  constructor(private readonly http: HttpRequester) {}

  async fetchItems(source: ListSourcesTable): Promise<RemoteListItem[]> {
    if (!source.url) throw new Error(`list "${source.name}" has no URL configured`);
    const res = await this.http.request(source.url, {
      method: "GET",
      headers: { accept: "application/json, text/plain" },
      maxResponseBytes: 2 * 1024 * 1024,
      timeoutMs: 15_000,
    });

    const text = res.text();
    const trimmed = text.trim();
    if (
      String(res.headers["content-type"] ?? "").includes("text/html") ||
      /^\s*<(?:!doctype|html|head|body)\b/i.test(trimmed)
    ) {
      throw new Error("The source returned a web page. Use a JSON or plain-text list URL.");
    }

    // JSON array, or an envelope with an items/results/entries array
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new Error(`list "${source.name}" returned invalid JSON: ${(err as Error).message}`);
      }
      const raw = Array.isArray(parsed)
        ? parsed
        : ((parsed as Record<string, unknown>).items ??
          (parsed as Record<string, unknown>).results ??
          (parsed as Record<string, unknown>).entries);
      if (!Array.isArray(raw)) {
        throw new Error(
          `list "${source.name}" returned JSON with no array of items (expected an array, or an items/results/entries array)`
        );
      }
      if (raw.length > 5000)
        throw new Error("List exceeds the 5,000-item limit; split it into smaller lists.");
      const out: RemoteListItem[] = [];
      for (const value of raw) {
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Each JSON list item must be an object with a title or name.");
        }
        const entry = value as JsonItem;
        const title = (entry.title ?? entry.name ?? "").toString().trim();
        if (!title) continue; // an entry with no title cannot be matched to anything
        const year = parseYear(entry.year);
        out.push({
          externalKey: keyFor(entry, title),
          title,
          ...(year !== undefined ? { year } : {}),
        });
      }
      return uniqueItems(out);
    }

    // newline-delimited "Title (Year)" / "Title"
    const out: RemoteListItem[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      const value = line.trim();
      if (!value || value.startsWith("#")) continue; // blank lines and comments
      const m = /^(.*?)\s*\((\d{4})\)\s*$/.exec(value);
      const title = (m ? m[1]! : value).trim();
      if (!title) continue;
      const year = m ? Number(m[2]) : undefined;
      out.push({
        externalKey: keyFor({}, title) + (year ? `-${year}` : ""),
        title,
        ...(year !== undefined ? { year } : {}),
      });
      if (out.length > 5000)
        throw new Error("List exceeds the 5,000-item limit; split it into smaller lists.");
    }
    return uniqueItems(out);
  }
}

function uniqueItems(items: RemoteListItem[]): RemoteListItem[] {
  const unique = new Map<string, RemoteListItem>();
  for (const item of items) {
    const prior = unique.get(item.externalKey);
    if (prior && (prior.title !== item.title || prior.year !== item.year)) {
      throw new Error(
        "The source assigns the same item key to different titles or editions. Correct the list before syncing."
      );
    }
    unique.set(item.externalKey, item);
  }
  return [...unique.values()];
}

LIST_SOURCE_DESCRIPTORS.csv = {
  kind: "csv",
  label: "CSV list",
  requires: ["url"],
  domains: ["movie", "series", "book"],
  description:
    "Fetches a CSV file with a header row, such as a list exported from IMDb or Letterboxd and hosted where Mediarr can reach it.",
  limitations:
    "Needs a Title (or Name) column; Year and an IMDb id (Const / imdb_id, tt…) are used when present. Matching stays title-and-year based, so ambiguous titles are reported rather than guessed.",
};

/** RFC 4180-style CSV: quoted fields, doubled quotes, CRLF or LF rows. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  return rows;
}

const TITLE_COLUMNS = ["title", "name", "original title"];
const YEAR_COLUMNS = ["year", "release year", "release date"];
const IMDB_COLUMNS = ["const", "imdb_id", "imdb id", "imdbid", "tconst"];

export class CsvListAdapter implements ListSourceAdapter {
  readonly kind = "csv";

  constructor(private readonly http: HttpRequester) {}

  async fetchItems(source: ListSourcesTable): Promise<RemoteListItem[]> {
    if (!source.url) throw new Error(`list "${source.name}" has no URL configured`);
    const res = await this.http.request(source.url, {
      method: "GET",
      headers: { accept: "text/csv, text/plain" },
      maxResponseBytes: 4 * 1024 * 1024,
      timeoutMs: 15_000,
    });
    const text = res.text().replace(/^﻿/, "");
    if (/^\s*<(?:!doctype|html|head|body)\b/i.test(text)) {
      throw new Error("The source returned a web page. Use the CSV file's own URL.");
    }
    const [header, ...rows] = parseCsv(text);
    if (!header) throw new Error(`list "${source.name}" is empty`);
    const names = header.map((cell) => cell.trim().toLowerCase());
    // candidates are in priority order: "Year" beats a "Date" (often a watched/added date)
    const column = (candidates: string[]) => {
      for (const candidate of candidates) {
        const at = names.indexOf(candidate);
        if (at >= 0) return at;
      }
      return -1;
    };
    const titleAt = column(TITLE_COLUMNS);
    if (titleAt < 0) throw new Error("The CSV has no Title or Name column.");
    const yearAt = column(YEAR_COLUMNS);
    const imdbAt = column(IMDB_COLUMNS);
    if (rows.length > 5000)
      throw new Error("List exceeds the 5,000-item limit; split it into smaller lists.");
    const out: RemoteListItem[] = [];
    for (const row of rows) {
      const title = (row[titleAt] ?? "").trim();
      if (!title) continue;
      const year = yearAt >= 0 ? parseYear(row[yearAt]) : undefined;
      const imdb = imdbAt >= 0 ? /^tt\d{5,10}$/.exec((row[imdbAt] ?? "").trim())?.[0] : undefined;
      out.push({
        externalKey: imdb ? `imdb:${imdb}` : keyFor({ ...(year ? { year } : {}) }, title),
        title,
        ...(year !== undefined ? { year } : {}),
      });
    }
    return uniqueItems(out);
  }
}

LIST_SOURCE_DESCRIPTORS.trakt = {
  kind: "trakt",
  label: "Trakt list or watchlist",
  requires: ["url", "credentials"],
  domains: ["movie", "series"],
  description:
    "A public Trakt list (https://trakt.tv/users/<user>/lists/<list>) or watchlist (https://trakt.tv/users/<user>/watchlist), read with your own Trakt API client id (TRAKT_CLIENT_ID).",
  limitations:
    "Only public lists and watchlists; items keep their IMDb/TMDB ids, and matching still reports ambiguity rather than guessing.",
};

interface TraktEntry {
  type?: string;
  movie?: TraktMedia;
  show?: TraktMedia;
}
interface TraktMedia {
  title?: string;
  year?: number | null;
  ids?: { trakt?: number; slug?: string; imdb?: string | null; tmdb?: number | null };
}

/** Parse a trakt.tv list/watchlist URL into the API path for one media type. */
export function traktApiPath(url: string, domain: string): string {
  const parsed = new URL(url);
  if (parsed.hostname !== "trakt.tv" && parsed.hostname !== "www.trakt.tv")
    throw new Error("Use a trakt.tv list or watchlist URL");
  const [, users, user, kind, list] = parsed.pathname.split("/");
  const safe = /^[A-Za-z0-9._-]{1,100}$/;
  if (users !== "users" || !user || !safe.test(user))
    throw new Error("Use a trakt.tv/users/<user>/… URL");
  const type = domain === "series" ? "shows" : "movies";
  if (kind === "watchlist") return `/users/${user}/watchlist/${type}`;
  if (kind === "lists" && list && safe.test(list)) return `/users/${user}/lists/${list}/items/${type}`;
  throw new Error("Use a trakt.tv list or watchlist URL");
}

export class TraktListAdapter implements ListSourceAdapter {
  readonly kind = "trakt";

  constructor(
    private readonly http: HttpRequester,
    private readonly clientId: () => Promise<string | null>
  ) {}

  async fetchItems(source: ListSourcesTable): Promise<RemoteListItem[]> {
    if (!source.url) throw new Error(`list "${source.name}" has no URL configured`);
    const key = await this.clientId();
    if (!key) throw new Error("Trakt needs your own API client id (TRAKT_CLIENT_ID)");
    const res = await this.http.request(
      `https://api.trakt.tv${traktApiPath(source.url, source.domain)}`,
      {
        method: "GET",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "trakt-api-version": "2",
          "trakt-api-key": key,
        },
        maxResponseBytes: 4 * 1024 * 1024,
        timeoutMs: 15_000,
      }
    );
    if (res.statusCode === 404) throw new Error("Trakt list not found or not public");
    if (res.statusCode === 401 || res.statusCode === 403)
      throw new Error("Trakt refused the client id");
    if (res.statusCode !== 200) throw new Error(`Trakt answered HTTP ${res.statusCode}`);
    const body = res.json();
    if (!Array.isArray(body)) throw new Error("Trakt returned no list");
    if (body.length > 5000)
      throw new Error("List exceeds the 5,000-item limit; split it into smaller lists.");
    const out: RemoteListItem[] = [];
    for (const raw of body as TraktEntry[]) {
      const media = raw?.movie ?? raw?.show;
      const title = typeof media?.title === "string" ? media.title.trim() : "";
      if (!title) continue;
      const year = typeof media?.year === "number" ? media.year : undefined;
      const ids = media?.ids ?? {};
      const externalKey =
        typeof ids.imdb === "string" && /^tt\d{5,10}$/.test(ids.imdb)
          ? `imdb:${ids.imdb}`
          : typeof ids.tmdb === "number"
            ? `tmdb:${ids.tmdb}`
            : typeof ids.trakt === "number"
              ? `trakt:${ids.trakt}`
              : keyFor(year ? { year } : {}, title);
      out.push({ externalKey, title, ...(year !== undefined ? { year } : {}) });
    }
    return uniqueItems(out);
  }
}

import { indexerRequestError } from "../request-error.js";
import * as cheerio from "cheerio";
import { XMLParser } from "fast-xml-parser";
import type { HttpRequester } from "@mediarr/networking";
import {
  EMPTY_MODE,
  IndexerRequestError,
  type IndexerCapabilities,
  type IndexerClient,
  type IndexerQuery,
  type RawRelease,
} from "../types.js";
import { boundedRegexExec } from "../safe-regex.js";
import { normalizePublishDate } from "../date-normalization.js";
import {
  mapCategory,
  type DefinitionField,
  type DefinitionFilter,
  type IndexerDefinition,
} from "./schema.js";

export interface DefinitionRuntimeConfig {
  indexerId: string;
  indexerName: string;
  /** chosen base link (must be one of definition.links) */
  baseUrl: string;
  /** user-provided values for definition.settings (secrets included) */
  settings: Record<string, string>;
}

/**
 * Executes a validated clean-room definition: renders the template subset, performs the search
 * request (with optional cookie/post login), extracts rows/fields from JSON, XML or HTML
 * responses via selectors, applies the filter subset, and normalizes to RawRelease.
 */
export class DefinitionClient implements IndexerClient {
  #loginCookie: string | null = null;

  constructor(
    private readonly http: HttpRequester,
    private readonly definition: IndexerDefinition,
    private readonly config: DefinitionRuntimeConfig
  ) {}

  async fetchCapabilities(): Promise<IndexerCapabilities> {
    const modes = this.definition.caps.modes;
    const mode = (key: string) =>
      modes[key] ? { available: true, params: modes[key] } : { ...EMPTY_MODE };
    return {
      search: mode("search"),
      tvSearch: mode("tv-search"),
      movieSearch: mode("movie-search"),
      musicSearch: mode("music-search"),
      bookSearch: mode("book-search"),
      categories: this.definition.caps.categorymappings
        .map((m) => mapCategory(m.cat))
        .filter((c): c is number => c !== null),
    };
  }

  #render(template: string, query: IndexerQuery): string {
    return template.replace(/\{\{\s*\.([A-Za-z0-9_.]+)\s*\}\}/g, (_m, path: string) => {
      if (path === "Keywords") return query.q ?? "";
      if (path === "Categories") return (query.categories ?? []).join(",");
      if (path.startsWith("Query.")) {
        const key = path.slice(6).toLowerCase();
        const value = (query as unknown as Record<string, unknown>)[key];
        return value == null ? "" : String(value);
      }
      if (path.startsWith("Config.")) {
        return this.config.settings[path.slice(7)] ?? "";
      }
      return "";
    });
  }

  async #ensureLogin(signal?: AbortSignal): Promise<Record<string, string>> {
    const login = this.definition.login;
    if (!login) return {};
    if (login.method === "cookie") {
      const cookie = this.config.settings["cookie"];
      if (!cookie) {
        throw new IndexerRequestError({
          kind: "auth",
          message: "definition requires a cookie setting",
        });
      }
      return { cookie };
    }
    if (login.method === "post") {
      if (this.#loginCookie) return { cookie: this.#loginCookie };
      const form = new URLSearchParams();
      for (const [key, template] of Object.entries(login.inputs ?? {})) {
        form.set(key, this.#render(template, { mode: "search" }));
      }
      const res = await this.http.request(
        new URL(login.path ?? "/login", this.config.baseUrl).toString(),
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form.toString(),
          ...(signal ? { signal } : {}),
        }
      );
      const setCookie = res.headers["set-cookie"];
      const cookies = (Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [])
        .map((c) => c.split(";")[0])
        .join("; ");
      if (!cookies) {
        throw new IndexerRequestError({
          kind: "auth",
          message: "login did not yield a session cookie",
        });
      }
      this.#loginCookie = cookies;
      return { cookie: cookies };
    }
    return {};
  }

  async search(query: IndexerQuery, signal?: AbortSignal): Promise<RawRelease[]> {
    let headers: Record<string, string>;
    try {
      headers = await this.#ensureLogin(signal);
    } catch (error) {
      throw indexerRequestError(error, signal);
    }
    const path = this.definition.search.paths[0]!;
    const url = new URL(this.#render(path.path, query), this.config.baseUrl);

    const inputs: Record<string, string> = {};
    for (const [key, template] of Object.entries(this.definition.search.inputs)) {
      inputs[key] = this.#render(String(template), query);
    }

    let responseText: string;
    try {
      if (path.method === "post") {
        const res = await this.http.request(url.toString(), {
          method: "POST",
          headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(inputs).toString(),
          ...(signal ? { signal } : {}),
        });
        responseText = res.text();
      } else {
        for (const [k, v] of Object.entries(inputs)) {
          if (v !== "") url.searchParams.set(k, v);
        }
        const res = await this.http.request(url.toString(), {
          headers,
          ...(signal ? { signal } : {}),
        });
        responseText = res.text();
      }
    } catch (err) {
      throw indexerRequestError(err, signal);
    }

    const responseType = path.response?.type ?? "html";
    const rows = this.#extractRows(responseText, responseType);
    return rows
      .map((row) => this.#extractRelease(row, responseType))
      .filter((r): r is RawRelease => r !== null);
  }

  #extractRows(text: string, type: "json" | "xml" | "html"): unknown[] {
    if (type === "json" || type === "xml") {
      let data: unknown;
      try {
        data =
          type === "json"
            ? JSON.parse(text)
            : new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" }).parse(text);
      } catch {
        throw new IndexerRequestError({
          kind: "malformed",
          message: `unparsable ${type} response`,
        });
      }
      const rows = jsonPath(data, this.definition.search.rows.selector);
      if (rows == null) return [];
      return Array.isArray(rows) ? rows : [rows];
    }
    const $ = cheerio.load(text);
    return $(this.definition.search.rows.selector)
      .toArray()
      .map((el) => ({ $, el }));
  }

  #extractField(
    row: unknown,
    field: DefinitionField,
    type: "json" | "xml" | "html"
  ): string | null {
    if (field.text !== undefined) return String(field.text);
    if (!field.selector) return null;
    let value: string | null = null;
    if (type === "json" || type === "xml") {
      const raw = jsonPath(row, field.selector);
      value = raw == null ? null : String(raw);
    } else {
      const { $, el } = row as { $: cheerio.CheerioAPI; el: unknown };
      const node = $(el as Parameters<typeof $>[0])
        .find(field.selector)
        .first();
      if (node.length === 0) return null;
      value = field.attribute ? (node.attr(field.attribute) ?? null) : node.text();
    }
    if (value == null) return null;
    return applyFilters(value, field.filters ?? []);
  }

  #extractRelease(row: unknown, type: "json" | "xml" | "html"): RawRelease | null {
    const fields = this.definition.search.fields;
    const get = (name: string): string | null => {
      const field = fields[name];
      return field ? this.#extractField(row, field, type) : null;
    };

    const title = get("title");
    if (!title) return null;
    const download = get("download");
    const magnet = get("magneturl") ?? (download?.startsWith("magnet:") ? download : null);
    const sizeText = get("size");
    const catText = get("category");
    const resolved = (u: string | null): string | null => {
      if (!u) return null;
      try {
        return new URL(u, this.config.baseUrl).toString();
      } catch {
        return null;
      }
    };

    return {
      protocol: this.definition.protocol ?? "unknown",
      indexerId: this.config.indexerId,
      indexerName: this.config.indexerName,
      title,
      guid: get("details") ?? download ?? title,
      downloadUrl: magnet && download === magnet ? null : resolved(download),
      magnetUrl: magnet,
      infohash: get("infohash")?.toLowerCase() ?? null,
      sizeBytes: sizeText ? parseSize(sizeText) : null,
      publishDate: normalizePublishDate(get("date")),
      seeders: toNumber(get("seeders")),
      leechers: toNumber(get("leechers")),
      categories: catText ? [mapCategory(catText)].filter((c): c is number => c !== null) : [],
      flags: [],
    };
  }
}

export function applyFilters(value: string, filters: DefinitionFilter[]): string {
  let out = value;
  for (const filter of filters) {
    const args = Array.isArray(filter.args)
      ? filter.args.map(String)
      : filter.args != null
        ? [String(filter.args)]
        : [];
    switch (filter.name) {
      case "replace":
        out = out.split(args[0] ?? "").join(args[1] ?? "");
        break;
      case "split":
        out = out.split(args[0] ?? " ")[Number(args[1] ?? 0)] ?? "";
        break;
      case "trim":
        out = args[0] ? trimChars(out, args[0]) : out.trim();
        break;
      case "tolower":
        out = out.toLowerCase();
        break;
      case "toupper":
        out = out.toUpperCase();
        break;
      case "querystring": {
        try {
          out = new URL(out, "http://placeholder.invalid").searchParams.get(args[0] ?? "") ?? "";
        } catch {
          out = "";
        }
        break;
      }
      case "regexp": {
        const match = boundedRegexExec(args[0] ?? "", out);
        out = match?.[1] ?? match?.[0] ?? "";
        break;
      }
      case "prepend":
        out = (args[0] ?? "") + out;
        break;
      case "append":
        out = out + (args[0] ?? "");
        break;
      case "dateparse": {
        out = normalizePublishDate(out) ?? "";
        break;
      }
    }
  }
  return out;
}

function trimChars(value: string, chars: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start]!)) start++;
  while (end > start && chars.includes(value[end - 1]!)) end--;
  return value.slice(start, end);
}

function jsonPath(data: unknown, path: string): unknown {
  let current: unknown = data;
  for (const part of path.split(".")) {
    if (part === "" || current == null) continue;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

export function parseSize(text: string): number | null {
  const match = text.trim().match(/^([\d.,]+)\s*(B|KB|KiB|MB|MiB|GB|GiB|TB|TiB)?$/i);
  if (!match) {
    const numeric = Number(text);
    return Number.isFinite(numeric) ? numeric : null;
  }
  const value = Number(match[1]!.replace(/,/g, ""));
  if (!Number.isFinite(value)) return null;
  const unit = (match[2] ?? "B").toUpperCase();
  const multipliers: Record<string, number> = {
    B: 1,
    KB: 1024,
    KIB: 1024,
    MB: 1024 ** 2,
    MIB: 1024 ** 2,
    GB: 1024 ** 3,
    GIB: 1024 ** 3,
    TB: 1024 ** 4,
    TIB: 1024 ** 4,
  };
  return Math.round(value * (multipliers[unit] ?? 1));
}

function toNumber(text: string | null): number | null {
  if (text == null) return null;
  const n = Number(text.replace(/[,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

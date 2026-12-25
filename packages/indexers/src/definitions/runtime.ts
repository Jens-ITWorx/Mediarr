import { setTimeout as sleep } from "node:timers/promises";
import { indexerRequestError } from "../request-error.js";
import * as cheerio from "cheerio";
import { XMLParser } from "fast-xml-parser";
import { feedCount } from "../feed-count.js";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import {
  EMPTY_MODE,
  IndexerRequestError,
  type IndexerCapabilities,
  type IndexerClient,
  type IndexerQuery,
  type RawRelease,
  type ResolvedDownload,
} from "../types.js";
import { definitionRegexExec, definitionRegexReplace } from "./regex.js";
import { parseFuzzyTime, parseLayout, parseTimeAgo } from "./dates.js";
import { renderTemplate, type TemplateContext, type TemplateEncoder } from "./template.js";
import {
  decodeBody,
  encodeForm,
  encodeQueryValue,
  jsonPath,
  jsonRows,
  jsonText,
  magnetFromHash,
  titleHasAllWords,
} from "./text.js";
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
  /** chosen base link (the operator's own configured site) */
  baseUrl: string;
  /** user-provided values for definition.settings (secrets included) */
  settings: Record<string, string>;
  /** Plain transport for release files: a browser proxy returns pages, never torrent bytes. */
  downloadHttp?: HttpRequester;
}

/** One outbound request the definition made, without its query string (it may carry secrets). */
export interface DefinitionRequestTrace {
  purpose: "login" | "login-test" | "search" | "download";
  method: "GET" | "POST";
  path: string;
  ok: boolean;
  statusCode: number | null;
  error: string | null;
}

/** Outcome of one diagnostic search through a definition ("test this definition"). */
export interface DefinitionDiagnostics {
  login: { required: boolean; ok: boolean | null; message: string | null };
  requests: DefinitionRequestTrace[];
  /** rows the rows selector matched, over all search paths */
  rows: number;
  /** rows that yielded a release (a title) */
  releases: number;
  titles: string[];
  /** fields (and the rows selector) whose selector matched nothing in any row */
  emptySelectors: string[];
  error: string | null;
}

/** The site showed its login page to a session that used to work. */
class SessionEndedError extends IndexerRequestError {
  constructor() {
    super({ kind: "auth", message: "the site asks to sign in again" });
  }
}

type ResponseType = "json" | "xml" | "html";
type Row = { $: cheerio.CheerioAPI; el: unknown } | unknown;

interface Trace {
  login: DefinitionDiagnostics["login"];
  requests: DefinitionRequestTrace[];
  rows: number;
  fieldHits: Map<string, number>;
}

function pathOnly(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

function errorStatus(error: unknown): number | null {
  const status = (error as { statusCode?: unknown; detail?: { statusCode?: unknown } } | null);
  const value = status?.statusCode ?? status?.detail?.statusCode;
  return typeof value === "number" ? value : null;
}

function firstHeader(value: string | string[]): string {
  return Array.isArray(value) ? (value[0] ?? "") : value;
}

const MAX_LOGIN_REDIRECTS = 6;
const MAX_REQUEST_DELAY_S = 30;
const MAX_TORRENT_BYTES = 16 * 1024 * 1024;

/** Session cookies of one site; never sent to another host. */
class CookieJar {
  readonly #values = new Map<string, string>();
  constructor(initial: readonly string[] = []) {
    this.add(initial);
  }
  add(cookies: readonly string[]): void {
    for (const cookie of cookies) {
      const pair = cookie.split(";")[0]!.trim();
      const at = pair.indexOf("=");
      if (at > 0) this.#values.set(pair.slice(0, at), pair.slice(at + 1));
    }
  }
  get size(): number {
    return this.#values.size;
  }
  toString(): string {
    return [...this.#values].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

function setCookies(response: SafeResponse): string[] {
  const header = response.headers["set-cookie"];
  return Array.isArray(header) ? header : header ? [header] : [];
}

/** A bencoded dictionary with an info key: a torrent file, not an error page. */
function isTorrentFile(body: Uint8Array): boolean {
  return body.length > 20 && body[0] === 0x64 && Buffer.from(body.buffer, body.byteOffset, body.byteLength).includes("4:info");
}

function joinCookies(...cookies: (string | undefined)[]): string {
  return cookies.filter(Boolean).join("; ");
}

/**
 * Executes a validated clean-room definition (ADR 0002): renders the Go-template subset, performs
 * the login (cookie, post, form, get or oneurl), runs every applicable search path (each with its
 * own categories and inputs, results merged), extracts rows/fields from JSON, XML or HTML
 * responses via selectors, applies the filter subset, and normalizes to RawRelease. At grab time
 * it turns a release link into a torrent file or a magnet.
 */
export class DefinitionClient implements IndexerClient {
  /** headers of the signed-in session (cookie, or the token header); null = not signed in yet */
  #session: Record<string, string> | null = null;
  #nextRequestAt = 0;
  readonly #settings: Record<string, string>;

  constructor(
    private readonly http: HttpRequester,
    private readonly definition: IndexerDefinition,
    private readonly config: DefinitionRuntimeConfig
  ) {
    const settings: Record<string, string> = {};
    for (const setting of definition.settings) {
      if (setting.default === undefined) continue;
      settings[setting.name] = Array.isArray(setting.default) ? setting.default.join(",") : String(setting.default);
    }
    this.#settings = { ...settings, ...config.settings };
  }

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

  /** Site category ids for the requested Torznab categories (a parent category includes its children). */
  #siteCategories(query: IndexerQuery): string[] {
    const requested = query.categories ?? [];
    const mappings = this.definition.caps.categorymappings;
    if (mappings.length === 0) return requested.map(String);
    if (requested.length === 0) return mappings.filter((mapping) => mapping.default).map((mapping) => String(mapping.id));
    const ids = new Set<string>();
    for (const category of requested) {
      for (const mapping of mappings) {
        const mapped = mapCategory(mapping.cat);
        if (mapped === null) continue;
        if (mapped === category || (category % 1000 === 0 && Math.floor(mapped / 1000) * 1000 === category)) {
          ids.add(String(mapping.id));
        }
      }
    }
    return [...ids];
  }

  #context(query: IndexerQuery, categories?: string[]): TemplateContext {
    let sitelink = this.config.baseUrl;
    if (!sitelink.endsWith("/")) sitelink += "/";
    const ctx: TemplateContext = {
      keywords: query.q ?? "",
      query: query as unknown as Record<string, unknown>,
      config: { ...this.#settings, sitelink },
      categories: categories ?? this.#siteCategories(query),
      today: new Date(),
    };
    return { ...ctx, keywords: applyFilters(ctx.keywords, this.definition.search.keywordsfilters ?? [], ctx) };
  }

  #render(template: string, ctx: TemplateContext, encode?: TemplateEncoder): string {
    return renderTemplate(template, ctx, encode);
  }

  /** The definition's requestDelay: the pause its site asks for between two requests. */
  async #pace(signal?: AbortSignal): Promise<void> {
    const delay = Math.min(this.definition.requestDelay ?? 0, MAX_REQUEST_DELAY_S) * 1000;
    if (delay === 0) return;
    const now = Date.now();
    const wait = this.#nextRequestAt - now;
    this.#nextRequestAt = Math.max(now, this.#nextRequestAt) + delay;
    if (wait > 0) await sleep(wait, undefined, signal ? { signal } : {});
  }

  async #request(
    purpose: DefinitionRequestTrace["purpose"],
    url: string,
    options: {
      method: "GET" | "POST";
      headers: Record<string, string>;
      body?: string;
      redirect?: "manual" | "capture-magnet";
      http?: HttpRequester;
    },
    trace: Trace | null,
    signal?: AbortSignal
  ): Promise<SafeResponse> {
    await this.#pace(signal);
    try {
      const res = await (options.http ?? this.http).request(url, {
        method: options.method,
        headers: options.headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        ...(options.redirect ? { redirect: options.redirect } : {}),
        ...(purpose === "download" ? { maxResponseBytes: MAX_TORRENT_BYTES } : {}),
        ...(signal ? { signal } : {}),
      });
      trace?.requests.push({ purpose, method: options.method, path: pathOnly(url), ok: true, statusCode: res.statusCode, error: null });
      return res;
    } catch (error) {
      trace?.requests.push({
        purpose, method: options.method, path: pathOnly(url), ok: false,
        statusCode: errorStatus(error),
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  #headers(source: Record<string, string | string[]> | undefined, ctx: TemplateContext): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(source ?? {})) {
      headers[key.toLowerCase()] = this.#render(firstHeader(value), ctx);
    }
    return headers;
  }

  #matchedError(text: string, errors: { selector: string; message?: DefinitionField | undefined }[] | undefined, ctx: TemplateContext): string | null {
    if (!errors?.length || !/^\s*</.test(text)) return null;
    const $ = cheerio.load(text);
    for (const error of errors) {
      const node = $(this.#render(error.selector, ctx)).first();
      if (node.length === 0) continue;
      const message = error.message
        ? this.#extractField({ $, el: $.root().get(0) }, error.message, "html", ctx)
        : null;
      return (message ?? node.text()).trim().slice(0, 300) || error.selector;
    }
    return null;
  }

  /**
   * One step of a login. Sites set the session cookie on the redirect that follows the form, so
   * redirects are walked here: every hop's cookies are kept and only sent back to the same host.
   */
  async #visit(
    purpose: DefinitionRequestTrace["purpose"],
    start: string,
    options: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
    jar: CookieJar,
    trace: Trace | null,
    signal?: AbortSignal
  ): Promise<SafeResponse> {
    const host = new URL(this.config.baseUrl).host;
    let url = new URL(start);
    let { method, body } = options;
    for (let hop = 0; ; hop++) {
      const own = url.host === host;
      const cookie = own ? joinCookies(options.headers["cookie"], jar.toString()) : "";
      const { cookie: _own, ...headers } = options.headers;
      const res = await this.#request(purpose, url.toString(), {
        method,
        headers: { ...(own ? headers : {}), ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body } : {}),
        redirect: "manual",
      }, trace, signal);
      if (own) jar.add(setCookies(res));
      const location = res.headers["location"];
      if (res.statusCode < 300 || res.statusCode >= 400 || typeof location !== "string" || location.trim() === "") return res;
      if (hop >= MAX_LOGIN_REDIRECTS) throw new IndexerRequestError({ kind: "auth", message: "login redirects too often" });
      url = new URL(location, url);
      if (!/^https?:$/.test(url.protocol)) return res;
      if (res.statusCode !== 307 && res.statusCode !== 308) {
        method = "GET";
        body = undefined;
      } else if (url.host !== host) {
        // never replay the credentials in the form to another site
        throw new IndexerRequestError({ kind: "auth", message: "login redirects to another site" });
      }
    }
  }

  async #ensureLogin(trace: Trace | null, signal?: AbortSignal): Promise<Record<string, string>> {
    const login = this.definition.login;
    if (!login) return {};
    const ctx = this.#context({ mode: "search" });
    if (login.method === "cookie") {
      const cookie = login.inputs?.["cookie"] !== undefined
        ? this.#render(login.inputs["cookie"], ctx)
        : this.#settings["cookie"];
      if (!cookie) {
        throw new IndexerRequestError({
          kind: "auth",
          message: "definition requires a cookie setting",
        });
      }
      if (trace) trace.login = { required: true, ok: true, message: "cookie supplied (checked by the search)" };
      return { cookie };
    }
    if (this.#session !== null) return this.#session;

    const jar = new CookieJar(login.cookies);
    const headers = this.#headers(login.headers, ctx);
    const loginUrl = new URL(this.#render(login.path ?? "/login", ctx), this.config.baseUrl);
    const values: Record<string, string> = {};
    for (const [key, template] of Object.entries(login.inputs ?? {})) values[key] = this.#render(template, ctx);

    let res: SafeResponse;
    if (login.method === "post" || login.method === "token") {
      res = await this.#visit("login", loginUrl.toString(), {
        method: "POST",
        headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
        body: encodeForm(values, this.definition.encoding),
      }, jar, trace, signal);
    } else if (login.method === "form") {
      res = await this.#submitLoginForm(loginUrl, values, headers, ctx, jar, trace, signal);
    } else {
      if (login.method === "oneurl") loginUrl.href += values["oneurl"] ?? "";
      else for (const [key, value] of Object.entries(values)) loginUrl.searchParams.set(key, value);
      res = await this.#visit("login", loginUrl.toString(), { method: "GET", headers }, jar, trace, signal);
    }
    const rejected = this.#matchedError(decodeBody(res, this.definition.encoding), login.error, ctx);
    if (rejected) {
      throw new IndexerRequestError({ kind: "auth", message: `login rejected: ${rejected}` });
    }
    const access = login.token ? this.#accessToken(res, login.token.selector) : null;
    if (login.token && !access) {
      throw new IndexerRequestError({ kind: "auth", message: "login did not yield an access token" });
    }
    if (jar.size === 0 && !access) {
      throw new IndexerRequestError({
        kind: "auth",
        message: "login did not yield a session cookie",
      });
    }
    if (login.test) {
      const testUrl = new URL(this.#render(login.test.path, ctx), this.config.baseUrl).toString();
      const check = await this.#visit("login-test", testUrl, { method: "GET", headers }, jar, trace, signal);
      if (login.test.selector && cheerio.load(check.text())(login.test.selector).length === 0) {
        throw new IndexerRequestError({ kind: "auth", message: "login test page does not show a logged-in session" });
      }
    }
    this.#session = {
      ...(jar.size > 0 ? { cookie: jar.toString() } : {}),
      ...(login.token && access ? { [login.token.header.toLowerCase()]: `${login.token.prefix}${access}` } : {}),
    };
    if (trace) trace.login = { required: true, ok: true, message: null };
    return this.#session;
  }

  #accessToken(response: SafeResponse, selector: string): string | null {
    try {
      const token = jsonText(jsonPath(JSON.parse(decodeBody(response, this.definition.encoding)), selector))?.trim();
      // anything else cannot be a header value
      return token && /^[\x21-\x7e]{1,8192}$/.test(token) ? token : null;
    } catch {
      return null;
    }
  }

  /** Opens the login page, keeps the form's own hidden fields and sends it with the credentials. */
  async #submitLoginForm(
    pageUrl: URL,
    values: Record<string, string>,
    headers: Record<string, string>,
    ctx: TemplateContext,
    jar: CookieJar,
    trace: Trace | null,
    signal?: AbortSignal
  ): Promise<SafeResponse> {
    const login = this.definition.login!;
    const page = await this.#visit("login", pageUrl.toString(), { method: "GET", headers }, jar, trace, signal);
    const $ = cheerio.load(decodeBody(page, this.definition.encoding));
    const form = $(login.form ?? "form").first();
    if (form.length === 0) {
      throw new IndexerRequestError({ kind: "auth", message: "the login page shows no login form" });
    }
    const fields: Record<string, string> = {};
    form.find("input[name], select[name], textarea[name]").each((_index, element) => {
      const input = $(element);
      const type = (input.attr("type") ?? "").toLowerCase();
      if (["submit", "button", "image", "file", "reset"].includes(type) || input.attr("disabled") !== undefined) return;
      if ((type === "checkbox" || type === "radio") && input.attr("checked") === undefined) return;
      const value = input.val();
      fields[input.attr("name")!] = Array.isArray(value) ? (value[0] ?? "") : (value ?? (type === "checkbox" ? "on" : ""));
    });
    const root = { $, el: $.root().get(0) };
    for (const [key, value] of Object.entries(values)) {
      const name = login.selectors ? $(key).first().attr("name") : key;
      if (!name) throw new IndexerRequestError({ kind: "auth", message: `the login form has no field ${key}` });
      fields[name] = value;
    }
    for (const [name, field] of Object.entries(login.selectorinputs ?? {})) {
      const value = this.#extractField(root, field, "html", ctx);
      if (value !== null) fields[name] = value;
    }
    const base = page.url || pageUrl.toString();
    const target = new URL(login.submitpath ? this.#render(login.submitpath, ctx) : (form.attr("action") ?? base), base);
    for (const [name, field] of Object.entries(login.getselectorinputs ?? {})) {
      const value = this.#extractField(root, field, "html", ctx);
      if (value !== null) target.searchParams.set(name, value);
    }
    if (target.host !== new URL(this.config.baseUrl).host) {
      throw new IndexerRequestError({ kind: "auth", message: "the login form belongs to another site" });
    }
    return this.#visit("login", target.toString(), {
      method: "POST",
      headers: { ...headers, referer: base, "content-type": "application/x-www-form-urlencoded" },
      body: encodeForm(fields, this.definition.encoding),
    }, jar, trace, signal);
  }

  async search(query: IndexerQuery, signal?: AbortSignal): Promise<RawRelease[]> {
    return this.#search(query, null, signal);
  }

  /**
   * One real search that never throws a provider failure: reports login, every request (path and
   * HTTP status, no query string), rows matched, the first titles and the selectors that found
   * nothing. Used by "test this definition".
   */
  async diagnose(query: IndexerQuery, signal?: AbortSignal): Promise<DefinitionDiagnostics> {
    const trace: Trace = {
      login: { required: Boolean(this.definition.login), ok: null, message: null },
      requests: [],
      rows: 0,
      fieldHits: new Map(),
    };
    let releases: RawRelease[] = [];
    let error: string | null = null;
    try {
      releases = await this.#search(query, trace, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      error = err instanceof Error ? err.message : String(err);
      if (trace.login.required && trace.login.ok === null) {
        trace.login = { required: true, ok: false, message: error };
      }
    }
    const emptySelectors: string[] = [];
    if (trace.requests.some((r) => r.purpose === "search" && r.ok)) {
      if (trace.rows === 0) emptySelectors.push("search.rows.selector");
      else {
        for (const [name, field] of Object.entries(this.definition.search.fields)) {
          if (field.selector && (trace.fieldHits.get(name) ?? 0) === 0) emptySelectors.push(`search.fields.${name}`);
        }
      }
    }
    return {
      login: trace.login,
      requests: trace.requests,
      rows: trace.rows,
      releases: releases.length,
      titles: releases.slice(0, 5).map((release) => release.title),
      emptySelectors,
      error,
    };
  }

  async #search(query: IndexerQuery, trace: Trace | null, signal?: AbortSignal): Promise<RawRelease[]> {
    const reused = this.#session !== null;
    try {
      return await this.#searchOnce(query, trace, signal);
    } catch (error) {
      // a session kept from an earlier search may have ended: sign in again, once
      if (!reused || !(error instanceof SessionEndedError)) throw error;
      this.#session = null;
      return this.#searchOnce(query, trace, signal);
    }
  }

  async #searchOnce(query: IndexerQuery, trace: Trace | null, signal?: AbortSignal): Promise<RawRelease[]> {
    let headers: Record<string, string>;
    try {
      headers = await this.#ensureLogin(trace, signal);
    } catch (error) {
      throw indexerRequestError(error, signal);
    }
    const siteCategories = this.#siteCategories(query);
    const ctx = this.#context(query, siteCategories);
    const search = this.definition.search;
    const own = this.#headers(search.headers, ctx);
    const cookie = joinCookies(own["cookie"], headers["cookie"]);
    const searchHeaders = { ...own, ...headers, ...(cookie ? { cookie } : {}) };
    const encoding = this.definition.encoding;
    // A path can hold the words themselves ("/search/dune%20part%20two"), where "+" is a plus sign;
    // behind a "?" both forms are a space.
    const encode: TemplateEncoder = (value) => encodeQueryValue(value, encoding).replace(/\+/g, "%20");
    const inverted = (path: (typeof search.paths)[number]) => path.categories?.map(String).includes("!") ?? false;
    const paths = search.paths.filter((path) => {
      if (!path.categories?.length) return true;
      // no category asked for: a path for "everything but these" already covers the others
      if (siteCategories.length === 0) return inverted(path) || !search.paths.some(inverted);
      const listed = new Set(path.categories.map(String));
      return siteCategories.some((category) => listed.has(category)) !== inverted(path);
    });

    const merged: RawRelease[] = [];
    const seen = new Set<string>();
    const asked = new Set<string>();
    const wholeWords = ctx.keywords !== "" && (search.rows.filters ?? []).some((filter) => filter.name === "andmatch");
    for (const path of paths) {
      const url = new URL(this.#render(path.path, ctx, encode), this.config.baseUrl);
      const templates: Record<string, string | number> = path.inheritinputs === false
        ? { ...(path.inputs ?? {}) }
        : { ...search.inputs, ...(path.inputs ?? {}) };
      const inputs: Record<string, string> = {};
      let raw = "";
      for (const [key, template] of Object.entries(templates)) {
        if (key === "$raw") raw = this.#render(String(template), ctx, encode).replace(/^[&?]+/, "").replace(/&+$/, "");
        else {
          const value = this.#render(String(template), ctx);
          if (value !== "" || search.allowEmptyInputs) inputs[key] = value;
        }
      }
      const form = [encodeForm(inputs, encoding), raw].filter(Boolean).join("&");
      const post = this.#render(path.method, ctx).trim().toLowerCase() === "post";
      const target = post || !form ? url.toString() : `${url.toString()}${url.search ? "&" : "?"}${form}`;
      const request = post ? `${target} ${form}` : target;
      if (asked.has(request)) continue;
      asked.add(request);

      let response: SafeResponse;
      try {
        response = await this.#request("search", target, post
          ? { method: "POST", headers: { ...searchHeaders, "content-type": "application/x-www-form-urlencoded" }, body: form }
          : { method: "GET", headers: searchHeaders }, trace, signal);
      } catch (err) {
        const status = errorStatus(err);
        if (status !== null && search.emptystatus?.includes(status)) continue;
        if (status === 401 && this.#session) throw new SessionEndedError();
        throw indexerRequestError(err, signal);
      }
      const responseText = decodeBody(response, encoding);

      const noResults = path.response?.noResultsMessage;
      if (noResults !== undefined && (noResults === "" ? responseText.trim() === "" : responseText.includes(noResults))) {
        continue;
      }
      if (this.#session?.["cookie"] && /<input[^>]+type=["']?password/i.test(responseText)) {
        throw new SessionEndedError();
      }
      const siteError = this.#matchedError(responseText, search.error, ctx);
      if (siteError) {
        throw new IndexerRequestError({ kind: "malformed", message: `site reported an error: ${siteError}` });
      }
      const responseType = path.response?.type ?? "html";
      const rows = this.#extractRows(responseText, responseType, ctx);
      if (trace) trace.rows += rows.length;
      for (const row of rows) {
        const release = this.#extractRelease(row, responseType, ctx, trace);
        if (!release || seen.has(release.guid)) continue;
        if (wholeWords && !titleHasAllWords(release.title, ctx.keywords)) continue;
        seen.add(release.guid);
        merged.push(release);
      }
    }
    return merged;
  }

  /**
   * Grab time: the site's own way from a release link to a torrent file or magnet. With
   * `download.selectors` the link is the release's page and each selector is tried until one
   * yields a file; with `download.infohash` the page names the hash. Every other link is fetched
   * with the login session.
   */
  async resolveDownload(link: string, signal?: AbortSignal): Promise<ResolvedDownload> {
    if (/^magnet:/i.test(link)) return { magnetUrl: link };
    const download = this.definition.download;
    const session = await this.#ensureLogin(null, signal);
    const ctx = this.#context({ mode: "search" });
    const headers = { ...this.#headers(download?.headers ?? this.definition.search.headers, ctx) };
    const siteHost = new URL(this.config.baseUrl).host;
    const headersFor = (url: string): Record<string, string> => {
      if (new URL(url).host !== siteHost) return headers["user-agent"] ? { "user-agent": headers["user-agent"] } : {};
      const cookie = joinCookies(headers["cookie"], session["cookie"]);
      return { ...headers, ...session, ...(cookie ? { cookie } : {}) };
    };
    if (!download?.selectors?.length && !download?.infohash) return this.#fetchFile(link, headersFor(link), signal);

    const page = await this.#request("download", link, { method: "GET", headers: headersFor(link) }, null, signal);
    if (isTorrentFile(page.body)) return { content: page.body };
    const $ = cheerio.load(decodeBody(page, this.definition.encoding));
    const root = { $, el: $.root().get(0) };
    let refused: string | null = null;
    for (const selector of download.selectors ?? []) {
      const found = this.#extractField(root, selector, "html", ctx)?.trim();
      if (!found) continue;
      if (/^magnet:/i.test(found)) return { magnetUrl: found };
      let target: string;
      try {
        target = new URL(found, page.url || link).toString();
      } catch {
        continue;
      }
      try {
        const file = await this.#fetchFile(target, headersFor(target), signal);
        if (!("rejected" in file)) return file;
        refused ??= file.rejected;
      } catch (error) {
        if (signal?.aborted) throw error;
        refused ??= `The release's download link did not answer (${error instanceof Error ? error.message : String(error)}).`;
      }
    }
    if (download.infohash) {
      const hash = this.#extractField(root, download.infohash.hash, "html", ctx);
      const title = download.infohash.title ? this.#extractField(root, download.infohash.title, "html", ctx) : null;
      const magnet = hash ? magnetFromHash(hash, title ?? "") : null;
      if (magnet) return { magnetUrl: magnet };
    }
    return { rejected: refused ?? "The release's page shows no download link; no torrent was added." };
  }

  async #fetchFile(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<ResolvedDownload> {
    const response = await this.#request("download", url, {
      method: "GET", headers, redirect: "capture-magnet", http: this.config.downloadHttp ?? this.http,
    }, null, signal);
    const location = response.headers["location"];
    if (response.statusCode >= 300 && response.statusCode < 400) {
      return typeof location === "string" && /^magnet:/i.test(location)
        ? { magnetUrl: location }
        : { rejected: "The site returned an empty redirect; no torrent was added." };
    }
    if (this.definition.protocol === "usenet" ? response.body.byteLength > 0 : isTorrentFile(response.body)) {
      return { content: response.body };
    }
    return { rejected: "The site answered with a page instead of a torrent file; no torrent was added." };
  }

  #extractRows(text: string, type: ResponseType, ctx: TemplateContext): Row[] {
    const { selector: template, remove, after, count } = this.definition.search.rows;
    const selector = this.#render(template, ctx);
    if (type === "json" || type === "xml") {
      let data: unknown;
      try {
        data =
          type === "json"
            ? JSON.parse(text)
            : new XMLParser({
                ignoreAttributes: false, attributeNamePrefix: "@_", parseTagValue: false,
              }).parse(text, true);
      } catch {
        throw new IndexerRequestError({
          kind: "malformed",
          message: `unparsable ${type} response`,
        });
      }
      const total = count ? jsonText(jsonPath(data, count.selector)) : null;
      if (total !== null && Number(total) === 0) return [];
      return jsonRows(data, selector);
    }
    const $ = cheerio.load(text);
    const found = $(selector).toArray();
    const rows = after
      ? found.filter((element, index) => {
          if (index % (after + 1) !== 0) return false;
          for (const next of found.slice(index + 1, index + 1 + after)) $(element).append($(next).contents());
          return true;
        })
      : found;
    return rows.map((el) => {
      if (remove) $(el).find(remove).remove();
      return { $, el };
    });
  }

  #extractField(
    row: Row,
    field: DefinitionField,
    type: ResponseType,
    ctx: TemplateContext,
    onSelectorMatch?: () => void
  ): string | null {
    if (field.text !== undefined) {
      return applyFilters(this.#render(String(field.text), ctx), field.filters ?? [], ctx);
    }
    let value: string | null = null;
    if (type === "json" || type === "xml") {
      value = jsonText(field.selector ? jsonPath(row, this.#render(field.selector, ctx)) : row);
      if (value !== null) onSelectorMatch?.();
      if (field.case && value !== null) {
        const hit = field.case[value] ?? field.case["*"];
        value = hit === undefined ? null : String(hit);
      }
    } else {
      const { $, el } = row as { $: cheerio.CheerioAPI; el: unknown };
      const scope = $(el as Parameters<typeof $>[0]);
      let node = scope;
      if (field.selector) {
        const rendered = this.#render(field.selector, ctx);
        const fromRoot = rendered.startsWith(":root");
        const selector = fromRoot ? rendered.slice(5).trim() : rendered;
        node = (fromRoot ? $.root().find(selector) : scope.find(selector)).first();
        // a selector may also describe the row itself
        if (node.length === 0 && !fromRoot && scope.is(selector)) node = scope;
      }
      if (node.length > 0) {
        onSelectorMatch?.();
        if (field.case) {
          const entry = Object.entries(field.case).find(
            ([selector]) => selector === "*" || node.is(selector) || node.find(selector).length > 0
          );
          value = entry ? String(entry[1]) : null;
        } else if (field.attribute) {
          value = node.attr(field.attribute) ?? null;
        } else if (field.remove) {
          const copy = node.clone();
          copy.find(field.remove).remove();
          value = copy.text();
        } else {
          value = node.text();
        }
      }
    }
    if (value == null) {
      if (field.default === undefined) return null;
      return applyFilters(this.#render(String(field.default), ctx), field.filters ?? [], ctx);
    }
    return applyFilters(value, field.filters ?? [], ctx);
  }

  #extractRelease(row: Row, type: ResponseType, base: TemplateContext, trace: Trace | null): RawRelease | null {
    const result: Record<string, string | null> = {};
    const ctx: TemplateContext = { ...base, result };
    // fields evaluate in declaration order so later templates can use {{ .Result.<earlier> }}
    for (const [key, field] of Object.entries(this.definition.search.fields)) {
      const value = this.#extractField(row, field, type, ctx, trace
        ? () => trace.fieldHits.set(key, (trace.fieldHits.get(key) ?? 0) + 1)
        : undefined);
      // "category|append" adds to what an earlier field of that name found
      const [name, modifier] = key.split("|") as [string, string | undefined];
      const earlier = modifier === "append" ? result[name] : null;
      result[name] = earlier && value ? `${earlier}${name === "category" ? "," : ""}${value}` : (value ?? earlier ?? null);
    }
    const get = (name: string): string | null => {
      const value = result[name];
      return value == null || value === "" ? null : value;
    };

    const title = get("title")?.trim();
    if (!title) return null;
    const details = get("details") ?? get("comments");
    const byPage = this.definition.download?.selectors?.length || this.definition.download?.infohash;
    const download = get("download") ?? (byPage ? details : null);
    const infohash = get("infohash")?.toLowerCase() ?? null;
    const magnet =
      get("magneturl") ??
      get("magnet") ??
      (download?.startsWith("magnet:") ? download : null) ??
      (infohash && !download && this.definition.type !== "private" ? magnetFromHash(infohash, title) : null);
    const sizeText = get("size");
    const resolved = (u: string | null): string | null => {
      if (!u) return null;
      try {
        return new URL(u, this.config.baseUrl).toString();
      } catch {
        return null;
      }
    };
    const flags: string[] = [];
    const downloadFactor = get("downloadvolumefactor");
    if (downloadFactor !== null && Number(downloadFactor) === 0) flags.push("freeleech");
    else if (downloadFactor !== null && Number(downloadFactor) === 0.5) flags.push("halfleech");

    return {
      protocol: this.definition.protocol,
      indexerId: this.config.indexerId,
      indexerName: this.config.indexerName,
      title,
      guid: resolved(details) ?? (download && !download.startsWith("magnet:") ? resolved(download) : download) ?? magnet ?? title,
      downloadUrl: magnet && download === magnet ? null : resolved(download),
      magnetUrl: magnet,
      infohash,
      sizeBytes: sizeText ? parseSize(sizeText) : null,
      publishDate: publishDate(get("date")),
      seeders: toNumber(get("seeders")),
      leechers: toNumber(get("leechers")),
      categories: this.#categories(get("category"), get("categorydesc")),
      flags,
    };
  }

  #categories(category: string | null, description: string | null): number[] {
    const out = new Set<number>();
    const mappings = this.definition.caps.categorymappings;
    for (const value of (category ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
      const mapping = mappings.find((m) => String(m.id) === value);
      const mapped = mapping ? mapCategory(mapping.cat) : mapCategory(value);
      if (mapped !== null) out.add(mapped);
    }
    if (description) {
      const mapping = mappings.find((m) => m.desc === description.trim());
      const mapped = mapping ? mapCategory(mapping.cat) : null;
      if (mapped !== null) out.add(mapped);
    }
    return [...out];
  }
}

/** Arguments may be templates themselves ("{{ if .Config.x }}…{{ end }}"). */
function filterArgs(filter: DefinitionFilter, ctx: TemplateContext | undefined): string[] {
  const args = filter.args == null ? [] : [filter.args].flat().map(String);
  return ctx ? args.map((arg) => renderTemplate(arg, ctx)) : args;
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function applyFilters(value: string, filters: DefinitionFilter[], ctx?: TemplateContext): string {
  let out = value;
  for (const filter of filters) {
    const args = filterArgs(filter, ctx);
    switch (filter.name) {
      case "replace":
        out = out.split(args[0] ?? "").join(args[1] ?? "");
        break;
      case "re_replace":
        out = definitionRegexReplace(args[0] ?? "", out, args[1] ?? "") ?? out;
        break;
      case "split": {
        const parts = out.split(args[0] ?? " ");
        const index = Number(args[1] ?? 0);
        out = (index < 0 ? parts[parts.length + index] : parts[index]) ?? "";
        break;
      }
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
        const match = definitionRegexExec(args[0] ?? "", out);
        out = match?.[1] ?? match?.[0] ?? "";
        break;
      }
      case "prepend":
        out = (args[0] ?? "") + out;
        break;
      case "append":
        out = out + (args[0] ?? "");
        break;
      case "dateparse":
      case "timeparse": {
        out = (args[0] ? parseLayout(out, args[0]) : null) ?? normalizePublishDate(out) ?? "";
        break;
      }
      case "timeago":
      case "reltime":
        out = parseTimeAgo(out) ?? "";
        break;
      case "fuzzytime":
        out = parseFuzzyTime(out) ?? "";
        break;
      case "urldecode":
        try {
          out = decodeURIComponent(out.replace(/\+/g, " "));
        } catch {
          // keep the value when it is not valid percent-encoding
        }
        break;
      case "urlencode":
        out = encodeURIComponent(out);
        break;
      case "htmldecode":
        out = out.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
          if (code[0] === "#") {
            const n = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : Number(code.slice(1));
            return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : entity;
          }
          return HTML_ENTITIES[code.toLowerCase()] ?? entity;
        });
        break;
      case "htmlencode":
        out = out.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
        break;
      case "diacritics":
        out = out.normalize("NFD").replace(/[̀-ͯ]/g, "");
        break;
      case "validate": {
        // keeps only the values the definition knows (genres); separators vary per site
        const known = new Map((args[0] ?? "").split(",").map((item) => [item.trim().toLowerCase(), item.trim()]));
        out = out
          .split(/[,/)(.;[\]"|:]+/)
          .map((item) => known.get(item.trim().toLowerCase().replace(/\s+/g, "-")) ?? known.get(item.trim().toLowerCase()))
          .filter((item): item is string => Boolean(item))
          .join(",");
        break;
      }
      case "validfilename":
        out = out.replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_");
        break;
      case "strdump":
        break;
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

/** Sites and JSON answers also give a date as seconds or milliseconds since 1970. */
function publishDate(value: string | null): string | null {
  const stamp = value?.trim() ?? "";
  if (/^\d{9,10}$/.test(stamp)) return new Date(Number(stamp) * 1000).toISOString();
  if (/^\d{13}$/.test(stamp)) return new Date(Number(stamp)).toISOString();
  return normalizePublishDate(value);
}

export function parseSize(text: string): number | null {
  const match = text.trim().match(/^([\d.,]+)\s*(?:(B|Bytes?)|([KMGT])(?:i?B)?)?$/i);
  if (!match) return null;
  const unit = match[3] ? `${match[3].toUpperCase()}B` : "B";
  const digits = match[1]!;
  // Preserve comma-grouped thousands. For scaled units also accept a decimal comma.
  const grouped = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(digits);
  const normalized = grouped ? digits.replaceAll(",", "") : unit === "B" ? digits : digits.replace(",", ".");
  if (unit === "B") return feedCount(normalized);
  if (!/^\d+(?:\.\d+)?$/.test(normalized)) return null;
  const value = Number(normalized);
  const multipliers: Record<string, number> = {
    KB: 1024,
    MB: 1024 ** 2,
    GB: 1024 ** 3,
    TB: 1024 ** 4,
  };
  return feedCount(Math.round(value * (multipliers[unit] ?? 1)));
}

function toNumber(text: string | null): number | null {
  if (text == null) return null;
  const digits = text.trim();
  return feedCount(/^\d{1,3}(?:[,\s]\d{3})+$/.test(digits) ? digits.replace(/[,\s]/g, "") : digits);
}

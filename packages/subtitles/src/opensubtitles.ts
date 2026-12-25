import { createHash } from "node:crypto";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import type { SubtitleProviderAdapter } from "./engine.js";
import type { SubtitleCandidate } from "./scoring.js";
import { providerReportedSubtitleLanguage } from "./languages.js";
import { MAX_SUBTITLE_BYTES } from "./sync.js";

/**
 * OpenSubtitles REST v1 adapter (donor knowledge: Api-Key header, /subtitles search,
 * /download with file_id). Extended over donor: language flags (forced/HI) from attributes,
 * moviehash matching, download-link resolution step.
 */
export const OPENSUBTITLES_DEFAULT_BASE_URL = "https://api.opensubtitles.com/api/v1";

/** An OpenSubtitles.com account; logging in raises the download quota above the anonymous one. */
export interface OpenSubtitlesAccount {
  username: string;
  password: string;
}

interface OpenSubtitlesSession {
  token: string;
  /** the API base this account must use (VIP accounts get their own host) */
  baseUrl: string;
  expiresAt: number;
}

/** A login token is reused until shortly before it expires (OpenSubtitles issues ~24 h tokens). */
const SESSION_FALLBACK_TTL_MS = 23 * 60 * 60 * 1000;
const SESSION_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

/**
 * Login sessions per account, shared by every adapter instance in the process: the runtime builds
 * fresh adapters for each sweep and manual search, and OpenSubtitles limits logins, so the token
 * and its base URL must outlive one adapter. Keyed by a hash of the API key and the account.
 */
export class OpenSubtitlesSessions {
  readonly #sessions = new Map<string, OpenSubtitlesSession>();
  readonly #pending = new Map<string, Promise<OpenSubtitlesSession>>();

  current(key: string, now: number): OpenSubtitlesSession | null {
    const session = this.#sessions.get(key);
    if (!session) return null;
    if (session.expiresAt <= now) {
      this.#sessions.delete(key);
      return null;
    }
    return session;
  }

  /** One login per account at a time: concurrent searches wait for the same login. */
  async login(key: string, run: () => Promise<OpenSubtitlesSession>): Promise<OpenSubtitlesSession> {
    const pending = this.#pending.get(key);
    if (pending) return pending;
    const attempt = run()
      .then((session) => {
        this.#sessions.set(key, session);
        return session;
      })
      .finally(() => this.#pending.delete(key));
    this.#pending.set(key, attempt);
    return attempt;
  }

  forget(key: string): void {
    this.#sessions.delete(key);
  }

  clear(): void {
    this.#sessions.clear();
    this.#pending.clear();
  }
}

export const openSubtitlesSessions = new OpenSubtitlesSessions();

/** The account's username or password was refused; searching with the API key alone still works. */
export class OpenSubtitlesLoginError extends Error {
  readonly code = "OPENSUBTITLES_LOGIN_FAILED";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "OpenSubtitlesLoginError";
  }
}

/** HTTP 406 on /download: the daily download quota of the key or account is used up. */
export class OpenSubtitlesQuotaError extends Error {
  readonly code = "OPENSUBTITLES_QUOTA_EXCEEDED";
  constructor(readonly resetsAt: string | null, accountConfigured: boolean) {
    super(
      `OpenSubtitles download quota reached${resetsAt ? `; it renews at ${resetsAt}` : " for today"}.` +
        (accountConfigured
          ? " A VIP account raises the quota."
          : " Add your OpenSubtitles username and password to use your account's quota.")
    );
    this.name = "OpenSubtitlesQuotaError";
  }
}

const statusOf = (err: unknown): number | undefined =>
  err instanceof HttpRequestError ? err.statusCode : undefined;

/**
 * The base URL a login names, accepted only on OpenSubtitles' own HTTPS hosts. Anything else keeps
 * the default: the response must not be able to send the API key and token somewhere else.
 */
export function openSubtitlesSessionBase(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return OPENSUBTITLES_DEFAULT_BASE_URL;
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  } catch {
    return OPENSUBTITLES_DEFAULT_BASE_URL;
  }
  const host = url.hostname.toLowerCase();
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443") ||
    !/^(?:[a-z0-9-]+\.)*opensubtitles\.com$/.test(host)
  )
    return OPENSUBTITLES_DEFAULT_BASE_URL;
  return `https://${host}/api/v1`;
}

/** The `exp` claim of a JWT token, in epoch ms, when the token carries one. */
function tokenExpiry(token: string): number | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" && Number.isFinite(claims.exp) ? claims.exp * 1000 : null;
  } catch {
    return null;
  }
}

/** The reset moment from a 406 body, when OpenSubtitles names one. */
function quotaResetsAt(err: unknown): string | null {
  const excerpt = err instanceof HttpRequestError ? err.bodyExcerpt : undefined;
  if (!excerpt) return null;
  try {
    const body = JSON.parse(excerpt) as { reset_time_utc?: unknown };
    return typeof body.reset_time_utc === "string" && Number.isFinite(Date.parse(body.reset_time_utc))
      ? new Date(body.reset_time_utc).toISOString()
      : null;
  } catch {
    return null;
  }
}

export class OpenSubtitlesAdapter implements SubtitleProviderAdapter {
  readonly key = "opensubtitles";

  constructor(
    private readonly http: HttpRequester,
    private readonly config: {
      apiKey: string;
      baseUrl?: string;
      /** optional account: its login token raises the download quota */
      account?: OpenSubtitlesAccount | null;
      sessions?: OpenSubtitlesSessions;
      now?: () => number;
    },
    /**
     * Temporary download links are provider-controlled data. Keeping this separable from the API
     * client makes the public-only egress boundary explicit at the runtime composition point.
     */
    private readonly downloadHttp: HttpRequester = http
  ) {}

  #base(): string {
    return this.config.baseUrl ?? OPENSUBTITLES_DEFAULT_BASE_URL;
  }

  #account(): OpenSubtitlesAccount | null {
    const account = this.config.account;
    return account && account.username && account.password ? account : null;
  }

  #sessionKey(account: OpenSubtitlesAccount): string {
    return createHash("sha256")
      .update(JSON.stringify([this.#base(), this.config.apiKey, account.username, account.password]))
      .digest("hex");
  }

  #sessions(): OpenSubtitlesSessions {
    return this.config.sessions ?? openSubtitlesSessions;
  }

  #now(): number {
    return this.config.now?.() ?? Date.now();
  }

  /** POST /login with the account; the token and the account's base URL are cached until expiry. */
  async #login(account: OpenSubtitlesAccount): Promise<OpenSubtitlesSession> {
    let res: Awaited<ReturnType<HttpRequester["request"]>>;
    try {
      res = await this.http.request(`${this.#base()}/login`, {
        method: "POST",
        headers: {
          "api-key": this.config.apiKey,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ username: account.username, password: account.password }),
      });
    } catch (err) {
      const status = statusOf(err);
      if (status === 400 || status === 401 || status === 403)
        throw new OpenSubtitlesLoginError(
          "OpenSubtitles refused the account's username or password; check them in the provider settings.",
          { cause: err }
        );
      throw err;
    }
    const body = res.json() as { token?: unknown; base_url?: unknown };
    if (typeof body.token !== "string" || !body.token)
      throw new OpenSubtitlesLoginError("OpenSubtitles accepted the login but returned no token.");
    const now = this.#now();
    const exp = tokenExpiry(body.token);
    const expiresAt = Math.min(exp ?? now + SESSION_FALLBACK_TTL_MS, now + SESSION_MAX_TTL_MS) -
      SESSION_EXPIRY_MARGIN_MS;
    return { token: body.token, baseUrl: openSubtitlesSessionBase(body.base_url), expiresAt };
  }

  async #session(fresh = false): Promise<OpenSubtitlesSession | null> {
    const account = this.#account();
    if (!account) return null;
    const key = this.#sessionKey(account);
    const sessions = this.#sessions();
    if (fresh) sessions.forget(key);
    else {
      const current = sessions.current(key, this.#now());
      if (current) return current;
    }
    return sessions.login(key, () => this.#login(account));
  }

  /**
   * Runs one API call with the account's token when an account is configured. A 401 means the
   * token ended early: log in once more and retry the call once.
   */
  async #call<T>(work: (base: string, headers: Record<string, string>) => Promise<T>): Promise<T> {
    const headersFor = (session: OpenSubtitlesSession | null): Record<string, string> => ({
      "api-key": this.config.apiKey,
      accept: "application/json",
      ...(session ? { authorization: `Bearer ${session.token}` } : {}),
    });
    const session = await this.#session();
    try {
      return await work(session?.baseUrl ?? this.#base(), headersFor(session));
    } catch (err) {
      if (!session || statusOf(err) !== 401) throw err;
      const renewed = await this.#session(true);
      return work(renewed?.baseUrl ?? this.#base(), headersFor(renewed));
    }
  }

  async search(query: {
    mediaTitle: string;
    season?: number;
    episode?: number;
    languages: string[];
    fileHash?: string;
  }): Promise<Omit<SubtitleCandidate, "provider" | "providerPriority">[]> {
    const fileHash =
      typeof query.fileHash === "string" && /^[a-f0-9]{16}$/i.test(query.fileHash)
        ? query.fileHash
        : null;
    const res = await this.#call((base, headers) => {
      const url = new URL(`${base}/subtitles`);
      url.searchParams.set("query", query.mediaTitle);
      url.searchParams.set("languages", query.languages.join(","));
      if (query.season != null) url.searchParams.set("season_number", String(query.season));
      if (query.episode != null) url.searchParams.set("episode_number", String(query.episode));
      if (fileHash) url.searchParams.set("moviehash", fileHash);
      return this.http.request(url.toString(), { headers });
    });
    const body = res.json() as {
      data?: {
        attributes?: {
          language?: string;
          release?: string;
          hearing_impaired?: boolean;
          foreign_parts_only?: boolean;
          moviehash_match?: boolean;
          files?: { file_id?: number }[];
        };
      }[];
    };
    return (body.data ?? [])
      .filter((d) => d.attributes?.files?.[0]?.file_id != null)
      .flatMap((d) => {
        const language = providerReportedSubtitleLanguage(d.attributes!.language);
        if (!language) return [];
        return [
          {
            language,
            forced: d.attributes!.foreign_parts_only === true,
            hearingImpaired: d.attributes!.hearing_impaired === true,
            releaseName: d.attributes!.release ?? query.mediaTitle,
            format: "srt",
            hashMatch: fileHash !== null && d.attributes!.moviehash_match === true,
            downloadRef: String(d.attributes!.files![0]!.file_id),
          },
        ];
      });
  }

  async download(downloadRef: string): Promise<Uint8Array> {
    // step 1: exchange file_id for a temporary download link (counts against the daily quota)
    let linkRes: Awaited<ReturnType<HttpRequester["request"]>>;
    try {
      linkRes = await this.#call((base, headers) =>
        this.http.request(`${base}/download`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ file_id: Number(downloadRef) }),
        })
      );
    } catch (err) {
      if (statusOf(err) === 406) throw new OpenSubtitlesQuotaError(quotaResetsAt(err), this.#account() !== null);
      throw err;
    }
    const link = (linkRes.json() as { link?: string }).link;
    if (!link) throw new Error("OpenSubtitles download link missing");
    const fileRes = await this.downloadHttp.request(link, { maxResponseBytes: MAX_SUBTITLE_BYTES });
    return fileRes.body;
  }
}

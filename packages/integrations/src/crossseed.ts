import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { healthFrom, type IntegrationHealth } from "./types.js";

export interface CrossSeedSettings {
  /** cross-seed daemon base URL, e.g. http://cross-seed:2468 */
  url: string;
  /** cross-seed API key (`cross-seed api-key`), sent as the X-Api-Key header */
  apiKey?: string;
}

export type CrossSeedNotifyOutcome = "queued" | "rejected" | "unauthorized";

const INFOHASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

/**
 * cross-seed daemon adapter (optional). Contract (cross-seed.org/docs/reference/api, v6):
 * `GET /api/ping` answers 200 without authentication; `POST /api/webhook` takes `infoHash` (or
 * `path`) as form fields, authenticates with the `X-Api-Key` header and answers 204 when the
 * search is queued. Mediarr only ever sends the infohash of a torrent it grabbed itself, so
 * cross-seed searches for that exact torrent and never receives a library path.
 */
export class CrossSeedClient {
  constructor(
    private readonly http: SafeHttpClient,
    private readonly settings: CrossSeedSettings
  ) {}

  #url(path: string): string {
    return this.settings.url.replace(/\/+$/, "") + path;
  }

  #headers(): Record<string, string> {
    const key = this.settings.apiKey;
    if (key && /[\u0000-\u001f\u007f]/.test(key))
      throw new Error("cross-seed API key contains invalid characters");
    return key ? { "x-api-key": key } : {};
  }

  /** Reachability only: cross-seed has no read-only authenticated endpoint, so the API key is
   * proven by the first notification (an unauthorized answer is then recorded on that delivery). */
  async test(): Promise<IntegrationHealth> {
    try {
      await this.http.request(this.#url("/api/ping"));
    } catch (err) {
      return healthFrom(false, `unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    return healthFrom(
      true,
      this.settings.apiKey ? undefined : "reachable; no API key configured, notifications will be refused"
    );
  }

  /** Ask cross-seed to search for cross-seeds of one completed torrent. Throws on transport or
   * server errors (so the outbox retries); a 4xx answer is a definitive outcome, never retried. */
  async notifyCompleted(infoHash: string): Promise<CrossSeedNotifyOutcome> {
    if (!INFOHASH.test(infoHash)) throw new Error("cross-seed notification needs a torrent infohash");
    try {
      await this.http.request(this.#url("/api/webhook"), {
        method: "POST",
        headers: { ...this.#headers(), "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ infoHash: infoHash.toLowerCase() }).toString(),
      });
      return "queued";
    } catch (err) {
      if (err instanceof HttpRequestError && (err.statusCode === 401 || err.statusCode === 403))
        return "unauthorized";
      if (err instanceof HttpRequestError && err.statusCode !== undefined && err.statusCode >= 400 && err.statusCode < 500)
        return "rejected";
      throw err;
    }
  }
}

import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { healthFrom, type IntegrationHealth } from "./types.js";

export interface SeerrSettings {
  url: string;
  apiKey: string;
}

/**
 * Direct Seerr (Overseerr/Jellyseerr) connector: connectivity/version diagnostics and request
 * reconciliation reads. Auth is the Seerr API key via `X-Api-Key`. Mediarr never replaces the
 * Seerr portal — this adapter only diagnoses and links.
 */
export class SeerrClient {
  constructor(
    private readonly http: SafeHttpClient,
    private readonly settings: SeerrSettings
  ) {}

  #url(path: string): string {
    return this.settings.url.replace(/\/+$/, "") + path;
  }

  #headers(): Record<string, string> {
    return { "X-Api-Key": this.settings.apiKey, accept: "application/json" };
  }

  /** Two-stage test: /api/v1/status proves reachability+version (unauthenticated), then an
   * authenticated read proves the API key. */
  async test(): Promise<IntegrationHealth> {
    let version: string | undefined;
    try {
      const res = await this.http.request(this.#url("/api/v1/status"));
      const body = res.json() as { version?: string };
      version = body.version;
    } catch (err) {
      return healthFrom(false, `unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await this.http.request(this.#url("/api/v1/user?take=1"), { headers: this.#headers() });
      return healthFrom(true, undefined, version);
    } catch (err) {
      if (err instanceof HttpRequestError && (err.statusCode === 401 || err.statusCode === 403)) {
        return healthFrom(false, "reachable but API key rejected", version);
      }
      return healthFrom(false, err instanceof Error ? err.message : String(err), version);
    }
  }

  /** Recent requests for reconciliation views (read-only). */
  async recentRequests(take = 20): Promise<unknown[]> {
    const res = await this.http.request(
      this.#url(`/api/v1/request?take=${take}&sort=added&sortDirection=desc`),
      { headers: this.#headers() }
    );
    const body = res.json() as { results?: unknown[] };
    return body.results ?? [];
  }
}

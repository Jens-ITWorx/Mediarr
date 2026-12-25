import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { healthFrom, type IntegrationHealth } from "./types.js";

/**
 * RomM (optional): a self-hosted ROM library and player. Mediarr keeps the files; RomM reads the
 * same platform folders. After Mediarr registers games, it asks RomM to rescan those platforms.
 *
 * Contract evidence (rommapp/romm master, 2026-12): `GET /api/heartbeat` (public, carries the
 * version), `GET /api/platforms` (id, slug, fs_slug, name), `POST /api/tasks/scan` with a
 * `ScanPayload` body (`platforms: number[]`; the scan type defaults to a quick scan) answering
 * 202, 409 while another library scan runs and 503 when no scan worker listens. Both need the
 * `tasks.run`/`platforms.read` scopes. Older RomM versions start scans only over their socket.io
 * "scan" event; Mediarr does not speak that socket and reports such a version as not supporting
 * the handoff instead of pretending a scan started.
 *
 * Authentication: a RomM client API token as `Authorization: Bearer`, or a user name and password
 * as HTTP Basic. Neither value is ever put in a URL or an error message.
 */
export interface RommSettings {
  url: string;
  /** RomM client API token (Bearer). Preferred over user name and password. */
  apiKey?: string;
  username?: string;
  password?: string;
}

export interface RommPlatform {
  id: number;
  /** The platform's folder name in RomM's library ("ps", "gba"). */
  fsSlug: string;
  name: string;
}

export type RommScanOutcome =
  | { state: "started"; taskId: string | null }
  | { state: "busy" }
  | { state: "no-worker" }
  | { state: "unsupported" };

const CONTROL = /[\u0000-\u001f\u007f]/;

export class RommClient {
  constructor(
    private readonly http: SafeHttpClient,
    private readonly settings: RommSettings
  ) {}

  #url(path: string): string {
    return this.settings.url.replace(/\/+$/, "") + path;
  }

  #headers(): Record<string, string> {
    const { apiKey, username, password } = this.settings;
    if (apiKey) {
      if (CONTROL.test(apiKey)) throw new Error("RomM API token contains invalid characters");
      return { authorization: `Bearer ${apiKey}`, accept: "application/json" };
    }
    if (username && password) {
      if (CONTROL.test(username) || CONTROL.test(password) || username.includes(":"))
        throw new Error("RomM user name or password contains invalid characters");
      const basic = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
      return { authorization: `Basic ${basic}`, accept: "application/json" };
    }
    throw new Error("RomM needs an API token, or a user name and password");
  }

  async test(): Promise<IntegrationHealth> {
    let version: string | undefined;
    try {
      const res = await this.http.request(this.#url("/api/heartbeat"), {
        headers: { accept: "application/json" },
      });
      const body = res.json() as { SYSTEM?: { VERSION?: unknown } } | null;
      if (typeof body?.SYSTEM?.VERSION === "string") version = body.SYSTEM.VERSION;
    } catch (err) {
      return healthFrom(false, `unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      await this.platforms();
    } catch (err) {
      if (err instanceof HttpRequestError && (err.statusCode === 401 || err.statusCode === 403))
        return healthFrom(false, "reachable, but RomM rejected the token or user name and password", version);
      return healthFrom(false, err instanceof Error ? err.message : String(err), version);
    }
    return healthFrom(true, undefined, version);
  }

  async platforms(): Promise<RommPlatform[]> {
    const res = await this.http.request(this.#url("/api/platforms"), { headers: this.#headers() });
    const body = res.json();
    if (!Array.isArray(body)) throw new Error("RomM returned an unexpected platform list");
    return body.flatMap((raw) => {
      const row = (raw ?? {}) as { id?: unknown; fs_slug?: unknown; slug?: unknown; name?: unknown };
      if (typeof row.id !== "number" || typeof row.fs_slug !== "string") return [];
      return [
        {
          id: row.id,
          fsSlug: row.fs_slug,
          name: typeof row.name === "string" ? row.name : row.fs_slug,
        },
      ];
    });
  }

  /** Asks RomM for a quick scan of these platforms (RomM ids). Never a whole-library scan. */
  async scanPlatforms(platformIds: number[]): Promise<RommScanOutcome> {
    if (!platformIds.length) throw new Error("RomM scan needs at least one platform");
    try {
      const res = await this.http.request(this.#url("/api/tasks/scan"), {
        method: "POST",
        headers: { ...this.#headers(), "content-type": "application/json" },
        body: JSON.stringify({ platforms: platformIds }),
      });
      let taskId: string | null = null;
      try {
        const body = res.json() as { task_id?: unknown } | null;
        if (typeof body?.task_id === "string") taskId = body.task_id;
      } catch {
        // the scan was accepted; a body Mediarr cannot read does not undo that
      }
      return { state: "started", taskId };
    } catch (err) {
      if (err instanceof HttpRequestError) {
        if (err.statusCode === 409) return { state: "busy" };
        if (err.statusCode === 503) return { state: "no-worker" };
        if (err.statusCode === 404 || err.statusCode === 405) return { state: "unsupported" };
      }
      throw err;
    }
  }
}

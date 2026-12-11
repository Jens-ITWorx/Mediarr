import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { healthFrom, type IntegrationHealth } from "./types.js";

export interface TdarrSettings {
  url: string;
  /** Optional Tdarr V3 API key, resolved through the integration credential settings. */
  apiKey?: string;
  /** Tdarr library dbID used for scan-files triggers (optional; from the Tdarr Libraries UI) */
  libraryId?: string;
  /**
   * Secondary representations (TODO 49): a dedicated Tdarr library converting folder-to-folder.
   * Mediarr stages a hardlink of the primary file under `stageDir/<id>/` (Tdarr sees it under
   * `tdarrStageDir`) and imports Tdarr's output from `outputDir/<id>/` into `slotKey`.
   */
  secondary?: TdarrSecondarySettings;
}

export interface TdarrSecondarySettings {
  libraryId: string;
  slotKey: string;
  stageDir: string;
  tdarrStageDir: string;
  outputDir: string;
  /** also request versions automatically for movies whose slot is empty */
  auto?: boolean;
}

/** Library settings as Tdarr reports them (only the fields Mediarr checks). */
export interface TdarrLibrarySummary {
  id: string;
  name: string;
  folder: string;
  output: string | null;
  folderToFolderConversion: boolean;
}

export interface TdarrNodeSummary {
  id: string;
  name: string;
  workers: number;
}

/**
 * Tdarr server adapter (Mediarr never transcodes — TDARR_AND_EXTERNALS boundary).
 * Contract evidence 2026-08-24: GET /api/v2/status, GET /api/v2/get-nodes,
 * POST /api/v2/cruddb (StatisticsJSONDB getById "statistics"), POST /api/v2/scan-files
 * (docs.tdarr.io/docs/api, tdarr.readme.io, Tdarr GH issues #500/#560/#824). Responses are
 * parsed tolerantly — Tdarr's API is thinly documented and shapes drift between versions.
 */
export class TdarrClient {
  constructor(
    private readonly http: SafeHttpClient,
    private readonly settings: TdarrSettings
  ) {}

  #url(path: string): string {
    return this.settings.url.replace(/\/+$/, "") + path;
  }

  #headers(): Record<string, string> {
    const key = this.settings.apiKey;
    if (key && /[\u0000-\u001f\u007f]/.test(key))
      throw new Error("Tdarr API key contains invalid characters");
    return key ? { "x-api-key": key } : {};
  }

  async test(): Promise<IntegrationHealth> {
    try {
      await this.http.request(this.#url("/api/v2/status"), { headers: this.#headers() });
    } catch (err) {
      return healthFrom(false, `unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
    let version: string | undefined;
    try {
      const stats = await this.statistics();
      if (stats && typeof stats === "object" && "tdarrVersion" in stats) {
        version = String((stats as { tdarrVersion?: unknown }).tdarrVersion ?? "");
      }
    } catch (err) {
      if (err instanceof HttpRequestError && (err.statusCode === 401 || err.statusCode === 403))
        return healthFrom(false, "reachable but API key required or rejected");
      // statistics are best-effort; status already proved reachability
    }
    return healthFrom(true, undefined, version);
  }

  async statistics(): Promise<unknown> {
    const res = await this.http.request(this.#url("/api/v2/cruddb"), {
      method: "POST",
      headers: { ...this.#headers(), "content-type": "application/json" },
      body: JSON.stringify({
        data: { collection: "StatisticsJSONDB", mode: "getById", docID: "statistics" },
      }),
    });
    return res.json();
  }

  async nodes(): Promise<TdarrNodeSummary[]> {
    const res = await this.http.request(this.#url("/api/v2/get-nodes"), {
      headers: this.#headers(),
    });
    const body = res.json();
    if (!body || typeof body !== "object") return [];
    return Object.entries(body as Record<string, unknown>).map(([id, raw]) => {
      const node = (raw ?? {}) as { nodeName?: unknown; workers?: unknown };
      return {
        id,
        name: typeof node.nodeName === "string" ? node.nodeName : id,
        workers:
          node.workers && typeof node.workers === "object"
            ? Object.keys(node.workers as object).length
            : 0,
      };
    });
  }

  /** Asks Tdarr to (re)scan specific files — the post-import handoff. */
  async requestScan(paths: string[]): Promise<void> {
    await this.http.request(this.#url("/api/v2/scan-files"), {
      method: "POST",
      headers: { ...this.#headers(), "content-type": "application/json" },
      body: JSON.stringify({
        data: {
          scanConfig: {
            dbID: this.settings.libraryId ?? "",
            arrayOrPath: paths,
            mode: "scanFolderWatcher",
          },
        },
      }),
    });
  }

  /** Ask Tdarr to scan specific files into ONE named library (secondary-representation staging). */
  async requestScanIn(libraryId: string, paths: string[]): Promise<void> {
    await this.http.request(this.#url("/api/v2/scan-files"), {
      method: "POST",
      headers: { ...this.#headers(), "content-type": "application/json" },
      body: JSON.stringify({
        data: { scanConfig: { dbID: libraryId, arrayOrPath: paths, mode: "scanFolderWatcher" } },
      }),
    });
  }

  /** Read-only library list (to verify a secondary library converts folder-to-folder). */
  async libraries(): Promise<TdarrLibrarySummary[]> {
    const res = await this.http.request(this.#url("/api/v2/cruddb"), {
      method: "POST",
      headers: { ...this.#headers(), "content-type": "application/json" },
      body: JSON.stringify({ data: { collection: "LibrarySettingsJSONDB", mode: "getAll" } }),
    });
    const body = res.json();
    if (!Array.isArray(body)) return [];
    return body.flatMap((raw): TdarrLibrarySummary[] => {
      const lib = (raw ?? {}) as Record<string, unknown>;
      if (typeof lib._id !== "string") return [];
      return [
        {
          id: lib._id,
          name: typeof lib.name === "string" ? lib.name : lib._id,
          folder: typeof lib.folder === "string" ? lib.folder : "",
          output: typeof lib.output === "string" ? lib.output : null,
          folderToFolderConversion: lib.folderToFolderConversion === true,
        },
      ];
    });
  }
}

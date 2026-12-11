import type { HttpRequester } from "@mediarr/networking";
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

export class OpenSubtitlesAdapter implements SubtitleProviderAdapter {
  readonly key = "opensubtitles";

  constructor(
    private readonly http: HttpRequester,
    private readonly config: { apiKey: string; baseUrl?: string },
    /**
     * Temporary download links are provider-controlled data. Keeping this separable from the API
     * client makes the public-only egress boundary explicit at the runtime composition point.
     */
    private readonly downloadHttp: HttpRequester = http
  ) {}

  #base(): string {
    return this.config.baseUrl ?? OPENSUBTITLES_DEFAULT_BASE_URL;
  }

  async search(query: {
    mediaTitle: string;
    season?: number;
    episode?: number;
    languages: string[];
    fileHash?: string;
  }): Promise<Omit<SubtitleCandidate, "provider" | "providerPriority">[]> {
    const url = new URL(`${this.#base()}/subtitles`);
    url.searchParams.set("query", query.mediaTitle);
    url.searchParams.set("languages", query.languages.join(","));
    if (query.season != null) url.searchParams.set("season_number", String(query.season));
    if (query.episode != null) url.searchParams.set("episode_number", String(query.episode));
    const fileHash =
      typeof query.fileHash === "string" && /^[a-f0-9]{16}$/i.test(query.fileHash)
        ? query.fileHash
        : null;
    if (fileHash) url.searchParams.set("moviehash", fileHash);

    const res = await this.http.request(url.toString(), {
      headers: { "api-key": this.config.apiKey, accept: "application/json" },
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
    // step 1: exchange file_id for a temporary download link
    const linkRes = await this.http.request(`${this.#base()}/download`, {
      method: "POST",
      headers: {
        "api-key": this.config.apiKey,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ file_id: Number(downloadRef) }),
    });
    const link = (linkRes.json() as { link?: string }).link;
    if (!link) throw new Error("OpenSubtitles download link missing");
    const fileRes = await this.downloadHttp.request(link, { maxResponseBytes: MAX_SUBTITLE_BYTES });
    return fileRes.body;
  }
}

import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import type { SubtitleProviderAdapter } from "./engine.js";
import type { SubtitleCandidate } from "./scoring.js";
import { providerReportedSubtitleLanguage } from "./languages.js";
import { MAX_SUBTITLE_BYTES } from "./sync.js";

/**
 * Gestdown adapter — a keyless proxy in front of Addic7ed/SuperSubtitles (§31).
 *
 * Contract verified against the published OpenAPI documentation (gestdown.readme.io) rather than
 * reconstructed from memory:
 *   GET /shows/search/{query}                                   -> { shows: [{ id, name }] }
 *   GET /subtitles/get/{showId}/{season}/{episode}/{language}   -> { matchingSubtitles: [...] }
 *   GET /subtitles/download/{subtitleId}                        -> subtitle file bytes
 *
 * Two upstream behaviors matter and are handled explicitly:
 *  - **423** means "this show's data is refreshing, come back" — a retry-later, NOT a failure. It is
 *    treated as an empty result, so the engine does not throttle a provider that is working correctly.
 *  - **429** is a real rate limit and IS rethrown, so the engine's adaptive throttle backs off.
 *
 * The provider is episodes-only by declaration (see the descriptor): Addic7ed is a TV community, and
 * pretending to serve movies would produce confident nonsense.
 */

interface GestdownShow {
  id?: string;
  name?: string;
}
interface GestdownSubtitle {
  subtitleId?: string;
  version?: string;
  completed?: boolean;
  hearingImpaired?: boolean;
  corrected?: boolean;
  hd?: boolean;
  downloadUri?: string;
  language?: string;
  release?: string | null;
}

export class GestdownUnavailableError extends Error {
  constructor(readonly status: number) {
    super(`gestdown responded ${status}`);
    this.name = "GestdownUnavailableError";
  }
}

/** The SafeHttpClient throws on >= 400, so upstream status handling happens here. */
function statusOf(err: unknown): number | undefined {
  return err instanceof HttpRequestError ? err.statusCode : undefined;
}

export const GESTDOWN_DEFAULT_BASE_URL = "https://api.gestdown.info";

export class GestdownAdapter implements SubtitleProviderAdapter {
  readonly key = "gestdown";

  constructor(
    private readonly http: HttpRequester,
    private readonly config: { baseUrl?: string } = {}
  ) {}

  #base(): string {
    return this.config.baseUrl ?? GESTDOWN_DEFAULT_BASE_URL;
  }

  async search(query: {
    mediaTitle: string;
    season?: number;
    episode?: number;
    languages: string[];
    fileHash?: string;
  }): Promise<Omit<SubtitleCandidate, "provider" | "providerPriority">[]> {
    // Episodes only — without a season/episode there is nothing this provider can answer.
    if (query.season == null || query.episode == null) return [];
    // The show search requires at least three characters upstream; asking anyway just wastes a call.
    if (query.mediaTitle.trim().length < 3) return [];

    const showId = await this.#resolveShowId(query.mediaTitle);
    if (!showId) return [];

    const out: Omit<SubtitleCandidate, "provider" | "providerPriority">[] = [];
    for (const language of query.languages) {
      const url = `${this.#base()}/subtitles/get/${encodeURIComponent(showId)}/${query.season}/${query.episode}/${encodeURIComponent(language)}`;
      let body: { matchingSubtitles?: GestdownSubtitle[] };
      try {
        const res = await this.http.request(url, { headers: { accept: "application/json" } });
        body = res.json() as { matchingSubtitles?: GestdownSubtitle[] };
      } catch (err) {
        const status = statusOf(err);
        if (status === 429) throw new GestdownUnavailableError(429);
        // 423 = the show is refreshing upstream; 404 = nothing for this episode/language. Neither is
        // a provider fault, so neither may trip the engine's failure throttle.
        if (status === 423 || status === 404) continue;
        throw err;
      }

      for (const sub of body.matchingSubtitles ?? []) {
        if (!sub.subtitleId) continue;
        const actualLanguage = providerReportedSubtitleLanguage(sub.language);
        if (!actualLanguage) continue;
        // `version` is Addic7ed's release string; `release` is populated for SuperSubtitles only.
        const releaseName = sub.release ?? sub.version ?? query.mediaTitle;
        out.push({
          language: actualLanguage,
          // Addic7ed does not model a forced/foreign-parts-only flag; claiming otherwise would be
          // inventing evidence, so it is reported as false and the descriptor says so.
          forced: false,
          hearingImpaired: sub.hearingImpaired === true,
          releaseName,
          format: "srt",
          hashMatch: false,
          downloadRef: sub.subtitleId,
        });
      }
    }
    return out;
  }

  async #resolveShowId(title: string): Promise<string | null> {
    const url = `${this.#base()}/shows/search/${encodeURIComponent(title)}`;
    let body: { shows?: GestdownShow[] };
    try {
      const res = await this.http.request(url, { headers: { accept: "application/json" } });
      body = res.json() as { shows?: GestdownShow[] };
    } catch (err) {
      const status = statusOf(err);
      if (status === 429) throw new GestdownUnavailableError(429);
      if (status === 404 || status === 423) return null;
      throw err;
    }
    const shows = body.shows ?? [];
    if (shows.length === 0) return null;

    // Prefer an exact (case-insensitive) title match over the first result: upstream search is fuzzy,
    // and silently taking result[0] is how a subtitle for the wrong show gets written next to a file.
    const wanted = title.trim().toLowerCase();
    const exact = [
      ...new Set(
        shows
          .filter((s) => (s.name ?? "").trim().toLowerCase() === wanted)
          .map((show) => show.id)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      ),
    ];
    // A first fuzzy hit can identify a different adaptation or regional series. Ambiguity is
    // not release evidence and must never choose a show merely because the provider listed it first.
    return exact.length === 1 ? exact[0]! : null;
  }

  async download(downloadRef: string): Promise<Uint8Array> {
    try {
      const res = await this.http.request(
        `${this.#base()}/subtitles/download/${encodeURIComponent(downloadRef)}`,
        { maxResponseBytes: MAX_SUBTITLE_BYTES }
      );
      return res.body;
    } catch (err) {
      const status = statusOf(err);
      if (status !== undefined) throw new GestdownUnavailableError(status);
      throw err;
    }
  }
}

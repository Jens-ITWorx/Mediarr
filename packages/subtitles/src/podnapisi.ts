import { inflateRawSync } from "node:zlib";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import type { SubtitleProviderAdapter } from "./engine.js";
import type { SubtitleCandidate } from "./scoring.js";
import { providerReportedSubtitleLanguage } from "./languages.js";
import { MAX_SUBTITLE_BYTES } from "./sync.js";

/**
 * Podnapisi adapter (master TODO 181) — a keyless, long-running subtitle catalogue for movies and
 * episodes. Contract as used by the maintained subliminal provider:
 *   GET /subtitles/search/advanced?keywords&language&movie_type[&seasons&episodes][&year][&page]
 *       (Accept: application/json) -> { data: [{ id, language, flags, releases, custom_releases,
 *       movie: { title, year, episode_info } }], page, all_pages }
 *   GET /subtitles/{id}/download?container=zip -> a ZIP holding exactly one subtitle file
 *
 * Search is title-based (no hash), so candidates never claim a hash match. Episode results are
 * kept only when the provider's own episode_info matches the asked season/episode.
 */

interface PodnapisiItem {
  id?: string;
  language?: string;
  flags?: string[];
  releases?: string[];
  custom_releases?: string[];
  movie?: {
    title?: string;
    year?: number | null;
    episode_info?: { season?: number; episode?: number } | null;
  };
}
interface PodnapisiPage {
  data?: PodnapisiItem[];
  page?: number;
  all_pages?: number;
}

/** At most this many result pages per language: a fuzzy title search must not crawl the catalogue. */
const MAX_PAGES = 3;

export class PodnapisiUnavailableError extends Error {
  constructor(readonly status: number) {
    super(`podnapisi responded ${status}`);
    this.name = "PodnapisiUnavailableError";
  }
}

function statusOf(err: unknown): number | undefined {
  return err instanceof HttpRequestError ? err.statusCode : undefined;
}

export class PodnapisiArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PodnapisiArchiveError";
  }
}

/**
 * Read the single file of a small ZIP (stored or deflated). Bounded: the archive must list exactly
 * one entry, and the inflated output may not exceed the subtitle size limit.
 */
export function singleZipEntry(zip: Uint8Array, maxBytes = MAX_SUBTITLE_BYTES): Uint8Array {
  const bytes = Buffer.from(zip.buffer, zip.byteOffset, zip.byteLength);
  // end-of-central-directory: 22 bytes plus an optional comment of up to 65,535 bytes
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--)
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  if (eocd < 0) throw new PodnapisiArchiveError("download is not a ZIP archive");
  if (bytes.readUInt16LE(eocd + 10) !== 1)
    throw new PodnapisiArchiveError("download must hold exactly one subtitle file");
  const central = bytes.readUInt32LE(eocd + 16);
  if (central + 46 > bytes.length || bytes.readUInt32LE(central) !== 0x02014b50)
    throw new PodnapisiArchiveError("ZIP central directory is damaged");
  const flags = bytes.readUInt16LE(central + 8);
  if (flags & 0x1) throw new PodnapisiArchiveError("encrypted ZIP entries are not supported");
  const nameLength = bytes.readUInt16LE(central + 28);
  if (central + 46 + nameLength > bytes.length)
    throw new PodnapisiArchiveError("ZIP central directory is damaged");
  const name = bytes.subarray(central + 46, central + 46 + nameLength).toString("utf8");
  // candidates are offered as SRT; any other format inside the archive is refused, not relabelled
  if (!/\.srt$/i.test(name))
    throw new PodnapisiArchiveError("the archive does not contain an SRT subtitle");
  const method = bytes.readUInt16LE(central + 10);
  const compressedSize = bytes.readUInt32LE(central + 20);
  const size = bytes.readUInt32LE(central + 24);
  const local = bytes.readUInt32LE(central + 42);
  if (size > maxBytes) throw new PodnapisiArchiveError("subtitle file is too large");
  if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50)
    throw new PodnapisiArchiveError("ZIP entry header is damaged");
  const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
  if (start + compressedSize > bytes.length)
    throw new PodnapisiArchiveError("ZIP entry is truncated");
  const data = bytes.subarray(start, start + compressedSize);
  if (method === 0) {
    if (data.length > maxBytes) throw new PodnapisiArchiveError("subtitle file is too large");
    return new Uint8Array(data);
  }
  if (method !== 8) throw new PodnapisiArchiveError("unsupported ZIP compression");
  try {
    return new Uint8Array(inflateRawSync(data, { maxOutputLength: maxBytes }));
  } catch {
    throw new PodnapisiArchiveError(
      "subtitle file could not be decompressed within the size limit"
    );
  }
}

export const PODNAPISI_DEFAULT_BASE_URL = "https://www.podnapisi.net";

export class PodnapisiAdapter implements SubtitleProviderAdapter {
  readonly key = "podnapisi";

  constructor(
    private readonly http: HttpRequester,
    private readonly config: { baseUrl?: string } = {}
  ) {}

  #base(): string {
    return (this.config.baseUrl ?? PODNAPISI_DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  async search(query: {
    mediaTitle: string;
    season?: number;
    episode?: number;
    languages: string[];
    fileHash?: string;
  }): Promise<Omit<SubtitleCandidate, "provider" | "providerPriority">[]> {
    const title = query.mediaTitle.trim();
    if (title.length < 2) return [];
    const episodic = query.season != null && query.episode != null;
    const out: Omit<SubtitleCandidate, "provider" | "providerPriority">[] = [];
    const seen = new Set<string>();
    for (const language of query.languages) {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const params = new URLSearchParams({ keywords: title, language });
        if (episodic) {
          params.set("seasons", String(query.season));
          params.set("episodes", String(query.episode));
          params.append("movie_type", "tv-series");
          params.append("movie_type", "mini-series");
        } else params.set("movie_type", "movie");
        if (page > 1) params.set("page", String(page));
        let body: PodnapisiPage;
        try {
          const res = await this.http.request(
            `${this.#base()}/subtitles/search/advanced?${params.toString()}`,
            { headers: { accept: "application/json" }, maxResponseBytes: 2 * 1024 * 1024 }
          );
          body = res.json() as PodnapisiPage;
        } catch (err) {
          const status = statusOf(err);
          if (status === 429 || status === 503) throw new PodnapisiUnavailableError(status);
          if (status === 404) break;
          throw err;
        }
        for (const item of body.data ?? []) {
          if (!item.id || seen.has(item.id)) continue;
          const actualLanguage = providerReportedSubtitleLanguage(item.language);
          if (!actualLanguage) continue;
          if (episodic) {
            const info = item.movie?.episode_info;
            if (info?.season !== query.season || info?.episode !== query.episode) continue;
          }
          seen.add(item.id);
          const releases = [...(item.releases ?? []), ...(item.custom_releases ?? [])].filter(
            (release): release is string => typeof release === "string" && release.length > 0
          );
          const flags = Array.isArray(item.flags) ? item.flags : [];
          out.push({
            language: actualLanguage,
            // the contract only documents the hearing-impaired flag; forced is not claimed
            forced: false,
            hearingImpaired: flags.includes("hearing_impaired"),
            releaseName: releases[0] ?? item.movie?.title ?? title,
            format: "srt",
            hashMatch: false,
            downloadRef: item.id,
          });
        }
        if (Number(body.page ?? 1) >= Number(body.all_pages ?? 1)) break;
      }
    }
    return out;
  }

  async download(downloadRef: string): Promise<Uint8Array> {
    let zip: Uint8Array;
    try {
      const res = await this.http.request(
        `${this.#base()}/subtitles/${encodeURIComponent(downloadRef)}/download?container=zip`,
        // a ZIP of one subtitle is never larger than the subtitle itself plus headers
        { maxResponseBytes: MAX_SUBTITLE_BYTES + 64 * 1024 }
      );
      zip = res.body;
    } catch (err) {
      const status = statusOf(err);
      if (status !== undefined) throw new PodnapisiUnavailableError(status);
      throw err;
    }
    return singleZipEntry(zip);
  }
}

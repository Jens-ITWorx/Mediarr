import { stat as fsStat } from "node:fs/promises";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { NamingEngine } from "@mediarr/naming";
import { parseRelease } from "@mediarr/release-engine";
import {
  analyzeFile,
  inspectMediaIntegrity,
  statIdentity,
  type AudioFingerprintRunner,
  type FfprobeRunner,
  type MediaCorruptionRunner,
  type MediaIntegrityEvidence,
  type OwnershipGraph,
  type TechnicalMediaInfo,
} from "@mediarr/storage";
import {
  DEFAULT_MATCHERS,
  ROM_FILE_EXTENSIONS,
  SELECTED_DOMAIN_MATCHERS,
  type DomainMatch,
  type WorkbenchMatcher,
} from "./matchers.js";

/**
 * Candidate analyzer for the Manual Import & Repair Workbench (M30). For each file it composes Media
 * Truth, the cross-domain matchers, the ownership graph (M29) and the naming engine to produce an
 * evidence-rich candidate: proposed identity + confidence, current ownership + a SAFE import strategy,
 * and a destination preview. Low-confidence / ambiguous candidates are marked "review", never
 * auto-imported. No per-domain import screen — one analyzer, capability matchers.
 */

export interface OwnershipInfo {
  classification: string;
  owners: { ownerKind: string; ownerRef: string }[];
  torrentOwned: boolean;
  mustPreserveSource: boolean;
  sameDeviceAsLibrary: boolean | null;
}

export interface ImportCandidate {
  filePath: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
  media: TechnicalMediaInfo | null;
  integrity: MediaIntegrityEvidence | null;
  match: DomainMatch | null;
  alternatives: DomainMatch[];
  status: "matched" | "review" | "unsupported";
  confidence: number;
  reason: string | null;
  ownership: OwnershipInfo | null;
  importStrategy: "hardlink" | "copy" | "move";
  destinationPreview: string | null;
  /** Canonical representation approved with the immutable plan (for Books, the proven format). */
  representationTarget: string | null;
  /** Server-owned per-domain context revision; Book uses a namespaced naming-content witness. */
  identityRevision?: string | null;
}

export interface AnalyzeOptions {
  signal?: AbortSignal;
  /** Shared only within one bounded analysis run, never across requests. */
  siblingCache?: Map<string, number>;
  ffprobeRunner?: FfprobeRunner;
  corruptionRunner?: MediaCorruptionRunner;
  audioFingerprintRunner?: AudioFingerprintRunner;
  matchers?: WorkbenchMatcher[];
  /** Explicit category narrows eligible matchers without changing evidence thresholds. */
  domain?: string;
  naming?: NamingEngine;
  ownership?: OwnershipGraph;
  /** domain → library root, for the destination preview + strategy device check */
  libraryRoots?: Partial<Record<string, string>>;
  /** repair mode annotates each candidate with a reason */
  repairReason?: string;
  /**
   * Skip the expensive full-decode/fingerprint integrity pass while retaining ffprobe metadata,
   * parsing, matchers and ownership evidence. This is intended only for bounded discovery/review
   * surfaces; any mutation must re-run analysis with the default `true` behavior immediately before
   * applying its effect.
   */
  verifyIntegrity?: boolean;
}

// Book discovery + bookMatcher already accept these document formats. They must also cross this
// analyzer boundary; otherwise every discovered EPUB/PDF becomes unsupported before matching.
const MEDIA_EXT = new Set([
  ".mkv",
  ".mp4",
  ".avi",
  ".m4v",
  ".ts",
  ".webm",
  ".wmv",
  ".mov",
  ".mp3",
  ".flac",
  ".m4a",
  ".m4b",
  ".opus",
  ".ogg",
  ".wav",
  ".aac",
  ".cbz",
  ".cbr",
  ".cb7",
  ".cbt",
  ".epub",
  ".pdf",
  ".azw3",
  ".azw",
  ".mobi",
  ...ROM_FILE_EXTENSIONS,
]);

export class CandidateAnalyzer {
  readonly #matchers: WorkbenchMatcher[];
  readonly #naming: NamingEngine;
  constructor(private readonly opts: AnalyzeOptions = {}) {
    // Podcast, creator and ROM evidence is safe only after an operator selected that specific
    // library domain. Keep ordinary cross-domain import analysis on the established matcher set.
    this.#matchers = (
      opts.matchers ?? (opts.domain ? SELECTED_DOMAIN_MATCHERS : DEFAULT_MATCHERS)
    ).filter((matcher) => !opts.domain || matcher.domain === opts.domain);
    this.#naming = opts.naming ?? new NamingEngine();
  }

  async analyze(paths: string[]): Promise<ImportCandidate[]> {
    const out: ImportCandidate[] = [];
    // sibling counts per directory (multi-file audiobook / album signal)
    const siblingCache = this.opts.siblingCache ?? new Map<string, number>();
    for (const filePath of paths) {
      this.opts.signal?.throwIfAborted();
      out.push(await this.#one(filePath, siblingCache));
      this.opts.signal?.throwIfAborted();
    }
    return out;
  }

  async #one(filePath: string, siblingCache: Map<string, number>): Promise<ImportCandidate> {
    const ext = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);
    const dir = path.dirname(filePath);
    const folderName = path.basename(dir);
    const size = await fsStat(filePath)
      .then((s) => Number(s.size))
      .catch(() => 0);
    if (!MEDIA_EXT.has(ext)) {
      return {
        filePath,
        fileName,
        ext,
        sizeBytes: size,
        media: null,
        integrity: null,
        match: null,
        alternatives: [],
        status: "unsupported",
        confidence: 0,
        reason: "unsupported file type",
        ownership: null,
        importStrategy: "copy",
        destinationPreview: null,
        representationTarget: null,
      };
    }
    const media = await analyzeFile(filePath, this.opts.ffprobeRunner, this.opts.signal).catch(() => {
      this.opts.signal?.throwIfAborted();
      return null;
    });
    // Production actionable candidates require read-only full-decode evidence. Bounded discovery
    // may explicitly opt out, but mutation callers must re-run with the default integrity behavior.
    // Injected ffprobe-only tests remain deterministic unless they explicitly inject diagnostics.
    const shouldInspectIntegrity =
      this.opts.verifyIntegrity !== false &&
      media != null &&
      (this.opts.ffprobeRunner == null ||
        this.opts.corruptionRunner != null ||
        this.opts.audioFingerprintRunner != null);
    const integrity = shouldInspectIntegrity
      ? await inspectMediaIntegrity(filePath, {
          hasAudio: media.audio.length > 0,
          ...(this.opts.signal ? { signal: this.opts.signal } : {}),
          ...(this.opts.corruptionRunner ? { corruptionRunner: this.opts.corruptionRunner } : {}),
          ...(this.opts.audioFingerprintRunner
            ? { audioFingerprintRunner: this.opts.audioFingerprintRunner }
            : {}),
        })
      : null;
    const parsed = parseRelease(fileName);
    if (!siblingCache.has(dir)) siblingCache.set(dir, await countMediaSiblings(dir));
    const siblingCount = siblingCache.get(dir)!;

    const input = { filePath, fileName, ext, folderName, parsed, media, siblingCount };
    const matches = this.#matchers
      .map((m) => m.match(input))
      .filter((m): m is DomainMatch => m != null)
      .sort((a, b) => b.confidence - a.confidence);
    const best = matches[0] ?? null;
    const second = matches[1];

    const withRepairReason = (detail: string): string =>
      this.opts.repairReason ? `${this.opts.repairReason} ${detail}` : detail;
    let status: ImportCandidate["status"] = "matched";
    let reason: string | null = this.opts.repairReason ?? null;
    if (!best || best.confidence < 0.45) {
      status = "review";
      reason = best
        ? withRepairReason("low confidence — review")
        : this.opts.domain
          ? withRepairReason(
              `No evidence for selected ${this.opts.domain}; review the media category.`
            )
          : withRepairReason("no domain match — review");
    } else if (second && best.confidence - second.confidence < 0.12) {
      status = "review";
      reason = withRepairReason(
        `ambiguous: ${best.domain}(${best.confidence.toFixed(2)}) vs ${second.domain}(${second.confidence.toFixed(2)})`
      );
    }
    if (integrity?.status === "corrupt") {
      status = "review";
      reason = withRepairReason(
        `corruption detected — ${integrity.diagnostics[0] ?? "full decode failed"}`
      );
    } else if (integrity?.status === "unavailable") {
      status = "review";
      reason = withRepairReason("media integrity diagnostics unavailable — review required");
    }

    const ownership = await this.#ownership(filePath, best?.domain);
    // strategy: torrent-owned source must be PRESERVED (hardlink when same device, else copy + waste);
    // an unowned/library-only file may be moved.
    let strategy: ImportCandidate["importStrategy"] = "move";
    if (ownership?.torrentOwned)
      strategy = ownership.sameDeviceAsLibrary === false ? "copy" : "hardlink";

    const destinationPreview = best && status !== "review" ? this.#destination(best, ext) : null;
    const representationTarget =
      best?.domain === "book" && typeof best.fields.format === "string"
        ? `book:${best.fields.format}`
        : null;
    return {
      filePath,
      fileName,
      ext,
      sizeBytes: size,
      media,
      integrity,
      match: best,
      alternatives: matches.slice(1),
      status,
      confidence: best?.confidence ?? 0,
      reason,
      ownership,
      importStrategy: strategy,
      destinationPreview,
      representationTarget,
    };
  }

  async #ownership(filePath: string, domain?: string): Promise<OwnershipInfo | null> {
    if (!this.opts.ownership) return null;
    const id = await statIdentity(filePath).catch(() => null);
    if (!id) return null;
    const owned = await this.opts.ownership.ownersOfPath(filePath).catch(() => null);
    if (!owned) return null;
    const torrentOwned = owned.owners.some((o) => o.ownerKind === "torrent");
    let sameDevice: boolean | null = null;
    const root = domain
      ? (this.#rootFor(domain) ?? this.#rootFor(domain === "episode" ? "series" : domain))
      : undefined;
    if (root) {
      const rootId = await statIdentity(root).catch(() => null);
      sameDevice = rootId ? rootId.deviceId === id.deviceId : null;
    }
    return {
      classification: owned.classification,
      owners: owned.owners,
      torrentOwned,
      mustPreserveSource: torrentOwned,
      sameDeviceAsLibrary: sameDevice,
    };
  }

  #rootFor(domain: string): string | undefined {
    return this.opts.libraryRoots?.[domain];
  }

  #destination(match: DomainMatch, ext: string): string | null {
    const root =
      this.#rootFor(match.domain) ??
      this.#rootFor(match.domain === "episode" ? "series" : match.domain);
    if (!root) return null;
    const f = match.fields;
    switch (match.domain) {
      case "movie":
        return this.#naming
          .movie({
            title: match.title,
            year: (f.year as number) ?? null,
            quality: reprLabel(f),
            extension: ext,
          })
          .fullPath(root);
      case "episode":
        return this.#naming
          .episode({
            seriesTitle: match.title,
            seriesYear: null,
            season: (f.season as number) ?? 1,
            episodes: (f.episodes as number[]) ?? [],
            episodeTitles: [],
            kind: "standard",
            quality: reprLabel(f),
            extension: ext,
          })
          .fullPath(root);
      case "audiobook":
        return this.#naming
          .audiobook({ author: "Unknown Author", title: match.title, extension: ext })
          .fullPath(root);
      case "comic":
        return this.#naming
          .comic({
            series: match.title,
            issueIdentifier: (f.issue as string) ?? "1",
            extension: ext,
          })
          .fullPath(root);
      case "music":
        return this.#naming
          .track({
            artist: "Unknown Artist",
            album: (f.album as string) ?? "Unknown Album",
            disc: 1,
            track: (f.track as number) ?? 1,
            title: match.title,
            extension: ext,
          })
          .fullPath(root);
      case "book":
        // The workbench's filename-only pass may not know the author; the authoritative
        // identification (EPUB OPF metadata) happens in @mediarr/books at import time, so an unknown
        // author is shown as such here rather than invented into a folder name.
        return this.#naming
          .book({
            author: (f.author as string) ?? "Unknown Author",
            title: match.title,
            series: (f.series as string) ?? null,
            extension: ext,
          })
          .fullPath(root);
      default:
        return null;
    }
  }
}

function reprLabel(fields: Record<string, unknown>): string {
  const q = fields.quality as { resolution?: number | null; source?: string } | undefined;
  return q?.resolution ? `${q.source ?? "WEBDL"}-${q.resolution}p` : "Unknown";
}

async function countMediaSiblings(dir: string): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile() && MEDIA_EXT.has(path.extname(e.name).toLowerCase()))
    .length;
}

import { createHash } from "node:crypto";
import path from "node:path";
import { lstatSourceIdentity, statIdentity } from "@mediarr/storage";
import {
  CREATOR_MEDIA_EXTENSIONS,
  PODCAST_AUDIO_EXTENSIONS,
  ROM_FILE_EXTENSIONS,
} from "./matchers.js";
import { containPath, type RegisteredRoot } from "./roots.js";

/**
 * Read-only evidence for a file reported by Library Integrity but not attached to Mediarr's
 * inventory. This is deliberately discovery, not adoption: a caller must still choose an explicit
 * Workbench analysis and reviewed plan before any filesystem operation can be considered.
 */
export type UnregisteredMediaStatus = "available" | "registered" | "stale";

/**
 * Library roots that have an existing, domain-specific Workbench matcher. Discovery may expand
 * only across these domains: a finding without an evidence-backed analyzer must not become a
 * misleading "available" recovery target.
 */
export type UnregisteredMediaDomain =
  | "movie"
  | "series"
  | "comic"
  | "book"
  | "audiobook"
  | "music"
  | "podcast"
  | "creator"
  | "rom"
  /**
   * The optional, privacy-gated adult library root. It has no CandidateAnalyzer matcher: adult
   * findings are offered only for the explicit bind-to-existing-item flow, never for analysis.
   */
  | "adult";

/** The matcher category used for a root's explicit operator-facing domain. */
export type UnregisteredMediaAnalysisDomain =
  "movie" | "episode" | "comic" | "book" | "audiobook" | "music" | "podcast" | "creator" | "rom";

export interface UnregisteredMediaCandidate {
  /** Stable only while the exact observed file identity remains unchanged. */
  id: string;
  status: UnregisteredMediaStatus;
  /** Internal server path. API callers must not receive this field. */
  path: string | null;
  rootId: string | null;
  /** `series` is normalized from the episode library root for operator presentation. */
  domain: UnregisteredMediaDomain | null;
  relativePath: string | null;
  sizeBytes: number | null;
  mtime: string | null;
  deviceId: string | null;
  inode: string | null;
  reason: string | null;
}

export interface UnregisteredMediaIdentity {
  path: string;
  deviceId: string;
  inode: string;
}

export interface DiscoverUnregisteredMediaOptions {
  /** Paths only from a prior Library Integrity observation; never arbitrary operator input. */
  paths: Iterable<string>;
  roots: RegisteredRoot[];
  /**
   * Existing file-asset or ownership evidence. Matching by physical identity avoids offering a
   * second hardlink as a newly discoverable file.
   */
  isRegistered: (identity: UnregisteredMediaIdentity) => boolean | Promise<boolean>;
  /** Hard response boundary; the integrity report itself is currently bounded to 500 entries. */
  limit?: number;
}

const VIDEO_EXTENSIONS = new Set([".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov"]);
const AUDIO_EXTENSIONS = new Set([
  ".mp3",
  ".flac",
  ".m4a",
  ".m4b",
  ".opus",
  ".ogg",
  ".wav",
  ".aac",
]);
const COMIC_EXTENSIONS = new Set([".cbz", ".cbr", ".cb7", ".cbt"]);
const BOOK_EXTENSIONS = new Set([".epub", ".pdf", ".mobi", ".azw3", ".azw"]);
const EXTENSIONS_BY_DOMAIN: Record<UnregisteredMediaDomain, ReadonlySet<string>> = {
  movie: VIDEO_EXTENSIONS,
  series: VIDEO_EXTENSIONS,
  comic: COMIC_EXTENSIONS,
  book: BOOK_EXTENSIONS,
  audiobook: AUDIO_EXTENSIONS,
  music: new Set([...AUDIO_EXTENSIONS].filter((extension) => extension !== ".m4b")),
  podcast: PODCAST_AUDIO_EXTENSIONS,
  creator: CREATOR_MEDIA_EXTENSIONS,
  rom: ROM_FILE_EXTENSIONS,
  adult: VIDEO_EXTENSIONS,
};

function candidateId(shape: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(shape)).digest("base64url");
}

function opaqueId(rawPath: string): string {
  return candidateId({ version: 1, path: path.resolve(rawPath) });
}

function physicalKey(deviceId: string, inode: string): string {
  return `${deviceId}\u0000${inode}`;
}

/**
 * Normalize registered-root aliases into concise operator-facing domains. The series root also
 * appears as the internal `episode` alias, but the screen must not expose that implementation
 * detail.
 */
export function unregisteredMediaDomainForRoot(
  root: RegisteredRoot
): UnregisteredMediaDomain | null {
  if (root.kind !== "library") return null;
  if (root.domain === "movie") return "movie";
  // `episode` is an internal alias of the series root in the shared Workbench root registry.
  if (root.domain === "series" || root.domain === "episode") return "series";
  if (root.domain === "comic") return "comic";
  if (root.domain === "book") return "book";
  if (root.domain === "audiobook") return "audiobook";
  if (root.domain === "music") return "music";
  if (root.domain === "podcast") return "podcast";
  if (root.domain === "creator") return "creator";
  if (root.domain === "rom") return "rom";
  if (root.domain === "adult") return "adult";
  return null;
}

/**
 * Map an operator-facing library domain to the exact existing CandidateAnalyzer matcher, or null
 * when the domain has none (adult: binding to an existing item is the only offered flow).
 */
export function unregisteredMediaAnalysisDomain(
  domain: UnregisteredMediaDomain
): UnregisteredMediaAnalysisDomain | null {
  if (domain === "adult") return null;
  return domain === "series" ? "episode" : domain;
}

/** True only when this root/domain has a supported current media type for safe analysis. */
export function supportsUnregisteredMediaPath(root: RegisteredRoot, filePath: string): boolean {
  const domain = unregisteredMediaDomainForRoot(root);
  return domain !== null && EXTENSIONS_BY_DOMAIN[domain].has(path.extname(filePath).toLowerCase());
}

function stale(rawPath: string, reason: string): UnregisteredMediaCandidate {
  return {
    id: opaqueId(rawPath),
    status: "stale",
    path: null,
    rootId: null,
    domain: null,
    relativePath: null,
    sizeBytes: null,
    mtime: null,
    deviceId: null,
    inode: null,
    reason,
  };
}

/**
 * Revalidate unknown-file observations before exposing them to an operator. The report can be old,
 * mounts can disappear and paths can be swapped, so every result is proven again inside a current
 * registered, analyzer-backed library root. Symlinks, unsupported files and already-claimed
 * physical objects are never offered for analysis.
 */
export async function discoverUnregisteredMedia(
  options: DiscoverUnregisteredMediaOptions
): Promise<UnregisteredMediaCandidate[]> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 500), 1), 500);
  const rawPaths = [
    ...new Set([...options.paths].filter((value): value is string => typeof value === "string")),
  ]
    .sort((a, b) => a.localeCompare(b))
    .slice(0, limit);
  const libraryRoots = options.roots.filter(
    (root) => unregisteredMediaDomainForRoot(root) !== null
  );
  const candidates: UnregisteredMediaCandidate[] = [];
  const offeredPhysical = new Set<string>();

  for (const rawPath of rawPaths) {
    let contained;
    try {
      contained = await containPath(rawPath, libraryRoots);
    } catch {
      candidates.push(
        stale(rawPath, "The reported file is no longer inside a registered supported library root.")
      );
      continue;
    }
    const domain = unregisteredMediaDomainForRoot(contained.root);
    if (!domain) {
      candidates.push(stale(rawPath, "The reported file is not inside a supported library root."));
      continue;
    }
    if (!supportsUnregisteredMediaPath(contained.root, contained.absolutePath)) {
      candidates.push(
        stale(
          rawPath,
          "The reported file no longer has an extension supported by this library root."
        )
      );
      continue;
    }

    try {
      const [object, physical] = await Promise.all([
        lstatSourceIdentity(contained.absolutePath),
        statIdentity(contained.absolutePath),
      ]);
      // Pair lstat/stat so a link or a replacement between checks cannot become discovery evidence.
      if (
        object.type !== "file" ||
        object.deviceId !== physical.deviceId ||
        object.inode !== physical.inode ||
        object.sizeBytes !== physical.sizeBytes
      ) {
        candidates.push(
          stale(
            rawPath,
            "The reported file changed or is no longer a regular file; refresh Library Integrity."
          )
        );
        continue;
      }
      const registered = await options.isRegistered({
        path: contained.absolutePath,
        deviceId: physical.deviceId,
        inode: physical.inode,
      });
      const physicalIdentity = physicalKey(physical.deviceId, physical.inode);
      const identity = {
        version: 1,
        rootId: contained.root.id,
        relativePath: contained.relativePath,
        deviceId: physical.deviceId,
        inode: physical.inode,
        sizeBytes: physical.sizeBytes,
        mtime: physical.mtime,
      };
      if (registered) {
        candidates.push({
          id: candidateId(identity),
          status: "registered",
          path: null,
          rootId: contained.root.id,
          domain,
          relativePath: contained.relativePath,
          sizeBytes: physical.sizeBytes,
          mtime: physical.mtime,
          deviceId: physical.deviceId,
          inode: physical.inode,
          reason:
            "The file now has Mediarr inventory or ownership evidence and is not offered again.",
        });
        continue;
      }
      if (offeredPhysical.has(physicalIdentity)) {
        candidates.push(
          stale(
            rawPath,
            "The reported file aliases another current finding; analyze the first revalidated finding."
          )
        );
        continue;
      }
      offeredPhysical.add(physicalIdentity);
      candidates.push({
        id: candidateId(identity),
        status: "available",
        path: contained.absolutePath,
        rootId: contained.root.id,
        domain,
        relativePath: contained.relativePath,
        sizeBytes: physical.sizeBytes,
        mtime: physical.mtime,
        deviceId: physical.deviceId,
        inode: physical.inode,
        reason: null,
      });
    } catch {
      candidates.push(
        stale(rawPath, "The reported file cannot be revalidated safely; refresh Library Integrity.")
      );
    }
  }
  return candidates;
}

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { isMediarrInternalEntryName } from "@mediarr/storage";
import { containPath, isWithin, WorkbenchPathError, type RegisteredRoot } from "./roots.js";

/**
 * Safe source discovery for the Manual Import & Repair Workbench (M30).
 *
 * Discovery is deliberately NOT a filesystem browser: it walks only inside a registered root, never
 * follows a symlink (a link is reported as skipped evidence, never traversed), is bounded in entries
 * and depth, is cancellable, and returns a page at a time so a pathological directory cannot pin the
 * server or flood the client.
 */

export type DiscoverySkipReason =
  | "symlink"
  | "unsupported-type"
  | "filtered-extension"
  | "depth-limit"
  | "missing"
  | "unreadable";

export interface DiscoveredFile {
  path: string;
  relativePath: string;
  rootId: string;
  sizeBytes: number;
  ext: string;
  mtime: string;
  kind: "media" | "sidecar" | "archive" | "other";
}

export interface DiscoverySkip {
  path: string;
  reason: DiscoverySkipReason;
}

export interface DiscoveryPage {
  rootId: string;
  files: DiscoveredFile[];
  skipped: DiscoverySkip[];
  /** opaque continuation token; null when the scan is exhausted */
  cursor: string | null;
  scannedEntries: number;
  truncated: boolean;
}

export interface DiscoveryOptions {
  roots: RegisteredRoot[];
  /** page size (files returned) */
  limit?: number;
  /** hard ceiling on directory entries visited in ONE call */
  maxEntries?: number;
  maxDepth?: number;
  /** restrict to these lowercase extensions (with dot); default = media + archive + sidecar */
  extensions?: string[];
  includeOther?: boolean;
  signal?: AbortSignal;
  /**
   * HMAC key material for continuation cursors. A server passes a persisted secret (a key or a
   * provider) so cursors survive a restart; omitted, a per-process key is used and outstanding
   * cursors are refused after a restart.
   */
  cursorKey?: Uint8Array | (() => Promise<Uint8Array>);
}

/** Message of the error thrown for a forged, tampered, cross-root or expired cursor. */
export const INVALID_DISCOVERY_CURSOR = "invalid discovery cursor";

const MEDIA_EXT = new Set([
  ".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov", ".mpg", ".mpeg", ".iso",
  ".mp3", ".flac", ".m4a", ".m4b", ".opus", ".ogg", ".wav", ".aac",
  ".cbz", ".cbr", ".cb7", ".cbt", ".epub", ".pdf", ".azw3", ".mobi",
]);
const SIDECAR_EXT = new Set([".srt", ".ass", ".ssa", ".sub", ".idx", ".sup", ".nfo", ".jpg", ".png", ".cue"]);
const ARCHIVE_EXT = new Set([".rar", ".zip", ".7z", ".r00", ".r01", ".tar", ".gz"]);

export function classifyExtension(ext: string): DiscoveredFile["kind"] {
  const e = ext.toLowerCase();
  if (MEDIA_EXT.has(e)) return "media";
  if (SIDECAR_EXT.has(e)) return "sidecar";
  if (ARCHIVE_EXT.has(e)) return "archive";
  return "other";
}

interface Cursor {
  /** directories still to visit, deepest-first, each with its depth */
  stack: { dir: string; depth: number }[];
  /** entries already emitted from the directory currently being drained */
  offset: number;
}

/**
 * S9 (code audit 2026-10-29): a cursor is client-held, so it is HMAC-signed and bound to the real
 * path of the scanned root. A forged or cross-root cursor is refused before any frame is read. The
 * key is the caller's persisted secret (`cursorKey`), so durable scan checkpoints survive a restart;
 * without one a per-process key applies and a restart invalidates outstanding cursors.
 */
const PROCESS_CURSOR_KEY = randomBytes(32);
/** Upper bound on directories a cursor may carry (one call queues at most maxEntries frames). */
const MAX_CURSOR_FRAMES = 200_000;

async function resolveCursorKey(opts: DiscoveryOptions): Promise<Uint8Array> {
  const key = typeof opts.cursorKey === "function" ? await opts.cursorKey() : opts.cursorKey;
  if (key !== undefined && key.length < 16) throw new Error("discovery cursor key too short");
  return key ?? PROCESS_CURSOR_KEY;
}

function cursorMac(key: Uint8Array, rootReal: string, body: string): Buffer {
  return createHmac("sha256", key).update(rootReal).update("\0").update(body).digest();
}

function encodeCursor(c: Cursor, key: Uint8Array, rootReal: string): string {
  const body = Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
  return `${body}.${cursorMac(key, rootReal, body).toString("base64url")}`;
}

function decodeCursor(
  token: string,
  key: Uint8Array,
  rootReal: string,
  maxDepth: number
): Cursor | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const mac = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = cursorMac(key, rootReal, body);
  if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
      stack?: unknown;
      offset?: unknown;
    };
    if (!Array.isArray(parsed.stack) || parsed.stack.length > MAX_CURSOR_FRAMES) return null;
    const offset = parsed.offset ?? 0;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return null;
    const stack: Cursor["stack"] = [];
    for (const frame of parsed.stack as unknown[]) {
      if (!frame || typeof frame !== "object") return null;
      const { dir, depth } = frame as { dir?: unknown; depth?: unknown };
      if (typeof dir !== "string" || dir.length === 0) return null;
      if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 0 || depth > maxDepth)
        return null;
      stack.push({ dir, depth });
    }
    return { stack, offset };
  } catch {
    return null;
  }
}

/**
 * Re-prove a directory frame right before it is read: it must not be a symlink, must be a
 * directory, and its real path must still lie inside the scanned root (defence in depth beside
 * the signature — a directory swapped for a link between pages is never followed).
 */
async function frameRefusal(
  dir: string,
  rootReal: string
): Promise<DiscoverySkipReason | null> {
  const resolved = path.resolve(dir);
  if (!isWithin(rootReal, resolved)) return "symlink";
  let lst;
  try {
    lst = await fsp.lstat(resolved);
  } catch (error) {
    // a directory removed between pages is simply gone, not an escape attempt
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
  if (lst.isSymbolicLink()) return "symlink";
  if (!lst.isDirectory()) return "unsupported-type";
  try {
    return isWithin(rootReal, await fsp.realpath(resolved)) ? null : "symlink";
  } catch {
    return "unreadable";
  }
}

/**
 * Scan one page beneath `startPath`, which MUST resolve inside a registered root. Symlinks are never
 * followed — that is the symlink-escape defence at the traversal layer, complementing `containPath`.
 */
export async function discover(
  startPath: string,
  cursorToken: string | null,
  opts: DiscoveryOptions
): Promise<DiscoveryPage> {
  const limit = Math.min(Math.max(opts.limit ?? 250, 1), 1000);
  const maxEntries = Math.min(Math.max(opts.maxEntries ?? 20_000, 1), 200_000);
  const maxDepth = Math.min(Math.max(opts.maxDepth ?? 12, 0), 32);
  const allowed = opts.extensions ? new Set(opts.extensions.map((e) => e.toLowerCase())) : null;

  const start = await containPath(startPath, opts.roots);
  const rootReal = start.realPath;

  const cursorKey = await resolveCursorKey(opts);

  let cursor: Cursor = { stack: [{ dir: rootReal, depth: 0 }], offset: 0 };
  if (cursorToken) {
    const decoded = decodeCursor(cursorToken, cursorKey, rootReal, maxDepth);
    if (!decoded)
      throw new WorkbenchPathError(INVALID_DISCOVERY_CURSOR, "PATH_TRAVERSAL", "CURSOR_INVALID");
    // A cursor is client-supplied: re-prove every directory it names is still contained. Without
    // this, a forged cursor would be an arbitrary-path read.
    for (const frame of decoded.stack) {
      if (!isWithin(rootReal, path.resolve(frame.dir))) {
        throw new WorkbenchPathError(
          "discovery cursor references a path outside the scanned root",
          "ROOT_NOT_REGISTERED"
        );
      }
    }
    cursor = decoded;
  }

  const files: DiscoveredFile[] = [];
  const skipped: DiscoverySkip[] = [];
  let scannedEntries = 0;
  let truncated = false;

  while (cursor.stack.length > 0 && files.length < limit) {
    if (opts.signal?.aborted) throw new Error("discovery cancelled");
    const frame = cursor.stack[cursor.stack.length - 1]!;
    const refusal = await frameRefusal(frame.dir, rootReal);
    if (refusal) {
      // a frame that became a link (or left the root, or vanished) is evidence, never traversed
      skipped.push({ path: frame.dir, reason: refusal });
      cursor.stack.pop();
      cursor.offset = 0;
      continue;
    }
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(frame.dir, { withFileTypes: true });
    } catch {
      skipped.push({ path: frame.dir, reason: "unreadable" });
      cursor.stack.pop();
      cursor.offset = 0;
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    let i = cursor.offset;
    for (; i < entries.length; i++) {
      if (opts.signal?.aborted) throw new Error("discovery cancelled");
      if (files.length >= limit) break;
      if (scannedEntries >= maxEntries) {
        truncated = true;
        break;
      }
      scannedEntries++;
      const entry = entries[i]!;
      if (isMediarrInternalEntryName(entry.name)) continue;
      const full = path.join(frame.dir, entry.name);

      // NEVER follow a link — report it as evidence instead.
      if (entry.isSymbolicLink()) {
        skipped.push({ path: full, reason: "symlink" });
        continue;
      }
      if (entry.isDirectory()) {
        if (frame.depth + 1 > maxDepth) {
          skipped.push({ path: full, reason: "depth-limit" });
          continue;
        }
        // queue beneath the current frame so the cursor stays a stable DFS
        cursor.stack.splice(cursor.stack.length - 1, 0, { dir: full, depth: frame.depth + 1 });
        continue;
      }
      if (!entry.isFile()) {
        skipped.push({ path: full, reason: "unsupported-type" });
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      const kind = classifyExtension(ext);
      if (allowed ? !allowed.has(ext) : kind === "other" && !opts.includeOther) {
        skipped.push({ path: full, reason: "filtered-extension" });
        continue;
      }
      let stat;
      try {
        stat = await fsp.stat(full);
      } catch {
        skipped.push({ path: full, reason: "unreadable" });
        continue;
      }
      files.push({
        path: full,
        relativePath: path.relative(rootReal, full).split(path.sep).join("/"),
        rootId: start.root.id,
        sizeBytes: stat.size,
        ext,
        mtime: new Date(stat.mtimeMs).toISOString(),
        kind,
      });
    }

    if (i >= entries.length) {
      // directory drained
      const done = cursor.stack.pop();
      cursor.offset = 0;
      // any directories queued beneath it stay on the stack
      void done;
    } else {
      cursor.offset = i;
      break;
    }
    if (truncated) break;
  }

  return {
    rootId: start.root.id,
    files,
    skipped,
    cursor: cursor.stack.length > 0 ? encodeCursor(cursor, cursorKey, rootReal) : null,
    scannedEntries,
    truncated,
  };
}

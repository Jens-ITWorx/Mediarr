import { execFile } from "node:child_process";
import { lstat, opendir } from "node:fs/promises";
import path from "node:path";
import { containPath, type RegisteredRoot } from "@mediarr/storage";

/**
 * FS034 — featurettes, making-ofs and trailers that sit in a movie's own folder, listed apart from
 * the feature. Read-only: the folder of a present library file is listed (inside a registered
 * root, never following links), extras are recognised by the Plex/Jellyfin naming conventions, and
 * their length is read with ffprobe when it answers. Nothing is registered, moved or deleted.
 */
export type ExtraKind =
  | "trailer"
  | "featurette"
  | "behindthescenes"
  | "deleted"
  | "interview"
  | "scene"
  | "short"
  | "other";

const VIDEO = /\.(mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|webm|mpg|mpeg)$/i;
const FOLDER_KINDS: Array<[RegExp, ExtraKind]> = [
  [/^trailers?$/i, "trailer"],
  [/^featurettes?$/i, "featurette"],
  [/^behind[ ._-]?the[ ._-]?scenes$/i, "behindthescenes"],
  [/^deleted[ ._-]?scenes$/i, "deleted"],
  [/^interviews?$/i, "interview"],
  [/^scenes$/i, "scene"],
  [/^shorts$/i, "short"],
  [/^(extras?|other|bonus)$/i, "other"],
];
const SUFFIX = /[ ._-](trailer|featurette|behindthescenes|deleted|deletedscene|interview|scene|short|other)\.[a-z0-9]+$/i;
export const EXTRAS_LIMIT = 50;
const DIR_ENTRY_LIMIT = 1000;

/** The extra kind of a sub-folder name (Featurettes, Behind The Scenes …), or null. */
export function extraFolderKind(name: string): ExtraKind | null {
  return FOLDER_KINDS.find(([pattern]) => pattern.test(name))?.[1] ?? null;
}

/** The extra kind of a file name in the movie folder itself ("Dune-featurette.mkv"), or null. */
export function extraFileKind(name: string): ExtraKind | null {
  if (!VIDEO.test(name)) return null;
  const match = SUFFIX.exec(name);
  if (!match) return null;
  const word = match[1]!.toLowerCase();
  return word === "deletedscene" ? "deleted" : (word as ExtraKind);
}

export interface LocalExtra {
  name: string;
  relativePath: string;
  kind: ExtraKind;
  sizeBytes: number;
  durationSeconds: number | null;
}

type Probe = (file: string) => Promise<number | null>;

export const ffprobeDuration: Probe = (file) =>
  new Promise((resolve) => {
    execFile(
      "ffprobe",
      ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=duration", "-of", "json", file],
      { timeout: 10_000, maxBuffer: 64 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          const value = Number((JSON.parse(String(stdout)) as { format?: { duration?: string } }).format?.duration);
          resolve(Number.isFinite(value) && value > 0 ? Math.round(value) : null);
        } catch {
          resolve(null);
        }
      }
    );
  });

async function listDir(dir: string): Promise<Array<{ name: string; directory: boolean; file: boolean }>> {
  const out: Array<{ name: string; directory: boolean; file: boolean }> = [];
  const handle = await opendir(dir).catch(() => null);
  if (!handle) return out;
  for await (const entry of handle) {
    if (entry.isSymbolicLink()) continue;
    out.push({ name: entry.name, directory: entry.isDirectory(), file: entry.isFile() });
    if (out.length >= DIR_ENTRY_LIMIT) break;
  }
  return out;
}

export async function localMovieExtras(
  mainFiles: readonly string[],
  roots: RegisteredRoot[],
  probe: Probe = ffprobeDuration
): Promise<{ folders: number; extras: LocalExtra[]; truncated: boolean }> {
  const main = new Set(mainFiles.map((file) => path.resolve(file)));
  const folders = [...new Set(mainFiles.map((file) => path.dirname(path.resolve(file))))];
  const found: Array<Omit<LocalExtra, "durationSeconds"> & { absolute: string }> = [];
  let truncated = false;
  let readable = 0;
  for (const folder of folders) {
    try {
      await containPath(folder, roots);
    } catch {
      continue;
    }
    const stat = await lstat(folder).catch(() => null);
    if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
    readable += 1;
    const push = async (absolute: string, kind: ExtraKind) => {
      if (main.has(absolute)) return;
      if (found.length >= EXTRAS_LIMIT) {
        truncated = true;
        return;
      }
      const info = await lstat(absolute).catch(() => null);
      if (!info?.isFile()) return;
      found.push({
        name: path.basename(absolute),
        relativePath: path.relative(folder, absolute).split(path.sep).join("/"),
        kind,
        sizeBytes: info.size,
        absolute,
      });
    };
    for (const entry of await listDir(folder)) {
      if (entry.file) {
        const kind = extraFileKind(entry.name);
        if (kind) await push(path.join(folder, entry.name), kind);
      } else if (entry.directory) {
        const kind = extraFolderKind(entry.name);
        if (!kind) continue;
        const sub = path.join(folder, entry.name);
        for (const child of await listDir(sub)) {
          if (child.file && VIDEO.test(child.name)) await push(path.join(sub, child.name), kind);
        }
      }
    }
  }
  const extras: LocalExtra[] = [];
  for (const { absolute, ...extra } of found.sort((a, b) => a.kind.localeCompare(b.kind) || a.relativePath.localeCompare(b.relativePath))) {
    extras.push({ ...extra, durationSeconds: await probe(absolute) });
  }
  return { folders: readable, extras, truncated };
}

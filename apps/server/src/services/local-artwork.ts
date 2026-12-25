import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { sql, type Db } from "@mediarr/database";
import { extractEpubCover } from "@mediarr/books";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";
import {
  detectGeneralArchiveFormat,
  planZipArchive,
  readZipArchiveEntryBounded,
  statIdentity,
  SystemBsdtarTool,
} from "@mediarr/storage";
import { extractMobiCover, extractPdfCover } from "./book-format-artwork.js";

export interface LocalArtwork {
  bytes: Buffer;
  mediaType: "image/jpeg" | "image/png" | "image/gif" | "image/webp";
  source:
    | "sidecar"
    | "embedded-audio"
    | "embedded-epub"
    | "embedded-mobi"
    | "pdf-first-page"
    | "comic-first-page";
}
const MAX_IMAGE = 4 * 1024 ** 2;
const SIDECAR_NAMES = [
  "cover.jpg",
  "cover.jpeg",
  "cover.png",
  "folder.jpg",
  "folder.png",
  "front.jpg",
];
const imageType = (bytes: Buffer): LocalArtwork["mediaType"] | null => {
  if (bytes.length < 8 || bytes.length > MAX_IMAGE) return null;
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return "image/png";
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))) return "image/gif";
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP")
    return "image/webp";
  return null;
};
const artwork = (bytes: Buffer, source: LocalArtwork["source"]): LocalArtwork | null => {
  const mediaType = imageType(bytes);
  return mediaType ? { bytes, mediaType, source } : null;
};

async function candidates(db: Db, id: string) {
  const identity = await db
    .selectFrom("media_identities")
    .select("kind")
    .where("id", "=", id)
    .executeTakeFirst();
  if (!identity) return null;
  const fields = ["f.path", "f.size_bytes", "f.mtime", "f.device_id", "f.inode"] as const;
  const base = () => db.selectFrom("file_assets as f").where("f.missing_since", "is", null);
  if (identity.kind === "artist" || identity.kind === "album") {
    const files = await base()
      .innerJoin("track_file_mappings as m", "m.file_asset_id", "f.id")
      .innerJoin("tracks as t", "t.id", "m.track_id")
      .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
      .innerJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
      .where(identity.kind === "artist" ? "a.artist_identity_id" : "a.identity_id", "=", id)
      .select(fields)
      .distinct()
      .orderBy("f.path")
      .limit(3)
      .execute();
    return { domains: ["music"], files };
  }
  if (identity.kind === "game") {
    const files = await base()
      .innerJoin("game_editions as e", "e.file_asset_id", "f.id")
      .where("e.game_identity_id", "=", id)
      .select(fields)
      .distinct()
      .orderBy("f.path")
      .limit(3)
      .execute();
    const directories = await db
      .selectFrom("game_editions")
      .select("directory_path")
      .where("game_identity_id", "=", id)
      .where("directory_path", "is not", null)
      .distinct()
      .orderBy("directory_path")
      .limit(3)
      .execute();
    return { domains: ["rom"], files, directories: directories.map((row) => row.directory_path!) };
  }
  if (identity.kind === "work") {
    const files = await base()
      .innerJoin("edition_format_assets as m", "m.file_asset_id", "f.id")
      .innerJoin("book_editions as e", "e.id", "m.edition_id")
      .where("e.work_identity_id", "=", id)
      .select(fields)
      .distinct()
      .orderBy("f.path")
      .limit(3)
      .execute();
    const audioFiles = await base()
      .innerJoin("audiobook_parts as p", "p.file_asset_id", "f.id")
      .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
      .innerJoin("audiobook_editions as e", "e.identity_id", "r.edition_identity_id")
      .where("e.work_identity_id", "=", id)
      .select(fields)
      .distinct()
      .orderBy("f.path")
      .limit(3)
      .execute();
    return { domains: ["book", "audiobook"], files: [...files, ...audioFiles] };
  }
  if (identity.kind === "audiobook-edition") {
    const files = await base()
      .innerJoin("audiobook_parts as p", "p.file_asset_id", "f.id")
      .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
      .where("r.edition_identity_id", "=", id)
      .select(fields)
      .distinct()
      .orderBy("f.path")
      .limit(3)
      .execute();
    return { domains: ["audiobook", "book"], files };
  }
  if (identity.kind === "comic-series" || identity.kind === "comic-issue") {
    const files = await base()
      .innerJoin("comic_issues as i", "i.file_asset_id", "f.id")
      .where(identity.kind === "comic-series" ? "i.series_identity_id" : "i.identity_id", "=", id)
      .select(fields)
      .distinct()
      .orderBy("f.path")
      .limit(3)
      .execute();
    return { domains: ["comic"], files };
  }
  return null;
}

/** Eligibility only; no filesystem reads, extraction, or claim that a cover exists. */
export async function localArtworkPresence(db: Db, ids: string[]): Promise<Set<string>> {
  const result = new Set<string>();
  const requested = new Set(ids);
  const unique = [...requested];
  if (!unique.length) return result;
  // One question per requested ID: does it reach at least one present file? Each branch starts
  // from the requested IDs (an indexed `in` of at most 128) and EXISTS stops at the first present
  // file, so an artist with 3,000 tracks costs one index walk to its first mapped file, not 3,000.
  // Enumerating every attachment of every branch (the earlier full-scan path for long lists) took
  // ~750 ms for a 286-artist library; this takes ~150 ms with the same result.
  for (let offset = 0; offset < unique.length; offset += 128) {
    const keys = sql.join(unique.slice(offset, offset + 128).map((id) => sql`${id}`));
    const rows = await sql<{ id: string }>`
      select a.artist_identity_id as id from album_groups a
      where a.artist_identity_id in (${keys}) and exists (
        select 1 from album_editions e join tracks t on t.album_edition_id=e.id
        join track_file_mappings m on m.track_id=t.id join file_assets f on f.id=m.file_asset_id
        where e.album_group_identity_id=a.identity_id and f.missing_since is null)
      union
      select a.identity_id as id from album_groups a
      where a.identity_id in (${keys}) and exists (
        select 1 from album_editions e join tracks t on t.album_edition_id=e.id
        join track_file_mappings m on m.track_id=t.id join file_assets f on f.id=m.file_asset_id
        where e.album_group_identity_id=a.identity_id and f.missing_since is null)
      union
      select e.work_identity_id as id from book_editions e
      where e.work_identity_id in (${keys}) and exists (
        select 1 from edition_format_assets m join file_assets f on f.id=m.file_asset_id
        where m.edition_id=e.id and f.missing_since is null)
      union
      select e.work_identity_id as id from audiobook_editions e
      where e.work_identity_id in (${keys}) and exists (
        select 1 from audiobook_representations r join audiobook_parts p on p.representation_id=r.id
        join file_assets f on f.id=p.file_asset_id
        where r.edition_identity_id=e.identity_id and f.missing_since is null)
      union
      select r.edition_identity_id as id from audiobook_representations r
      where r.edition_identity_id in (${keys}) and exists (
        select 1 from audiobook_parts p join file_assets f on f.id=p.file_asset_id
        where p.representation_id=r.id and f.missing_since is null)
      union
      select i.series_identity_id as id from comic_issues i join file_assets f on f.id=i.file_asset_id
      where i.series_identity_id in (${keys}) and f.missing_since is null
      union
      select i.identity_id as id from comic_issues i join file_assets f on f.id=i.file_asset_id
      where i.identity_id in (${keys}) and f.missing_since is null
    `.execute(db);
    for (const row of rows.rows) if (requested.has(row.id)) result.add(row.id);
  }
  for (let offset = 0; offset < unique.length; offset += 128) {
    const games = await db
      .selectFrom("game_editions as e")
      .leftJoin("file_assets as f", "f.id", "e.file_asset_id")
      .select("e.game_identity_id as id")
      .distinct()
      .where("e.game_identity_id", "in", unique.slice(offset, offset + 128))
      .where((eb) =>
        eb.or([
          eb("e.directory_path", "is not", null),
          eb.and([eb("f.id", "is not", null), eb("f.missing_since", "is", null)]),
        ])
      )
      .execute();
    for (const game of games) result.add(game.id);
  }
  // AU-B1: a candidate is only "has files"; an identity whose folder was looked at and held no image
  // is not offered again for a while, so lists stop handing out poster URLs that answer 404.
  for (const id of result) if (knownWithoutLocalArtwork(id)) result.delete(id);
  return result;
}

/**
 * AU-B1: identities whose local folder held no usable image when the artwork route looked. Kept in
 * memory, bounded and time-limited: an image added later is offered again after the window (or a
 * restart), and an identity that does have an image is never on the list.
 */
const NO_LOCAL_ARTWORK_TTL_MS = 12 * 60 * 60 * 1000;
const NO_LOCAL_ARTWORK_MAX = 20_000;
const noLocalArtwork = new Map<string, number>();
export function rememberNoLocalArtwork(identityId: string, now = Date.now()): void {
  noLocalArtwork.delete(identityId);
  if (noLocalArtwork.size >= NO_LOCAL_ARTWORK_MAX) {
    const oldest = noLocalArtwork.keys().next().value;
    if (oldest !== undefined) noLocalArtwork.delete(oldest);
  }
  noLocalArtwork.set(identityId, now + NO_LOCAL_ARTWORK_TTL_MS);
}
export function forgetNoLocalArtwork(identityId: string): void {
  noLocalArtwork.delete(identityId);
}
export function knownWithoutLocalArtwork(identityId: string, now = Date.now()): boolean {
  const until = noLocalArtwork.get(identityId);
  if (until === undefined) return false;
  if (until <= now) {
    noLocalArtwork.delete(identityId);
    return false;
  }
  return true;
}

const run = (
  command: string,
  args: string[],
  maxBuffer: number,
  input?: Buffer
): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { timeout: 10000, maxBuffer, windowsHide: true, encoding: "buffer" },
      (error, stdout) => (error ? reject(error) : resolve(stdout))
    );
    if (input) {
      // A tool that stops early closes its input; its exit code is the answer.
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(input);
    }
  });
async function audioCover(file: string): Promise<Buffer> {
  const info = JSON.parse(
    (
      await run(
        "ffprobe",
        ["-v", "error", "-protocol_whitelist", "file,pipe", "-show_streams", "-of", "json", file],
        256 * 1024
      )
    ).toString()
  ) as {
    streams?: {
      index?: number;
      codec_type?: string;
      width?: number;
      height?: number;
      disposition?: { attached_pic?: number };
    }[];
  };
  const stream = info.streams?.find(
    (s) =>
      s.codec_type === "video" &&
      s.disposition?.attached_pic === 1 &&
      Number.isInteger(s.index) &&
      s.index! >= 0
  );
  if (!stream) throw new Error("No explicitly attached picture");
  if (
    !stream.width ||
    !stream.height ||
    stream.width < 1 ||
    stream.height < 1 ||
    stream.width > 8192 ||
    stream.height > 8192 ||
    stream.width * stream.height > 32000000
  )
    throw new Error("Attached picture dimensions exceed budget");
  return run(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-protocol_whitelist",
      "file,pipe",
      "-i",
      file,
      "-map",
      `0:${stream.index}`,
      "-frames:v",
      "1",
      "-c:v",
      "mjpeg",
      "-vf",
      "scale=w='min(800,iw)':h='min(800,ih)':force_original_aspect_ratio=decrease",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    MAX_IMAGE
  );
}

async function safeIdentity(file: string, roots: RegisteredRoot[]) {
  await containPath(file, roots);
  if (!(await lstat(file)).isFile()) throw new Error("Artwork source is not a regular file");
  return statIdentity(file);
}

/** Cheap current-source identity for the in-memory artwork cache. Every eligible attachment and
 * possible sidecar contributes, so a new preferred cover invalidates an older embedded cover too.
 * Extraction still performs its own pre/post identity checks after a cache miss.
 */
export async function localArtworkFingerprint(
  db: Db,
  identityId: string,
  roots: RegisteredRoot[]
): Promise<string | null> {
  const found = await candidates(db, identityId);
  if (!found) return null;
  const allowed = roots.filter(
    (root) => root.kind === "library" && found.domains.includes(root.domain ?? "")
  );
  if (!allowed.length) return null;
  const fingerprint: unknown[] = [found.domains];
  const inspect = async (target: string, directory = false) => {
    try {
      await containPath(target, allowed);
      const stat = await lstat(target, { bigint: true });
      if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())) return null;
      return [
        String(stat.dev),
        String(stat.ino),
        String(stat.size),
        String(stat.mtimeMs),
        String(stat.ctimeMs),
      ];
    } catch {
      return null;
    }
  };
  // Every track of an album shares one folder: its sidecars are inspected once, not once per track
  // (an album of 15 tracks made about a hundred slow share lookups per cover). Inspections run in
  // parallel; the fingerprint keeps a fixed order so equal states give equal strings.
  const sidecars = (directory: string) =>
    Promise.all(
      SIDECAR_NAMES.map(async (name) => {
        const target = path.join(directory, name);
        return [target, await inspect(target)];
      })
    );
  if ("directories" in found && found.directories) {
    for (const directory of found.directories) {
      fingerprint.push([directory, await inspect(directory, true)], ...(await sidecars(directory)));
    }
  }
  const sidecarDirectories = new Set<string>();
  const files = await Promise.all(
    found.files.map(async (file) => {
      const ext = path.extname(file.path).toLowerCase();
      if (found.domains.includes("rom") || [".flac", ".mp3", ".m4b", ".m4a"].includes(ext))
        sidecarDirectories.add(path.dirname(file.path));
      return [file.path, file.size_bytes, file.mtime, file.device_id, file.inode, await inspect(file.path)];
    })
  );
  fingerprint.push(...files);
  for (const directory of [...sidecarDirectories].sort()) fingerprint.push(...(await sidecars(directory)));
  return JSON.stringify(fingerprint);
}
async function sidecar(
  file: string,
  roots: RegisteredRoot[],
  directory = path.dirname(file),
  names: readonly string[] = SIDECAR_NAMES
): Promise<LocalArtwork | null> {
  for (const name of names) {
    const cover = path.join(directory, name);
    try {
      const before = await safeIdentity(cover, roots);
      if (before.sizeBytes > MAX_IMAGE) continue;
      const handle = await open(cover, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      let bytes: Buffer;
      try {
        const actual = await handle.stat({ bigint: true });
        if (
          !actual.isFile() ||
          Number(actual.size) !== before.sizeBytes ||
          String(actual.dev) !== before.deviceId ||
          String(actual.ino) !== before.inode ||
          new Date(Number(actual.mtimeMs)).toISOString() !== before.mtime
        )
          continue;
        bytes = Buffer.alloc(before.sizeBytes);
        const read = await handle.read(bytes, 0, bytes.length, 0);
        if (read.bytesRead !== bytes.length) continue;
      } finally {
        await handle.close();
      }
      if (JSON.stringify(before) !== JSON.stringify(await safeIdentity(cover, roots))) continue;
      const result = artwork(bytes, "sidecar");
      if (result) return result;
    } catch {
      /* Missing, inaccessible, linked or unsupported sidecar: try the next name. */
    }
  }
  return null;
}

/** An already recorded image sidecar; retains the bounded no-follow, pre/post identity reader. */
export function readRecordedArtworkFile(file: string, roots: RegisteredRoot[]): Promise<LocalArtwork | null> {
  return sidecar(file, roots, path.dirname(file), [path.basename(file)]);
}

/** Bounded plan of a comic ZIP archive, or null when its central directory is unsafe to read. */
async function planComicZip(file: string) {
  // Bound central-directory allocation before invoking the shared streaming ZIP reader.
  const handle = await open(file, "r");
  try {
    const st = await handle.stat();
    const bytes = Buffer.alloc(Math.min(st.size, 65557));
    await handle.read(bytes, 0, bytes.length, st.size - bytes.length);
    let safe = false;
    for (let i = bytes.length - 22; i >= 0; i--) {
      if (
        bytes.readUInt32LE(i) !== 0x06054b50 ||
        i + 22 + bytes.readUInt16LE(i + 20) !== bytes.length
      )
        continue;
      safe =
        bytes.readUInt16LE(i + 4) === 0 &&
        bytes.readUInt16LE(i + 6) === 0 &&
        bytes.readUInt16LE(i + 8) === bytes.readUInt16LE(i + 10) &&
        bytes.readUInt16LE(i + 10) <= 5000 &&
        bytes.readUInt32LE(i + 12) <= 4 * 1024 ** 2 &&
        bytes.readUInt32LE(i + 16) + bytes.readUInt32LE(i + 12) <= st.size - bytes.length + i;
      break;
    }
    if (!safe) return null;
  } finally {
    await handle.close();
  }
  return planZipArchive(file, {
    maxArchives: 1,
    maxEntries: 5000,
    maxTotalUncompressedBytes: 4 * 1024 ** 3,
    maxEntryUncompressedBytes: 128 * 1024 ** 2,
    maxCompressionRatio: 200,
    maxRecursionDepth: 0,
    compressionRatioFloorBytes: 65536,
  });
}

/** Reads one named file from a RAR or 7z comic; the bundled bsdtar unless a test replaces it. */
export type ComicEntryReader = SystemBsdtarTool["readEntry"];
const bsdtar = new SystemBsdtarTool();
const readPackedEntry: ComicEntryReader = (...args) => bsdtar.readEntry(...args);

/**
 * OM068: the bytes of one entry of a comic archive chosen by `pick`, bounded to `max` bytes. The
 * content decides how it is opened, not the extension: many .cbr files are ZIPs and the reverse.
 * Read only; returns null when the archive is unsafe or has no such entry.
 */
export async function readComicArchiveEntry(
  file: string,
  pick: (path: string) => boolean,
  max: number,
  readPacked: ComicEntryReader = readPackedEntry
): Promise<Buffer | null> {
  const format = await detectGeneralArchiveFormat(file);
  if (format === "rar" || format === "7z") return readPacked(file, (paths) => paths.find(pick), max);
  const plan = await planComicZip(file);
  if (!plan) return null;
  const entry = plan.entries.find((candidate) => candidate.kind === "file" && pick(candidate.path));
  if (!entry) return null;
  return readZipArchiveEntryBounded(file, plan, (path) => path === entry.path, max);
}

const firstPage = (paths: string[]): string | undefined =>
  paths
    .filter((page) => /\.(jpe?g|png|gif|webp)$/i.test(page) && !page.startsWith("__MACOSX/"))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }) || a.localeCompare(b))[0];

/** Scanned pages are often larger than a cover may be; those are scaled down to one. */
const MAX_PAGE = 32 * 1024 ** 2;
const scaledPage = (page: Buffer): Promise<Buffer> =>
  run(
    "ffmpeg",
    [
      "-nostdin", "-v", "error", "-protocol_whitelist", "pipe", "-max_pixels", "64000000",
      "-i", "pipe:0", "-frames:v", "1", "-c:v", "mjpeg",
      "-vf", "scale=w='min(800,iw)':h='min(800,ih)':force_original_aspect_ratio=decrease",
      "-f", "image2pipe", "pipe:1",
    ],
    MAX_IMAGE,
    page
  );

async function comicPage(
  file: string,
  readPacked: ComicEntryReader = readPackedEntry,
  scale = scaledPage
): Promise<Buffer | null> {
  const format = await detectGeneralArchiveFormat(file);
  let page: Buffer | null;
  if (format === "rar" || format === "7z") page = await readPacked(file, firstPage, MAX_PAGE);
  else {
    const plan = await planComicZip(file);
    if (!plan) return null;
    const first = firstPage(
      plan.entries.filter((entry) => entry.kind === "file").map((entry) => entry.path)
    );
    page = first
      ? await readZipArchiveEntryBounded(file, plan, (entry) => entry === first, MAX_PAGE)
      : null;
  }
  return page && page.length > MAX_IMAGE ? scale(page) : page;
}

/** Uses only attached assets inside their configured domain roots; never writes media or cache files.
 * Archive readers and external tools reopen paths: pre/post identity fences reject changes,
 * but deployments must prevent hostile concurrent replacement of media directory ancestors.
 */
export async function resolveLocalArtwork(
  db: Db,
  identityId: string,
  roots: RegisteredRoot[],
  options: {
    audioCoverRunner?: (file: string) => Promise<Buffer>;
    comicEntryReader?: ComicEntryReader;
    pageScaler?: (page: Buffer) => Promise<Buffer>;
  } = {}
): Promise<LocalArtwork | null> {
  const found = await candidates(db, identityId);
  if (!found) return null;
  const allowed = roots.filter(
    (root) => root.kind === "library" && found.domains.includes(root.domain ?? "")
  );
  if (!allowed.length) return null;
  if ("directories" in found && found.directories) {
    for (const directory of found.directories) {
      try {
        const identity = async () => {
          await containPath(directory, allowed);
          const stat = await lstat(directory, { bigint: true });
          if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new Error("Game artwork directory is not a real directory");
          return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}`;
        };
        const before = await identity();
        const result = await sidecar(directory, allowed, directory);
        if (result && before === (await identity())) return result;
      } catch {
        /* Inaccessible, changed or out-of-root game directory is not artwork. */
      }
    }
  }
  // A folder without a sidecar is probed once; the next track in it goes straight to its own cover.
  const probedDirectories = new Set<string>();
  for (const file of found.files) {
    try {
      const before = await safeIdentity(file.path, allowed);
      // The recorded device number is not compared: the kernel hands a mount a new one when the
      // container or host restarts, which made every registered cover unreadable (live: 62 became 70).
      // Containment in the registered root, size, modification time and inode still pin the file, and
      // this path only reads a cover; it never authorizes a change to the file.
      if (
        before.sizeBytes !== file.size_bytes ||
        before.mtime !== file.mtime ||
        (file.inode !== null && before.inode !== file.inode)
      )
        continue;
      let result: LocalArtwork | null = null;
      const ext = path.extname(file.path).toLowerCase();
      if (
        (found.domains.includes("rom") || [".flac", ".mp3", ".m4b", ".m4a"].includes(ext)) &&
        !probedDirectories.has(path.dirname(file.path))
      ) {
        probedDirectories.add(path.dirname(file.path));
        result = await sidecar(file.path, allowed);
      }
      if (!result && found.domains.includes("rom")) continue;
      if (!result && [".flac", ".mp3", ".m4b", ".m4a"].includes(ext)) {
        result = artwork(
          await (options.audioCoverRunner ?? audioCover)(file.path),
          "embedded-audio"
        );
      } else if (!result && ext === ".epub") {
        // The shared cover reader reads bounded selected entries rather than buffering the book.
        const cover = (await extractEpubCover(file.path)).cover;
        if (cover) result = artwork(Buffer.from(cover.bytes), "embedded-epub");
      } else if (!result && [".mobi", ".azw", ".azw3"].includes(ext)) {
        const cover = await extractMobiCover(file.path);
        if (cover) result = artwork(cover, "embedded-mobi");
      } else if (!result && ext === ".pdf") {
        const cover = await extractPdfCover(file.path);
        if (cover) result = artwork(cover, "pdf-first-page");
      } else if (!result && (ext === ".cbz" || ext === ".cbr")) {
        const bytes = await comicPage(file.path, options.comicEntryReader, options.pageScaler);
        if (bytes) result = artwork(bytes, "comic-first-page");
      }
      if (
        result &&
        JSON.stringify(before) === JSON.stringify(await safeIdentity(file.path, allowed))
      )
        return result;
    } catch {
      /* A failed candidate is not artwork; try another registered asset. */
    }
  }
  return null;
}

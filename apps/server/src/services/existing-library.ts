import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { access, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { lockBookIsbnWrite, type Db } from "@mediarr/database";
import {
  containPath,
  discover,
  type RegisteredRoot,
  type DiscoveredFile,
} from "@mediarr/workbench";
import { OwnershipGraph, statIdentity, withPresentFileBinding } from "@mediarr/storage";
import type { AudioProbeRunner } from "@mediarr/audiobooks";
import {
  inspectExistingBook,
  inspectExistingAudiobook,
  registerExistingBook,
  registerExistingAudiobook,
} from "./existing-books.js";
import { inspectExistingMusic, registerExistingMusic } from "./existing-music.js";
import { inspectExistingComic, registerExistingComic } from "./existing-comics.js";
import { discoveryCursorKey } from "./discoveryCursorKey.js";

/** Job error when a saved continuation no longer verifies (the web offers a fresh scan). */
export const EXISTING_SCAN_CURSOR_INVALID =
  "CURSOR_INVALID: the saved scan position is no longer valid; start a new scan from the beginning";

export const existingDomains = [
  "music",
  "book",
  "audiobook",
  "comic",
  "podcast",
  "creator",
  "rom",
] as const;
const audio = [".mp3", ".m4b", ".m4a", ".flac", ".ogg", ".opus", ".wav", ".aac"];
const extensions: Record<string, string[]> = {
  music: audio,
  audiobook: audio,
  book: [".epub", ".mobi", ".azw3", ".pdf", ...audio],
  comic: [".cbz", ".cbr"],
  podcast: audio,
  creator: [".mp4", ".mkv", ".webm", ...audio],
};
export interface ExistingLibraryReport {
  rootId: string;
  mode: "preview" | "apply";
  examined: number;
  matched: number;
  registered: number;
  ownershipReconciled: number;
  review: number;
  skipped: number;
  cursor: string | null;
  complete: boolean;
  examples: { path: string; reason: string }[];
}

// Metadata reads can overlap; identity creation is serialized across scans on both DB drivers.
let registrationTail: Promise<void> = Promise.resolve();
async function serializedRegistration(operation: () => Promise<void>): Promise<void> {
  const previous = registrationTail;
  let release!: () => void;
  registrationTail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    await operation();
  } finally {
    release();
  }
}
const boundedProbe: AudioProbeRunner = (file) =>
  new Promise((resolve, reject) => {
    execFile(
      "ffprobe",
      [
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        "-show_chapters",
        file,
      ],
      { timeout: 30000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (error, stdout) =>
        error
          ? reject(new Error("Audio metadata probe failed or exceeded its limit"))
          : resolve(stdout)
    );
  });

async function alreadyAttached(db: Db, domain: string, assetId: string): Promise<boolean> {
  if (domain === "music")
    return !!(await db
      .selectFrom("track_file_mappings")
      .select("track_id")
      .where("file_asset_id", "=", assetId)
      .executeTakeFirst());
  if (domain === "book")
    return !!(await db
      .selectFrom("edition_format_assets")
      .select("edition_id")
      .where("file_asset_id", "=", assetId)
      .executeTakeFirst());
  if (domain === "audiobook")
    return !!(await db
      .selectFrom("audiobook_parts")
      .select("id")
      .where("file_asset_id", "=", assetId)
      .executeTakeFirst());
  if (domain === "comic")
    return (
      (
        await db
          .selectFrom("comic_issues")
          .select("identity_id")
          .where("file_asset_id", "=", assetId)
          .limit(2)
          .execute()
      ).length === 1
    );
  // Podcast and Creator discovery deliberately do not infer identity from a filename.
  // Once their own feed/channel workflows have already attached an exact file_asset,
  // however, an existing-library apply can safely restore its ownership evidence.
  if (domain === "podcast")
    return !!(await db
      .selectFrom("podcast_episodes")
      .select("identity_id")
      .where("file_asset_id", "=", assetId)
      .executeTakeFirst());
  if (domain === "creator")
    return !!(await db
      .selectFrom("creator_media")
      .select("identity_id")
      .where("file_asset_id", "=", assetId)
      .executeTakeFirst());
  return false;
}

/** A bounded page of observations. Never moves, rewrites or deletes any source file. */
export async function scanExistingLibrary(
  db: Db,
  root: RegisteredRoot,
  options: {
    mode: "preview" | "apply";
    cursor?: string | null;
    signal?: AbortSignal;
    probe?: AudioProbeRunner;
    limit?: number;
    onProgress?: (report: ExistingLibraryReport) => Promise<void>;
  }
): Promise<ExistingLibraryReport> {
  if (root.kind !== "library" || !extensions[root.domain ?? ""])
    throw new Error("Unsupported library root");
  const rootStat = await lstat(root.path).catch(() => null);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink())
    throw new Error("Library root unavailable");
  await access(root.path, constants.R_OK).catch(() => {
    throw new Error("Library root unavailable");
  });
  const page = await discover(root.path, options.cursor ?? null, {
    roots: [root],
    limit: Math.min(1000, Math.max(1, options.limit ?? 1000)),
    maxEntries: 20000,
    extensions: extensions[root.domain!]!,
    // persisted key: the durable scan checkpoint (job result cursor) survives a restart
    cursorKey: () => discoveryCursorKey(db),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const report: ExistingLibraryReport = {
    rootId: root.id,
    mode: options.mode,
    examined: 0,
    matched: 0,
    registered: 0,
    ownershipReconciled: 0,
    review: 0,
    skipped: page.skipped.length,
    cursor: page.cursor,
    complete: !page.cursor && !page.truncated,
    examples: [],
  };
  const probe = options.probe ?? boundedProbe;
  const inspect = async (file: DiscoveredFile) => {
    options.signal?.throwIfAborted();
    report.examined++;
    try {
      await containPath(file.path, [root]);
      if (!(await lstat(file.path)).isFile()) throw new Error("Source is no longer a regular file");
      const before = await statIdentity(file.path);
      const domain =
        root.domain === "book" && audio.includes(path.extname(file.path).toLowerCase())
          ? "audiobook"
          : root.domain!;
      if (options.mode === "apply") {
        const attached = await db
          .selectFrom("file_assets")
          .selectAll()
          .where("path", "=", file.path)
          .executeTakeFirst();
        if (
          attached &&
          attached.size_bytes === before.sizeBytes &&
          attached.mtime === before.mtime &&
          attached.device_id === before.deviceId &&
          attached.inode === before.inode &&
          (await alreadyAttached(db, domain, attached.id))
        ) {
          await serializedRegistration(async () => {
            options.signal?.throwIfAborted();
            await containPath(file.path, [root]);
            if (
              !(await lstat(file.path)).isFile() ||
              JSON.stringify(before) !== JSON.stringify(await statIdentity(file.path))
            )
              throw new Error("Source changed while checking its existing attachment");
            await db.transaction().execute(async (tx) => {
              // Tentative recovery rolls back if the paired destructive journal refuses admission.
              await tx
                .updateTable("file_assets")
                .set({ missing_since: null, updated_at: new Date().toISOString() })
                .where("id", "=", attached.id)
                .where("missing_since", "is not", null)
                .where("size_bytes", "=", before.sizeBytes)
                .where("mtime", "=", before.mtime)
                .where("device_id", "=", before.deviceId)
                .where("inode", "=", before.inode)
                .execute();
              await withPresentFileBinding(tx, attached.id, async (admitted) => {
                const current = await admitted
                  .selectFrom("file_assets")
                  .selectAll()
                  .where("id", "=", attached.id)
                  .where("path", "=", file.path)
                  .executeTakeFirst();
                if (
                  !current ||
                  current.size_bytes !== before.sizeBytes ||
                  current.mtime !== before.mtime ||
                  current.device_id !== before.deviceId ||
                  current.inode !== before.inode ||
                  !(await alreadyAttached(admitted, domain, current.id))
                )
                  throw new Error("Source changed while checking its existing attachment");
                await new OwnershipGraph(admitted).ingestLibraryFile(current.id, file.path, before);
              });
            });
          });
          report.matched++;
          // This asset was already attached; report the ownership refresh without
          // claiming another new registration on every unchanged rescan.
          report.ownershipReconciled++;
          return;
        }
      }
      let register: ((tx: Db, id: string) => Promise<string>) | null = null;
      let materialIsbnRegistration = false;
      if (root.domain === "music") {
        const evidence = await inspectExistingMusic(file.path, probe);
        if (evidence) register = (tx, id) => registerExistingMusic(tx, evidence, id);
      } else if (
        root.domain === "audiobook" ||
        (root.domain === "book" && audio.includes(path.extname(file.path).toLowerCase()))
      ) {
        const evidence = await inspectExistingAudiobook(file.path, probe);
        if (evidence) {
          register = (tx, id) => registerExistingAudiobook(tx, evidence, id);
          materialIsbnRegistration = true;
        }
      } else if (root.domain === "book") {
        const evidence = await inspectExistingBook(file.path);
        if (evidence) {
          register = (tx, id) => registerExistingBook(tx, evidence, id);
          materialIsbnRegistration = true;
        }
      } else if (root.domain === "comic") {
        const evidence = await inspectExistingComic(file.path);
        if (evidence) register = (tx, id) => registerExistingComic(tx, evidence, id);
      }
      if (!register)
        throw new Error(
          root.domain === "podcast" || root.domain === "creator"
            ? "Needs an explicit feed or channel identity before registration"
            : "Metadata is missing, ambiguous or unsupported"
        );
      await containPath(file.path, [root]);
      if (!(await lstat(file.path)).isFile()) throw new Error("Source changed during inspection");
      const after = await statIdentity(file.path);
      if (JSON.stringify(before) !== JSON.stringify(after))
        throw new Error("Source changed during inspection");
      const apply = register;
      options.signal?.throwIfAborted();
      if (options.mode === "apply") {
        await serializedRegistration(async () => {
          options.signal?.throwIfAborted();
          await containPath(file.path, [root]);
          if (
            !(await lstat(file.path)).isFile() ||
            JSON.stringify(after) !== JSON.stringify(await statIdentity(file.path))
          )
            throw new Error("Source changed while awaiting registration");
          await db.transaction().execute(async (tx) => {
            if (materialIsbnRegistration) await lockBookIsbnWrite(tx);
            const existing = await tx
              .selectFrom("file_assets")
              .selectAll()
              .where("path", "=", file.path)
              .executeTakeFirst();
            if (
              existing &&
              (existing.size_bytes !== after.sizeBytes ||
                existing.mtime !== after.mtime ||
                (existing.device_id !== null && existing.device_id !== after.deviceId) ||
                (existing.inode !== null && existing.inode !== after.inode))
            )
              throw new Error("Registered file changed; review its existing attachment first");
            const id = existing?.id ?? randomUUID();
            const now = new Date().toISOString();
            if (!existing)
              await tx
                .insertInto("file_assets")
                .values({
                  id,
                  path: file.path,
                  size_bytes: after.sizeBytes,
                  mtime: after.mtime,
                  device_id: after.deviceId,
                  inode: after.inode,
                  link_count: after.linkCount,
                  media_info: null,
                  quick_hash: null,
                  import_quality: null,
                  post_processing_until: null,
                  verified_at: null,
                  missing_since: null,
                  discovered_at: now,
                  created_at: now,
                  updated_at: now,
                })
                .execute();
            if (existing?.missing_since !== null && existing?.missing_since !== undefined)
              await tx
                .updateTable("file_assets")
                .set({ missing_since: null, updated_at: now })
                .where("id", "=", id)
                .execute();
            await withPresentFileBinding(tx, id, async (admitted) => {
              const current = await admitted
                .selectFrom("file_assets")
                .select(["path", "size_bytes", "mtime", "device_id", "inode"])
                .where("id", "=", id)
                .executeTakeFirst();
              if (
                !current ||
                current.path !== file.path ||
                current.size_bytes !== after.sizeBytes ||
                current.mtime !== after.mtime ||
                (current.device_id !== null && current.device_id !== after.deviceId) ||
                (current.inode !== null && current.inode !== after.inode)
              )
                throw new Error("Registered file changed; review its existing attachment first");
              await apply(admitted, id);
              await new OwnershipGraph(admitted).ingestLibraryFile(id, file.path, after);
            });
          });
        });
        report.registered++;
        report.ownershipReconciled++;
      }
      report.matched++;
    } catch (error) {
      options.signal?.throwIfAborted();
      report.review++;
      if (report.examples.length < 100)
        report.examples.push({
          path: file.relativePath,
          reason:
            error instanceof Error && !/ENOENT|EACCES|SQLITE|constraint/i.test(error.message)
              ? error.message.slice(0, 240)
              : "File could not be inspected or linked; review required",
        });
    }
  };
  for (let offset = 0; offset < page.files.length; offset += 4) {
    const results = await Promise.allSettled(page.files.slice(offset, offset + 4).map(inspect));
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    if (offset % 20 === 0) await options.onProgress?.(report);
  }
  await options.onProgress?.(report);
  return report;
}

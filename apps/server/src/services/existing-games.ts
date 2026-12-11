import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, opendir, open } from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";
import { isMediarrInternalEntryName, OwnershipGraph, statIdentity } from "@mediarr/storage";
import type { ExistingLibraryReport } from "./existing-library.js";

const formats: Record<string, string[]> = {
  wii: [".iso", ".wbfs", ".rvz"],
  switch: [".nsp", ".xci", ".nsz", ".xcz"],
  ps4: [".pkg"],
  ps5: [".pkg"],
  psv: [".vpk"],
  nds: [".nds"],
  psp: [".iso", ".cso", ".chd"],
  gba: [".gba", ".zip", ".7z"],
  n64: [".n64", ".z64", ".v64", ".zip", ".7z"],
  "3ds": [".3ds", ".cia", ".cci"],
  ps2: [".iso", ".chd"],
  ps3: [".iso", ".pkg"],
  ps1: [".chd", ".pbp", ".iso"],
  snes: [".sfc", ".smc", ".zip", ".7z"],
  gbc: [".gbc", ".gb", ".zip", ".7z"],
  gb: [".gb", ".gbc", ".zip", ".7z"],
  nes: [".nes", ".zip", ".7z"],
  ngc: [".iso", ".gcm", ".rvz"],
};
let tail = Promise.resolve();
async function serialized(fn: () => Promise<void>) {
  const prior = tail;
  let release!: () => void;
  tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prior;
  try {
    await fn();
  } finally {
    release();
  }
}
export async function scanExistingGames(
  db: Db,
  root: RegisteredRoot,
  options: {
    mode: "preview" | "apply";
    signal?: AbortSignal;
    onProgress?: (report: ExistingLibraryReport) => Promise<void>;
  }
): Promise<ExistingLibraryReport> {
  if (root.kind !== "library" || root.domain !== "rom")
    throw new Error("Select the registered Games library");
  const rootStat = await lstat(root.path);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
    throw new Error("Games root is unavailable");
  const report: ExistingLibraryReport = {
    rootId: root.id,
    mode: options.mode,
    examined: 0,
    matched: 0,
    registered: 0,
    ownershipReconciled: 0,
    review: 0,
    skipped: 0,
    cursor: null,
    complete: false,
    examples: [],
  };
  let visited = 0;
  let limitReached = false;
  const entries = async (dir: string) => {
    options.signal?.throwIfAborted();
    await containPath(dir, [root]);
    const st = await lstat(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error("Directory identity changed");
    const rows: Dirent[] = [];
    for await (const entry of await opendir(dir)) {
      options.signal?.throwIfAborted();
      if (++visited > 100000) {
        limitReached = true;
        throw new Error("Games inventory reached its 100000-entry limit");
      }
      // the per-root recycle bin and dedup stages are Mediarr-owned, never inventory
      if (!isMediarrInternalEntryName(entry.name)) rows.push(entry);
    }
    return rows.sort((a, b) => a.name.localeCompare(b.name));
  };
  const regular = async (file: string) => {
    await containPath(file, [root]);
    const st = await lstat(file);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error("Not a regular contained file");
    return statIdentity(file);
  };
  const record = async (
    platform: string,
    title: string,
    location: string,
    directoryBytes?: number,
    verifyDirectory?: () => Promise<void>
  ) => {
    report.examined++;
    const before = directoryBytes === undefined ? await regular(location) : null;
    if (before && before.sizeBytes === 0) throw new Error("Empty ROM file");
    await verifyDirectory?.();
    if (options.mode === "apply")
      await serialized(async () => {
        options.signal?.throwIfAborted();
        await verifyDirectory?.();
        if (before && JSON.stringify(before) !== JSON.stringify(await regular(location)))
          throw new Error("Source changed during observation");
        await db.transaction().execute(async (tx) => {
          let assetId: string | null = null;
          if (before) {
            const existing = await tx
              .selectFrom("file_assets")
              .selectAll()
              .where("path", "=", location)
              .executeTakeFirst();
            if (
              existing &&
              (existing.size_bytes !== before.sizeBytes ||
                existing.mtime !== before.mtime ||
                existing.inode !== before.inode ||
                existing.device_id !== before.deviceId)
            )
              throw new Error("Registered ROM changed; review required");
            assetId = existing?.id ?? randomUUID();
            if (existing?.missing_since) {
              await tx
                .updateTable("file_assets")
                .set({ missing_since: null, updated_at: new Date().toISOString() })
                .where("id", "=", existing.id)
                .execute();
            }
            if (!existing) {
              const now = new Date().toISOString();
              await tx
                .insertInto("file_assets")
                .values({
                  id: assetId,
                  path: location,
                  size_bytes: before.sizeBytes,
                  mtime: before.mtime,
                  device_id: before.deviceId,
                  inode: before.inode,
                  link_count: before.linkCount,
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
            }
            // A regular ROM is a single file_asset and can therefore use the same
            // one-file library-owner rule as the other existing-library paths.
            // Directory releases and multi-file disc images deliberately have no
            // file_asset here: treating one member or their directory as a file
            // claim would create unsafe ownership evidence for deletion planning.
            await new OwnershipGraph(tx).ingestLibraryFile(assetId, location, before);
          }
          const existingEdition = await tx
            .selectFrom("game_editions")
            .select("id")
            .where(assetId ? "file_asset_id" : "directory_path", "=", assetId ?? location)
            .executeTakeFirst();
          if (existingEdition) {
            if (directoryBytes !== undefined)
              await tx
                .updateTable("game_editions")
                .set({ directory_size_bytes: directoryBytes })
                .where("id", "=", existingEdition.id)
                .execute();
            return;
          }
          let platformRow = await tx
            .selectFrom("game_platforms")
            .select("id")
            .where("name", "=", platform)
            .executeTakeFirst();
          if (!platformRow) {
            platformRow = { id: randomUUID() };
            await tx
              .insertInto("game_platforms")
              .values({ ...platformRow, name: platform, maker: null })
              .execute();
          }
          let game = await tx
            .selectFrom("games")
            .select("identity_id")
            .where("platform_id", "=", platformRow.id)
            .where("title", "=", title)
            .executeTakeFirst();
          if (!game) {
            game = { identity_id: await new IdentityRepository(tx).create("game") };
            await tx
              .insertInto("games")
              .values({ ...game, platform_id: platformRow.id, title, monitored: 0 })
              .execute();
          }
          await tx
            .insertInto("game_editions")
            .values({
              id: randomUUID(),
              game_identity_id: game.identity_id,
              region: null,
              revision: null,
              disc_number: null,
              file_asset_id: assetId,
              directory_path: before ? null : location,
              directory_size_bytes: directoryBytes ?? null,
            })
            .execute();
        });
      });
    report.matched++;
    if (options.mode === "apply") {
      report.registered++;
      if (before) report.ownershipReconciled++;
    }
  };
  const review = (file: string, error: unknown) => {
    options.signal?.throwIfAborted();
    report.review++;
    if (report.examples.length < 100)
      report.examples.push({
        path: path.relative(root.path, file),
        reason:
          error instanceof Error && !/ENOENT|EACCES|SQLITE|constraint/i.test(error.message)
            ? error.message.slice(0, 200)
            : "Could not inspect or register game",
      });
  };
  try {
    for (const top of await entries(root.path)) {
      if (top.isSymbolicLink() || !top.isDirectory()) {
        report.skipped++;
        continue;
      }
      const topPath = path.join(root.path, top.name);
      if (top.name.toLowerCase() === "pc") {
        for (const gameDir of await entries(topPath)) {
          const location = path.join(topPath, gameDir.name);
          if (!gameDir.isDirectory() || gameDir.isSymbolicLink()) {
            report.skipped++;
            continue;
          }
          try {
            let bytes = 0;
            const initialDirectory = await lstat(location);
            let files = 0;
            const stack = [location];
            while (stack.length)
              for (const entry of await entries(stack.pop()!)) {
                const file = path.join(entry.parentPath, entry.name);
                if (entry.isSymbolicLink()) {
                  report.skipped++;
                  continue;
                }
                if (entry.isDirectory()) stack.push(file);
                else if (entry.isFile()) {
                  bytes += (await regular(file)).sizeBytes;
                  files++;
                }
              }
            if (!files) throw new Error("Empty PC release folder");
            await record("PC", gameDir.name, location, bytes, async () => {
              await containPath(location, [root]);
              const current = await lstat(location);
              if (
                !current.isDirectory() ||
                current.isSymbolicLink() ||
                current.ino !== initialDirectory.ino ||
                current.dev !== initialDirectory.dev ||
                current.mtimeMs !== initialDirectory.mtimeMs
              )
                throw new Error("PC directory changed during observation");
            });
          } catch (error) {
            review(location, error);
          }
          await options.onProgress?.(report);
          if (limitReached) return report;
        }
      } else if (top.name.toLowerCase() === "roms") {
        for (const platform of await entries(topPath)) {
          const allowed = formats[platform.name.toLowerCase()];
          if (!allowed || !platform.isDirectory() || platform.isSymbolicLink()) {
            report.skipped++;
            continue;
          }
          const stack = [path.join(topPath, platform.name)];
          while (stack.length) {
            const directory = stack.pop()!;
            const children = await entries(directory);
            for (const entry of children) {
              const file = path.join(entry.parentPath, entry.name);
              if (entry.isSymbolicLink()) {
                report.skipped++;
                continue;
              }
              if (entry.isDirectory()) {
                stack.push(file);
                continue;
              }
              if (
                platform.name.toLowerCase() === "ps1" &&
                path.extname(entry.name).toLowerCase() === ".cue"
              ) {
                try {
                  const cues = children.filter(
                    (child) => path.extname(child.name).toLowerCase() === ".cue"
                  );
                  if (
                    cues.length !== 1 ||
                    children.some((child) =>
                      allowed.includes(path.extname(child.name).toLowerCase())
                    )
                  )
                    throw new Error("Ambiguous disc directory: expected one CUE and its tracks");
                  const cueStat = await regular(file);
                  if (cueStat.sizeBytes > 1024 * 1024)
                    throw new Error("CUE descriptor exceeds 1 MiB");
                  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
                  let cue: string;
                  try {
                    const opened = await handle.stat({ bigint: true });
                    if (
                      !opened.isFile() ||
                      String(opened.ino) !== cueStat.inode ||
                      String(opened.dev) !== cueStat.deviceId ||
                      opened.size !== BigInt(cueStat.sizeBytes)
                    )
                      throw new Error("CUE source changed before reading");
                    const buffer = Buffer.alloc(1024 * 1024 + 1);
                    let length = 0;
                    while (length < buffer.length) {
                      options.signal?.throwIfAborted();
                      const result = await handle.read(
                        buffer,
                        length,
                        buffer.length - length,
                        length
                      );
                      if (!result.bytesRead) break;
                      length += result.bytesRead;
                    }
                    if (length > 1024 * 1024) throw new Error("CUE descriptor exceeds 1 MiB");
                    if (JSON.stringify(await regular(file)) !== JSON.stringify(cueStat))
                      throw new Error("CUE source changed while reading");
                    cue = buffer.subarray(0, length).toString("utf8");
                  } finally {
                    await handle.close();
                  }
                  const fileLines = cue.split(/\r?\n/).filter((line) => /^\s*FILE\b/i.test(line));
                  if (!fileLines.length || fileLines.length > 200)
                    throw new Error("CUE requires between 1 and 200 track references");
                  const snapshots = new Map([[file, cueStat]]);
                  for (const line of fileLines) {
                    const match = /^\s*FILE\s+(?:"([^"\r\n]+)"|(\S+))\s+BINARY\s*$/i.exec(line);
                    const name = match?.[1] ?? match?.[2];
                    if (
                      !name ||
                      /[\\/:]/.test(name) ||
                      name === "." ||
                      name === ".." ||
                      path.extname(name).toLowerCase() !== ".bin"
                    )
                      throw new Error("CUE track must reference a literal sibling BIN filename");
                    const track = path.join(directory, name);
                    const identity = await regular(track);
                    if (!identity.sizeBytes) throw new Error("CUE track is empty");
                    snapshots.set(track, identity);
                  }
                  const verify = async () => {
                    for (const [source, identity] of snapshots) {
                      if (JSON.stringify(identity) !== JSON.stringify(await regular(source)))
                        throw new Error("Disc source changed during observation");
                    }
                  };
                  await record(
                    "PS1",
                    path.basename(entry.name, path.extname(entry.name)),
                    directory,
                    [...snapshots.values()].reduce((sum, identity) => sum + identity.sizeBytes, 0),
                    verify
                  );
                } catch (error) {
                  review(file, error);
                }
                continue;
              }
              if (!entry.isFile() || !allowed.includes(path.extname(entry.name).toLowerCase())) {
                report.skipped++;
                continue;
              }
              try {
                await record(
                  platform.name.toUpperCase(),
                  path.basename(entry.name, path.extname(entry.name)),
                  file
                );
              } catch (error) {
                review(file, error);
              }
              if (report.examined % 20 === 0) await options.onProgress?.(report);
            }
          }
        }
      } else report.skipped++;
    }
  } catch (error) {
    if (!limitReached) throw error;
    review(root.path, error);
  }
  report.complete = !limitReached;
  await options.onProgress?.(report);
  return report;
}

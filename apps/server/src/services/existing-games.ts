import { randomUUID } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import { lstat, opendir, open } from "node:fs/promises";
import path from "node:path";
import { sql, type Db } from "@mediarr/database";
import { IdentityRepository, parseRomEdition, type RomEdition } from "@mediarr/domain";
import { switchGameFor } from "./switchGames.js";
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
/**
 * The game another region, revision or disc of this ROM was already registered under. The search
 * is narrowed by the literal base name and settled by the parsed group key, so "Game (Europe)" and
 * "Game (USA) (Disc 2)" find each other while "Game (USA) (Beta)" stays its own game.
 */
async function sameGame(
  tx: Db,
  platformId: string,
  edition: RomEdition
): Promise<{ identity_id: string } | undefined> {
  const escaped = edition.baseName.replace(/[\\%_]/g, (c) => `\\${c}`);
  const candidates = await tx
    .selectFrom("games")
    .select(["identity_id", "title"])
    .where("platform_id", "=", platformId)
    // the base name opens the title, after a numbered set's "0002 - " at most
    .where(
      sql<boolean>`(title like ${`${escaped}%`} escape '\\' or title like ${`% - ${escaped}%`} escape '\\')`
    )
    .orderBy("title")
    .limit(500)
    .execute();
  const match = candidates.find(
    (candidate) => parseRomEdition(candidate.title).groupKey === edition.groupKey
  );
  return match ? { identity_id: match.identity_id } : undefined;
}

/** Literal sibling names in an .m3u disc playlist, in disc order. */
function playlistEntries(text: string): string[] {
  const entries = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (!entries.length || entries.length > 20)
    throw new Error("Disc playlist requires between 1 and 20 entries");
  for (const name of entries)
    if (/[\\/:]/.test(name) || name === "." || name === "..")
      throw new Error("Disc playlist must list literal sibling file names");
  if (new Set(entries).size !== entries.length) throw new Error("Disc playlist lists a file twice");
  return entries;
}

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
    /** Called after a new ROM edition was stored, with its platform ("PS1"); not for PC. */
    onNewRomEdition?: (platform: string) => void;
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
  /** Reads a small descriptor (CUE sheet, disc playlist) without following links or growing. */
  const readDescriptor = async (file: string, maxBytes: number, label: string) => {
    const identity = await regular(file);
    if (identity.sizeBytes > maxBytes) throw new Error(`${label} exceeds ${maxBytes / 1024} KiB`);
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const opened = await handle.stat({ bigint: true });
      if (
        !opened.isFile() ||
        String(opened.ino) !== identity.inode ||
        String(opened.dev) !== identity.deviceId ||
        opened.size !== BigInt(identity.sizeBytes)
      )
        throw new Error(`${label} source changed before reading`);
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        options.signal?.throwIfAborted();
        const result = await handle.read(buffer, length, buffer.length - length, length);
        if (!result.bytesRead) break;
        length += result.bytesRead;
      }
      if (length > maxBytes) throw new Error(`${label} exceeds ${maxBytes / 1024} KiB`);
      if (JSON.stringify(await regular(file)) !== JSON.stringify(identity))
        throw new Error(`${label} source changed while reading`);
      return { identity, text: buffer.subarray(0, length).toString("utf8") };
    } finally {
      await handle.close();
    }
  };
  type Identity = Awaited<ReturnType<typeof regular>>;
  /** One CUE sheet and the BIN tracks it names, each with the identity it had when read. */
  const readCueSheet = async (file: string, directory: string) => {
    const { identity, text } = await readDescriptor(file, 1024 * 1024, "CUE descriptor").catch(
      (error: unknown) => {
        throw error instanceof Error && /exceeds 1024 KiB/.test(error.message)
          ? new Error("CUE descriptor exceeds 1 MiB")
          : error;
      }
    );
    const fileLines = text.split(/\r?\n/).filter((line) => /^\s*FILE\b/i.test(line));
    if (!fileLines.length || fileLines.length > 200)
      throw new Error("CUE requires between 1 and 200 track references");
    const snapshots = new Map<string, Identity>([[file, identity]]);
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
      const trackIdentity = await regular(track);
      if (!trackIdentity.sizeBytes) throw new Error("CUE track is empty");
      snapshots.set(track, trackIdentity);
    }
    return snapshots;
  };
  /**
   * Reads a folder's CUE sheets and disc playlists before its files are registered. Several CUE
   * sheets may share a folder as the discs of one set, but never a BIN track; a playlist names the
   * game its listed discs belong to.
   */
  const prepareDirectory = async (
    directory: string,
    children: Dirent[],
    readsCue: boolean,
    allowed: string[]
  ) => {
    const cueSheets = new Map<string, Map<string, Identity> | Error>();
    const playlists = new Map<string, string[] | Error>();
    const playlistDiscs = new Map<string, { name: string; disc: number }>();
    const extensionOf = (entry: Dirent) => path.extname(entry.name).toLowerCase();
    const cues = readsCue ? children.filter((child) => extensionOf(child) === ".cue") : [];
    const ambiguous =
      cues.length > 20 || (cues.length > 0 && children.some((child) => allowed.includes(extensionOf(child))));
    for (const cue of cues) {
      const file = path.join(directory, cue.name);
      try {
        if (ambiguous) throw new Error("Ambiguous disc directory: expected one CUE and its tracks");
        cueSheets.set(file, await readCueSheet(file, directory));
      } catch (error) {
        options.signal?.throwIfAborted();
        cueSheets.set(file, error instanceof Error ? error : new Error(String(error)));
      }
    }
    const owners = new Map<string, number>();
    for (const sheet of cueSheets.values())
      if (!(sheet instanceof Error))
        for (const track of [...sheet.keys()].slice(1)) owners.set(track, (owners.get(track) ?? 0) + 1);
    for (const [file, sheet] of cueSheets)
      if (!(sheet instanceof Error) && [...sheet.keys()].slice(1).some((track) => owners.get(track)! > 1))
        cueSheets.set(file, new Error("Ambiguous disc directory: two CUE sheets share a track"));
    const names = new Map(children.map((child) => [child.name, child]));
    for (const entry of children.filter((child) => extensionOf(child) === ".m3u")) {
      const file = path.join(directory, entry.name);
      try {
        const listed = playlistEntries((await readDescriptor(file, 64 * 1024, "Disc playlist")).text);
        for (const name of listed) {
          const disc = names.get(name);
          if (
            !disc ||
            !disc.isFile() ||
            !(allowed.includes(extensionOf(disc)) || (readsCue && extensionOf(disc) === ".cue"))
          )
            throw new Error("Disc playlist names a file that is not a disc in this folder");
          if (playlistDiscs.has(path.join(directory, name)))
            throw new Error("Disc playlist names a disc another playlist already lists");
        }
        const game = path.basename(entry.name, path.extname(entry.name));
        listed.forEach((name, index) =>
          playlistDiscs.set(path.join(directory, name), { name: game, disc: index + 1 })
        );
        playlists.set(file, listed);
      } catch (error) {
        options.signal?.throwIfAborted();
        playlists.set(file, error instanceof Error ? error : new Error(String(error)));
      }
    }
    return { cueSheets, playlists, playlistDiscs };
  };
  const record = async (
    platform: string,
    title: string,
    location: string,
    directoryBytes?: number,
    verifyDirectory?: () => Promise<void>,
    edition?: RomEdition
  ) => {
    report.examined++;
    const before = directoryBytes === undefined ? await regular(location) : null;
    if (before && before.sizeBytes === 0) throw new Error("Empty ROM file");
    await verifyDirectory?.();
    let created = false;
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
            .select(["id", "region", "revision", "disc_number"])
            .where(assetId ? "file_asset_id" : "directory_path", "=", assetId ?? location)
            .executeTakeFirst();
          if (existingEdition) {
            // An edition registered before its name was read gains the region, revision and disc
            // the name carries; a value already stored (or set by hand) is never overwritten.
            const fill = {
              ...(directoryBytes !== undefined ? { directory_size_bytes: directoryBytes } : {}),
              ...(edition?.region && existingEdition.region === null ? { region: edition.region } : {}),
              ...(edition?.revision && existingEdition.revision === null
                ? { revision: edition.revision }
                : {}),
              ...(edition?.discNumber && existingEdition.disc_number === null
                ? { disc_number: edition.discNumber }
                : {}),
            };
            if (Object.keys(fill).length)
              await tx
                .updateTable("game_editions")
                .set(fill)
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
          // A Switch update or DLC joins the game it belongs to instead of becoming a game.
          let game =
            (platform === "SWITCH" ? await switchGameFor(tx, platformRow.id, title) : undefined) ??
            (await tx
              .selectFrom("games")
              .select("identity_id")
              .where("platform_id", "=", platformRow.id)
              .where("title", "=", edition?.title ?? title)
              .executeTakeFirst()) ??
            (edition ? await sameGame(tx, platformRow.id, edition) : undefined);
          if (!game) {
            game = { identity_id: await new IdentityRepository(tx).create("game") };
            await tx
              .insertInto("games")
              .values({
                ...game,
                platform_id: platformRow.id,
                title: edition?.title ?? title,
                monitored: 0,
              })
              .execute();
          }
          await tx
            .insertInto("game_editions")
            .values({
              id: randomUUID(),
              game_identity_id: game.identity_id,
              region: edition?.region ?? null,
              revision: edition?.revision ?? null,
              disc_number: edition?.discNumber ?? null,
              file_asset_id: assetId,
              directory_path: before ? null : location,
              directory_size_bytes: directoryBytes ?? null,
            })
            .execute();
          created = true;
        });
        if (created && edition) options.onNewRomEdition?.(platform);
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
            const { cueSheets, playlists, playlistDiscs } = await prepareDirectory(
              directory,
              children,
              platform.name.toLowerCase() === "ps1",
              allowed
            );
            // A disc listed in a playlist belongs to the game the playlist names, as its nth disc
            // unless its own name says otherwise.
            const editionOf = (file: string, name: string): RomEdition => {
              const listed = playlistDiscs.get(file);
              if (!listed) return parseRomEdition(name);
              const parsed = parseRomEdition(listed.name);
              return { ...parsed, discNumber: parseRomEdition(name).discNumber ?? listed.disc };
            };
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
              const extension = path.extname(entry.name).toLowerCase();
              if (extension === ".m3u") {
                // a playlist is not a game; its discs are registered as editions of the one it names
                const playlist = playlists.get(file);
                if (playlist instanceof Error) review(file, playlist);
                else report.skipped++;
                continue;
              }
              if (platform.name.toLowerCase() === "ps1" && extension === ".cue") {
                try {
                  const sheet = cueSheets.get(file);
                  if (!sheet) throw new Error("Could not inspect or register game");
                  if (sheet instanceof Error) throw sheet;
                  const verify = async () => {
                    for (const [source, identity] of sheet) {
                      if (JSON.stringify(identity) !== JSON.stringify(await regular(source)))
                        throw new Error("Disc source changed during observation");
                    }
                  };
                  const name = path.basename(entry.name, extension);
                  // One CUE keeps its directory as the release, as before; several CUE sheets in
                  // one folder are the discs of a set, so each CUE locates its own disc.
                  await record(
                    "PS1",
                    name,
                    cueSheets.size > 1 ? file : directory,
                    [...sheet.values()].reduce((sum, identity) => sum + identity.sizeBytes, 0),
                    verify,
                    editionOf(file, name)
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
                const name = path.basename(entry.name, path.extname(entry.name));
                await record(
                  platform.name.toUpperCase(),
                  name,
                  file,
                  undefined,
                  undefined,
                  editionOf(file, name)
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

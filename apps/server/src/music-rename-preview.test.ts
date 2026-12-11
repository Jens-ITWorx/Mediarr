import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  readdirSync,
  renameSync,
  mkdirSync,
  type Dir,
} from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, IdentityRepository, MovieRepository, MusicRepository } from "@mediarr/domain";
import { statIdentity, type RegisteredRoot } from "@mediarr/storage";
import type { Runtime } from "./services/runtime.js";
import type { RenamePreviewRow } from "./services/renamePreview.js";
import {
  previewMusicRename,
  readMusicRenameBindings,
  musicRenameOwnershipBindings,
  musicRenameEditionId,
  readMusicRenameFile,
  assertMusicRenameDirectory,
} from "./services/musicRename.js";

const directoryIo = vi.hoisted(() => ({
  calls: [] as string[],
  names: undefined as string[] | undefined,
  error: undefined as Error | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      directoryIo.calls.push(String(args[0]));
      if (directoryIo.error) throw directoryIo.error;
      if (directoryIo.names) {
        const names = directoryIo.names;
        return {
          async *[Symbol.asyncIterator]() {
            for (const name of names) yield { name };
          },
        } as unknown as Dir;
      }
      return actual.opendir(...args);
    },
  };
});

const denialTables = [
  "movie_edition_files",
  "movie_representation_files",
  "movie_file_assignments",
  "episode_file_mappings",
  "episode_representation_files",
  "music_representation_files",
  "series_file_assignments",
  "edition_format_assets",
  "audiobook_parts",
  "comic_issues",
  "podcast_episodes",
  "creator_media",
  "manga_chapters",
  "game_editions",
  "videos",
  "course_lessons",
  "adult_scenes",
  "subtitle_artifacts",
] as const;

function observeDenialStatements(db: Db) {
  const wanted = new Set<string>(denialTables);
  const statements: string[][] = [];
  const tablesIn = (root: unknown) => {
    const tables = new Set<string>();
    const visit = (value: unknown): void => {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        for (const child of value) visit(child);
        return;
      }
      const node = value as { kind?: string; table?: { identifier?: { name?: string } } };
      if (node.kind === "TableNode") {
        const name = node.table?.identifier?.name;
        if (name && wanted.has(name)) tables.add(name);
      }
      for (const child of Object.values(value)) visit(child);
    };
    visit(root);
    return [...tables].sort();
  };
  const observed = db.withPlugin({
    transformQuery({ node }) {
      const tables = tablesIn(node);
      if (tables.length) statements.push(tables);
      return node;
    },
    async transformResult({ result }) {
      return result;
    },
  });
  return { observed, statements };
}

async function fixture(db: Db, count = 1) {
  const directory = mkdtempSync(path.join(tmpdir(), "mediarr-music-rename-"));
  const source = path.join(directory, "old.flac");
  writeFileSync(source, "synthetic track bytes only");
  const repo = new MusicRepository(db);
  const artistId = await repo.createArtist({ name: "Verified Artist" });
  const album = await repo.addAlbum(artistId, {
    title: "Verified Album",
    tracks: [
      { disc: 1, track: 1, title: "Verified Track" },
      { disc: 1, track: 2, title: "Second Track" },
      ...Array.from({ length: Math.max(0, count - 2) }, (_, index) => ({
        disc: 1, track: index + 3, title: `Track ${index + 3}`,
      })),
    ],
  });
  const file = await new FileAssetRepository(db).upsertByPath({
    path: source,
    ...(await statIdentity(source)),
  });
  await repo.mapFileToTracks(file.id, [album.trackIds[0]!]);
  const files = [file];
  for (let index = 1; index < count; index++) {
    const source = path.join(directory, `source-${index}.flac`);
    writeFileSync(source, `Synthetic track ${index}`);
    const asset = await new FileAssetRepository(db).upsertByPath({
      path: source,
      ...(await statIdentity(source)),
    });
    await repo.mapFileToTracks(asset.id, [album.trackIds[index]!]);
    files.push(asset);
  }
  const root: RegisteredRoot = {
    id: "library:music",
    kind: "library",
    domain: "music",
    path: directory,
    writable: true,
  };
  const runtime = { workbench: { roots: () => [root] } } as Pick<Runtime, "workbench">;
  const finish = async (rows: RenamePreviewRow[]) => rows;
  return {
    repo,
    album,
    artistId,
    file,
    files,
    directory,
    source,
    root,
    runtime,
    preview: () => previewMusicRename(db, runtime, `album:${album.albumId}`, album.albumId, finish),
    binding: () => readMusicRenameBindings(db, file.id, album.albumId, root),
  };
}

for (const dialect of await testDialects())
  describe(`Music rename adapter (${dialect.name})`, () => {
    async function run(test: (f: Awaited<ReturnType<typeof fixture>>, db: Db) => Promise<void>, count = 1) {
      const ctx = await dialect.create();
      let f: Awaited<ReturnType<typeof fixture>> | undefined;
      try {
        directoryIo.calls = [];
        f = await fixture(ctx.handle.db, count);
        await test(f, ctx.handle.db);
      } finally {
        directoryIo.names = undefined;
        directoryIo.error = undefined;
        await ctx.cleanup();
        if (
          f &&
          path.dirname(f.directory) === tmpdir() &&
          path.basename(f.directory).startsWith("mediarr-music-rename-")
        )
          rmSync(f.directory, { recursive: true, force: true });
      }
    }

    it("shares two complete directory scans across 250 preview rows without changing bytes or authority", () =>
      run(async (f, db) => {
        const before = await db.selectFrom("file_assets").selectAll().orderBy("id").execute();
        const mappings = await db.selectFrom("track_file_mappings").selectAll().orderBy("file_asset_id").execute();
        const bytes = f.files.map((file) => readFileSync(file.path));
        directoryIo.names = readdirSync(f.directory);
        const result = await f.preview();
        expect(result?.rows).toHaveLength(250);
        expect(result?.rows.map((row) => row.fileAssetId)).toEqual(f.files.map((file) => file.id).sort());
        expect(result?.rows.every((row) => row.status === "ready")).toBe(true);
        expect(f.files.map((file) => readFileSync(file.path))).toEqual(bytes);
        expect(await db.selectFrom("file_assets").selectAll().orderBy("id").execute()).toEqual(before);
        expect(await db.selectFrom("track_file_mappings").selectAll().orderBy("file_asset_id").execute()).toEqual(mappings);
        for (const table of ["rename_operations", "file_operations", "jobs", "events"] as const)
          expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
        expect(directoryIo.calls.filter((directory) => directory === f.directory)).toHaveLength(2);
      }, 250));

    it.each(["names", "identity"] as const)("refuses directory %s drift after preview finish", (change) =>
      run(async (f, db) => {
        const before = await db.selectFrom("file_assets").selectAll().execute();
        const bytes = readFileSync(f.source);
        const moved = `${f.directory}-retained`;
        try {
          await expect(previewMusicRename(db, f.runtime, `album:${f.album.albumId}`, f.album.albumId,
            async (rows) => {
              if (change === "names") writeFileSync(path.join(f.directory, "unrelated.txt"), "new entry");
              else {
                renameSync(f.directory, moved);
                mkdirSync(f.directory);
                writeFileSync(f.source, bytes);
                // Keep the complete entry-name set identical; only the directory object changed.
              }
              return rows;
            })).rejects.toMatchObject({ statusCode: 409 });
          expect(readFileSync(f.source)).toEqual(bytes);
          expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
          for (const table of ["rename_operations", "file_operations", "jobs", "events"] as const)
            expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
        } finally {
          if (change === "identity" && path.dirname(path.resolve(moved)) === path.resolve(tmpdir()) &&
            path.basename(moved).startsWith("mediarr-music-rename-") && moved.endsWith("-retained"))
            rmSync(moved, { recursive: true, force: true });
        }
      }));

    it("uses one combined foreign-domain/subtitle denial statement without changing canonical bindings", () =>
      run(async (f, db) => {
        const original = await f.binding();
        const before = await db.selectFrom("file_assets").selectAll().execute();
        const mappings = await db.selectFrom("track_file_mappings").selectAll().execute();
        const { observed, statements } = observeDenialStatements(db);
        const binding = await readMusicRenameBindings(observed, f.file.id, f.album.albumId, f.root);
        expect(binding).toBe(original);
        expect(statements, JSON.stringify(statements)).toHaveLength(1);
        expect(statements[0]).toEqual([...denialTables].sort());
        expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
        expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(mappings);
        expect(readFileSync(f.source, "utf8")).toBe("synthetic track bytes only");
        expect(readdirSync(f.directory)).toEqual(["old.flac"]);
        for (const table of ["rename_operations", "file_operations", "jobs", "events"] as const)
          expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
      }));

    it.each([
      { owner: "early-movie", subtitle: false },
      { owner: "late-scene", subtitle: false },
      { owner: "early-movie", subtitle: true },
      { owner: "late-scene", subtitle: true },
    ] as const)("combined ownership denial holds $owner with subtitle=$subtitle", ({ owner, subtitle }) =>
      run(async (f, db) => {
        if (owner === "early-movie") {
          const movies = new MovieRepository(db);
          const movie = await movies.create({ title: "Canonical foreign Movie owner" });
          const edition = await db.selectFrom("movie_editions").select("id")
            .where("movie_identity_id", "=", movie).executeTakeFirstOrThrow();
          await movies.attachFile(edition.id, f.file.id);
        } else {
          const scene = await new IdentityRepository(db).create("scene");
          await db.insertInto("adult_scenes").values({
            identity_id: scene,
            title: "Canonical foreign Scene owner",
            studio: null,
            site: null,
            release_date: null,
            performers: null,
            monitored: 1,
            file_asset_id: f.file.id,
          }).execute();
        }
        if (subtitle) {
          await db.insertInto("subtitle_artifacts").values({
            id: randomUUID(),
            media_file_asset_id: f.file.id,
            path: "X".repeat(120_000),
            language: "en",
            forced: 0,
            hearing_impaired: 0,
            kind: "external",
            origin: "original",
            parent_artifact_id: null,
            stream_index: null,
            provider: null,
            score: null,
            format: "srt",
            superseded_at: null,
            created_at: nowIso(),
          }).execute();
        }
        const before = await db.selectFrom("file_assets").selectAll().execute();
        const mappings = await db.selectFrom("track_file_mappings").selectAll().execute();
        const { observed, statements } = observeDenialStatements(db);
        await expect(readMusicRenameBindings(observed, f.file.id, f.album.albumId, f.root))
          .rejects.toThrow("Another media domain owns this file.");
        expect(statements, JSON.stringify(statements)).toHaveLength(1);
        expect(statements[0]).toEqual([...denialTables].sort());
        expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
        expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(mappings);
        expect(readFileSync(f.source, "utf8")).toBe("synthetic track bytes only");
        expect(readdirSync(f.directory)).toEqual(["old.flac"]);
      }));

    it("previews one canonical track without changing disk or database", () =>
      run(async (f, db) => {
        const before = await db.selectFrom("file_assets").selectAll().execute();
        const mappings = await db.selectFrom("track_file_mappings").selectAll().execute();
        const result = await f.preview();
        expect(result).toMatchObject({
          totalFiles: 1,
          truncated: false,
          rows: [
            { status: "ready", proposedPath: path.join(f.directory, "1-01 - Verified Track.flac") },
          ],
        });
        expect(readFileSync(f.source, "utf8")).toBe("synthetic track bytes only");
        expect(readdirSync(f.directory)).toEqual(["old.flac"]);
        expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
        expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(mappings);
        for (const table of ["rename_operations", "file_operations", "jobs", "events"] as const)
          expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
      }));

    for (const boundary of ["missing-domain", "excluded-target"] as const)
      it(`holds a ${boundary} registration before offering review`, () =>
        run(async (f) => {
          if (boundary === "missing-domain") delete f.root.domain;
          else f.root.excludedPaths = [path.join(f.directory, "1-01 - Verified Track.flac")];
          expect((await f.preview())?.rows[0]?.status).toBe("needs_review");
        }));

    for (const variant of [
      "detached",
      "multi-track",
      "cue",
      "missing",
      "postprocessor",
      "foreign-anchor",
      "receipt",
    ] as const)
      it(`holds ${variant} evidence`, () =>
        run(async (f, db) => {
          if (variant === "detached") {
            await db.deleteFrom("track_file_mappings").execute();
            await db
              .insertInto("music_file_assignments")
              .values({
                file_asset_id: f.file.id,
                album_identity_id: f.album.albumId,
                edition_id: f.album.editionId,
                revision: randomUUID(),
                updated_at: nowIso(),
              })
              .execute();
          }
          if (variant === "multi-track")
            await f.repo.mapFileToTracks(f.file.id, [f.album.trackIds[1]!]);
          if (variant === "cue")
            writeFileSync(path.join(f.directory, "unrelated.CUE"), "FILE old.flac WAVE");
          if (variant === "missing")
            await db
              .updateTable("file_assets")
              .set({ missing_since: nowIso() })
              .where("id", "=", f.file.id)
              .execute();
          if (variant === "postprocessor")
            await db
              .updateTable("file_assets")
              .set({ post_processing_until: "2099-01-01T00:00:00.000Z" })
              .where("id", "=", f.file.id)
              .execute();
          if (variant === "foreign-anchor") {
            const { MovieRepository } = await import("@mediarr/domain");
            const movie = await new MovieRepository(db).create({ title: "Other owner" });
            await db
              .insertInto("movie_file_assignments")
              .values({
                file_asset_id: f.file.id,
                movie_identity_id: movie,
                revision: randomUUID(),
                updated_at: nowIso(),
              })
              .execute();
          }
          if (variant === "receipt") {
            const id = randomUUID();
            await db
              .insertInto("import_plans")
              .values({
                id,
                status: "completed",
                plan: "{}",
                correlation_id: id,
                created_at: nowIso(),
                updated_at: nowIso(),
                completed_at: nowIso(),
                error: null,
                op_count: 1,
              })
              .execute();
            await db
              .insertInto("music_import_fulfillments")
              .values({
                plan_id: id,
                transfer_id: randomUUID(),
                edition_id: f.album.editionId,
                track_id: f.album.trackIds[0]!,
                payload: "{}",
                status: "completed",
                file_asset_id: f.file.id,
                created_at: nowIso(),
                completed_at: nowIso(),
              })
              .execute();
          }
          expect((await f.preview())?.rows[0]?.status).toBe("needs_review");
          if (variant !== "cue") await expect(f.binding()).rejects.toThrow();
        }));

    it("keeps canonical ownership stable across display changes but binds anchor revisions", () =>
      run(async (f, db) => {
        const original = await f.binding();
        expect(musicRenameEditionId(original)).toBe(f.album.editionId);
        await db
          .updateTable("album_groups")
          .set({ title: "Edited album" })
          .where("identity_id", "=", f.album.albumId)
          .execute();
        const edited = await f.binding();
        expect(edited).not.toBe(original);
        expect(musicRenameOwnershipBindings(edited)).toBe(musicRenameOwnershipBindings(original));
        await db
          .insertInto("music_file_assignments")
          .values({
            file_asset_id: f.file.id,
            album_identity_id: f.album.albumId,
            edition_id: f.album.editionId,
            revision: randomUUID(),
            updated_at: nowIso(),
          })
          .execute();
        expect(musicRenameOwnershipBindings(await f.binding())).not.toBe(
          musicRenameOwnershipBindings(original)
        );
        expect(() => musicRenameOwnershipBindings('{"kind":"music","version":1}')).toThrow();
      }));

    for (const sidecar of [
      "unrelated.m3u",
      "unrelated.m3u8",
      "unrelated.pls",
      "unrelated.xspf",
      "old.lrc",
      "old.en.srt",
      "old.nfo",
      "old.unknown",
    ])
      it(`holds reference sidecar ${sidecar}, also when it appears after review`, () =>
        run(async (f) => {
          expect((await f.preview())?.rows[0]?.status).toBe("ready");
          writeFileSync(path.join(f.directory, sidecar), "synthetic sidecar");
          expect((await f.preview())?.rows[0]?.status).toBe("needs_review");
          await expect(assertMusicRenameDirectory(f.source)).rejects.toThrow();
        }));

    it("preserves shared and basename artwork without adding companion moves", () =>
      run(async (f) => {
        writeFileSync(path.join(f.directory, "cover.jpg"), "artwork");
        writeFileSync(path.join(f.directory, "old.png"), "artwork");
        expect((await f.preview())?.rows[0]).toMatchObject({ status: "ready", companions: [] });
        expect(readFileSync(path.join(f.directory, "old.png"), "utf8")).toBe("artwork");
      }));

    it("does not mistake a completed renamed audio target for a source sidecar", () =>
      run(async (f) => {
        writeFileSync(path.join(f.directory, "old.reviewed.flac"), "another audio file");
        await expect(assertMusicRenameDirectory(f.source)).resolves.toBeUndefined();
      }));

    it("holds external subtitle associations without reading their payload/path", () =>
      run(async (f, db) => {
        await db
          .insertInto("subtitle_artifacts")
          .values({
            id: randomUUID(),
            media_file_asset_id: f.file.id,
            path: "X".repeat(120_000),
            language: "en",
            forced: 0,
            hearing_impaired: 0,
            kind: "external",
            origin: "original",
            parent_artifact_id: null,
            stream_index: null,
            provider: null,
            score: null,
            format: "srt",
            superseded_at: null,
            created_at: nowIso(),
          })
          .execute();
        await expect(f.binding()).rejects.toThrow(/subtitle/);
        expect((await f.preview())?.rows[0]?.status).toBe("needs_review");
      }));

    it("refuses foreign physical ownership, even when canonical Music mapping is single", () =>
      run(async (f, db) => {
        const { OwnershipGraph } = await import("@mediarr/storage");
        await new OwnershipGraph(db).ingestLibraryFile(
          f.file.id,
          f.source,
          await statIdentity(f.source)
        );
        expect((await f.preview())?.rows[0]?.status).toBe("ready");
        await db
          .updateTable("ownership_claims")
          .set({ owner_ref: randomUUID() })
          .where("owner_ref", "=", f.file.id)
          .execute();
        await expect(f.binding()).rejects.toThrow(/ownership/);
      }));

    it("limits the complete source directory scan", () =>
      run(async (f) => {
        for (let n = 0; n < 2001; n++)
          writeFileSync(path.join(f.directory, `unrelated-${n}.txt`), "");
        await expect(assertMusicRenameDirectory(f.source)).rejects.toThrow(/limit/);
        expect((await f.preview())?.rows[0]?.status).toBe("needs_review");
      }));

    it("blocks active preview but never adds its own rename to canonical bindings", () =>
      run(async (f, db) => {
        const before = await f.binding();
        const id = `rename-${"a".repeat(64)}`;
        await db
          .insertInto("import_plans")
          .values({
            id,
            status: "planned",
            plan: "{}",
            correlation_id: id,
            created_at: nowIso(),
            updated_at: nowIso(),
            completed_at: null,
            error: null,
            op_count: 1,
          })
          .execute();
        await db
          .insertInto("rename_operations")
          .values({
            plan_id: id,
            resource_ref: `album:${f.album.albumId}`,
            file_asset_id: f.file.id,
            active_file_asset_id: f.file.id,
            payload: "{}",
            status: "executing",
            actor_id: null,
            error: null,
            created_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
        expect((await f.preview())?.rows[0]?.status).toBe("needs_review");
        expect(await f.binding()).toBe(before);
      }));

    it("holds incomplete pending-import readiness even when this file has no receipt", () =>
      run(async (f, db) => {
        const id = randomUUID();
        await db
          .insertInto("import_plans")
          .values({
            id,
            status: "planned",
            plan: "{}",
            correlation_id: id,
            created_at: nowIso(),
            updated_at: nowIso(),
            completed_at: null,
            error: null,
            op_count: 1,
          })
          .execute();
        await db
          .insertInto("music_import_fulfillments")
          .values({
            plan_id: id,
            transfer_id: randomUUID(),
            edition_id: f.album.editionId,
            track_id: f.album.trackIds[1]!,
            payload: "{}",
            status: "pending",
            file_asset_id: null,
            created_at: nowIso(),
            completed_at: null,
          })
          .execute();
        await expect(f.binding()).rejects.toThrow();
        expect((await f.preview())?.rows[0]?.status).toBe("needs_review");
      }));

    it("rejects competing editions and mismatched retained scope rather than choosing the default", () =>
      run(async (f, db) => {
        const editionId = randomUUID();
        await db
          .insertInto("album_editions")
          .values({
            id: editionId,
            album_group_identity_id: f.album.albumId,
            name: "Alternative",
            is_default: 0,
            disc_count: 1,
            external_release_id: null,
          })
          .execute();
        await db
          .insertInto("music_file_assignments")
          .values({
            file_asset_id: f.file.id,
            album_identity_id: f.album.albumId,
            edition_id: editionId,
            revision: randomUUID(),
            updated_at: nowIso(),
          })
          .execute();
        await expect(f.binding()).rejects.toThrow();
        expect((await f.preview())?.rows[0]?.status).toBe("needs_review");
      }));

    it("bounds inventory while counting mapped and retained files exactly once", () =>
      run(async (f, db) => {
        const original = await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", f.file.id)
          .executeTakeFirstOrThrow();
        const ids = Array.from({ length: 251 }, () => randomUUID());
        await db
          .insertInto("file_assets")
          .values(
            ids.map((id, index) => ({
              ...original,
              id,
              path: path.join(f.directory, `${index}.flac`),
              inode: `${index + 100}`,
            }))
          )
          .execute();
        for (const id of [...ids, f.file.id])
          await db
            .insertInto("music_file_assignments")
            .values({
              file_asset_id: id,
              album_identity_id: f.album.albumId,
              edition_id: f.album.editionId,
              revision: randomUUID(),
              updated_at: nowIso(),
            })
            .execute();
        const result = await f.preview();
        expect(result).toMatchObject({ totalFiles: 252, truncated: true });
        expect(result?.rows).toHaveLength(250);
      }));

    for (const field of [
      "title",
      "artist",
      "track",
      "edition",
      "path",
      "inode",
      "updated_at",
      "naming",
      "anchor",
    ] as const)
      it(`rejects oversized ${field} before driver hydration`, () =>
        run(async (f, db) => {
          const huge = "X".repeat(120_000);
          if (field === "title")
            await db
              .updateTable("album_groups")
              .set({ title: huge })
              .where("identity_id", "=", f.album.albumId)
              .execute();
          if (field === "artist")
            await db
              .updateTable("artists")
              .set({ name: huge })
              .where("identity_id", "=", f.artistId)
              .execute();
          if (field === "track")
            await db
              .updateTable("tracks")
              .set({ title: huge })
              .where("id", "=", f.album.trackIds[0]!)
              .execute();
          if (field === "edition")
            await db
              .updateTable("album_editions")
              .set({ name: huge })
              .where("id", "=", f.album.editionId)
              .execute();
          if (field === "path" || field === "inode" || field === "updated_at")
            await db
              .updateTable("file_assets")
              .set({ [field]: huge })
              .where("id", "=", f.file.id)
              .execute();
          if (field === "naming")
            await db
              .insertInto("app_settings")
              .values({ key: "naming.trackFile", value: huge, updated_at: nowIso() })
              .execute();
          if (field === "anchor")
            await db
              .insertInto("music_file_assignments")
              .values({
                file_asset_id: f.file.id,
                album_identity_id: f.album.albumId,
                edition_id: f.album.editionId,
                revision: huge,
                updated_at: nowIso(),
              })
              .execute();
          const hydrated: unknown[] = [];
          const observed = db.withPlugin({
            transformQuery: ({ node }) => node,
            async transformResult({ result }) {
              hydrated.push(...result.rows);
              return result;
            },
          });
          await expect(
            readMusicRenameBindings(observed, f.file.id, f.album.albumId, f.root)
          ).rejects.toThrow();
          expect(JSON.stringify(hydrated)).not.toContain(huge);
        }));

    it("does not hydrate unrelated FileAsset payloads and returns a consistent physical projection", () =>
      run(async (f, db) => {
        const huge = "X".repeat(120_000);
        await db
          .updateTable("file_assets")
          .set({ media_info: huge, quick_hash: huge })
          .where("id", "=", f.file.id)
          .execute();
        const hydrated: unknown[] = [];
        const observed = db.withPlugin({
          transformQuery: ({ node }) => node,
          async transformResult({ result }) {
            hydrated.push(...result.rows);
            return result;
          },
        });
        expect(await readMusicRenameFile(observed, f.file.id)).toMatchObject({
          id: f.file.id,
          path: f.source,
          media_info: null,
          quick_hash: null,
        });
        expect(JSON.stringify(hydrated)).not.toContain(huge);
      }));
  });

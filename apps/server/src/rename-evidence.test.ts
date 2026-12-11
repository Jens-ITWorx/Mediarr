import { createHash, randomUUID } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  nowIso,
  type Db,
  type FileAssetsTable,
  type SubtitleArtifactsTable,
} from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { isWithin, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import type { Runtime } from "./services/runtime.js";
import { RenameEvidenceService } from "./services/renameEvidence.js";
import { RenamePreviewService } from "./services/renamePreview.js";

const fixtureDirectories: string[] = [];

afterEach(() => {
  const tempRoot = path.resolve(tmpdir());
  for (const directory of fixtureDirectories.splice(0)) {
    const target = path.resolve(directory);
    if (
      target === tempRoot ||
      !isWithin(tempRoot, target) ||
      !path.basename(target).startsWith("mediarr-rename-evidence-")
    ) {
      throw new Error(`Refusing cleanup outside the synthetic rename evidence fixture: ${target}`);
    }
    rmSync(target, { recursive: true, force: true });
  }
});

async function fixtureMovie(db: Db) {
  const directory = mkdtempSync(path.join(tmpdir(), "mediarr-rename-evidence-"));
  fixtureDirectories.push(directory);
  const movieRoot = path.join(directory, "movies");
  const seriesRoot = path.join(directory, "series");
  mkdirSync(movieRoot);
  mkdirSync(seriesRoot);

  const sourcePath = path.join(movieRoot, "old-name.mkv");
  const sourceBytes = Buffer.from("synthetic media only");
  writeFileSync(sourcePath, sourceBytes);
  const identity = await statIdentity(sourcePath);
  const movieId = await new MovieRepository(db).create({ title: "Proof Movie", year: 2026 });
  const edition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movieId)
    .executeTakeFirstOrThrow();
  const now = nowIso();
  const file: FileAssetsTable = {
    id: randomUUID(),
    path: sourcePath,
    size_bytes: identity.sizeBytes,
    mtime: identity.mtime,
    device_id: identity.deviceId,
    inode: identity.inode,
    link_count: identity.linkCount,
    media_info: null,
    discovered_at: now,
    verified_at: now,
    missing_since: null,
    created_at: now,
    updated_at: now,
    quick_hash: null,
    import_quality: "Bluray-1080p",
    import_revision: null,
    post_processing_until: null,
  };
  await db.insertInto("file_assets").values(file).execute();
  await new MovieRepository(db).attachFile(edition.id, file.id);
  await db
    .insertInto("app_settings")
    .values({
      key: "naming.movieFile",
      value: "{MovieTitle} ({Year}) - {Quality}",
      updated_at: now,
    })
    .execute();

  const roots = { movie: movieRoot, series: seriesRoot };
  const registeredRoots: RegisteredRoot[] = [
    {
      id: "synthetic-movie-library",
      kind: "library",
      domain: "movie",
      path: movieRoot,
      writable: true,
    },
  ];
  const runtime = { libraryRoots: roots } as Runtime;
  const service = new RenameEvidenceService(db, runtime, () => registeredRoots);
  return {
    directory,
    roots,
    registeredRoots,
    runtime,
    service,
    movieId,
    resourceRef: `movie:${movieId}`,
    file,
    identity,
    sourceBytes,
  };
}

async function subtitleArtifact(
  db: Db,
  fileId: string,
  subtitlePath: string
): Promise<SubtitleArtifactsTable> {
  const artifact: SubtitleArtifactsTable = {
    id: randomUUID(),
    media_file_asset_id: fileId,
    path: subtitlePath,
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
  };
  await db.insertInto("subtitle_artifacts").values(artifact).execute();
  return artifact;
}

async function databaseSnapshot(db: Db) {
  const tables = [
    "app_settings",
    "movies",
    "movie_editions",
    "movie_edition_files",
    "file_assets",
    "subtitle_artifacts",
    "physical_files",
    "ownership_claims",
    "owned_torrents",
    "torrent_content",
    "jobs",
    "import_plans",
    "file_operations",
  ] as const;
  const snapshot: Record<string, unknown> = {};
  for (const table of tables) {
    const rows = await db.selectFrom(table).selectAll().execute();
    snapshot[table] = rows.sort((left, right) =>
      JSON.stringify(left).localeCompare(JSON.stringify(right))
    );
  }
  return snapshot;
}

function fixtureEntries(directory: string) {
  return readdirSync(directory, { recursive: true }).map(String).sort();
}

for (const dialect of await testDialects()) {
  describe(`rename evidence [${dialect.name}]`, () => {
    it("returns stable byte-bound evidence and preserves the filesystem and database", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const subtitlePath = path.join(fixture.roots.movie, "old-name.en.srt");
        const subtitleBytes = Buffer.from("synthetic English subtitle");
        writeFileSync(subtitlePath, subtitleBytes);
        const artifact = await subtitleArtifact(db, fixture.file.id, subtitlePath);
        const beforeDb = await databaseSnapshot(db);
        const beforeEntries = fixtureEntries(fixture.directory);
        const mediaIdentity = await statIdentity(fixture.file.path);
        const subtitleIdentity = await statIdentity(subtitlePath);

        const first = await fixture.service.review(fixture.resourceRef, fixture.file.id);
        const second = await fixture.service.review(fixture.resourceRef, fixture.file.id);
        const subtitleEvidence = first.files.find((file) => file.sourcePath === subtitlePath);

        expect(first.token).toMatch(/^[a-f0-9]{64}$/);
        expect(second.token).toBe(first.token);
        expect(first.files).toHaveLength(2);
        expect(first.files[0]).toMatchObject({
          sourcePath: fixture.file.path,
          sha256: createHash("sha256").update(fixture.sourceBytes).digest("hex"),
          deviceId: mediaIdentity.deviceId,
          inode: mediaIdentity.inode,
          sizeBytes: mediaIdentity.sizeBytes,
          artifactIds: [],
        });
        expect(subtitleEvidence).toMatchObject({
          sourcePath: subtitlePath,
          targetPath: first.row.companions.find((row) => row.currentPath === subtitlePath)
            ?.proposedPath,
          sha256: createHash("sha256").update(subtitleBytes).digest("hex"),
          deviceId: subtitleIdentity.deviceId,
          inode: subtitleIdentity.inode,
          sizeBytes: subtitleIdentity.sizeBytes,
          artifactIds: [artifact.id],
        });
        expect(subtitleEvidence?.targetPath).toBeTruthy();
        expect(await databaseSnapshot(db)).toEqual(beforeDb);
        expect(fixtureEntries(fixture.directory)).toEqual(beforeEntries);
        expect(readFileSync(fixture.file.path)).toEqual(fixture.sourceBytes);
        expect(readFileSync(subtitlePath)).toEqual(subtitleBytes);
        expect(await statIdentity(fixture.file.path)).toEqual(mediaIdentity);
        expect(await statIdentity(subtitlePath)).toEqual(subtitleIdentity);
      } finally {
        await ctx.cleanup();
      }
    });

    it("changes the token when source bytes change without replacing the source object", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const initial = await fixture.service.review(fixture.resourceRef, fixture.file.id);
        const initialIdentity = await statIdentity(fixture.file.path);
        const changedBytes = Buffer.from(fixture.sourceBytes);
        changedBytes[0] = changedBytes[0] === 0x58 ? 0x59 : 0x58;
        writeFileSync(fixture.file.path, changedBytes);
        const changedIdentity = await statIdentity(fixture.file.path);
        await db
          .updateTable("file_assets")
          .set({ mtime: changedIdentity.mtime })
          .where("id", "=", fixture.file.id)
          .execute();

        expect(changedBytes).toHaveLength(fixture.sourceBytes.length);
        expect(changedIdentity).toMatchObject({
          deviceId: initialIdentity.deviceId,
          inode: initialIdentity.inode,
          sizeBytes: initialIdentity.sizeBytes,
          linkCount: initialIdentity.linkCount,
        });
        const changed = await fixture.service.review(fixture.resourceRef, fixture.file.id);

        expect(changed.files[0]?.sha256).toBe(
          createHash("sha256").update(changedBytes).digest("hex")
        );
        expect(changed.files[0]?.sha256).not.toBe(initial.files[0]?.sha256);
        expect(changed.token).not.toBe(initial.token);
        expect(changed.token).toBe(
          createHash("sha256")
            .update(
              JSON.stringify({
                version: 1,
                resourceRef: changed.resourceRef,
                fileAsset: changed.fileAsset,
                row: changed.row,
                bindings: changed.bindings,
                files: changed.files,
                afterCancellation: null,
              })
            )
            .digest("hex")
        );
        expect(readFileSync(fixture.file.path)).toEqual(changedBytes);
      } finally {
        await ctx.cleanup();
      }
    });

    it("rejects a file mapped to a second canonical movie", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const secondMovieId = await new MovieRepository(db).create({
          title: "Other Movie",
          year: 2025,
        });
        const secondEdition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", secondMovieId)
          .executeTakeFirstOrThrow();
        await db
          .insertInto("movie_edition_files")
          .values({ edition_id: secondEdition.id, file_asset_id: fixture.file.id })
          .execute();

        await expect(
          fixture.service.review(fixture.resourceRef, fixture.file.id)
        ).rejects.toMatchObject({
          code: "CONFLICT",
          statusCode: 409,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it.each([
      "active torrent reference",
      "aliased active torrent reference",
      "foreign active ownership claim",
    ] as const)("rejects a source with an %s", async (ownerCase) => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const now = nowIso();
        if (ownerCase !== "foreign active ownership claim") {
          const torrentId = randomUUID();
          await db
            .insertInto("owned_torrents")
            .values({
              id: torrentId,
              client_id: "synthetic-client",
              hash: randomUUID(),
              name: "Synthetic active torrent",
              save_path: fixture.roots.movie,
              category: null,
              tags: null,
              state: "seeding",
              progress: 1,
              tracker: null,
              ratio: null,
              seed_time_seconds: null,
              seed_contract: null,
              mediarr_ref: null,
              missing: 0,
              last_seen_at: now,
            })
            .execute();
          await db
            .insertInto("torrent_content")
            .values({
              id: randomUUID(),
              torrent_id: torrentId,
              rel_path: path.basename(fixture.file.path),
              abs_path:
                ownerCase === "aliased active torrent reference"
                  ? fixture.file.path.replaceAll("\\", "/").toUpperCase()
                  : fixture.file.path,
              size_bytes: fixture.file.size_bytes,
              physical_file_id: null,
              missing: 0,
            })
            .execute();
        } else {
          const physicalFileId = randomUUID();
          await db
            .insertInto("physical_files")
            .values({
              id: physicalFileId,
              device_id: fixture.identity.deviceId,
              inode: fixture.identity.inode,
              size_bytes: fixture.file.size_bytes,
              link_count: fixture.identity.linkCount,
              sample_hash: null,
              first_seen_at: now,
              last_seen_at: now,
            })
            .execute();
          await db
            .insertInto("ownership_claims")
            .values({
              id: randomUUID(),
              physical_file_id: physicalFileId,
              owner_kind: "library",
              owner_ref: randomUUID(),
              path: fixture.file.path,
              active: 1,
              created_at: now,
              removed_at: null,
            })
            .execute();
        }

        await expect(
          fixture.service.review(fixture.resourceRef, fixture.file.id)
        ).rejects.toMatchObject({
          code: "CONFLICT",
          statusCode: 409,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it.each(["active post-processing lease", "hardlink alias"] as const)(
      "rejects a source with an %s",
      async (condition) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const fixture = await fixtureMovie(db);
          if (condition === "active post-processing lease") {
            await db
              .updateTable("file_assets")
              .set({ post_processing_until: new Date(Date.now() + 60_000).toISOString() })
              .where("id", "=", fixture.file.id)
              .execute();
          } else {
            linkSync(fixture.file.path, path.join(fixture.roots.movie, "second-link.mkv"));
          }

          await expect(
            fixture.service.review(fixture.resourceRef, fixture.file.id)
          ).rejects.toMatchObject({
            code: "CONFLICT",
            statusCode: 409,
          });
        } finally {
          await ctx.cleanup();
        }
      }
    );

    it("rejects an occupied rename target without changing either file", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const preview = await new RenamePreviewService(db, fixture.runtime).preview(
          fixture.resourceRef
        );
        const targetPath = preview?.rows[0]?.proposedPath;
        expect(targetPath).toBeTruthy();
        mkdirSync(path.dirname(targetPath!), { recursive: true });
        const targetBytes = Buffer.from("pre-existing synthetic target");
        writeFileSync(targetPath!, targetBytes);
        const beforeDb = await databaseSnapshot(db);
        const sourceIdentity = await statIdentity(fixture.file.path);

        await expect(
          fixture.service.review(fixture.resourceRef, fixture.file.id)
        ).rejects.toMatchObject({
          code: "CONFLICT",
          statusCode: 409,
        });

        expect(await databaseSnapshot(db)).toEqual(beforeDb);
        expect(readFileSync(fixture.file.path)).toEqual(fixture.sourceBytes);
        expect(await statIdentity(fixture.file.path)).toEqual(sourceIdentity);
        expect(readFileSync(targetPath!)).toEqual(targetBytes);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

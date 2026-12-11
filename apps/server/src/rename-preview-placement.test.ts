import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { isWithin, statIdentity } from "@mediarr/storage";
import type { Runtime } from "./services/runtime.js";
import { RenamePreviewService } from "./services/renamePreview.js";

async function databaseSnapshot(db: Db) {
  const tables = [
    "app_settings",
    "root_folders",
    "representation_profiles",
    "movies",
    "movie_editions",
    "movie_edition_files",
    "movie_representations",
    "movie_representation_files",
    "series",
    "seasons",
    "episodes",
    "episode_file_mappings",
    "episode_representations",
    "episode_representation_files",
    "file_assets",
    "file_operations",
    "import_plans",
    "grabs",
  ] as const;
  const snapshot: Record<string, unknown> = {};
  for (const table of tables) {
    const rows = await db.selectFrom(table).selectAll().execute();
    snapshot[table] = rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return snapshot;
}

for (const dialect of await testDialects()) {
  describe(`rename preview realized placement [${dialect.name}]`, () => {
    it.each([
      { domain: "movie", mappingOrder: "recorded" },
      { domain: "series", mappingOrder: "recorded" },
      { domain: "series", mappingOrder: "null-first" },
      { domain: "series", mappingOrder: "recorded-first" },
      { domain: "movie", mappingOrder: "logical-only" },
      { domain: "series", mappingOrder: "logical-only" },
    ] as const)(
      "$domain preserves realized placement or withholds the target ($mappingOrder)",
      async ({ domain, mappingOrder }) => {
        const directory = mkdtempSync(path.join(tmpdir(), "mediarr-rename-placement-"));
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const rootA = path.join(directory, "root-A");
          const mixedRoots = mappingOrder === "null-first" || mappingOrder === "recorded-first";
          const rootB = path.join(mixedRoots ? rootA : directory, "root-B");
          mkdirSync(rootA);
          mkdirSync(rootB);
          const roots = new RootFolderRepository(db);
          const rootAId = await roots.create({ domain, path: rootA, label: "Root A" });
          const rootBId = await roots.create({ domain, path: rootB, label: "Root B" });
          const profileId = await new RepresentationProfileRepository(db).create({
            name: "Merged A primary with realized B",
            domain,
            slots: [
              {
                key: "slotA",
                label: "slotA",
                rootFolderId: rootAId,
                qualityProfileId: null,
                clientTag: null,
                required: true,
              },
              {
                key: "slotB",
                label: "slotB",
                rootFolderId: rootBId,
                qualityProfileId: null,
                clientTag: null,
                required: true,
              },
            ],
          });
          const now = nowIso();
          await db
            .insertInto("app_settings")
            .values([
              { key: "representation.placement", value: "merged", updated_at: now },
              {
                key: "naming.movieFileMerged",
                value: "{MovieTitle} ({Year}) - {Representation} - {Quality}",
                updated_at: now,
              },
              {
                key: "naming.episodeFile",
                value: "{SeriesTitle} - {Episodes} - {Quality}",
                updated_at: now,
              },
            ])
            .execute();

          // A merged secondary binding may be logical only: its bytes already live in primary A.
          const sourceRoot = mappingOrder === "logical-only" ? rootA : rootB;
          const sourcePath = path.join(sourceRoot, "original-slot-B.mkv");
          const sourceBytes = Buffer.from(`synthetic ${domain} slot B media bytes`);
          writeFileSync(sourcePath, sourceBytes);
          const identity = await statIdentity(sourcePath);
          const fileId = randomUUID();
          await db
            .insertInto("file_assets")
            .values({
              id: fileId,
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
              import_quality: "WEBDL-1080p",
              import_revision: null,
              post_processing_until: null,
            })
            .execute();

          let resourceRef: string;
          if (domain === "movie") {
            const movies = new MovieRepository(db);
            const id = await movies.create({
              title: "Realized Movie",
              year: 2026,
              representationProfileId: profileId,
            });
            const edition = await db
              .selectFrom("movie_editions")
              .select("id")
              .where("movie_identity_id", "=", id)
              .executeTakeFirstOrThrow();
            const reps = new MovieRepresentationRepository(db);
            const repId = await reps.ensureSlot({
              editionId: edition.id,
              slotKey: "slotB",
              rootFolderId: rootBId,
            });
            await movies.attachFile(edition.id, fileId);
            await reps.attachFile(repId, fileId);
            resourceRef = `movie:${id}`;
          } else {
            const series = new SeriesRepository(db);
            const id = await series.create({
              title: "Realized Series",
              year: 2026,
              representationProfileId: profileId,
            });
            await series.addSeason(id, 1);
            const reps = new EpisodeRepresentationRepository(db);
            const mappedRoots = mixedRoots
              ? mappingOrder === "null-first"
                ? [null, rootBId]
                : [rootBId, null]
              : [rootBId];
            const episodeIds = [];
            for (const [index, rootFolderId] of mappedRoots.entries()) {
              const episodeId = await series.addEpisode(id, {
                seasonNumber: 1,
                episodeNumber: index + 1,
                title: `Realized episode ${index + 1}`,
              });
              const repId = await reps.ensureSlot({
                episodeIdentityId: episodeId,
                slotKey: "slotB",
                rootFolderId,
              });
              await reps.attachFile(repId, fileId);
              episodeIds.push(episodeId);
            }
            await series.mapFileToEpisodes(fileId, episodeIds);
            resourceRef = `series:${id}`;
          }

          const before = await databaseSnapshot(db);
          const entries = readdirSync(directory, { recursive: true }).sort();
          const runtime = { libraryRoots: { movie: rootA, series: rootA } } as Runtime;
          const preview = await new RenamePreviewService(db, runtime).preview(resourceRef);

          // Prove read-only behavior even when the placement regression below is RED.
          expect(await databaseSnapshot(db)).toEqual(before);
          expect(readFileSync(sourcePath)).toEqual(sourceBytes);
          expect(await statIdentity(sourcePath)).toEqual(identity);
          expect(readdirSync(directory, { recursive: true }).sort()).toEqual(entries);
          expect(preview).toMatchObject({ resourceRef, previewOnly: true, totalFiles: 1 });
          expect(preview?.rows).toHaveLength(1);
          const row = preview!.rows[0]!;
          expect(row.fileAssetId).toBe(fileId);
          expect(row.currentPath).toBe(sourcePath);
          if (row.proposedPath === null) {
            expect(row.status).toBe("needs_review");
            expect(row.warnings.length).toBeGreaterThan(0);
          } else {
            const target = row.proposedPath.replace(/\\/g, "/");
            const recordedRoot = `${sourceRoot.replace(/\\/g, "/")}/`;
            expect(
              target.startsWith(recordedRoot),
              `Realized placement must stay in ${sourceRoot}; ${row.status} preview proposed ${target}`
            ).toBe(true);
          }
        } finally {
          try {
            await ctx.cleanup();
          } finally {
            const cleanupTarget = path.resolve(directory);
            if (
              !path.isAbsolute(cleanupTarget) ||
              !isWithin(path.resolve(tmpdir()), cleanupTarget) ||
              !path.basename(cleanupTarget).startsWith("mediarr-rename-placement-")
            ) {
              throw new Error(`Refusing unexpected fixture cleanup target: ${cleanupTarget}`);
            }
            rmSync(cleanupTarget, { recursive: true, force: true });
          }
        }
      }
    );
  });
}

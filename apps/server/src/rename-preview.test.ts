import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import type { Db, FileAssetsTable, SubtitleArtifactsTable } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { IdentityRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { isWithin, statIdentity } from "@mediarr/storage";
import type { Runtime } from "./services/runtime.js";
import { findNamingDrift } from "./services/namingDrift.js";
import { RenamePreviewService } from "./services/renamePreview.js";
import { planNamingChange } from "./services/namingChangeImpact.js";

const fixtureDirectories: string[] = [];
afterEach(() => {
  for (const directory of fixtureDirectories.splice(0)) {
    if (
      !isWithin(tmpdir(), directory) ||
      !path.basename(directory).startsWith("mediarr-rename-preview-")
    )
      throw new Error("Refusing cleanup outside the synthetic preview fixture");
    rmSync(directory, { recursive: true, force: true });
  }
});

async function physicalAsset() {
  const temp = mkdtempSync(path.join(tmpdir(), "mediarr-rename-preview-"));
  fixtureDirectories.push(temp);
  const movie = path.join(temp, "movies");
  const series = path.join(temp, "series");
  mkdirSync(movie);
  mkdirSync(series);
  const filePath = path.join(movie, "old-name.mkv");
  writeFileSync(filePath, "synthetic media only");
  const identity = await statIdentity(filePath);
  return {
    roots: { movie, series },
    asset: {
      path: filePath,
      size_bytes: identity.sizeBytes,
      mtime: identity.mtime,
      device_id: identity.deviceId,
      inode: identity.inode,
      link_count: identity.linkCount,
    },
  };
}

async function fixtureMovie(db: Db) {
  const physical = await physicalAsset();
  const movies = new MovieRepository(db);
  const movieId = await movies.create({ title: "Proof Movie", year: 2026 });
  const edition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movieId)
    .executeTakeFirstOrThrow();
  const now = nowIso();
  const file: FileAssetsTable = {
    id: randomUUID(),
    ...physical.asset,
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
  await movies.attachFile(edition.id, file.id);
  await db
    .insertInto("app_settings")
    .values({
      key: "naming.movieFile",
      value: "{MovieTitle} ({Year}) - {Quality}",
      updated_at: now,
    })
    .execute();
  return { ...physical, movieId, file };
}

async function importReceipt(db: Db, file: FileAssetsTable, receipt: unknown) {
  const planId = randomUUID();
  const now = nowIso();
  await db
    .insertInto("import_plans")
    .values({
      id: planId,
      status: "completed",
      plan: "{}",
      correlation_id: randomUUID(),
      created_at: now,
      updated_at: now,
      completed_at: now,
      error: null,
      op_count: 1,
    })
    .execute();
  await db
    .insertInto("file_operations")
    .values({
      id: randomUUID(),
      plan_id: planId,
      step_index: 0,
      kind: "place",
      source_path: null,
      target_path: file.path,
      expected: JSON.stringify({ targetReceipt: receipt }),
      state: "done",
      attempt: 1,
      started_at: now,
      finished_at: now,
      error: null,
    })
    .execute();
  await db
    .insertInto("grabs")
    .values({
      id: randomUUID(),
      release_title: "Proof.Movie.2026.1080p.BluRay-OldGroup",
      resource_ref: null,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: "imported",
      grabbed_at: now,
      completed_at: now,
      import_plan_id: planId,
      correlation_id: randomUUID(),
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: file.path,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: null,
    })
    .execute();
}

function runtimeRoots(
  roots: { movie: string; series: string } = {
    movie: "/library/movies",
    series: "/library/series",
  }
): Runtime {
  return { libraryRoots: roots } as Runtime;
}

async function subtitleArtifact(
  db: Db,
  fileId: string,
  subtitlePath: string | null,
  overrides: Partial<SubtitleArtifactsTable> = {}
) {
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
    ...overrides,
  };
  await db.insertInto("subtitle_artifacts").values(artifact).execute();
  return artifact;
}

async function additionalFile(db: Db, original: FileAssetsTable, name: string) {
  const filePath = path.join(path.dirname(original.path), name);
  writeFileSync(filePath, `synthetic ${name}`);
  const identity = await statIdentity(filePath);
  const file: FileAssetsTable = {
    ...original,
    id: randomUUID(),
    path: filePath,
    size_bytes: identity.sizeBytes,
    mtime: identity.mtime,
    device_id: identity.deviceId,
    inode: identity.inode,
    link_count: identity.linkCount,
  };
  await db.insertInto("file_assets").values(file).execute();
  return file;
}

for (const dialect of await testDialects()) {
  describe(`rename preview [${dialect.name}]`, () => {
    it("reports naming drift from the same projection, paged and read-only", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const before = await db.selectFrom("file_assets").selectAll().execute();
        const page = await findNamingDrift(db, runtimeRoots(fixture.roots), null);
        expect(page).toMatchObject({ itemsScanned: 1, filesScanned: 1, drifted: 1, nextCursor: null });
        expect(page.sample[0]).toMatchObject({ resourceRef: `movie:${fixture.movieId}` });
        expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(before);
      } finally {
        await ctx.cleanup();
      }
    });

    it("names a film with its TMDB film id, not its collection's", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        await db.updateTable("app_settings").set({ value: "{MovieTitle} [{TmdbId}]" }).where("key", "=", "naming.movieFile").execute();
        const identities = new IdentityRepository(db);
        for (const [namespace, value] of [["movie", "584"], ["collection", "9485"], ["imdb", "tt0322259"]] as const)
          await identities.setExternalAlias(fixture.movieId, { provider: "tmdb", namespace, value });
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(`movie:${fixture.movieId}`);
        expect(JSON.stringify(preview)).toContain("584");
        expect(JSON.stringify(preview)).not.toContain("9485");
      } finally {
        await ctx.cleanup();
      }
    });

    it("previews exact-stem companions and artifact lineage without changing bytes or database state", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const source = fixture.roots.movie;
        const names = [
          "old-name.en.forced.sdh.srt",
          "old-name.nfo",
          "poster.jpg",
          "old-name.notes.txt",
          "old-name Extended.en.srt",
        ];
        for (const name of names) writeFileSync(path.join(source, name), `synthetic ${name}`);
        const artifact = await subtitleArtifact(db, fixture.file.id, path.join(source, names[0]!), {
          forced: 1,
          hearing_impaired: 1,
          origin: "translated",
        });
        await subtitleArtifact(db, fixture.file.id, null, { kind: "embedded", stream_index: 2 });
        const snapshot = async () => ({
          files: await db.selectFrom("file_assets").selectAll().execute(),
          artifacts: await db.selectFrom("subtitle_artifacts").selectAll().execute(),
          mappings: await db.selectFrom("movie_edition_files").selectAll().execute(),
          claims: await db.selectFrom("ownership_claims").selectAll().execute(),
          jobs: await db.selectFrom("jobs").selectAll().execute(),
          operations: await db.selectFrom("file_operations").selectAll().execute(),
        });
        const before = await snapshot();
        const service = new RenamePreviewService(db, runtimeRoots(fixture.roots));
        const first = await service.preview(`movie:${fixture.movieId}`);
        const row = first?.rows[0];
        expect(row?.companions).toHaveLength(4);
        expect(row?.companionsTruncated).toBe(false);
        expect(row?.companions.find((entry) => entry.kind === "subtitle")).toMatchObject({
          currentPath: path.join(source, names[0]!),
          proposedPath: path.join(
            source,
            "Proof Movie (2026)",
            "Proof Movie (2026) - Bluray-1080p.en.forced.sdh.srt"
          ),
          status: "ready",
          language: "en",
          forced: true,
          hearingImpaired: true,
          artifactIds: [artifact.id],
        });
        expect(row?.companions.filter((entry) => entry.status === "preserved")).toHaveLength(2);
        expect(row?.status).toBe("ready");
        expect(await service.preview(`movie:${fixture.movieId}`)).toEqual(first);
        expect(await snapshot()).toEqual(before);
        expect(readFileSync(fixture.file.path, "utf8")).toBe("synthetic media only");
        for (const name of names)
          expect(readFileSync(path.join(source, name), "utf8")).toBe(`synthetic ${name}`);
      } finally {
        await ctx.cleanup();
      }
    });

    it("withholds a relocated companion target occupied by a case-fold-equivalent file", async () => {
      const ctx = await dialect.create();
      try {
        const fixture = await fixtureMovie(ctx.handle.db);
        writeFileSync(path.join(fixture.roots.movie, "old-name.en.srt"), "original subtitle");
        const destination = path.join(fixture.roots.movie, "Proof Movie (2026)");
        mkdirSync(destination);
        const occupant = path.join(destination, "PROOF MOVIE (2026) - BLURAY-1080P.EN.SRT");
        writeFileSync(occupant, "foreign subtitle");
        const preview = await new RenamePreviewService(
          ctx.handle.db,
          runtimeRoots(fixture.roots)
        ).preview(`movie:${fixture.movieId}`);
        expect(preview?.rows[0]?.companions?.[0]?.status).toBe("needs_review");
        expect(preview?.rows[0]?.companions?.[0]?.warnings.join(" ")).toMatch(/occupied|exists/i);
        expect(preview?.rows[0]?.status).toBe("needs_review");
        expect(readFileSync(occupant, "utf8")).toBe("foreign subtitle");
      } finally {
        await ctx.cleanup();
      }
    });

    it("surfaces missing and noncanonical bound subtitle paths without guessing a new name", async () => {
      const ctx = await dialect.create();
      try {
        const fixture = await fixtureMovie(ctx.handle.db);
        const custom = path.join(fixture.roots.movie, "custom-subtitle.en.srt");
        writeFileSync(custom, "custom subtitle");
        const missing = path.join(fixture.roots.movie, "old-name.fr.srt");
        const outside = path.join(path.dirname(fixture.roots.movie), "outside.de.srt");
        writeFileSync(outside, "outside subtitle");
        for (const subtitlePath of [custom, missing, outside])
          await subtitleArtifact(ctx.handle.db, fixture.file.id, subtitlePath);
        const preview = await new RenamePreviewService(
          ctx.handle.db,
          runtimeRoots(fixture.roots)
        ).preview(`movie:${fixture.movieId}`);
        expect(preview?.rows[0]?.companions).toHaveLength(3);
        for (const row of preview!.rows[0]!.companions) {
          expect(row.status).toBe("needs_review");
          expect(row.proposedPath).toBeNull();
        }
        expect(preview?.rows[0]?.status).toBe("needs_review");
      } finally {
        await ctx.cleanup();
      }
    });

    it("requires review for superseded and conflicting subtitle bindings", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const candidate = path.join(fixture.roots.movie, "old-name.en.srt");
        writeFileSync(candidate, "synthetic subtitle");
        const first = await subtitleArtifact(db, fixture.file.id, candidate, {
          superseded_at: nowIso(),
        });
        const second = await subtitleArtifact(db, fixture.file.id, candidate, { language: "fr" });
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
          `movie:${fixture.movieId}`
        );
        expect(preview?.rows[0]?.companions?.[0]).toMatchObject({
          status: "needs_review",
          artifactIds: [first.id, second.id].sort(),
        });
        expect(preview?.rows[0]?.companions?.[0]?.warnings.join(" ")).toMatch(
          /superseded|conflict/i
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("never marks companions ready when the mapped media identity has drifted", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        writeFileSync(path.join(fixture.roots.movie, "old-name.en.srt"), "subtitle");
        await db
          .updateTable("file_assets")
          .set({ inode: "replaced-media-object" })
          .where("id", "=", fixture.file.id)
          .execute();
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
          `movie:${fixture.movieId}`
        );
        expect(preview?.rows[0]?.companions?.[0]?.status).toBe("needs_review");
        expect(preview?.rows[0]?.companions?.[0]?.proposedPath).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it("withholds nonregular companion entries and root-escaping directory links", async () => {
      const ctx = await dialect.create();
      try {
        const fixture = await fixtureMovie(ctx.handle.db);
        mkdirSync(path.join(fixture.roots.movie, "old-name.en.srt"));
        const outside = path.join(path.dirname(fixture.roots.movie), "outside");
        mkdirSync(outside);
        symlinkSync(outside, path.join(fixture.roots.movie, "old-name.fr.srt"), "junction");
        const preview = await new RenamePreviewService(
          ctx.handle.db,
          runtimeRoots(fixture.roots)
        ).preview(`movie:${fixture.movieId}`);
        expect(preview?.rows[0]?.companions).toHaveLength(2);
        expect(
          preview?.rows[0]?.companions.every(
            (entry) => entry.status === "needs_review" && entry.proposedPath === null
          )
        ).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });

    it("withholds a basename-matching subtitle bound only to an unselected media asset", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const other = await additionalFile(db, fixture.file, "another-movie.mkv");
        const subtitle = path.join(fixture.roots.movie, "old-name.en.srt");
        writeFileSync(subtitle, "foreign-owned subtitle");
        await subtitleArtifact(db, other.id, subtitle);
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
          `movie:${fixture.movieId}`
        );
        expect(preview?.rows[0]?.companions[0]).toMatchObject({
          status: "needs_review",
          proposedPath: null,
        });
        expect(preview?.rows[0]?.companions[0]?.warnings.join(" ")).toMatch(
          /another media|ownership|shared/i
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("detects foreign Unicode subtitle claims without relying on database case folding", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const other = await additionalFile(db, fixture.file, "foreign.mkv");
        const subtitle = path.join(fixture.roots.movie, "old-name.en.srt");
        writeFileSync(subtitle, "subtitle");
        const unicodeDirectory = path.join(fixture.roots.movie, "\u00c9vidence");
        mkdirSync(unicodeDirectory);
        const movedSource = path.join(unicodeDirectory, "old-name.mkv");
        writeFileSync(movedSource, "synthetic media only");
        const identity = await statIdentity(movedSource);
        await db
          .updateTable("file_assets")
          .set({ path: movedSource, inode: identity.inode, mtime: identity.mtime })
          .where("id", "=", fixture.file.id)
          .execute();
        const unicodeSubtitle = path.join(unicodeDirectory, "old-name.en.srt");
        writeFileSync(unicodeSubtitle, "foreign unicode subtitle");
        await subtitleArtifact(db, other.id, unicodeSubtitle.replace(/\\/g, "/"));
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
          `movie:${fixture.movieId}`
        );
        expect(
          preview?.rows[0]?.companions.find((entry) => entry.currentPath === unicodeSubtitle)
        ).toMatchObject({ status: "needs_review", proposedPath: null });
      } finally {
        await ctx.cleanup();
      }
    });

    it("detects foreign claims recorded with lexical aliases", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const other = await additionalFile(db, fixture.file, "foreign.mkv");
        const subtitle = path.join(fixture.roots.movie, "old-name.en.srt");
        writeFileSync(subtitle, "foreign subtitle");
        await subtitleArtifact(
          db,
          other.id,
          `${fixture.roots.movie}${path.sep}.${path.sep}old-name.en.srt`
        );
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
          `movie:${fixture.movieId}`
        );
        expect(preview?.rows[0]?.companions[0]).toMatchObject({
          status: "needs_review",
          proposedPath: null,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("ignores unrelated library claims beyond one page but still detects a late lexical alias", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const other = await additionalFile(db, fixture.file, "foreign.mkv");
        const subtitle = path.join(fixture.roots.movie, "old-name.en.srt");
        writeFileSync(subtitle, "subtitle");
        const template = await subtitleArtifact(db, other.id, path.join(fixture.roots.movie, "unrelated.srt"), {
          id: "unrelated-0000",
        });
        const unrelated = Array.from({ length: 2501 }, (_, index) => ({
          ...template,
          id: `unrelated-${String(index + 1).padStart(4, "0")}`,
          path: path.join(fixture.roots.movie, `elsewhere-${index}.srt`),
        }));
        for (let index = 0; index < unrelated.length; index += 100)
          await db.insertInto("subtitle_artifacts").values(unrelated.slice(index, index + 100)).execute();
        const service = new RenamePreviewService(db, runtimeRoots(fixture.roots));
        const ready = await service.preview(`movie:${fixture.movieId}`);
        expect(ready?.rows[0]).toMatchObject({ status: "ready", companionsTruncated: false });
        await subtitleArtifact(db, other.id, `${fixture.roots.movie}${path.sep}.${path.sep}old-name.en.srt`, {
          id: "zz-foreign-alias",
        });
        const blocked = await service.preview(`movie:${fixture.movieId}`);
        expect(blocked?.rows[0]?.companions[0]).toMatchObject({ status: "needs_review", proposedPath: null });
        expect(readFileSync(subtitle, "utf8")).toBe("subtitle");
      } finally {
        await ctx.cleanup();
      }
    });

    it("withholds sibling companion readiness when another external artifact has no path", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        writeFileSync(path.join(fixture.roots.movie, "old-name.en.srt"), "subtitle");
        await subtitleArtifact(db, fixture.file.id, null);
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
          `movie:${fixture.movieId}`
        );
        expect(preview?.rows[0]?.status).toBe("needs_review");
        expect(preview?.rows[0]?.companions[0]).toMatchObject({
          status: "needs_review",
          proposedPath: null,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    for (const overflow of ["directory", "companions", "artifacts"] as const) {
      it(`withholds readiness on a bounded ${overflow} overflow`, async () => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const fixture = await fixtureMovie(db);
          writeFileSync(path.join(fixture.roots.movie, "old-name.en.srt"), "subtitle");
          if (overflow === "directory") {
            for (let index = 0; index < 2000; index++)
              writeFileSync(path.join(fixture.roots.movie, `unrelated-${index}.txt`), "fixture");
          } else if (overflow === "companions") {
            for (let index = 0; index < 101; index++)
              writeFileSync(
                path.join(fixture.roots.movie, `old-name.notes-${index}.txt`),
                "fixture"
              );
          } else {
            const records: SubtitleArtifactsTable[] = Array.from({ length: 2501 }, (_, index) => ({
              id: randomUUID(),
              media_file_asset_id: fixture.file.id,
              path: path.join(fixture.roots.movie, `old-name.extra-${index}.srt`),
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
            }));
            for (let start = 0; start < records.length; start += 100)
              await db
                .insertInto("subtitle_artifacts")
                .values(records.slice(start, start + 100))
                .execute();
          }
          const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
            `movie:${fixture.movieId}`
          );
          expect(preview?.rows[0]?.companionsTruncated).toBe(true);
          expect(preview?.rows[0]?.status).toBe("needs_review");
          expect(preview?.rows[0]?.companions.length).toBeLessThanOrEqual(100);
          expect(preview?.rows[0]?.companions.some((entry) => entry.status === "ready")).toBe(
            false
          );
        } finally {
          await ctx.cleanup();
        }
      });
    }

    it("projects a draft naming template's rename impact without saving or renaming", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const impact = await planNamingChange(db, runtimeRoots(fixture.roots), {
          movieFile: "{MovieTitle} [{Quality}]",
        });
        expect(impact.area).toBe("naming");
        expect(impact.naming).toMatchObject({
          itemsScanned: 1,
          complete: true,
          filesScanned: 1,
          targetsChanged: 1,
        });
        expect(impact.naming!.sample[0]).toMatchObject({
          resourceRef: `movie:${fixture.movieId}`,
          proposedPath: expect.stringContaining("Proof Movie [Bluray-1080p]"),
        });
        // Read-only: the stored template and the file are unchanged.
        expect(
          (
            await db
              .selectFrom("app_settings")
              .select("value")
              .where("key", "=", "naming.movieFile")
              .executeTakeFirstOrThrow()
          ).value
        ).toBe("{MovieTitle} ({Year}) - {Quality}");
        expect(readFileSync(fixture.asset.path, "utf8")).toBe("synthetic media only");
        await expect(
          planNamingChange(db, runtimeRoots(fixture.roots), { movieFile: "{NotAToken}" })
        ).rejects.toThrow(/unknown tokens/);
        await expect(
          planNamingChange(db, runtimeRoots(fixture.roots), { trackFile: "{Title}" })
        ).rejects.toThrow(/Unknown Movie\/Series template/);
      } finally {
        await ctx.cleanup();
      }
    });

    // 2,600 synthetic companion files: ~5 s alone, but over 30 s under the full 4-worker suite.
    it("bounds the complete response across many media companion sets", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", fixture.movieId)
          .executeTakeFirstOrThrow();
        for (let fileIndex = 0; fileIndex < 26; fileIndex++) {
          const directory = path.join(fixture.roots.movie, `part-${fileIndex}`);
          mkdirSync(directory);
          const file = await additionalFile(
            db,
            fixture.file,
            path.join(`part-${fileIndex}`, "part.mkv")
          );
          await new MovieRepository(db).attachFile(edition.id, file.id);
          for (let index = 0; index < 100; index++) {
            const language = String.fromCharCode(97 + Math.floor(index / 26), 97 + (index % 26));
            writeFileSync(path.join(directory, `part.${language}.srt`), "synthetic subtitle");
          }
        }
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
          `movie:${fixture.movieId}`
        );
        expect(preview?.rows).toHaveLength(27);
        expect(
          preview!.rows.reduce((count, row) => count + row.companions.length, 0)
        ).toBeLessThanOrEqual(2500);
        expect(preview?.rows.some((row) => row.companionsTruncated)).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    }, 120_000);

    it("withholds companion proposals colliding across distinct media assets", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const fixture = await fixtureMovie(db);
        const second = await additionalFile(db, fixture.file, "second-file.mp4");
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", fixture.movieId)
          .executeTakeFirstOrThrow();
        await new MovieRepository(db).attachFile(edition.id, second.id);
        writeFileSync(path.join(fixture.roots.movie, "old-name.en.srt"), "first subtitle");
        writeFileSync(path.join(fixture.roots.movie, "second-file.en.srt"), "second subtitle");
        const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
          `movie:${fixture.movieId}`
        );
        expect(preview?.rows).toHaveLength(2);
        for (const row of preview!.rows) {
          expect(row.status).toBe("needs_review");
          expect(row.companions.find((entry) => entry.kind === "subtitle")).toMatchObject({
            status: "needs_review",
            proposedPath: null,
          });
        }
      } finally {
        await ctx.cleanup();
      }
    });

    for (const failure of ["superseded binding", "nonregular partner"] as const) {
      it(`withholds the entire paired subtitle after a ${failure}`, async () => {
        const ctx = await dialect.create();
        try {
          const fixture = await fixtureMovie(ctx.handle.db);
          const idx = path.join(fixture.roots.movie, "old-name.en.idx");
          const sub = path.join(fixture.roots.movie, "old-name.en.sub");
          writeFileSync(idx, "index");
          if (failure === "nonregular partner") mkdirSync(sub);
          else {
            writeFileSync(sub, "subtitles");
            await subtitleArtifact(ctx.handle.db, fixture.file.id, idx, {
              format: "idx",
              superseded_at: nowIso(),
            });
          }
          const preview = await new RenamePreviewService(
            ctx.handle.db,
            runtimeRoots(fixture.roots)
          ).preview(`movie:${fixture.movieId}`);
          expect(preview?.rows[0]?.companions).toHaveLength(2);
          expect(
            preview?.rows[0]?.companions.every(
              (entry) => entry.status === "needs_review" && entry.proposedPath === null
            )
          ).toBe(true);
        } finally {
          await ctx.cleanup();
        }
      });
    }

    it("marks missing release-group provenance for the default Movie template instead of parsing the filename", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const movieId = await new MovieRepository(db).create({
          title: "Evidence Movie",
          year: 2026,
        });
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", movieId)
          .executeTakeFirstOrThrow();
        const fileId = randomUUID();
        const now = nowIso();
        await db
          .insertInto("file_assets")
          .values({
            id: fileId,
            path: "/library/movies/random.old.filename.mkv",
            size_bytes: 100,
            mtime: now,
            media_info: null,
            discovered_at: now,
            verified_at: now,
            missing_since: null,
            created_at: now,
            updated_at: now,
            device_id: "fixture-device",
            inode: fileId,
            link_count: 1,
            quick_hash: null,
            import_quality: "Bluray-1080p",
            import_revision: null,
            post_processing_until: null,
          })
          .execute();
        await new MovieRepository(db).attachFile(edition.id, fileId);

        const preview = await new RenamePreviewService(db, runtimeRoots()).preview(
          `movie:${movieId}`
        );

        expect(preview?.rows).toHaveLength(1);
        expect(preview?.rows[0]?.status).toBe("needs_review");
        expect(preview?.rows[0]?.releaseGroup).toBeNull();
        expect(preview?.rows[0]?.warnings.join(" ")).toMatch(/release-group provenance/i);
      } finally {
        await ctx.cleanup();
      }
    });

    it("renders a Movie rename when the active template needs only durable identity and quality evidence", async () => {
      const ctx = await dialect.create();
      const physical = await physicalAsset();
      try {
        const db = ctx.handle.db;
        await db
          .insertInto("app_settings")
          .values({
            key: "naming.movieFile",
            value: "{MovieTitle} ({Year}) - {Quality}",
            updated_at: nowIso(),
          })
          .execute();
        const movieId = await new MovieRepository(db).create({
          title: "Clean Movie",
          year: 2026,
        });
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", movieId)
          .executeTakeFirstOrThrow();
        const fileId = randomUUID();
        const now = nowIso();
        await db
          .insertInto("file_assets")
          .values({
            id: fileId,
            ...physical.asset,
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
          })
          .execute();
        await new MovieRepository(db).attachFile(edition.id, fileId);

        const preview = await new RenamePreviewService(db, runtimeRoots(physical.roots)).preview(
          `movie:${movieId}`
        );

        expect(preview?.rows).toHaveLength(1);
        expect(preview?.rows[0]?.status).toBe("ready");
        expect(preview?.rows[0]?.warnings).toEqual([]);
        expect(preview?.rows[0]?.proposedPath).toContain("Clean Movie (2026)");
        expect(preview?.rows[0]?.proposedPath).toContain("Bluray-1080p");
      } finally {
        await ctx.cleanup();
      }
    });

    it("marks an unregistered target that already exists on disk as needs-review", async () => {
      const ctx = await dialect.create();
      const temp = mkdtempSync(path.join(tmpdir(), "mediarr-rename-preview-"));
      try {
        const db = ctx.handle.db;
        const movieRoot = path.join(temp, "movies");
        const seriesRoot = path.join(temp, "series");
        mkdirSync(movieRoot, { recursive: true });
        await db
          .insertInto("app_settings")
          .values({
            key: "naming.movieFile",
            value: "{MovieTitle} ({Year}) - {Quality}",
            updated_at: nowIso(),
          })
          .execute();
        const movieId = await new MovieRepository(db).create({
          title: "Occupied Movie",
          year: 2026,
        });
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", movieId)
          .executeTakeFirstOrThrow();
        const fileId = randomUUID();
        const now = nowIso();
        const currentPath = path.join(movieRoot, "old.mkv");
        writeFileSync(currentPath, "synthetic original");
        const identity = await statIdentity(currentPath);
        await db
          .insertInto("file_assets")
          .values({
            id: fileId,
            path: currentPath,
            size_bytes: identity.sizeBytes,
            mtime: identity.mtime,
            media_info: null,
            discovered_at: now,
            verified_at: now,
            missing_since: null,
            created_at: now,
            updated_at: now,
            device_id: identity.deviceId,
            inode: identity.inode,
            link_count: identity.linkCount,
            quick_hash: null,
            import_quality: "Bluray-1080p",
            import_revision: null,
            post_processing_until: null,
          })
          .execute();
        await new MovieRepository(db).attachFile(edition.id, fileId);

        const expectedTarget = path.join(
          movieRoot,
          "Occupied Movie (2026)",
          "Occupied Movie (2026) - Bluray-1080p.mkv"
        );
        mkdirSync(path.dirname(expectedTarget), { recursive: true });
        writeFileSync(expectedTarget, "intruder");

        const preview = await new RenamePreviewService(
          db,
          runtimeRoots({ movie: movieRoot, series: seriesRoot })
        ).preview(`movie:${movieId}`);

        expect(preview?.rows).toHaveLength(1);
        expect(preview?.rows[0]?.status).toBe("needs_review");
        expect(preview?.rows[0]?.warnings.join(" ")).toMatch(/already exists on disk/i);
      } finally {
        await ctx.cleanup();
        if (!isWithin(tmpdir(), temp) || !path.basename(temp).startsWith("mediarr-rename-preview-"))
          throw new Error("Refusing cleanup outside the synthetic preview fixture");
        rmSync(temp, { recursive: true, force: true });
      }
    });

    it("refuses to choose an arbitrary Movie edition when one physical file is mapped to several", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await db
          .insertInto("app_settings")
          .values({
            key: "naming.movieFile",
            value: "{MovieTitle} ({Year}) - {Edition} - {Quality}",
            updated_at: nowIso(),
          })
          .execute();
        const movies = new MovieRepository(db);
        const movieId = await movies.create({ title: "Ambiguous Edition", year: 2026 });
        const first = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", movieId)
          .executeTakeFirstOrThrow();
        const secondId = await movies.addEdition(movieId, "Director's Cut");
        const fileId = randomUUID();
        const now = nowIso();
        await db
          .insertInto("file_assets")
          .values({
            id: fileId,
            path: "/library/movies/shared-edition-file.mkv",
            size_bytes: 100,
            mtime: now,
            media_info: null,
            discovered_at: now,
            verified_at: now,
            missing_since: null,
            created_at: now,
            updated_at: now,
            device_id: "fixture-device",
            inode: fileId,
            link_count: 1,
            quick_hash: null,
            import_quality: "Bluray-1080p",
            import_revision: null,
            post_processing_until: null,
          })
          .execute();
        await movies.attachFile(first.id, fileId);
        await movies.attachFile(secondId, fileId);

        const preview = await new RenamePreviewService(db, runtimeRoots()).preview(
          `movie:${movieId}`
        );

        expect(preview?.rows).toHaveLength(1);
        expect(preview?.rows[0]?.status).toBe("needs_review");
        expect(preview?.rows[0]?.proposedPath).toBeNull();
        expect(preview?.rows[0]?.warnings.join(" ")).toMatch(/multiple Movie editions/i);
      } finally {
        await ctx.cleanup();
      }
    });

    it("deduplicates one physical Series file mapped to multiple episodes", async () => {
      const ctx = await dialect.create();
      const physical = await physicalAsset();
      const currentPath = path.join(physical.roots.series, "legacy-pack.mkv");
      writeFileSync(currentPath, "synthetic series pack");
      const identity = await statIdentity(currentPath);
      try {
        const db = ctx.handle.db;
        const series = new SeriesRepository(db);
        const seriesId = await series.create({ title: "Pack Series", year: 2026 });
        await series.addSeason(seriesId, 1);
        const episode1 = await series.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: 1,
          title: "One",
        });
        const episode2 = await series.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: 2,
          title: "Two",
        });
        const fileId = randomUUID();
        const now = nowIso();
        await db
          .insertInto("file_assets")
          .values({
            id: fileId,
            path: currentPath,
            size_bytes: identity.sizeBytes,
            mtime: identity.mtime,
            media_info: null,
            discovered_at: now,
            verified_at: now,
            missing_since: null,
            created_at: now,
            updated_at: now,
            device_id: identity.deviceId,
            inode: identity.inode,
            link_count: identity.linkCount,
            quick_hash: null,
            import_quality: "WEBDL-1080p",
            import_revision: null,
            post_processing_until: null,
          })
          .execute();
        await series.mapFileToEpisodes(fileId, [episode1, episode2]);

        const preview = await new RenamePreviewService(db, runtimeRoots(physical.roots)).preview(
          `series:${seriesId}`
        );

        expect(preview?.totalFiles).toBe(1);
        expect(preview?.rows).toHaveLength(1);
        expect(preview?.rows[0]?.status).toBe("ready");
        expect(preview?.rows[0]?.proposedPath).toContain("S01E01-E02");
      } finally {
        await ctx.cleanup();
      }
    });

    for (const failure of ["missing source", "unavailable root", "replaced identity"] as const) {
      it(`withholds ready status for ${failure}`, async () => {
        const ctx = await dialect.create();
        try {
          const fixture = await fixtureMovie(ctx.handle.db);
          if (failure === "missing source") rmSync(fixture.file.path);
          if (failure === "unavailable root")
            fixture.roots.movie = path.join(fixture.roots.movie, "offline-root");
          if (failure === "replaced identity")
            await ctx.handle.db
              .updateTable("file_assets")
              .set({ inode: "different-object" })
              .where("id", "=", fixture.file.id)
              .execute();
          const preview = await new RenamePreviewService(
            ctx.handle.db,
            runtimeRoots(fixture.roots)
          ).preview(`movie:${fixture.movieId}`);
          expect(preview?.rows[0]?.status).toBe("needs_review");
          expect(preview?.rows[0]?.warnings.join(" ")).toMatch(
            failure === "unavailable root"
              ? /root.*(unavailable|verified)/i
              : /source.*(unavailable|identity|verified)/i
          );
        } finally {
          await ctx.cleanup();
        }
      });
    }

    for (const binding of ["current", "replaced", "legacy"] as const) {
      it(`uses release-group provenance only with a ${binding} target receipt`, async () => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const fixture = await fixtureMovie(db);
          await db
            .updateTable("app_settings")
            .set({ value: "{MovieTitle} ({Year}) - {Quality} - {ReleaseGroup}" })
            .where("key", "=", "naming.movieFile")
            .execute();
          await importReceipt(
            db,
            fixture.file,
            binding === "legacy"
              ? undefined
              : {
                  deviceId: fixture.file.device_id,
                  inode: binding === "current" ? fixture.file.inode : "old-object-at-same-path",
                  sizeBytes: fixture.file.size_bytes,
                  type: "file",
                  sha256: "a".repeat(64),
                }
          );
          const preview = await new RenamePreviewService(db, runtimeRoots(fixture.roots)).preview(
            `movie:${fixture.movieId}`
          );
          expect(preview?.rows[0]?.releaseGroup).toBe(binding === "current" ? "OldGroup" : null);
          expect(preview?.rows[0]?.status).toBe(binding === "current" ? "ready" : "needs_review");
          if (binding !== "current")
            expect(preview?.rows[0]?.warnings.join(" ")).toMatch(/release-group provenance/i);
        } finally {
          await ctx.cleanup();
        }
      });
    }
  });
}

import { randomUUID } from "node:crypto";
import {
  existsSync,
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
import { loadConfig } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, testDialects } from "@mediarr/database/testing";
import { AdultRepository, type AdultContentKind } from "@mediarr/adult";
import { MovieRepository } from "@mediarr/domain";
import { NamingEngine } from "@mediarr/naming";
import { isWithin, OwnershipGraph, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { EffectBroker } from "./effects/broker.js";
import { MutationGuard, RuntimeModeService } from "./services/operations.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { RenameOperationsService } from "./services/renameOperations.js";
import { RenamePreviewService } from "./services/renamePreview.js";
import { renameBindings } from "./services/renameEvidence.js";
import { setAdultEnabled } from "./services/adultScope.js";

/**
 * Adult slice 6: existing adult files rename through the shared preview/evidence/operations
 * pipeline, with the adult root as the only containment root and the adult privacy boundary on
 * every rename route. Synthetic, disposable bytes only.
 */
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) {
    if (
      !isWithin(tmpdir(), directory) ||
      !path.basename(directory).startsWith("mediarr-adult-rename-")
    )
      throw new Error("Unsafe fixture cleanup");
    rmSync(directory, { recursive: true, force: true });
  }
});

const BYTES = "synthetic adult rename bytes";

async function insertFile(db: Db, filePath: string, importQuality: string | null) {
  const identity = await statIdentity(filePath);
  const id = randomUUID();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: identity.sizeBytes,
      mtime: identity.mtime,
      device_id: identity.deviceId,
      inode: identity.inode,
      link_count: identity.linkCount,
      media_info: null,
      discovered_at: nowIso(),
      verified_at: nowIso(),
      missing_since: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      quick_hash: null,
      import_quality: importQuality,
      import_revision: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

async function fixture(
  db: Db,
  options: {
    kind?: AdultContentKind;
    studio?: boolean;
    quality?: string | null;
    withFile?: boolean;
    adultRoot?: boolean;
    sourceName?: string;
  } = {}
) {
  const root = mkdtempSync(path.join(tmpdir(), "mediarr-adult-rename-"));
  directories.push(root);
  const movie = path.join(root, "movies");
  const series = path.join(root, "series");
  const adultRoot = path.join(root, "adult");
  for (const directory of [movie, series, adultRoot]) mkdirSync(directory);
  await setAdultEnabled(db, true);
  const repo = new AdultRepository(db);
  const studioId =
    options.studio === false ? null : await repo.createStudio({ name: "Example Studio" });
  const performerId = await repo.createPerformer({ name: "Jane Doe" });
  const kind = options.kind ?? "scene";
  const itemId = await repo.createItem({
    kind,
    title: "Proof Scene",
    studioIdentityId: studioId,
    releaseDate: "2024-01-15",
    performers: [{ identityId: performerId }],
  });
  const resourceRef = `adult-${kind}:${itemId}`;
  const source = path.join(adultRoot, "Old Folder", options.sourceName ?? "before.mp4");
  let fileId: string | null = null;
  if (options.withFile !== false) {
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, BYTES);
    fileId = await insertFile(
      db,
      source,
      options.quality === undefined ? "WEBDL-1080p" : options.quality
    );
    await db
      .updateTable("adult_scenes")
      .set({ file_asset_id: fileId })
      .where("identity_id", "=", itemId)
      .execute();
    await new OwnershipGraph(db).ingestLibraryFile(fileId, source);
  }
  let failMetadata = false;
  const broker = (database: Db) =>
    new EffectBroker(new MutationGuard(new RuntimeModeService(database), async () => false));
  const roots: RegisteredRoot[] = [
    { id: "movies", path: movie, kind: "library", domain: "movie", writable: true },
    { id: "series", path: series, kind: "library", domain: "series", writable: true },
    ...(options.adultRoot === false
      ? []
      : [
          {
            id: "library:adult",
            path: adultRoot,
            kind: "library" as const,
            domain: "adult",
            writable: true,
          },
        ]),
  ];
  const runtime = {
    libraryRoots: { movie, series },
    workbench: { roots: () => roots },
    effectBroker: broker(db),
    authorizeDatabaseMutation: async (transaction: Db, op: string) => {
      if (failMetadata && !existsSync(source)) throw new Error("synthetic metadata outage");
      const grant = await broker(transaction).authorize("DB_MUTATE", op);
      return grant.granted ? grant.capability : null;
    },
  } as unknown as Pick<
    Runtime,
    "libraryRoots" | "workbench" | "effectBroker" | "authorizeDatabaseMutation"
  >;
  return {
    root,
    adultRoot,
    source,
    fileId: fileId!,
    itemId,
    studioId,
    resourceRef,
    runtime,
    repo,
    preview: () => new RenamePreviewService(db, runtime as Runtime),
    service: new RenameOperationsService(db, runtime),
    failMetadata: (value: boolean) => {
      failMetadata = value;
    },
  };
}

/** NamingEngine.fullPath joins with forward slashes on every host (the importer's exact shape). */
const named = (root: string, ...parts: string[]) => [root.replace(/\\/g, "/"), ...parts].join("/");
const sceneTarget = (adultRoot: string) =>
  named(
    adultRoot,
    "Example Studio",
    "Example Studio - 2024-01-15 - Jane Doe - Proof Scene - WEBDL-1080p.mp4"
  );

for (const dialect of await testDialects())
  describe(`adult rename (${dialect.name})`, () => {
    it("previews the exact importer path for a scene without changing anything", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const snapshot = async () => ({
          files: await db.selectFrom("file_assets").selectAll().execute(),
          scenes: await db.selectFrom("adult_scenes").selectAll().execute(),
          claims: await db.selectFrom("ownership_claims").selectAll().execute(),
          jobs: await db.selectFrom("jobs").selectAll().execute(),
          plans: await db.selectFrom("import_plans").selectAll().execute(),
          operations: await db.selectFrom("rename_operations").selectAll().execute(),
          events: await db.selectFrom("events").selectAll().execute(),
          disk: readdirSync(f.adultRoot, { recursive: true }).map(String).sort(),
        });
        const before = await snapshot();
        const preview = await f.preview().preview(f.resourceRef);
        expect(preview).toMatchObject({
          resourceRef: f.resourceRef,
          totalFiles: 1,
          truncated: false,
        });
        expect(preview!.rows[0]).toMatchObject({
          fileAssetId: f.fileId,
          currentPath: f.source,
          proposedPath: sceneTarget(f.adultRoot),
          status: "ready",
          representation: null,
          warnings: [],
        });
        expect(await snapshot()).toEqual(before);
        expect(readFileSync(f.source, "utf8")).toBe(BYTES);
      } finally {
        await ctx.cleanup();
      }
    });

    it("names an adult movie with the movie template", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db, { kind: "movie" });
        const row = (await f.preview().preview(f.resourceRef))!.rows[0]!;
        expect(row.proposedPath).toBe(
          named(
            f.adultRoot,
            "Example Studio",
            "Proof Scene (2024) - Example Studio - WEBDL-1080p.mp4"
          )
        );
        expect(row.status).toBe("ready");
      } finally {
        await ctx.cleanup();
      }
    });

    it("reports a freshly imported file (importer naming context) as unchanged", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const f = await fixture(db, { withFile: false });
        const item = await f.repo.item(f.itemId);
        const importerNamed = new NamingEngine({}).adult({
          kind: item.kind,
          title: item.title,
          studio: item.studio?.name ?? null,
          date: item.releaseDate,
          performers: item.performers.map((p) => p.asName ?? p.name),
          code: item.code,
          quality: "WEBDL-1080p",
          releaseGroup: null,
          extension: ".mp4",
        });
        const target = importerNamed.fullPath(f.adultRoot);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, BYTES);
        const fileId = await insertFile(db, target, "WEBDL-1080p");
        await db
          .updateTable("adult_scenes")
          .set({ file_asset_id: fileId })
          .where("identity_id", "=", f.itemId)
          .execute();
        const row = (await f.preview().preview(f.resourceRef))!.rows[0]!;
        expect(row).toMatchObject({ proposedPath: target, status: "unchanged", warnings: [] });
      } finally {
        await ctx.cleanup();
      }
    });

    it("withholds a target without the studio or the stored quality the template needs", async () => {
      const ctx = await dialect.create();
      try {
        const noStudio = await fixture(ctx.handle.db, { studio: false });
        const studioRow = (await noStudio.preview().preview(noStudio.resourceRef))!.rows[0]!;
        expect(studioRow.proposedPath).toBeNull();
        expect(studioRow.status).toBe("needs_review");
        expect(studioRow.warnings).toContain(
          "The studio is unavailable for the active naming template."
        );
        const noQuality = await fixture(ctx.handle.db, { quality: null });
        const qualityRow = (await noQuality.preview().preview(noQuality.resourceRef))!.rows[0]!;
        expect(qualityRow.proposedPath).toBeNull();
        expect(qualityRow.status).toBe("needs_review");
        expect(qualityRow.warnings.join(" ")).toContain("Stored import quality is unavailable");
      } finally {
        await ctx.cleanup();
      }
    });

    it("answers null for a mismatched kind, zero rows without a file and review without a root", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        expect(await f.preview().preview(`adult-movie:${f.itemId}`)).toBeNull();
        expect(await f.preview().preview(`adult-scene:${randomUUID()}`)).toBeNull();
        const empty = await fixture(ctx.handle.db, { withFile: false });
        expect(await empty.preview().preview(empty.resourceRef)).toMatchObject({
          totalFiles: 0,
          rows: [],
        });
        const rootless = await fixture(ctx.handle.db, { adultRoot: false });
        const preview = await rootless.preview().preview(rootless.resourceRef);
        expect(preview!.rows).toHaveLength(1);
        expect(preview!.rows[0]).toMatchObject({
          proposedPath: null,
          status: "needs_review",
          warnings: ["The adult library root is unavailable."],
        });
        await expect(
          rootless.service.evidence.review(rootless.resourceRef, rootless.fileId)
        ).rejects.toThrow();
      } finally {
        await ctx.cleanup();
      }
    });

    it("binds a stable adult token that ignores monitoring bookkeeping", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const first = await f.service.evidence.review(f.resourceRef, f.fileId);
        const bindings = JSON.parse(first.bindings) as Record<string, unknown>;
        expect(bindings.kind).toBe("adult");
        expect(bindings).toMatchObject({
          version: 1,
          identityKind: "adult-scene",
          root: { id: "library:adult", domain: "adult", path: f.adultRoot },
          item: { identity_id: f.itemId, content_kind: "scene", file_asset_id: f.fileId },
        });
        expect(Object.keys(bindings.item as object)).not.toContain("monitored");
        expect(first.files[0]!.targetPath).toBe(sceneTarget(f.adultRoot));
        expect((await f.service.evidence.review(f.resourceRef, f.fileId)).token).toBe(first.token);
        await f.repo.setMonitored(f.itemId, false);
        await db
          .updateTable("adult_scenes")
          .set({ last_search_at: nowIso(), last_error: "synthetic sweep" })
          .where("identity_id", "=", f.itemId)
          .execute();
        expect((await f.service.evidence.review(f.resourceRef, f.fileId)).token).toBe(first.token);
        await db
          .updateTable("adult_scenes")
          .set({ title: "Edited" })
          .where("identity_id", "=", f.itemId)
          .execute();
        expect((await f.service.evidence.review(f.resourceRef, f.fileId)).token).not.toBe(
          first.token
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses a file that a Movie edition also owns", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const movies = new MovieRepository(db);
        const movieId = await movies.create({ title: "Shared", year: 2024 });
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", movieId)
          .executeTakeFirstOrThrow();
        await movies.attachFile(edition.id, f.fileId);
        await expect(f.service.evidence.review(f.resourceRef, f.fileId)).rejects.toThrow(
          /Another media domain owns this file/
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses a file that two adult items claim", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const other = await f.repo.createItem({ kind: "scene", title: "Duplicate claim" });
        await db
          .updateTable("adult_scenes")
          .set({ file_asset_id: f.fileId })
          .where("identity_id", "=", other)
          .execute();
        await expect(f.service.evidence.review(f.resourceRef, f.fileId)).rejects.toThrow(
          /missing or shared canonical owners/
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("moves media and companion, keeping the FileAsset and the adult binding, privately correlated", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const sidecar = f.source.replace(/\.mp4$/, ".en.srt");
        writeFileSync(sidecar, "1\n00:00:00,000 --> 00:00:01,000\nProof\n");
        const artifactId = randomUUID();
        await db
          .insertInto("subtitle_artifacts")
          .values({
            id: artifactId,
            media_file_asset_id: f.fileId,
            language: "en",
            forced: 0,
            hearing_impaired: 0,
            kind: "external",
            origin: "original",
            parent_artifact_id: null,
            path: sidecar,
            stream_index: null,
            provider: null,
            score: null,
            format: "srt",
            superseded_at: null,
            created_at: nowIso(),
          })
          .execute();
        const reviewed = await f.service.evidence.review(f.resourceRef, f.fileId);
        expect(reviewed.files).toHaveLength(2);
        const planId = await f.service.prepare(f.resourceRef, f.fileId, reviewed.token, null);
        expect(
          await db
            .selectFrom("privacy_correlations")
            .select("scope")
            .where("correlation_id", "=", planId)
            .execute()
        ).toEqual([{ scope: "adult" }]);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "completed" });
        expect(existsSync(f.source)).toBe(false);
        expect(readFileSync(sceneTarget(f.adultRoot), "utf8")).toBe(BYTES);
        expect(
          (
            await db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.fileId)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(sceneTarget(f.adultRoot));
        expect(
          (
            await db
              .selectFrom("adult_scenes")
              .select("file_asset_id")
              .where("identity_id", "=", f.itemId)
              .executeTakeFirstOrThrow()
          ).file_asset_id
        ).toBe(f.fileId);
        expect(
          (
            await db
              .selectFrom("subtitle_artifacts")
              .select("path")
              .where("id", "=", artifactId)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(reviewed.files[1]!.targetPath);
        const after = (await f.preview().preview(f.resourceRef))!.rows[0]!;
        expect(after.status).toBe("unchanged");
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses binding drift between review and admission", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const review = await f.service.evidence.review(f.resourceRef, f.fileId);
        const originalReview = f.service.evidence.review.bind(f.service.evidence);
        f.service.evidence.review = async (...args) => {
          const evidence = await originalReview(...args);
          await db
            .updateTable("adult_scenes")
            .set({ title: "Drifted" })
            .where("identity_id", "=", f.itemId)
            .execute();
          return evidence;
        };
        await expect(
          f.service.prepare(f.resourceRef, f.fileId, review.token, null)
        ).rejects.toThrow();
        expect(await db.selectFrom("rename_operations").selectAll().execute()).toEqual([]);
        expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
        expect(readFileSync(f.source, "utf8")).toBe(BYTES);
      } finally {
        await ctx.cleanup();
      }
    });

    it("recovers a completed move after later title and naming edits without overwriting them", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const review = await f.service.evidence.review(f.resourceRef, f.fileId);
        const planId = await f.service.prepare(f.resourceRef, f.fileId, review.token, null);
        f.failMetadata(true);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "metadata_pending" });
        expect(existsSync(f.source)).toBe(false);
        await db
          .updateTable("adult_scenes")
          .set({ title: "Edited later" })
          .where("identity_id", "=", f.itemId)
          .execute();
        await db
          .insertInto("app_settings")
          .values({ key: "naming.adultSceneFile", value: "{Title}", updated_at: nowIso() })
          .execute();
        f.failMetadata(false);
        expect(await f.service.recover(planId)).toEqual({ planId, status: "completed" });
        expect(
          (
            await db
              .selectFrom("file_assets")
              .select("path")
              .where("id", "=", f.fileId)
              .executeTakeFirstOrThrow()
          ).path
        ).toBe(review.files[0]!.targetPath);
        expect(
          (
            await db
              .selectFrom("adult_scenes")
              .select("title")
              .where("identity_id", "=", f.itemId)
              .executeTakeFirstOrThrow()
          ).title
        ).toBe("Edited later");
      } finally {
        await ctx.cleanup();
      }
    });

    it("starts no rename while the domain is disabled but still recovers its journal", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db);
        const review = await f.service.evidence.review(f.resourceRef, f.fileId);
        const planId = await f.service.prepare(f.resourceRef, f.fileId, review.token, null);
        // a job queued before the owner disabled the domain moves nothing
        await setAdultEnabled(db, false);
        await expect(f.service.execute(planId)).rejects.toMatchObject({ statusCode: 409 });
        await expect(f.service.execute(planId, true)).rejects.toMatchObject({ statusCode: 409 });
        expect(readFileSync(f.source, "utf8")).toBe(BYTES);
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
        const status = async () =>
          (
            await db
              .selectFrom("rename_operations")
              .select("status")
              .where("plan_id", "=", planId)
              .executeTakeFirstOrThrow()
          ).status;
        expect(await status()).toBe("planned");

        // an operation interrupted after its physical move is still recovered while disabled
        await setAdultEnabled(db, true);
        f.failMetadata(true);
        expect(await f.service.execute(planId)).toEqual({ planId, status: "metadata_pending" });
        f.failMetadata(false);
        await setAdultEnabled(db, false);
        await f.service.recoverInterrupted();
        expect(await status()).toBe("completed");
        expect(readFileSync(review.files[0]!.targetPath, "utf8")).toBe(BYTES);
      } finally {
        await ctx.cleanup();
      }
    });

    it("cancels an untouched adult plan and prevents its execution", async () => {
      const ctx = await dialect.create();
      try {
        const f = await fixture(ctx.handle.db);
        const review = await f.service.evidence.review(f.resourceRef, f.fileId);
        const planId = await f.service.prepare(f.resourceRef, f.fileId, review.token, null);
        expect(await f.service.cancel(planId)).toEqual({ planId, status: "cancelled" });
        expect(await f.service.execute(planId)).toEqual({ planId, status: "cancelled" });
        expect(readFileSync(f.source, "utf8")).toBe(BYTES);
        expect(existsSync(review.files[0]!.targetPath)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("keeps the movie binding shape unchanged (no kind discriminator)", async () => {
      const ctx = await dialect.create();
      const db = ctx.handle.db;
      try {
        const f = await fixture(db, { withFile: false });
        const source = path.join(f.root, "movies", "movie.mkv");
        writeFileSync(source, BYTES);
        const fileId = await insertFile(db, source, "Bluray-1080p");
        const movies = new MovieRepository(db);
        const movieId = await movies.create({ title: "Regression", year: 2026 });
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", movieId)
          .executeTakeFirstOrThrow();
        await movies.attachFile(edition.id, fileId);
        const bindings = JSON.parse(
          await renameBindings(db, fileId, `movie:${movieId}`, f.runtime)
        ) as object;
        expect(Object.keys(bindings)).toEqual([
          "movies",
          "episodes",
          "movieRepresentations",
          "episodeRepresentations",
          "parent",
          "roots",
          "profiles",
          "naming",
          "artifacts",
        ]);
        expect("kind" in bindings).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });
  });

const PASSWORD = "correct-horse-battery";
const CANARY = "CANARY-ADULT-RENAME-5c1d";

it("guards every adult rename route by permission, domain switch and role, then renames", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-adult-rename-"));
  directories.push(dir);
  const ctx = await createSqliteTestDb();
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, masterKey: "42".repeat(32) });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const db = ctx.handle.db;
    const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
      `mediarr_session=${res.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`;
    const admin = cookieOf(
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: PASSWORD },
      })
    );
    const call = (cookie: string, method: "GET" | "POST" | "PUT", url: string, payload?: unknown) =>
      app.inject({
        method,
        url: `/api/v1${url}`,
        headers: { cookie },
        ...(payload ? { payload: payload as never } : {}),
      });
    const adminId = (await call(admin, "GET", "/auth/session")).json().user.id as string;
    await call(admin, "POST", "/admin/users", {
      username: "viewer",
      password: PASSWORD,
      role: "user",
      adminPassword: PASSWORD,
    });
    const viewer = cookieOf(
      await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "viewer", password: PASSWORD },
      })
    );
    const viewerId = (await call(viewer, "GET", "/auth/session")).json().user.id as string;

    const adultRoot = runtime.workbench.roots().find((root) => root.id === "library:adult")!.path;
    const repo = new AdultRepository(db);
    const studio = await repo.createStudio({ name: `${CANARY} Studio` });
    const performer = await repo.createPerformer({ name: "Jane Doe" });
    const itemId = await repo.createItem({
      kind: "scene",
      title: CANARY,
      studioIdentityId: studio,
      releaseDate: "2024-01-15",
      performers: [{ identityId: performer }],
    });
    const source = path.join(adultRoot, "incoming", "before.mp4");
    mkdirSync(path.dirname(source), { recursive: true });
    writeFileSync(source, BYTES);
    const fileId = await insertFile(db, source, "WEBDL-1080p");
    await db
      .updateTable("adult_scenes")
      .set({ file_asset_id: fileId })
      .where("identity_id", "=", itemId)
      .execute();
    const ref = `adult-scene:${itemId}`;
    const token = "b".repeat(64);
    const reads = [
      `/library/rename-preview?resourceRef=${ref}`,
      `/library/rename-operations?resourceRef=${ref}`,
      `/library/rename-review?resourceRef=${ref}&fileAssetId=${fileId}`,
    ];
    const leaks = (body: string, url: string) => {
      const found: string[] = [];
      if (body.includes(CANARY)) found.push("canary");
      for (const [name, value] of Object.entries({ itemId, studio, performer, fileId }))
        if (body.includes(value) && !url.includes(value)) found.push(name);
      if (/adult-(scene|movie|studio|performer):/.test(body)) found.push("adult ref");
      if (body.includes(adultRoot) || body.includes(adultRoot.replace(/\\/g, "\\\\")))
        found.push("adult root");
      return found;
    };
    const expectHidden = async (cookie: string) => {
      for (const url of reads) {
        const res = await call(cookie, "GET", url);
        expect(res.statusCode, `${url} ${res.body}`).toBe(404);
        expect(leaks(res.body, url)).toEqual([]);
      }
      const apply = await call(cookie, "POST", "/library/rename-apply", {
        resourceRef: ref,
        fileAssetId: fileId,
        token,
      });
      expect(apply.statusCode, apply.body).toBe(404);
      expect(leaks(apply.body, "")).toEqual([]);
    };

    // An administrator without the explicit permission sees nothing.
    await expectHidden(admin);
    // Permitted, but the owner has not enabled the domain.
    expect(
      (
        await call(admin, "PUT", `/admin/users/${adminId}/adult-access`, {
          granted: true,
          adminPassword: PASSWORD,
        })
      ).statusCode
    ).toBe(200);
    await expectHidden(admin);
    expect((await call(admin, "PUT", "/adult/settings", { enabled: true })).statusCode).toBe(200);

    // A permitted viewer may read the preview but never mutate.
    expect(
      (
        await call(admin, "PUT", `/admin/users/${viewerId}/adult-access`, {
          granted: true,
          adminPassword: PASSWORD,
        })
      ).statusCode
    ).toBe(200);
    const viewerPreview = await call(viewer, "GET", reads[0]!);
    expect(viewerPreview.statusCode, viewerPreview.body).toBe(200);
    expect(
      (
        await call(viewer, "POST", "/library/rename-apply", {
          resourceRef: ref,
          fileAssetId: fileId,
          token,
        })
      ).statusCode
    ).toBe(403);

    // A permitted administrator in the enabled domain renames through the real worker.
    const preview = await call(admin, "GET", reads[0]!);
    expect(preview.statusCode, preview.body).toBe(200);
    const target = named(
      adultRoot,
      `${CANARY} Studio`,
      `${CANARY} Studio - 2024-01-15 - Jane Doe - ${CANARY} - WEBDL-1080p.mp4`
    );
    expect(preview.json().rows[0]).toMatchObject({ proposedPath: target, status: "ready" });
    const review = await call(admin, "GET", reads[2]!);
    expect(review.statusCode, review.body).toBe(200);
    const apply = await call(admin, "POST", "/library/rename-apply", {
      resourceRef: ref,
      fileAssetId: fileId,
      token: review.json().token,
    });
    expect(apply.statusCode, apply.body).toBe(202);
    const { planId, jobId } = apply.json() as { planId: string; jobId: string };
    await runtime.engine.start();
    await expect
      .poll(
        async () =>
          (
            await db
              .selectFrom("jobs")
              .select("status")
              .where("id", "=", jobId)
              .executeTakeFirstOrThrow()
          ).status,
        { timeout: 15000 }
      )
      .toBe("succeeded");
    expect(readFileSync(target, "utf8")).toBe(BYTES);
    expect(existsSync(source)).toBe(false);
    const listed = await call(admin, "GET", reads[1]!);
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().operations[0]).toMatchObject({ planId, status: "completed" });

    // Plan-addressed commands answer a hidden plan exactly like an unknown one once the caller
    // leaves the privacy scope (same status and body apart from the request correlation id).
    await call(admin, "PUT", "/adult/settings", { enabled: false });
    const withoutCorrelation = (body: string) => {
      const { correlationId: _correlationId, ...rest } = JSON.parse(body) as Record<string, unknown>;
      return rest;
    };
    for (const route of ["recover", "cancel", "resume"]) {
      const res = await call(admin, "POST", `/library/rename-${route}`, { planId });
      expect(res.statusCode, `${route} ${res.body}`).toBe(404);
      expect(leaks(res.body, "")).toEqual([]);
      const unknown = await call(admin, "POST", `/library/rename-${route}`, {
        planId: `rename-${"c".repeat(64)}`,
      });
      expect(unknown.statusCode).toBe(404);
      expect(withoutCorrelation(res.body)).toEqual(withoutCorrelation(unknown.body));
    }
    // Shared lists still omit the private rename job and its events.
    const jobs = await call(admin, "GET", "/jobs?limit=200");
    expect(leaks(jobs.body, "")).toEqual([]);
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
  }
}, 60000);

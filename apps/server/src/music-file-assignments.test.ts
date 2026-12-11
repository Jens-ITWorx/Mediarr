import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository, MovieRepository } from "@mediarr/domain";
import { loadConfig } from "@mediarr/config";
import { mintTestCapability } from "@mediarr/effects/testing";
import { createSqliteDb, sql } from "@mediarr/database";
import { MusicFileAssignmentsService } from "./services/musicFileAssignments.js";
import { MovieFileAssignmentsService } from "./services/movieFileAssignments.js";
import { renameBindings } from "./services/renameEvidence.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("Music file assignment [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let runtime: ReturnType<typeof createRuntime>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let music: MusicRepository;
  let folder: string;
  let filePath: string;
  let fileId: string;
  let album: Awaited<ReturnType<MusicRepository["addAlbum"]>>;
  let headers: { cookie: string };
  const bytes = Buffer.from("Disposable Music assignment fixture, never real media.");
  const base = () => `/api/v1/music/albums/${album.albumId}/file-assignments`;
  const detailUrl = () => `${base()}/${fileId}`;
  const read = () => app.inject({ url: detailUrl(), headers });
  const apply = (revision: string, targetIds: string[]) =>
    app.inject({ method: "POST", url: detailUrl(), headers, payload: { revision, targetIds } });
  async function physicalState() {
    const db = ctx.handle.db;
    return {
      bytes: await readFile(filePath),
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
      ownership: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      operations: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
      subtitles: await db.selectFrom("subtitle_artifacts").selectAll().orderBy("id").execute(),
      albums: await db.selectFrom("album_groups").selectAll().orderBy("identity_id").execute(),
      editions: await db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
      tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
      fulfillments: await db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .orderBy("plan_id")
        .execute(),
    };
  }
  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(tmpdir(), "mediarr-music-assignment-fixture-"));
    runtime = createRuntime(ctx.handle.db, { dataDir: folder });
    app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: folder,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(folder, "no-web"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "fixture-music-assignment-password" },
    });
    expect(setup.statusCode).toBe(200);
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation((_trx, op) =>
      mintTestCapability("DB_MUTATE", op)
    );
    music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Assignment fixture artist" });
    album = await music.addAlbum(artist, {
      title: "Assignment fixture album",
      tracks: [
        { disc: 1, track: 1, title: "Opening" },
        { disc: 1, track: 2, title: "Next recording" },
      ],
    });
    filePath = path.join(folder, "fixture.flac");
    await writeFile(filePath, bytes);
    const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({
      path: filePath,
      sizeBytes: bytes.length,
    });
    fileId = file.id;
    await music.mapFileToTracks(fileId, [album.trackIds[0]!]);
    await runtime.ownership.ingestLibraryFile(fileId, filePath);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (folder) {
      const relative = path.relative(path.resolve(tmpdir()), path.resolve(folder));
      if (
        relative.startsWith("..") ||
        path.isAbsolute(relative) ||
        !path.basename(folder).startsWith("mediarr-music-assignment-fixture-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(folder, { recursive: true, force: true });
    }
  });

  describe("next Music file assignment operator flow", () => {
    it("lists scoped files and reviews track targets without exposing private paths or writing business state", async () => {
      const before = await physicalState();
      const list = await app.inject({ url: `${base()}?pageSize=1&sort=size-desc`, headers });
      expect(list.statusCode).toBe(200);
      expect(list.json().files).toEqual([
        expect.objectContaining({
          fileAssetId: fileId,
          fileName: "fixture.flac",
          sizeBytes: bytes.length,
          detached: false,
        }),
      ]);
      const detail = await read();
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({
        fileAssetId: fileId,
        albumId: album.albumId,
        editionId: album.editionId,
        currentTargetIds: [album.trackIds[0]],
        access: { canEdit: true },
      });
      expect(detail.json().revision).toMatch(/^[a-f0-9]{64}$/);
      expect(
        detail
          .json()
          .targets.map((target: { id: string }) => target.id)
          .sort()
      ).toEqual([...album.trackIds].sort());
      expect(list.body + detail.body).not.toContain(folder);
      expect(await physicalState()).toEqual(before);
    });

    it("corrects, detaches and reattaches through retained scope without touching bytes or owners", async () => {
      const detail = await read();
      expect(detail.statusCode).toBe(200);
      const before = await physicalState();
      const changed = await apply(detail.json().revision, [album.trackIds[1]!]);
      expect(changed.statusCode).toBe(200);
      expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([
        { track_id: album.trackIds[1], file_asset_id: fileId },
      ]);
      expect((await apply(detail.json().revision, [album.trackIds[0]!])).statusCode).toBe(409);
      const fresh = await read();
      expect((await apply(fresh.json().revision, [])).statusCode).toBe(200);
      const list = await app.inject({ url: base(), headers });
      expect(list.json().files).toEqual([
        expect.objectContaining({ fileAssetId: fileId, detached: true }),
      ]);
      const detached = await read();
      expect(detached.statusCode).toBe(200);
      expect((await apply(detached.json().revision, album.trackIds)).statusCode).toBe(200);
      expect(await physicalState()).toEqual(before);
      const audits = await ctx.handle.db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "music.file-assignment.changed")
        .execute();
      expect(audits).toHaveLength(3);
      expect(audits.every((event) => event.resource_ref === `album:${album.albumId}`)).toBe(true);
    });

    it("refuses a stale reviewed FileAsset snapshot", async () => {
      const detail = await read();
      expect(detail.statusCode).toBe(200);
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ missing_since: "2026-10-10T10:00:00.000Z" })
        .where("id", "=", fileId)
        .execute();
      const before = await physicalState();
      expect((await apply(detail.json().revision, [])).statusCode).toBe(409);
      expect(await physicalState()).toEqual(before);
      expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([
        { track_id: album.trackIds[0], file_asset_id: fileId },
      ]);
    });

    it("refuses foreign tracks and unscoped FileAssets", async () => {
      const detail = await read();
      expect(detail.statusCode).toBe(200);
      const other = await music.addAlbum(await music.createArtist({ name: "Other artist" }), {
        title: "Other album",
        tracks: [{ disc: 1, track: 1, title: "Other track" }],
      });
      expect((await apply(detail.json().revision, other.trackIds)).statusCode).toBe(409);
      expect(
        (
          await app.inject({
            url: `/api/v1/music/albums/${other.albumId}/file-assignments/${fileId}`,
            headers,
          })
        ).statusCode
      ).toBe(404);
    });

    it("keeps reads authenticated and current role/mode authoritative for Apply", async () => {
      const detail = await read();
      expect(detail.statusCode).toBe(200);
      expect((await app.inject({ url: base() })).statusCode).toBe(401);
      await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
      expect((await read()).statusCode).toBe(200);
      expect((await apply(detail.json().revision, [])).statusCode).toBe(403);
      await ctx.handle.db.updateTable("users").set({ role: "admin" }).execute();
      vi.mocked(runtime.authorizeDatabaseMutation).mockResolvedValue(null);
      expect((await apply(detail.json().revision, [])).statusCode).toBe(503);
    });

    it("preserves another file's links and refuses its occupied track even when that file is marked missing", async () => {
      const db = ctx.handle.db;
      const other = await new FileAssetRepository(db).upsertByPath({
        path: path.join(folder, "other.flac"),
        sizeBytes: 42,
      });
      await new FileAssetRepository(db).markMissing(other.id);
      await music.mapFileToTracks(other.id, [album.trackIds[1]!]);
      const before = await physicalState();
      const detail = (await read()).json();
      expect(
        detail.targets.find((target: { id: string }) => target.id === album.trackIds[1]).available
      ).toBe(false);
      expect((await apply(detail.revision, [album.trackIds[1]!])).statusCode).toBe(409);
      expect((await apply(detail.revision, [])).statusCode).toBe(200);
      expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([
        { track_id: album.trackIds[1], file_asset_id: other.id },
      ]);
      expect(await physicalState()).toEqual(before);
    });

    it("keeps an unchanged selection a true no-op and rejects malformed changes", async () => {
      const db = ctx.handle.db;
      const detail = (await read()).json();
      const before = await physicalState();
      expect((await apply(detail.revision, [album.trackIds[0]!])).statusCode).toBe(200);
      expect(await db.selectFrom("music_file_assignments").selectAll().execute()).toEqual([]);
      expect(
        await db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.file-assignment.changed")
          .execute()
      ).toEqual([]);
      for (const payload of [
        { revision: detail.revision, targetIds: [album.trackIds[0], album.trackIds[0]] },
        { revision: "stale", targetIds: [] },
        { revision: detail.revision, targetIds: [], path: "/private/input" },
        { revision: detail.revision, targetIds: ["not-a-track"] },
      ])
        expect(
          (await app.inject({ method: "POST", url: detailUrl(), headers, payload })).statusCode
        ).toBe(400);
      expect(await physicalState()).toEqual(before);
    });

    it.each(["pending-import", "rename", "postprocessor", "invalid-postprocessor"] as const)(
      "refuses every correction while %s owns the file or edition",
      async (kind) => {
        const db = ctx.handle.db;
        const detail = (await read()).json();
        const id = randomUUID();
        const now = new Date().toISOString();
        if (kind === "pending-import" || kind === "rename") {
          await db
            .insertInto("import_plans")
            .values({
              id,
              status: "planned",
              plan: "{}",
              correlation_id: randomUUID(),
              created_at: now,
              updated_at: now,
              completed_at: null,
              error: null,
              op_count: 0,
            })
            .execute();
          if (kind === "pending-import")
            await db
              .insertInto("music_import_fulfillments")
              .values({
                plan_id: id,
                transfer_id: randomUUID(),
                edition_id: album.editionId,
                track_id: album.trackIds[1]!,
                payload: "{}",
                status: "pending",
                file_asset_id: null,
                created_at: now,
                completed_at: null,
                execution_token: null,
                execution_owner: null,
                execution_phase: null,
              })
              .execute();
          else
            await db
              .insertInto("rename_operations")
              .values({
                plan_id: id,
                resource_ref: `album:${album.albumId}`,
                file_asset_id: fileId,
                active_file_asset_id: fileId,
                payload: "{}",
                status: "planned",
                actor_id: "fixture",
                error: null,
                created_at: now,
                updated_at: now,
              })
              .execute();
        } else
          await db
            .updateTable("file_assets")
            .set({
              post_processing_until:
                kind === "postprocessor" ? "2999-01-01T00:00:00.000Z" : "invalid",
            })
            .where("id", "=", fileId)
            .execute();
        const before = await physicalState();
        expect((await read()).json()).toMatchObject({
          access: { canEdit: false },
          blockedReason: expect.any(String),
        });
        expect((await apply(detail.revision, [])).statusCode).toBe(409);
        const fresh = (await read()).json();
        expect((await apply(fresh.revision, [])).statusCode).toBe(409);
        expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([
          { track_id: album.trackIds[0], file_asset_id: fileId },
        ]);
        expect(await physicalState()).toEqual(before);
      }
    );

    it("rolls mappings and retained scope back when the atomic audit fails", async () => {
      const db = ctx.handle.db;
      const detail = (await read()).json();
      if (name === "postgres") {
        await sql`CREATE FUNCTION fixture_music_assignment_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type = 'music.file-assignment.changed' THEN RAISE EXCEPTION 'fixture assignment audit refusal'; END IF; RETURN NEW; END; $$`.execute(
          db
        );
        await sql`CREATE TRIGGER fixture_music_assignment_audit BEFORE INSERT ON events FOR EACH ROW EXECUTE FUNCTION fixture_music_assignment_audit()`.execute(
          db
        );
      } else
        await sql`CREATE TRIGGER fixture_music_assignment_audit BEFORE INSERT ON events WHEN NEW.type = 'music.file-assignment.changed' BEGIN SELECT RAISE(ABORT, 'fixture assignment audit refusal'); END`.execute(
          db
        );
      const before = await physicalState();
      expect((await apply(detail.revision, [])).statusCode).toBe(500);
      expect(await db.selectFrom("music_file_assignments").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([
        { track_id: album.trackIds[0], file_asset_id: fileId },
      ]);
      expect(await physicalState()).toEqual(before);
    });

    it("rechecks current actor after writing the audit and rolls the operation back", async () => {
      const db = ctx.handle.db;
      const detail = (await read()).json();
      const before = await physicalState();
      vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation(async (trx, op) => {
        if (
          await trx
            .selectFrom("music_file_assignments")
            .select("file_asset_id")
            .where("file_asset_id", "=", fileId)
            .executeTakeFirst()
        )
          await trx.updateTable("users").set({ role: "user" }).execute();
        return mintTestCapability("DB_MUTATE", op);
      });
      expect((await apply(detail.revision, [])).statusCode).toBe(403);
      expect(await db.selectFrom("music_file_assignments").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([
        { track_id: album.trackIds[0], file_asset_id: fileId },
      ]);
      expect(await physicalState()).toEqual(before);
    });

    it("pages large editions and uses an explicit selected-target review without partial evidence", async () => {
      const db = ctx.handle.db;
      await db
        .insertInto("tracks")
        .values(
          Array.from({ length: 510 }, (_, index) => ({
            id: randomUUID(),
            album_edition_id: album.editionId,
            disc_number: 2,
            track_number: index + 1,
            title: `Fixture ${index}`,
            duration_seconds: null,
            recording_external_id: null,
            monitored: 0,
          }))
        )
        .execute();
      const detail = (await read()).json();
      expect(detail).toMatchObject({ truncated: true, access: { canEdit: false } });
      expect((await apply(detail.revision, [])).statusCode).toBe(409);
      const targets = await app.inject({
        url: `${detailUrl()}/targets?page=2&pageSize=200`,
        headers,
      });
      expect(targets.statusCode).toBe(200);
      expect(targets.json()).toMatchObject({
        page: 2,
        pageSize: 200,
        totalTargets: 512,
        hasMore: true,
      });
      expect(targets.json().targets).toHaveLength(200);
      const targetIds = [targets.json().targets[0].id];
      const review = await app.inject({
        method: "POST",
        url: `${detailUrl()}/review`,
        headers,
        payload: { targetIds },
      });
      expect(review.statusCode).toBe(200);
      expect(review.json()).toMatchObject({ truncated: false, access: { canEdit: true } });
      const applied = await app.inject({
        method: "POST",
        url: detailUrl(),
        headers,
        payload: { revision: review.json().revision, reviewMode: "selection", targetIds },
      });
      expect(applied.statusCode).toBe(200);
      expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([
        { track_id: targetIds[0], file_asset_id: fileId },
      ]);
    });

    it("does not hydrate oversized paths, titles or media-info blobs into a review", async () => {
      const db = ctx.handle.db;
      const privateData = "private-oversized-evidence".repeat(100_000);
      const oversizedPath = "x".repeat(9000);
      await db
        .updateTable("file_assets")
        .set({ path: oversizedPath, media_info: privateData })
        .where("id", "=", fileId)
        .execute();
      await db
        .updateTable("tracks")
        .set({ title: privateData })
        .where("id", "=", album.trackIds[0]!)
        .execute();
      const observed: unknown[] = [];
      const reader = new MusicFileAssignmentsService(
        db.withPlugin({
          transformQuery: ({ node }) => node,
          async transformResult({ result }) {
            observed.push(...result.rows);
            return result;
          },
        }),
        runtime
      );
      const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
      const detail = await reader.detail(album.albumId, fileId, actor.id);
      expect(detail.access.canEdit).toBe(false);
      expect(JSON.stringify(observed)).not.toContain(privateData);
      expect(JSON.stringify(observed)).not.toContain(oversizedPath);
      expect(JSON.stringify(detail)).not.toMatch(/private-oversized-evidence|media_info/);
    });

    it("uses the real Observe gate while allowing read-only inventory and review", async () => {
      const detail = (await read()).json();
      vi.mocked(runtime.authorizeDatabaseMutation).mockRestore();
      await runtime.mode.setObserve(true);
      const before = await physicalState();
      expect((await read()).json()).toMatchObject({ access: { canEdit: false } });
      expect(
        (
          await app.inject({
            method: "POST",
            url: `${detailUrl()}/review`,
            headers,
            payload: { targetIds: [] },
          })
        ).statusCode
      ).toBe(200);
      expect((await apply(detail.revision, [])).statusCode).toBe(503);
      expect(await physicalState()).toEqual(before);
    });

    it("retains detached Music scope in Movie assignment and rename foreign-owner checks", async () => {
      const db = ctx.handle.db;
      const detail = (await read()).json();
      expect((await apply(detail.revision, [])).statusCode).toBe(200);
      const movies = new MovieRepository(db);
      const movieId = await movies.create({ title: "Conflicting fixture owner" });
      await movies.attachFile(await movies.addEdition(movieId, "Original"), fileId);
      await expect(
        new MovieFileAssignmentsService(db, async () => true).detail(movieId, fileId)
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(renameBindings(db, fileId, `movie:${movieId}`)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect((await read()).statusCode).toBe(409);
    });

    it("admits exactly one simultaneous Apply for a reviewed revision", async () => {
      const detail = (await read()).json();
      const before = await physicalState();
      const results = await Promise.all([
        apply(detail.revision, []),
        apply(detail.revision, [album.trackIds[1]!]),
      ]);
      expect(results.map((response) => response.statusCode).sort()).toEqual([200, 409]);
      const winner = results.find((response) => response.statusCode === 200)!.json();
      expect((await read()).json().currentTargetIds).toEqual(winner.currentTargetIds);
      expect(
        await ctx.handle.db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.file-assignment.changed")
          .execute()
      ).toHaveLength(1);
      expect(await physicalState()).toEqual(before);
    });

    it.skipIf(name !== "sqlite")(
      "reports another connection's writer lock as a review conflict",
      async () => {
        const db = ctx.handle.db;
        const detail = (await read()).json();
        const before = await physicalState();
        const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(
          db
        );
        const second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
        await sql`pragma busy_timeout = 0`.execute(db);
        try {
          await second.db.transaction().execute(async (trx) => {
            await trx
              .updateTable("file_assets")
              .set({ updated_at: sql.ref("updated_at") })
              .where("id", "=", fileId)
              .execute();
            const response = await apply(detail.revision, []);
            expect(response.statusCode).toBe(409);
            expect(response.json().message).toContain("refresh and review");
          });
        } finally {
          await second.destroy();
        }
        expect(await physicalState()).toEqual(before);
        expect((await read()).json().currentTargetIds).toEqual([album.trackIds[0]]);
      }
    );

    it("rejects edition drift and retains the original edition when another becomes default", async () => {
      const db = ctx.handle.db;
      const old = (await read()).json();
      const alternateEdition = randomUUID();
      await db
        .updateTable("album_editions")
        .set({ is_default: 0, name: "Original recording" })
        .where("id", "=", album.editionId)
        .execute();
      await db
        .insertInto("album_editions")
        .values({
          id: alternateEdition,
          album_group_identity_id: album.albumId,
          name: "New default",
          is_default: 1,
          disc_count: 1,
          external_release_id: null,
        })
        .execute();
      expect((await apply(old.revision, [])).statusCode).toBe(409);
      const fresh = (await read()).json();
      expect(fresh.editionId).toBe(album.editionId);
      expect((await apply(fresh.revision, [])).statusCode).toBe(200);
      expect((await read()).json().editionId).toBe(album.editionId);
      const anchor = await db
        .selectFrom("music_file_assignments")
        .selectAll()
        .where("file_asset_id", "=", fileId)
        .executeTakeFirstOrThrow();
      expect(anchor.edition_id).toBe(album.editionId);
    });

    it("keeps oversized current mappings read-only even in selection mode", async () => {
      const db = ctx.handle.db;
      const rows = Array.from({ length: 500 }, (_, index) => ({
        id: randomUUID(),
        album_edition_id: album.editionId,
        disc_number: 1,
        track_number: index + 3,
        title: `Recorded track ${index + 3}`,
        duration_seconds: null,
        monitored: 1,
        recording_external_id: null,
      }));
      for (let index = 0; index < rows.length; index += 100) {
        await db
          .insertInto("tracks")
          .values(rows.slice(index, index + 100))
          .execute();
        await db
          .insertInto("track_file_mappings")
          .values(
            rows
              .slice(index, index + 100)
              .map((track) => ({ track_id: track.id, file_asset_id: fileId }))
          )
          .execute();
      }
      const reviewed = await app.inject({
        method: "POST",
        url: `${detailUrl()}/review`,
        headers,
        payload: { targetIds: [] },
      });
      expect(reviewed.statusCode).toBe(200);
      expect(reviewed.json()).toMatchObject({ truncated: true, access: { canEdit: false } });
      const result = await app.inject({
        method: "POST",
        url: detailUrl(),
        headers,
        payload: { targetIds: [], reviewMode: "selection", revision: reviewed.json().revision },
      });
      expect(result.statusCode).toBe(409);
      expect(
        await db
          .selectFrom("track_file_mappings")
          .select("track_id")
          .where("file_asset_id", "=", fileId)
          .execute()
      ).toHaveLength(501);
    });

    it.skipIf(name !== "sqlite")(
      "bounds invalid album file sizes before driver hydration and holds editing",
      async () => {
        const db = ctx.handle.db;
        const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
        const huge = "private-invalid-size".repeat(100_000);
        const observed: unknown[] = [];
        const reader = new MusicFileAssignmentsService(
          db.withPlugin({
            transformQuery: ({ node }) => node,
            async transformResult({ result }) {
              observed.push(...result.rows);
              return result;
            },
          }),
          runtime
        );
        for (const size of [-1, 1.5, 9_007_199_254_740_992, huge]) {
          await sql`update file_assets set size_bytes = ${size} where id = ${fileId}`.execute(db);
          observed.length = 0;
          const dto = await reader.list(album.albumId, actor.id, { sort: "size-asc" });
        expect(dto.files).toHaveLength(1);
        expect(dto.files[0]!.sizeBytes).toBeNull();
          expect((await reader.detail(album.albumId, fileId, actor.id)).access.canEdit).toBe(false);
          expect(JSON.stringify(observed)).not.toContain(huge);
        }
      }
    );
    it("sorts known album file sizes globally and retains unknown sizes as null last", async () => {
      const db = ctx.handle.db;
      await db
        .updateTable("file_assets")
        .set({ size_bytes: -1 })
        .where("id", "=", fileId)
        .execute();
      const assets = [];
      for (const size of [100, 0, 9, 9]) {
        const added = await new FileAssetRepository(db).upsertByPath({
          path: path.join(folder, `sort-${randomUUID()}.flac`),
          sizeBytes: size,
        });
        await music.mapFileToTracks(added.id, [album.trackIds[0]!]);
        assets.push({ id: added.id, size });
      }
      for (const sort of ["size-asc", "size-desc"] as const) {
        const expected = [...assets]
          .sort(
            (a, b) =>
              (sort === "size-asc" ? a.size - b.size : b.size - a.size) ||
              (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
          )
          .map((x) => x.id)
          .concat(fileId);
        const seen = [];
        for (let page = 1; page <= expected.length; page++) {
          const response = await app.inject({
            url: `${base()}?sort=${sort}&page=${page}&pageSize=1`,
            headers,
          });
          expect(response.statusCode, response.body).toBe(200);
          seen.push(response.json().files[0].fileAssetId);
          if (page === expected.length) expect(response.json().files[0].sizeBytes).toBeNull();
        }
        expect(seen).toEqual(expected);
      }
      expect((await read()).json().access.canEdit).toBe(false);
    });
    it("deduplicates inventory, sorts numeric sizes and retains detached files across pages", async () => {
      const db = ctx.handle.db;
      await db
        .updateTable("file_assets")
        .set({ size_bytes: 20 })
        .where("id", "=", fileId)
        .execute();
      await music.mapFileToTracks(fileId, [album.trackIds[1]!]);
      expect((await app.inject({ url: base(), headers })).json().totalFiles).toBe(1);
      const retained = (await read()).json();
      expect((await apply(retained.revision, [])).statusCode).toBe(200);
      const files = new FileAssetRepository(db);
      const small = await files.upsertByPath({ path: path.join(folder, "a.flac"), sizeBytes: 9 });
      const large = await files.upsertByPath({ path: path.join(folder, "z.flac"), sizeBytes: 100 });
      await music.mapFileToTracks(small.id, [album.trackIds[0]!]);
      await music.mapFileToTracks(large.id, [album.trackIds[1]!]);
      for (const [sort, expected] of [
        ["size-asc", [small.id, fileId, large.id]],
        ["size-desc", [large.id, fileId, small.id]],
      ] as const) {
        for (let index = 0; index < expected.length; index++) {
          const response = await app.inject({
            url: `${base()}?pageSize=1&page=${index + 1}&sort=${sort}`,
            headers,
          });
          expect(response.statusCode).toBe(200);
          expect(response.json()).toMatchObject({
            totalFiles: 3,
            hasMore: index < 2,
            files: [{ fileAssetId: expected[index], detached: expected[index] === fileId }],
          });
        }
      }
    });

    it("keeps the committed correction authoritative if event publication fails", async () => {
      vi.spyOn(runtime.events, "publishCommitted").mockRejectedValue(
        new Error("Offline subscriber")
      );
      const detail = (await read()).json();
      expect((await apply(detail.revision, [])).statusCode).toBe(200);
      expect((await read()).json().currentTargetIds).toEqual([]);
      expect(
        await ctx.handle.db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.file-assignment.changed")
          .execute()
      ).toHaveLength(1);
      expect((await apply(detail.revision, [])).statusCode).toBe(409);
    });

    it("projects assignment and detach audits as isolated album History without private evidence", async () => {
      const detail = (await read()).json();
      expect((await apply(detail.revision, [])).statusCode).toBe(200);
      const events = await ctx.handle.db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "music.file-assignment.changed")
        .execute();
      expect(events).toHaveLength(1);
      const response = await app.inject({
        url: `/api/v1/activity/${encodeURIComponent(`event:${events[0]!.id}`)}`,
        headers,
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().activity).toMatchObject({
        item: {
          domain: "music",
          entityRef: `album:${album.albumId}`,
          state: "file_detached",
          representation: "Track links: 1 to 0",
          jobRef: null,
          importRef: null,
        },
        subjobs: [],
        journal: null,
        recovery: null,
      });
      expect(response.body).not.toMatch(/payload|actorUserId|file_asset_id/);
      expect(response.body).not.toContain(folder);
    });
  });
});

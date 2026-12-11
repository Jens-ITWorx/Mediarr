import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { MetadataRepository, MusicRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("Reviewed Artist name [$name]", ({ create, name }) => {
  let ctx: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let folder: string;
  let artistId: string;
  let albumId: string;
  let editionId: string;
  let headers: { cookie: string };
  const url = () => `/api/v1/music/artists/${artistId}/name`;
  const get = () => app.inject({ url: url(), headers });
  const save = (expectedRevision: string, value = "Reviewed Artist") =>
    app.inject({
      method: "PUT",
      url: url(),
      headers,
      payload: { action: "save", expectedRevision, name: value },
    });
  const inventory = async () => ({
    artists: await ctx.handle.db.selectFrom("artists").selectAll().orderBy("identity_id").execute(),
    metadata: await ctx.handle.db
      .selectFrom("metadata_fields")
      .selectAll()
      .orderBy("field")
      .execute(),
    events: await ctx.handle.db.selectFrom("events").selectAll().orderBy("id").execute(),
    jobs: await ctx.handle.db.selectFrom("jobs").selectAll().orderBy("id").execute(),
  });
  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(tmpdir(), "mediarr-artist-name-"));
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
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "artist-name-fixture-password" },
    });
    expect(setup.statusCode).toBe(200);
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation((_trx, op) =>
      mintTestCapability("DB_MUTATE", op)
    );
    const music = new MusicRepository(ctx.handle.db);
    artistId = await music.createArtist({ name: "Original Artist" });
    ({ albumId, editionId } = await music.addAlbum(artistId, {
      title: "Fixture Album",
      tracks: [],
    }));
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
        !path.basename(folder).startsWith("mediarr-artist-name-")
      )
        throw new Error("Unsafe Artist fixture cleanup");
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("saves only the reviewed name with manual provenance, audit and unchanged catalog structure", async () => {
    const db = ctx.handle.db;
    const structure = async () => ({
      albums: await db.selectFrom("album_groups").selectAll().execute(),
      editions: await db.selectFrom("album_editions").selectAll().execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().execute(),
      files: await db.selectFrom("file_assets").selectAll().execute(),
    });
    const before = await structure();
    const review = await get();
    expect(review.statusCode).toBe(200);
    expect(review.json()).toMatchObject({
      artistId,
      name: "Original Artist",
      albumCount: 1,
      field: null,
      access: { canEdit: true },
    });
    const result = await save(review.json().revision);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({
      artistId,
      name: "Reviewed Artist",
      field: { value: "Reviewed Artist", sourceProvider: "manual", locked: true },
    });
    expect((await new MusicRepository(db).getArtist(artistId))?.name).toBe("Reviewed Artist");
    expect((await new MusicRepository(db).getArtist(artistId))?.sortName).toBe("original artist");
    expect(await structure()).toEqual(before);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    const events = await db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "music.artist-name.updated")
      .execute();
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("Reviewed Artist");
    expect((await save(review.json().revision, "Stale Artist")).statusCode).toBe(409);
    expect(
      await new MetadataRepository(db).setField(artistId, "name", "Provider Artist", {
        provider: "fixture",
      })
    ).toEqual({ applied: false });
    expect((await new MusicRepository(db).getArtist(artistId))?.name).toBe("Reviewed Artist");
  });

  it("unlocks evidence without changing the canonical name or automatically projecting a provider", async () => {
    const db = ctx.handle.db;
    const saved = await save((await get()).json().revision);
    expect(saved.statusCode).toBe(200);
    const result = await app.inject({
      method: "PUT",
      url: url(),
      headers,
      payload: { action: "unlock", expectedRevision: saved.json().revision },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({ name: "Reviewed Artist", field: { locked: false } });
    await new MetadataRepository(db).setField(artistId, "name", "Provider Artist", {
      provider: "fixture",
    });
    expect((await new MusicRepository(db).getArtist(artistId))?.name).toBe("Reviewed Artist");
  });

  it.each(["role", "disabled", "observe", "deny-all"])(
    "rolls back when %s changes during the final grant",
    async (kind) => {
      const review = await get();
      expect(review.statusCode).toBe(200);
      const before = await inventory();
      let grants = 0;
      vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation(async (trx, op) => {
        if (trx?.isTransaction && ++grants === 3) {
          if (kind === "role" || kind === "disabled")
            await trx
              .updateTable("users")
              .set(kind === "role" ? { role: "user" } : { disabled_at: new Date().toISOString() })
              .where("role", "=", "admin")
              .execute();
          else
            await trx
              .insertInto("app_settings")
              .values({
                key: kind === "observe" ? "runtime.mode" : "runtime.denyAllSideEffects",
                value: kind === "observe" ? "observe" : "1",
                updated_at: new Date().toISOString(),
              })
              .onConflict((oc) =>
                oc.column("key").doUpdateSet({ value: kind === "observe" ? "observe" : "1" })
              )
              .execute();
        }
        return mintTestCapability("DB_MUTATE", op);
      });
      const result = await save(review.json().revision);
      expect(result.statusCode, result.body).toBe(
        kind === "role" || kind === "disabled" ? 403 : 503
      );
      expect(grants).toBe(3);
      expect(await inventory()).toEqual(before);
    }
  );

  it.each(["planned", "needs_review", "executing", "metadata_pending"] as const)(
    "holds a descendant %s rename even without a current lease",
    async (status) => {
      const db = ctx.handle.db;
      const id = randomUUID();
      await db
        .insertInto("file_assets")
        .values({
          id,
          path: path.join(folder, "synthetic.flac"),
          size_bytes: 0,
          mtime: "fixture",
          discovered_at: new Date().toISOString(),
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          media_info: null,
          verified_at: null,
          missing_since: null,
          device_id: null,
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          import_revision: null,
          post_processing_until: null,
        })
        .execute();
      const planId = randomUUID();
      await db
        .insertInto("import_plans")
        .values({
          id: planId,
          correlation_id: randomUUID(),
          plan: "{}",
          status: "planned",
          error: null,
          op_count: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          completed_at: null,
        })
        .execute();
      await db
        .insertInto("rename_operations")
        .values({
          plan_id: planId,
          resource_ref: `album:${albumId}`,
          file_asset_id: id,
          active_file_asset_id: null,
          payload: "{}",
          status,
          error: null,
          actor_id: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();
      const review = await get();
      expect(review.statusCode).toBe(200);
      expect(review.json().access.canEdit).toBe(false);
      expect(review.json().access.reason).toMatch(/rename|organization/i);
      const before = await inventory();
      expect((await save(review.json().revision)).statusCode).toBe(409);
      expect(await inventory()).toEqual(before);
    }
  );

  it("holds unresolved legacy or rendition intent before changing a descendant binding", async () => {
    const db = ctx.handle.db;
    const planId = randomUUID();
    await new MusicRepository(db).addTracks(editionId, [
      { disc: 1, track: 1, title: "Fixture Track" },
    ]);
    const { id: trackId } = await db
      .selectFrom("tracks")
      .select("id")
      .where("album_edition_id", "=", editionId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("import_plans")
      .values({
        id: planId,
        correlation_id: randomUUID(),
        plan: "{}",
        status: "planned",
        error: null,
        op_count: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        completed_at: null,
      })
      .execute();
    await db
      .insertInto("music_import_fulfillments")
      .values({
        plan_id: planId,
        transfer_id: randomUUID(),
        edition_id: editionId,
        track_id: trackId,
        payload: "{}",
        status: "pending",
        file_asset_id: null,
        created_at: new Date().toISOString(),
        completed_at: null,
      })
      .execute();
    const review = await get();
    expect(review.json().access.canEdit).toBe(false);
    expect((await save(review.json().revision)).statusCode).toBe(409);
  });

  it.skipIf(name !== "sqlite")(
    "refuses corrupt or oversized display/provenance without hydrating the payload",
    async () => {
      const db = ctx.handle.db;
      const huge = "corrupt-artist-name-".repeat(100000);
      await sql`update artists set name = ${huge} where identity_id = ${artistId}`.execute(db);
      const result = await get();
      expect(result.statusCode).toBe(409);
      expect(result.body).not.toContain(huge);
    }
  );

  it.each(["queued", "downloading", "completed", "needs_review", "invalid"])(
    "holds an unresolved %s transfer before an import intent exists",
    async (state) => {
      const db = ctx.handle.db;
      await db
        .insertInto("soulseek_transfers")
        .values({
          id: randomUUID(),
          resource_ref: `album:${albumId}`,
          album_identity_id: albumId,
          snapshot_id: null,
          username: "fixture",
          candidate: "{}",
          state,
          completed_path: null,
          error: null,
          correlation_id: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();
      const review = await get();
      expect(review.statusCode).toBe(200);
      expect(review.json().access).toMatchObject({ canEdit: false });
      expect(review.json().access.reason).toMatch(/transfer/);
      const before = await inventory();
      expect((await save(review.json().revision)).statusCode).toBe(409);
      expect(await inventory()).toEqual(before);
    }
  );

  it.each([
    "music.title-copy",
    "music.title-copy-recover",
    "music.title-copy-retire",
    "soulseek.acquire",
  ])("holds queued %s before any derivation or intent registration", async (type) => {
    await runtime.engine.enqueueWithOutcome(
      type,
      {},
      { resourceRef: `album:${albumId}`, correlationId: randomUUID() }
    );
    const review = await get();
    expect(review.statusCode).toBe(200);
    expect(review.json().access.canEdit).toBe(false);
    expect(review.json().access.reason).toMatch(/job/);
    const before = await inventory();
    expect((await save(review.json().revision)).statusCode).toBe(409);
    expect(await inventory()).toEqual(before);
  });

  it.each(["name", "provenance"])(
    "rolls back %s drift in the final grant rather than acknowledging stale state",
    async (kind) => {
      const review = await get();
      const before = await inventory();
      let grants = 0;
      vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation(async (trx, op) => {
        if (trx?.isTransaction && ++grants === 3) {
          if (kind === "name")
            await trx
              .updateTable("artists")
              .set({ name: "Late trigger name" })
              .where("identity_id", "=", artistId)
              .execute();
          else
            await trx
              .updateTable("metadata_fields")
              .set({ locked: 0, locked_at: null })
              .where("identity_id", "=", artistId)
              .where("field", "=", "name")
              .execute();
        }
        return mintTestCapability("DB_MUTATE", op);
      });
      expect((await save(review.json().revision)).statusCode).toBe(409);
      expect(await inventory()).toEqual(before);
    }
  );

  it("rejects stale provenance review without projecting generic evidence", async () => {
    const db = ctx.handle.db;
    const review = await get();
    await new MetadataRepository(db).setField(artistId, "name", "Provider Artist", {
      provider: "fixture",
    });
    const before = await inventory();
    expect((await save(review.json().revision)).statusCode).toBe(409);
    expect(await inventory()).toEqual(before);
    expect((await new MusicRepository(db).getArtist(artistId))?.name).toBe("Original Artist");
    expect((await save((await get()).json().revision)).statusCode).toBe(200);
  });

  it("refuses an incomplete 257-album scope instead of editing only a prefix", async () => {
    const music = new MusicRepository(ctx.handle.db);
    for (let i = 1; i <= 256; i++)
      await music.addAlbum(artistId, { title: `Bound album ${i}`, tracks: [] });
    const before = await inventory();
    const review = await get();
    expect(review.statusCode).toBe(409);
    expect((await save("a".repeat(64))).statusCode).toBe(409);
    expect(await inventory()).toEqual(before);
  });
});

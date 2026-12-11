import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { createSqliteDb, sql } from "@mediarr/database";
import { MetadataRepository, MusicRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ActivityProjection } from "./services/activity-projection.js";
import { RuntimeModeService } from "./services/operations.js";

describe.each(await testDialects())("Reviewed album metadata [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let folder: string;
  let albumId: string;
  let headers: { cookie: string };
  const url = () => `/api/v1/library/album/${albumId}/metadata`;
  const get = () => app.inject({ url: url(), headers });
  const save = (expectedRevision: string, changes: object) =>
    app.inject({ method: "PUT", url: url(), headers, payload: { expectedRevision, changes } });
  const unlock = (expectedRevision: string, field = "title") =>
    app.inject({
      method: "DELETE",
      url: `${url()}/locks/${field}`,
      headers,
      payload: { expectedRevision },
    });
  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(tmpdir(), "mediarr-album-metadata-"));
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
      payload: { username: "admin", password: "album-metadata-fixture-password" },
    });
    expect(setup.statusCode).toBe(200);
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation((_trx, op) =>
      mintTestCapability("DB_MUTATE", op)
    );
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Metadata fixture" });
    ({ albumId } = await music.addAlbum(artist, {
      title: "Original album",
      releaseYear: 2001,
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
        !path.basename(folder).startsWith("mediarr-album-metadata-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("reviews and edits title/year atomically without modifying catalog structure or files", async () => {
    const db = ctx.handle.db;
    const before = await db.selectFrom("album_editions").selectAll().execute();
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      identityId: albumId,
      domain: "album",
      title: "Original album",
      year: 2001,
      access: { canEdit: true },
    });
    const result = await save(response.json().revision, { title: "Reviewed album", year: null });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      title: "Reviewed album",
      year: null,
      fields: {
        title: { value: "Reviewed album", locked: true, sourceProvider: "manual" },
        year: { value: null, locked: true },
      },
    });
    expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(before);
    expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    const events = await db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "music.album-metadata.updated")
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]!.resource_ref).toBe(`album:${albumId}`);
  });

  it("preserves manual values until unlock and rejects stale save/unlock evidence", async () => {
    const initial = await get();
    expect(initial.statusCode).toBe(200);
    const edited = await save(initial.json().revision, { title: "Manual album" });
    expect(edited.statusCode).toBe(200);
    const metadata = new MetadataRepository(ctx.handle.db);
    expect(
      await metadata.setField(albumId, "title", "Provider candidate", { provider: "musicbrainz" })
    ).toEqual({ applied: false });
    expect((await get()).json().title).toBe("Manual album");
    expect((await save(initial.json().revision, { title: "Stale" })).statusCode).toBe(409);
    expect((await unlock(initial.json().revision)).statusCode).toBe(409);
    const unlocked = await unlock((await get()).json().revision);
    expect(unlocked.statusCode).toBe(200);
    expect(unlocked.json()).toMatchObject({
      title: "Manual album",
      fields: { title: { locked: false } },
    });
    await metadata.setField(albumId, "title", "Next provider title", { provider: "musicbrainz" });
    expect((await get()).json()).toMatchObject({
      title: "Next provider title",
      fields: { title: { locked: false, sourceProvider: "musicbrainz" } },
    });
  });

  it("edits, clears and unlocks a precise date only with an explicit coherent review", async () => {
    const before = (await get()).json();
    const result = await save(before.revision, { year: 2000, firstReleaseDate: "2000-02-29" });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      year: 2000,
      firstReleaseDate: "2000-02-29",
      fields: { firstReleaseDate: { value: "2000-02-29", locked: true, sourceProvider: "manual" } },
    });
    expect((await save(result.json().revision, { year: 2001 })).statusCode).toBe(409);
    expect((await get()).json()).toEqual(result.json());
    expect((await unlock(before.revision, "firstReleaseDate")).statusCode).toBe(409);
    const unlocked = await unlock(result.json().revision, "firstReleaseDate");
    expect(unlocked.statusCode).toBe(200);
    expect(unlocked.json()).toMatchObject({
      firstReleaseDate: "2000-02-29",
      fields: { firstReleaseDate: { locked: false } },
    });
    const cleared = await save(unlocked.json().revision, { firstReleaseDate: null, year: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({
      year: null,
      firstReleaseDate: null,
      fields: { firstReleaseDate: { locked: true, value: null } },
    });
  });

  it("refuses malformed date and generic date mutation/unlock bypasses", async () => {
    const before = (await get()).json();
    expect((await save(before.revision, { firstReleaseDate: "2001-02-29" })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/v1/metadata/${albumId}/fields/firstReleaseDate`,
          headers,
          payload: { value: "2001-02" },
        })
      ).statusCode
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/v1/metadata/${albumId}/fields/firstReleaseDate/lock`,
          headers,
        })
      ).statusCode
    ).toBe(409);
    expect((await get()).json()).toEqual(before);
    expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  });

  it("keeps precise-date writes closed in Observe", async () => {
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockResolvedValue(null);
    const before = (await get()).json();
    expect((await save(before.revision, { firstReleaseDate: "2001-02" })).statusCode).toBe(503);
    expect((await get()).json()).toEqual(before);
    expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  });

  it("isolates album metadata audit History", async () => {
    const initial = await get();
    expect(initial.statusCode).toBe(200);
    expect((await save(initial.json().revision, { title: "History title" })).statusCode).toBe(200);
    const event = await ctx.handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "music.album-metadata.updated")
      .executeTakeFirstOrThrow();
    const detail = await new ActivityProjection(ctx.handle.db, runtime).detail(`event:${event.id}`);
    expect(detail).toMatchObject({
      item: {
        domain: "music",
        entityRef: `album:${albumId}`,
        representation: "Album metadata updated",
        jobRef: null,
        importRef: null,
      },
      subjobs: [],
      journal: null,
    });
  });

  it("rolls back canonical values, provenance and audit when audit insertion fails", async () => {
    const db = ctx.handle.db;
    const initial = await get();
    expect(initial.statusCode).toBe(200);
    if (name === "sqlite")
      await sql`create trigger fail_album_metadata_audit before insert on events when new.type = 'music.album-metadata.updated' begin select raise(abort, 'fixture audit failure'); end`.execute(
        db
      );
    else {
      await sql`create function fail_album_metadata_audit() returns trigger language plpgsql as $$ begin raise exception 'fixture audit failure'; end $$`.execute(
        db
      );
      await sql`create trigger fail_album_metadata_audit before insert on events for each row when (new.type = 'music.album-metadata.updated') execute function fail_album_metadata_audit()`.execute(
        db
      );
    }
    expect(
      (
        await save(initial.json().revision, {
          title: "Must roll back",
          firstReleaseDate: "2001-02",
        })
      ).statusCode
    ).toBe(500);
    expect((await get()).json()).toEqual(initial.json());
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  });

  it("enforces strict bodies, missing targets and current actor/mode", async () => {
    const initial = await get();
    expect(initial.statusCode).toBe(200);
    expect((await app.inject({ url: url() })).statusCode).toBe(401);
    expect((await save(initial.json().revision, { artistId: randomUUID() })).statusCode).toBe(400);
    expect((await save(initial.json().revision, {})).statusCode).toBe(400);
    expect(
      (await app.inject({ url: `/api/v1/library/album/${randomUUID()}/metadata`, headers }))
        .statusCode
    ).toBe(404);
    vi.mocked(runtime.authorizeDatabaseMutation).mockResolvedValue(null);
    expect((await get()).json().access.canEdit).toBe(false);
    expect((await save(initial.json().revision, { title: "Denied" })).statusCode).toBe(503);
    vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation((_trx, op) =>
      mintTestCapability("DB_MUTATE", op)
    );
    await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
    expect((await get()).json().access.canEdit).toBe(false);
    expect((await save(initial.json().revision, { title: "Denied" })).statusCode).toBe(403);
    await ctx.handle.db.updateTable("users").set({ role: "admin" }).execute();
    vi.mocked(runtime.authorizeDatabaseMutation).mockRestore();
    await runtime.mode.setObserve(true);
    expect((await get()).json().access.canEdit).toBe(false);
    expect((await save(initial.json().revision, { title: "Denied" })).statusCode).toBe(503);
  });

  it("admits exactly one of two writes with the same reviewed revision", async () => {
    const before = (await get()).json();
    const results = await Promise.all([
      save(before.revision, { title: "First edit" }),
      save(before.revision, { title: "Second edit" }),
    ]);
    expect(results.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const winner = results.find((response) => response.statusCode === 200)!.json();
    expect((await get()).json()).toEqual(winner);
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.album-metadata.updated")
        .execute()
    ).toHaveLength(1);
  });

  it.each([1, 2, 3, 4, 5])(
    "rolls back genuine Observe enabled after album grant %s was decided",
    async (stage) => {
      const db = ctx.handle.db;
      const initial = (await get()).json();
      const before = await db.selectFrom("events").selectAll().execute();
      vi.mocked(runtime.authorizeDatabaseMutation).mockRestore();
      const authorize = runtime.authorizeDatabaseMutation.bind(runtime);
      let grants = 0;
      vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, operation) => {
        const grant = await authorize(trx, operation);
        if (++grants === stage) await new RuntimeModeService(trx).setObserve(true);
        return grant;
      });
      expect((await save(initial.revision, { title: "Must not commit" })).statusCode).toBe(503);
      expect((await get()).json()).toEqual(initial);
      expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("events").selectAll().execute()).toEqual(before);
    }
  );

  it("treats every non-null disabled marker as disabled, including an empty string", async () => {
    const db = ctx.handle.db;
    const initial = (await get()).json();
    await db.updateTable("users").set({ disabled_at: "" }).where("role", "=", "admin").execute();
    expect((await get()).json().access.canEdit).toBe(false);
    expect((await save(initial.revision, { title: "Disabled actor" })).statusCode).toBe(403);
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  });

  it.each(["disable-empty", "unknown-mode", "invalid-deny"])(
    "rolls back %s after the final album grant",
    async (kind) => {
      const db = ctx.handle.db;
      const initial = (await get()).json();
      const before = await db.selectFrom("events").selectAll().execute();
      let grants = 0;
      vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation(async (trx, operation) => {
        const grant = mintTestCapability("DB_MUTATE", operation);
        if (++grants === 5) {
          if (kind === "disable-empty")
            await trx
              .updateTable("users")
              .set({ disabled_at: "" })
              .where("role", "=", "admin")
              .execute();
          else
            await trx
              .insertInto("app_settings")
              .values({
                key: kind === "unknown-mode" ? "runtime.mode" : "runtime.denyAllSideEffects",
                value: "invalid",
                updated_at: new Date().toISOString(),
              })
              .onConflict((oc) => oc.column("key").doUpdateSet({ value: "invalid" }))
              .execute();
        }
        return grant;
      });
      expect((await save(initial.revision, { title: "Must not commit" })).statusCode).toBe(
        kind === "disable-empty" ? 403 : 503
      );
      expect((await get()).json()).toEqual(initial);
      expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("events").selectAll().execute()).toEqual(before);
    }
  );

  it.each(["title", "lock"])("rolls back %s drift after the final album grant", async (kind) => {
    const db = ctx.handle.db;
    const initial = (await get()).json();
    const before = await db.selectFrom("events").selectAll().execute();
    let grants = 0;
    vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation(async (trx, operation) => {
      const grant = mintTestCapability("DB_MUTATE", operation);
      if (++grants === 5) {
        if (kind === "title")
          await trx
            .updateTable("album_groups")
            .set({ title: "Late drift" })
            .where("identity_id", "=", albumId)
            .execute();
        else
          await trx
            .updateTable("metadata_fields")
            .set({ locked: 0 })
            .where("identity_id", "=", albumId)
            .where("field", "=", "title")
            .execute();
      }
      return grant;
    });
    expect((await save(initial.revision, { title: "Must not commit" })).statusCode).toBe(409);
    expect((await get()).json()).toEqual(initial);
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("events").selectAll().execute()).toEqual(before);
  });

  it.each(["role", "mode"])(
    "rolls back when %s is revoked after audit but before commit",
    async (kind) => {
      const initial = (await get()).json();
      let revoked = false;
      vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation(async (trx, operation) => {
        if (
          trx.isTransaction &&
          (await trx
            .selectFrom("events")
            .select("id")
            .where("type", "=", "music.album-metadata.updated")
            .executeTakeFirst())
        ) {
          revoked = true;
          if (kind === "mode") return null;
          await trx.updateTable("users").set({ role: "user" }).execute();
        }
        return mintTestCapability("DB_MUTATE", operation);
      });
      expect((await save(initial.revision, { title: "Must roll back" })).statusCode).toBe(
        kind === "mode" ? 503 : 403
      );
      expect(revoked).toBe(true);
      expect((await get()).json()).toEqual(initial);
      expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
      expect(
        await ctx.handle.db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "music.album-metadata.updated")
          .execute()
      ).toEqual([]);
    }
  );

  it("retains committed metadata if live notification fails", async () => {
    const initial = (await get()).json();
    vi.spyOn(runtime.events, "publishCommitted").mockRejectedValue(
      new Error("offline notification")
    );
    const response = await save(initial.revision, { title: "Committed title" });
    expect(response.statusCode).toBe(200);
    expect((await get()).json()).toMatchObject({ title: "Committed title" });
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.album-metadata.updated")
        .execute()
    ).toHaveLength(1);
  });

  it("requires reviewed album metadata even through legacy generic field routes", async () => {
    const initial = (await get()).json();
    for (const field of ["title", "year"]) {
      const response = await app.inject({
        method: "PUT",
        url: `/api/v1/metadata/${albumId}/fields/${field}`,
        headers,
        payload: { value: field === "title" ? "Unreviewed" : 2020 },
      });
      expect(response.statusCode).toBe(409);
    }
    expect((await get()).json()).toEqual(initial);
    const saved = await save(initial.revision, { title: "Reviewed" });
    expect(saved.statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/api/v1/metadata/${albumId}/fields/title/lock`,
          headers,
        })
      ).statusCode
    ).toBe(409);
    expect((await get()).json()).toEqual(saved.json());
  });

  it("keeps unresolved imports readable but refuses metadata changes", async () => {
    const db = ctx.handle.db;
    const initial = (await get()).json();
    const edition = await db
      .selectFrom("album_editions")
      .select("id")
      .where("album_group_identity_id", "=", albumId)
      .executeTakeFirstOrThrow();
    const id = randomUUID(),
      now = new Date().toISOString();
    await db
      .insertInto("import_plans")
      .values({
        id,
        status: "completed",
        plan: "{}",
        correlation_id: id,
        created_at: now,
        updated_at: now,
        completed_at: now,
        error: null,
        op_count: 0,
      })
      .execute();
    await db
      .insertInto("music_import_fulfillments")
      .values({
        plan_id: id,
        transfer_id: randomUUID(),
        edition_id: edition.id,
        track_id: randomUUID(),
        payload: "{}",
        status: "pending",
        file_asset_id: null,
        created_at: now,
        completed_at: null,
      })
      .execute();
    expect((await get()).json()).toMatchObject({
      title: "Original album",
      access: { canEdit: false },
    });
    expect((await save(initial.revision, { title: "Must stay unchanged" })).statusCode).toBe(409);
    expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    expect(
      (
        await db
          .selectFrom("music_import_fulfillments")
          .select("status")
          .where("plan_id", "=", id)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("pending");
    expect(
      (
        await db
          .selectFrom("album_groups")
          .select("title")
          .where("identity_id", "=", albumId)
          .executeTakeFirstOrThrow()
      ).title
    ).toBe("Original album");
  });

  it.skipIf(name !== "sqlite")(
    "returns a review conflict while another SQLite writer owns admission",
    async () => {
      const db = ctx.handle.db;
      const initial = (await get()).json();
      const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(db);
      const second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
      await sql`pragma busy_timeout = 0`.execute(db);
      try {
        await second.db.transaction().execute(async (trx) => {
          await trx
            .updateTable("album_groups")
            .set({ title: sql.ref("title") })
            .where("identity_id", "=", albumId)
            .execute();
          expect((await save(initial.revision, { title: "Contended" })).statusCode).toBe(409);
        });
      } finally {
        await second.destroy();
      }
      expect((await get()).json()).toEqual(initial);
      expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
    }
  );
});

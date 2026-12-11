import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository, PolicyRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { EventLog } from "@mediarr/jobs";
import { readMusicQualityView, updateMusicQualityPolicy } from "./services/musicQualityPolicy.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { loadConfig } from "@mediarr/config";
import { createSqliteDb, sql, type Db } from "@mediarr/database";

describe.each(await testDialects())("Music typed policy editing [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let albumId: string;
  let actorUserId: string;
  let allowed: boolean;
  const runtime = {
    authorizeDatabaseMutation: async () =>
      allowed ? mintTestCapability("DB_MUTATE", "music.quality-policy.update") : null,
    events: null as unknown as EventLog,
  };
  beforeEach(async () => {
    ctx = await create();
    runtime.events = new EventLog(ctx.handle.db);
    allowed = true;
    actorUserId = randomUUID();
    const now = new Date().toISOString();
    await ctx.handle.db
      .insertInto("users")
      .values({
        id: actorUserId,
        username: actorUserId,
        password_hash: "unused",
        role: "admin",
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Fixture artist" });
    ({ albumId } = await music.addAlbum(artist, { title: "Fixture album", tracks: [] }));
  });
  afterEach(async () => ctx.cleanup());
  const read = () => readMusicQualityView(ctx.handle.db, runtime, { albumId, actorUserId });
  const save = (body: unknown) =>
    updateMusicQualityPolicy(ctx.handle.db, runtime, {
      albumId,
      actorUserId,
      correlationId: "fixture",
      body,
    });

  it("edits, resets and audits an exact rendition target without scheduling effects", async () => {
    const target = { version: 1, tier: "lossy", codec: "mp3" };
    const before = await read();
    const edited = await save({ expectedRevision: before.revision, set: { minFormatTier: "lossy", renditionTarget: target }, reset: [] });
    expect(edited.effective).toMatchObject({ renditionTarget: target });
    expect(edited.overrides).toMatchObject({ renditionTarget: target });
    expect(edited.provenance?.renditionTarget).toMatchObject({ scopeType: "entity", scopeId: albumId });
    const reset = await save({ expectedRevision: edited.revision, set: {}, reset: ["renditionTarget"] });
    expect(reset.effective?.renditionTarget).toBeUndefined();
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
    const events = await ctx.handle.db.selectFrom("events").selectAll().where("type", "=", "music.quality-policy.updated").execute();
    expect(events).toHaveLength(2);
  });

  it("rolls back conflicting exact targets instead of weakening inherited lossless admission", async () => {
    const before = await read();
    await expect(save({ expectedRevision: before.revision, set: { renditionTarget: { version: 1, tier: "lossy" } }, reset: [] })).rejects.toMatchObject({ statusCode: 409 });
    expect(await ctx.handle.db.selectFrom("policy_assignments").selectAll().execute()).toEqual([]);
    expect(await read()).toEqual(before);
  });

  it("edits an album even before provider tracks arrive, then resets to inherited policy", async () => {
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "domain", scopeId: "music" },
      { minFormatTier: "lossy" }
    );
    const before = await read();
    expect(before.access.canEdit).toBe(true);
    expect(before.effective?.minFormatTier).toBe("lossy");
    const edited = await save({
      expectedRevision: before.revision,
      set: { minFormatTier: "lossless", requireComplete: false },
      reset: [],
    });
    expect(edited.overrides).toEqual({ minFormatTier: "lossless", requireComplete: false });
    expect(edited.provenance?.minFormatTier.scopeType).toBe("entity");
    const reset = await save({
      expectedRevision: edited.revision,
      set: {},
      reset: ["minFormatTier"],
    });
    expect(reset.effective).toEqual({ minFormatTier: "lossy", requireComplete: false });
    expect(reset.overrides.minFormatTier).toBeNull();
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });

  it("rejects stale review after the generic first assignment and preserves the winning writer", async () => {
    const before = await read();
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "entity", scopeId: albumId },
      { requireComplete: false }
    );
    await expect(
      save({ expectedRevision: before.revision, set: { minFormatTier: "lossy" }, reset: [] })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect((await read()).overrides).toEqual({ requireComplete: false, minFormatTier: null });
  });

  it.each(["role", "mode"])("rechecks current %s authority", async (change) => {
    const before = await read();
    if (change === "role")
      await ctx.handle.db
        .updateTable("users")
        .set({ role: "user" })
        .where("id", "=", actorUserId)
        .execute();
    else allowed = false;
    expect((await read()).access.canEdit).toBe(false);
    await expect(
      save({ expectedRevision: before.revision, set: { requireComplete: false }, reset: [] })
    ).rejects.toMatchObject({ statusCode: change === "role" ? 403 : 503 });
    expect(await ctx.handle.db.selectFrom("policy_assignments").selectAll().execute()).toEqual([]);
  });

  it.each([
    { set: { alien: true }, reset: [] },
    { set: {}, reset: [] },
    { set: { minFormatTier: "mp3" }, reset: [] },
    { set: { requireComplete: false }, reset: ["requireComplete"] },
    { set: {}, reset: ["minFormatTier", "minFormatTier"] },
  ])("rejects invalid edit %j", async (body) => {
    await expect(
      save({ expectedRevision: (await read()).revision, ...body })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it("shows malformed policy as blocked, never as defaults", async () => {
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "domain", scopeId: "music" },
      { minFormatTier: "invalid" }
    );
    expect(await read()).toMatchObject({
      status: "blocked",
      revision: null,
      effective: null,
      access: { canEdit: false },
    });
  });

  it("keeps advanced disabled/conditional assignments readable without enabling them", async () => {
    const repo = new PolicyRepository(ctx.handle.db);
    await repo.setFields(
      { scopeType: "entity", scopeId: albumId },
      { minFormatTier: "lossy" },
      { conditions: [{ path: "year", op: "gt", value: 2000 }] }
    );
    const before = await read();
    expect(before.status).toBe("ready");
    expect(before.access.canEdit).toBe(false);
    await expect(
      save({ expectedRevision: before.revision, set: { requireComplete: false }, reset: [] })
    ).rejects.toMatchObject({ statusCode: 409 });
    await repo.setEnabled({ scopeType: "entity", scopeId: albumId }, false);
    expect((await read()).access.canEdit).toBe(false);
  });

  it("rolls back set/reset and policy revisions together if the final event audit fails", async () => {
    const repo = new PolicyRepository(ctx.handle.db);
    await repo.setFields({ scopeType: "entity", scopeId: albumId }, { requireComplete: false });
    const before = await read();
    const revisions = await ctx.handle.db.selectFrom("policy_revisions").selectAll().execute();
    const failing = ctx.handle.db.withPlugin({
      transformQuery({ node }) {
        if (node.kind === "InsertQueryNode" && node.into?.table.identifier.name === "events")
          throw new Error("fixture event failure");
        return node;
      },
      async transformResult({ result }) {
        return result;
      },
    });
    await expect(
      updateMusicQualityPolicy(failing, runtime, {
        albumId,
        actorUserId,
        correlationId: "fixture",
        body: {
          expectedRevision: before.revision,
          set: { minFormatTier: "lossy" },
          reset: ["requireComplete"],
        },
      })
    ).rejects.toThrow("fixture event failure");
    expect(await read()).toEqual(before);
    expect(await ctx.handle.db.selectFrom("policy_revisions").selectAll().execute()).toEqual(
      revisions
    );
  });

  it("rolls back if authority is revoked while constructing the final acknowledgement", async () => {
    const before = await read();
    let calls = 0;
    const changing = {
      ...runtime,
      authorizeDatabaseMutation: async () => {
        if (++calls >= 4) return null;
        return runtime.authorizeDatabaseMutation();
      },
    };
    await expect(
      updateMusicQualityPolicy(ctx.handle.db, changing, {
        albumId,
        actorUserId,
        correlationId: "fixture",
        body: { expectedRevision: before.revision, set: { requireComplete: false }, reset: [] },
      })
    ).rejects.toMatchObject({ statusCode: 503 });
    expect((await read()).revision).toBe(before.revision);
    expect(await ctx.handle.db.selectFrom("policy_revisions").selectAll().execute()).toEqual([]);
  });

  it("rolls back a role revocation during the final granted acknowledgement", async () => {
    const before = await read();
    let calls = 0;
    const changing = {
      ...runtime,
      authorizeDatabaseMutation: async (trx: Db) => {
        if (++calls === 4)
          await trx
            .updateTable("users")
            .set({ role: "user" })
            .where("id", "=", actorUserId)
            .execute();
        return runtime.authorizeDatabaseMutation();
      },
    };
    await expect(
      updateMusicQualityPolicy(ctx.handle.db, changing, {
        albumId,
        actorUserId,
        correlationId: "role-fixture",
        body: { expectedRevision: before.revision, set: { requireComplete: false }, reset: [] },
      })
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await read()).revision).toBe(before.revision);
    expect(await ctx.handle.db.selectFrom("policy_revisions").selectAll().execute()).toEqual([]);
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .selectAll()
        .where("type", "=", "music.quality-policy.updated")
        .execute()
    ).toEqual([]);
  });

  it.skipIf(name !== "sqlite")(
    "admits typed edits before an absent-scope read against a second generic writer",
    async () => {
      const before = await read();
      const files = await sql<{ name: string; file: string }>`pragma database_list`.execute(
        ctx.handle.db
      );
      const second = createSqliteDb(files.rows.find((file) => file.name === "main")!.file);
      await sql`pragma busy_timeout = 0`.execute(second.db);
      let selection: object | undefined;
      let attempted = false;
      let refused: unknown;
      const observed = ctx.handle.db.withPlugin({
        transformQuery({ node, queryId }) {
          if (
            node.kind === "SelectQueryNode" &&
            node.from?.froms.some(
              (from) =>
                from.kind === "TableNode" &&
                (from as { kind: "TableNode"; table: { identifier: { name: string } } }).table
                  .identifier.name === "policy_assignments"
            )
          )
            selection = queryId;
          return node;
        },
        async transformResult({ result, queryId }) {
          if (!attempted && queryId === selection) {
            attempted = true;
            try {
              await new PolicyRepository(second.db).setFields(
                { scopeType: "domain", scopeId: "music" },
                { requireComplete: false }
              );
            } catch (error) {
              refused = error;
            }
          }
          return result;
        },
      });
      try {
        const saved = await updateMusicQualityPolicy(observed, runtime, {
          albumId,
          actorUserId,
          correlationId: "fixture",
          body: { expectedRevision: before.revision, set: { minFormatTier: "lossy" }, reset: [] },
        });
        expect(attempted).toBe(true);
        expect(refused).toMatchObject({ statusCode: 409 });
        await new PolicyRepository(second.db).setFields(
          { scopeType: "domain", scopeId: "music" },
          { requireComplete: false }
        );
        await expect(
          save({ expectedRevision: saved.revision, set: { requireComplete: true }, reset: [] })
        ).rejects.toMatchObject({ statusCode: 409 });
      } finally {
        await second.destroy();
      }
    }
  );

  it("serves strict authenticated HTTP editing and current mode/role refusals", async () => {
    await ctx.handle.db.deleteFrom("users").execute();
    const dir = await mkdtemp(path.join(tmpdir(), "music-quality-api-"));
    const real = createRuntime(ctx.handle.db, { dataDir: dir });
    const app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime: real,
      webDistDir: path.join(dir, "no-dist"),
    });
    try {
      await app.ready();
      const url = `/api/v1/music/albums/${albumId}/quality-policy`;
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      expect(setup.statusCode).toBe(200);
      const headers = {
        cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      };
      const permission = vi
        .spyOn(real, "authorizeDatabaseMutation")
        .mockImplementation(runtime.authorizeDatabaseMutation);
      const get = () => app.inject({ method: "GET", url, headers });
      const before = await get();
      expect(before.statusCode).toBe(200);
      const payload = {
        expectedRevision: before.json().revision,
        set: { minFormatTier: "lossy" },
        reset: [],
      };
      const put = (body: object) => app.inject({ method: "PUT", url, headers, payload: body });
      expect((await put({ ...payload, unsafe: true })).statusCode).toBe(400);
      expect((await put({ ...payload, expectedRevision: "0".repeat(64) })).statusCode).toBe(409);
      await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
      expect((await put(payload)).statusCode).toBe(403);
      expect((await get()).json().access.canEdit).toBe(false);
      await ctx.handle.db.updateTable("users").set({ role: "admin" }).execute();
      permission.mockResolvedValue(null);
      expect((await put(payload)).statusCode).toBe(503);
      permission.mockImplementation(runtime.authorizeDatabaseMutation);
      const result = await put(payload);
      expect(result.statusCode).toBe(200);
      expect(result.json().effective.minFormatTier).toBe("lossy");
      expect((await put(payload)).statusCode).toBe(409);
    } finally {
      vi.restoreAllMocks();
      await real.stop();
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

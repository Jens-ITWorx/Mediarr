import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { MusicRepository, PolicyRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ActivityProjection } from "./services/activity-projection.js";
import {
  readMusicArtistQualityView,
  updateMusicArtistQualityPolicy,
  readMusicQualityView,
  updateMusicQualityPolicy,
} from "./services/musicQualityPolicy.js";

describe.each(await testDialects())("Artist quality defaults [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  let runtime: ReturnType<typeof createRuntime>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let folder: string;
  let artistId: string;
  let music: MusicRepository;
  let headers: { cookie: string };
  const url = () => `/api/v1/music/artists/${artistId}/quality-policy`;
  const get = () => app.inject({ url: url(), headers });
  const put = (expectedRevision: string, set: object, reset: string[] = []) =>
    app.inject({
      method: "PUT",
      url: url(),
      headers,
      payload: { expectedRevision, set, reset },
    });
  beforeEach(async () => {
    ctx = await create();
    folder = await mkdtemp(path.join(tmpdir(), "mediarr-artist-quality-"));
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
      payload: { username: "admin", password: "artist-quality-fixture-password" },
    });
    expect(setup.statusCode).toBe(200);
    headers = {
      cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
    };
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation((_trx, op) =>
      mintTestCapability("DB_MUTATE", op)
    );
    music = new MusicRepository(ctx.handle.db);
    artistId = await music.createArtist({ name: "Quality fixture artist" });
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
        !path.basename(folder).startsWith("mediarr-artist-quality-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("reads and edits an artist without creating albums or changing metadata", async () => {
    const db = ctx.handle.db;
    const before = await db.selectFrom("artists").selectAll().execute();
    const response = await get();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      artistId,
      status: "ready",
      access: { canEdit: true },
      effective: { requireComplete: true, minFormatTier: "lossless" },
      overrides: { requireComplete: null, minFormatTier: null },
    });
    expect(response.json()).not.toHaveProperty("editionId");
    expect(response.json()).not.toHaveProperty("albumId");
    const saved = await put(response.json().revision, {
      requireComplete: false,
      minFormatTier: "lossy",
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      artistId,
      effective: { requireComplete: false, minFormatTier: "lossy" },
      provenance: { minFormatTier: { scopeType: "source", scopeId: `artist:${artistId}` } },
    });
    expect(await db.selectFrom("artists").selectAll().execute()).toEqual(before);
    expect(await db.selectFrom("album_groups").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    const events = await db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "music.artist-quality-policy.updated")
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]!.resource_ref).toBe(`artist:${artistId}`);
  });

  it("inherits an exact artist audio target in future albums and resets it without acquisition", async () => {
    const target = { version: 1, tier: "lossy", codec: "mp3" };
    const initial = (await get()).json();
    const response = await put(initial.revision, { minFormatTier: "lossy", renditionTarget: target });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().effective).toMatchObject({ renditionTarget: target });
    const { albumId } = await music.addAlbum(artistId, { title: "Future rendition", tracks: [] });
    const album = await app.inject({ url: `/api/v1/music/albums/${albumId}/quality-policy`, headers });
    expect(album.statusCode, album.body).toBe(200);
    expect(album.json().effective).toMatchObject({ renditionTarget: target });
    expect(album.json().provenance.renditionTarget).toMatchObject({ scopeType: "source", scopeId: `artist:${artistId}` });
    const reset = await put(response.json().revision, {}, ["renditionTarget"]);
    expect(reset.statusCode, reset.body).toBe(200);
    expect(reset.json().effective.renditionTarget).toBeUndefined();
    expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  });

  it.each(["artist", "album"] as const)(
    "does not hydrate unused notes during %s view or edits",
    async (scope) => {
      const db = ctx.handle.db;
      const { albumId } = await music.addAlbum(artistId, { title: "Bounded quality", tracks: [] });
      const node =
        scope === "artist"
          ? { scopeType: "source" as const, scopeId: `artist:${artistId}` }
          : { scopeType: "entity" as const, scopeId: albumId };
      const note = "unused-private-note-".repeat(100000);
      await new PolicyRepository(db).setFields(node, { minFormatTier: "lossy" }, { note });
      const actor = await db
        .selectFrom("users")
        .select("id")
        .where("role", "=", "admin")
        .executeTakeFirstOrThrow();
      const rows: unknown[] = [];
      const bounded = db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          rows.push(...result.rows);
          return result;
        },
      });
      const view =
        scope === "artist"
          ? await readMusicArtistQualityView(bounded, runtime, { artistId, actorUserId: actor.id })
          : await readMusicQualityView(bounded, runtime, { albumId, actorUserId: actor.id });
      expect(view.status).toBe("ready");
      expect(JSON.stringify(rows).includes(note)).toBe(false);
      rows.length = 0;
      const input = {
        actorUserId: actor.id,
        correlationId: randomUUID(),
        body: { expectedRevision: view.revision!, set: { minFormatTier: "lossless" }, reset: [] },
      };
      const saved =
        scope === "artist"
          ? await updateMusicArtistQualityPolicy(bounded, runtime, { ...input, artistId })
          : await updateMusicQualityPolicy(bounded, runtime, { ...input, albumId });
      expect(saved.effective?.minFormatTier).toBe("lossless");
      expect(JSON.stringify(rows).includes(note)).toBe(false);
      expect(
        (
          await db
            .selectFrom("policy_assignments")
            .select("note")
            .where("scope_id", "=", node.scopeId)
            .executeTakeFirstOrThrow()
        ).note
      ).toBe(note);
    }
  );

  it("resets to domain defaults and refuses a stale reviewed revision", async () => {
    const policies = new PolicyRepository(ctx.handle.db);
    await policies.setFields({ scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy" });
    const before = await get();
    expect(before.statusCode).toBe(200);
    const saved = await put(before.json().revision, { minFormatTier: "lossless" });
    expect(saved.statusCode).toBe(200);
    expect((await put(before.json().revision, { requireComplete: false })).statusCode).toBe(409);
    const reset = await put(saved.json().revision, {}, ["minFormatTier"]);
    expect(reset.statusCode).toBe(200);
    expect(reset.json()).toMatchObject({
      effective: { minFormatTier: "lossy" },
      overrides: { minFormatTier: null },
      provenance: { minFormatTier: { scopeType: "domain", scopeId: "music" } },
    });
    await policies.setFields(
      { scopeType: "source", scopeId: `artist:${artistId}` },
      { requireComplete: false }
    );
    expect((await put(reset.json().revision, { requireComplete: true })).statusCode).toBe(409);
  });

  it("inherits for current albums without overwriting album policy or another artist", async () => {
    const album = await music.addAlbum(artistId, { title: "Current album", tracks: [] });
    const otherArtist = await music.createArtist({ name: "Other artist" });
    const other = await music.addAlbum(otherArtist, { title: "Other album", tracks: [] });
    const policies = new PolicyRepository(ctx.handle.db);
    await policies.setFields(
      { scopeType: "entity", scopeId: album.albumId },
      { requireComplete: true }
    );
    const before = await get();
    expect(before.statusCode).toBe(200);
    expect(
      (await put(before.json().revision, { requireComplete: false, minFormatTier: "lossy" }))
        .statusCode
    ).toBe(200);
    const albumResponse = await app.inject({
      url: `/api/v1/music/albums/${album.albumId}/quality-policy`,
      headers,
    });
    expect(albumResponse.statusCode).toBe(200);
    expect(albumResponse.json()).toMatchObject({
      effective: { requireComplete: true, minFormatTier: "lossy" },
      provenance: {
        requireComplete: { scopeType: "entity" },
        minFormatTier: { scopeType: "source", scopeId: `artist:${artistId}` },
      },
    });
    const otherResponse = await app.inject({
      url: `/api/v1/music/albums/${other.albumId}/quality-policy`,
      headers,
    });
    expect(otherResponse.json().effective).toEqual({
      requireComplete: true,
      minFormatTier: "lossless",
    });
  });

  it("keeps conditional or disabled artist overrides readable but outside the narrow editor", async () => {
    const policies = new PolicyRepository(ctx.handle.db);
    const node = { scopeType: "source" as const, scopeId: `artist:${artistId}` };
    await policies.setFields(
      node,
      { requireComplete: false },
      { conditions: [{ path: "year", op: "gte", value: 2020 }] }
    );
    const conditional = await get();
    expect(conditional.statusCode).toBe(200);
    expect(conditional.json().access.canEdit).toBe(false);
    expect((await put(conditional.json().revision, { requireComplete: true })).statusCode).toBe(
      409
    );
    await policies.setEnabled(node, false);
    const disabled = await get();
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json().access.canEdit).toBe(false);
  });

  it("admits only one concurrent artist edit for the reviewed revision", async () => {
    const before = (await get()).json();
    const responses = await Promise.all([
      put(before.revision, { requireComplete: false }),
      put(before.revision, { minFormatTier: "lossy" }),
    ]);
    expect(responses.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.artist-quality-policy.updated")
        .execute()
    ).toHaveLength(1);
    const winner = responses.find((response) => response.statusCode === 200)!.json();
    expect((await get()).json()).toEqual(winner);
  });

  it("refuses a removed artist without leaving an orphan policy", async () => {
    const before = (await get()).json();
    await ctx.handle.db.deleteFrom("artists").where("identity_id", "=", artistId).execute();
    expect((await put(before.revision, { minFormatTier: "lossy" })).statusCode).toBe(404);
    expect(await ctx.handle.db.selectFrom("policy_assignments").selectAll().execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("policy_revisions").selectAll().execute()).toEqual([]);
  });

  it("retains committed policy and audit when subscriber publication fails", async () => {
    const before = (await get()).json();
    vi.spyOn(runtime.events, "publishCommitted").mockRejectedValue(
      new Error("Fixture subscriber failure")
    );
    const saved = await put(before.revision, { minFormatTier: "lossy" });
    expect(saved.statusCode).toBe(200);
    expect((await get()).json()).toEqual(saved.json());
    expect(
      await ctx.handle.db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.artist-quality-policy.updated")
        .execute()
    ).toHaveLength(1);
  });

  it("rolls policy fields and revisions back with a failed artist audit", async () => {
    const db = ctx.handle.db;
    const before = (await get()).json();
    if (name === "sqlite") {
      await sql`create trigger refuse_artist_quality before insert on events
        when new.type = 'music.artist-quality-policy.updated'
        begin select raise(abort, 'fixture artist audit failure'); end`.execute(db);
    } else {
      await sql`create function refuse_artist_quality() returns trigger language plpgsql as $$
        begin raise exception 'fixture artist audit failure'; end; $$`.execute(db);
      await sql`create trigger refuse_artist_quality before insert on events
        for each row when (new.type = 'music.artist-quality-policy.updated')
        execute function refuse_artist_quality()`.execute(db);
    }
    expect((await put(before.revision, { minFormatTier: "lossy" })).statusCode).toBe(500);
    expect((await get()).json()).toEqual(before);
    expect(await db.selectFrom("policy_assignments").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("policy_revisions").selectAll().execute()).toEqual([]);
  });

  it.each(["role", "mode"])(
    "rolls back %s revocation after the audit and before commit",
    async (kind) => {
      const db = ctx.handle.db;
      const before = (await get()).json();
      vi.mocked(runtime.authorizeDatabaseMutation).mockImplementation(async (trx, op) => {
        if (
          await trx
            .selectFrom("events")
            .select("id")
            .where("type", "=", "music.artist-quality-policy.updated")
            .executeTakeFirst()
        ) {
          if (kind === "mode") return null;
          await trx.updateTable("users").set({ role: "user" }).execute();
        }
        return mintTestCapability("DB_MUTATE", op);
      });
      expect((await put(before.revision, { requireComplete: false })).statusCode).toBe(
        kind === "role" ? 403 : 503
      );
      expect((await get()).json()).toEqual(before);
      expect(await db.selectFrom("policy_assignments").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("policy_revisions").selectAll().execute()).toEqual([]);
      expect(
        await db
          .selectFrom("events")
          .selectAll()
          .where("type", "=", "music.artist-quality-policy.updated")
          .execute()
      ).toEqual([]);
    }
  );

  it("lists only valid artist quality events before pagination, with strict resource-kind admission", async () => {
    const db = ctx.handle.db;
    const before = (await get()).json();
    expect((await put(before.revision, { requireComplete: false })).statusCode).toBe(200);
    const event = await db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "music.artist-quality-policy.updated")
      .executeTakeFirstOrThrow();
    const invalid = [
      { id: randomUUID(), type: event.type, resource_ref: `album:${artistId}` },
      {
        id: randomUUID(),
        type: "music.quality-policy.updated",
        resource_ref: `artist:${artistId}`,
      },
      { id: randomUUID(), type: event.type, resource_ref: "artist:not-a-uuid" },
      { id: `invalid-${randomUUID()}`, type: event.type, resource_ref: `artist:${artistId}` },
    ];
    await db
      .insertInto("events")
      .values(invalid.map((row) => ({ ...event, ...row, occurred_at: "2099-01-01T00:00:00.000Z" })))
      .execute();
    const projection = new ActivityProjection(db, runtime);
    for (const entity of [undefined, `artist:${artistId}`]) {
      const page = await projection.list("HISTORY", {
        limit: 1,
        order: "desc",
        domain: "music",
        ...(entity ? { entity } : {}),
      });
      expect(page.items.map((item) => item.id)).toEqual([`event:${event.id}`]);
      expect(page.items[0]).toMatchObject({
        domain: "music",
        entityRef: `artist:${artistId}`,
        state: "quality_policy_updated",
      });
    }
    for (const row of invalid) {
      expect(
        (
          await app.inject({
            url: `/api/v1/activity/${encodeURIComponent(`event:${row.id}`)}`,
            headers,
          })
        ).statusCode
      ).toBe(404);
    }
  });

  it("isolates artist audit details and bounds payloads before the driver", async () => {
    const db = ctx.handle.db;
    const before = (await get()).json();
    expect((await put(before.revision, { minFormatTier: "lossy" })).statusCode).toBe(200);
    const event = await db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "music.artist-quality-policy.updated")
      .executeTakeFirstOrThrow();
    const privateData = "private-artist-policy-evidence-".repeat(80000);
    await db
      .updateTable("events")
      .set({ payload: JSON.stringify({ privateData }) })
      .where("id", "=", event.id)
      .execute();
    await runtime.engine.enqueue(
      "music.resolve-tracks",
      { albumIdentityId: randomUUID() },
      { resourceRef: `artist:${artistId}`, correlationId: event.correlation_id! }
    );
    const rows: unknown[] = [];
    const projection = new ActivityProjection(
      db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          rows.push(...result.rows);
          return result;
        },
      }),
      runtime
    );
    const detail = await projection.detail(`event:${event.id}`);
    expect(detail).toMatchObject({
      item: {
        type: "music.artist-quality-policy.updated",
        domain: "music",
        entityRef: `artist:${artistId}`,
        representation: "Artist quality updated",
        jobRef: null,
        importRef: null,
      },
      selectedRelease: null,
      score: null,
      subjobs: [],
      mediaTruth: null,
      journal: null,
      recovery: null,
    });
    expect(JSON.stringify(rows)).not.toContain("private-artist-policy-evidence");
    expect(JSON.stringify(detail)).not.toMatch(/private-artist|payload|actorUserId/);
  });

  it("enforces authentication, strict bodies, artist existence, fresh role and real Observe", async () => {
    expect((await app.inject({ url: url() })).statusCode).toBe(401);
    expect(
      (await app.inject({ url: `/api/v1/music/artists/${randomUUID()}/quality-policy`, headers }))
        .statusCode
    ).toBe(404);
    const before = await get();
    expect(before.statusCode).toBe(200);
    for (const patch of [
      { set: { requireComplete: "false" } },
      { reset: ["unknown"] },
      { set: {}, reset: [] },
      { set: { requireComplete: false }, reset: ["requireComplete"] },
      { surprise: true },
    ]) {
      expect(
        (
          await app.inject({
            method: "PUT",
            url: url(),
            headers,
            payload: {
              expectedRevision: before.json().revision,
              set: { minFormatTier: "lossy" },
              reset: [],
              ...patch,
            },
          })
        ).statusCode
      ).toBe(400);
    }
    await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
    expect((await get()).json().access.canEdit).toBe(false);
    expect((await put(before.json().revision, { requireComplete: false })).statusCode).toBe(403);
    await ctx.handle.db.updateTable("users").set({ role: "admin" }).execute();
    vi.mocked(runtime.authorizeDatabaseMutation).mockRestore();
    await runtime.mode.setObserve(true);
    expect((await get()).json().access.canEdit).toBe(false);
    expect((await put(before.json().revision, { requireComplete: false })).statusCode).toBe(503);
    expect(await ctx.handle.db.selectFrom("policy_assignments").selectAll().execute()).toEqual([]);
  });
});

import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import {
  musicRenditionAcquisitionReviewSchema,
  musicRenditionAcquisitionQueuedSchema,
  type MusicRenditionAcquisitionReview,
} from "@mediarr/contracts";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  AcquisitionExclusionRepository,
  FileAssetRepository,
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { sql, type Db } from "@mediarr/database";
import { captureMusicRenditionBinding } from "@mediarr/soulseek";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createSession } from "./services/sessions.js";

describe("public reviewed Music rendition acquisition", () => {
  let ctx: TestDbContext, folder: string, runtime: Runtime;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let albumId: string, editionId: string, profileId: string, actorUserId: string;
  let roots: string[], slots: string[];
  let headers: { cookie: string };
  let admissionBoundary: ((connection: Db, operation: string) => Promise<void>) | undefined;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    folder = await mkdtemp(path.join(tmpdir(), "mediarr-rendition-review-"));
    const db = ctx.handle.db;
    actorUserId = randomUUID();
    const now = new Date().toISOString();
    await db
      .insertInto("users")
      .values({
        id: actorUserId,
        username: "review-fixture",
        password_hash: "not-login",
        role: "admin",
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Reviewed artist" });
    ({ albumId, editionId } = await music.addAlbum(artist, {
      title: "Reviewed album",
      tracks: [{ disc: 1, track: 1, title: "First", durationSeconds: 60 }],
    }));
    roots = [];
    slots = [randomUUID(), randomUUID()];
    for (const codec of ["flac", "mp3"])
      roots.push(
        await new RootFolderRepository(db).create({
          domain: "music",
          label: codec.toUpperCase(),
          path: path.join(folder, `private-${codec}`),
        })
      );
    const profileSlots = ["flac", "mp3"].map((codec, i) => ({
      key: codec,
      label: codec.toUpperCase(),
      qualityProfileId: null,
      rootFolderId: roots[i]!,
      clientTag: `music-${codec}`,
      required: true,
      audioTarget: {
        version: 1 as const,
        tier: codec === "flac" ? ("lossless" as const) : ("lossy" as const),
        codec,
      },
    }));
    profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Reviewed two roots",
      slots: profileSlots,
    });
    for (const [index, slot] of profileSlots.entries())
      await db
        .insertInto("music_representations")
        .values({
          id: slots[index]!,
          edition_id: editionId,
          profile_id: profileId,
          root_folder_id: roots[index]!,
          slot_key: slot.key,
          audio_target: JSON.stringify(slot.audioTarget),
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: now,
        })
        .execute();
    await new PolicyRepository(db).setFields(
      { scopeType: "representation", scopeId: slots[1]! },
      { minFormatTier: "lossy" }
    );
    runtime = createRuntime(db, { dataDir: folder });
    admissionBoundary = undefined;
    const authorize = runtime.authorizeDatabaseMutation.bind(runtime);
    vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(
      async (connection, operation) => {
        await admissionBoundary?.(connection, operation);
        return authorize(connection, operation);
      }
    );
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
    await runtime.mode.setObserve(false);
    const session = await createSession(db, actorUserId, {});
    headers = { cookie: `mediarr_session=${app.signCookie(session.token)}` };
    vi.spyOn(runtime.soulseek, "acquireRendition");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await ctx.cleanup();
    await rm(folder, { recursive: true, force: true });
  });
  const base = (index = 0) => `/api/v1/music/albums/${albumId}/representations/${slots[index]}`;
  const target = (index = 0) => ({
    albumIdentityId: albumId,
    editionId,
    representationId: slots[index]!,
  });
  async function review(index = 0, actorHeaders = headers) {
    const response = await app.inject({
      url: `${base(index)}/acquisition-review?editionId=${editionId}`,
      headers: actorHeaders,
    });
    expect(response.statusCode, response.body).toBe(200);
    return musicRenditionAcquisitionReviewSchema.parse(response.json());
  }
  const confirmBody = (value: MusicRenditionAcquisitionReview) => ({
    version: 1,
    editionId: value.target.editionId,
    expectedBindingRevision: value.bindingRevision,
    reviewToken: value.reviewToken,
  });
  const confirm = (value: MusicRenditionAcquisitionReview, actorHeaders = headers, index = 0) =>
    app.inject({
      method: "POST",
      url: `${base(index)}/acquire`,
      headers: actorHeaders,
      payload: confirmBody(value),
    });
  async function inventory() {
    const db = ctx.handle.db;
    return {
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
      transfers: await db.selectFrom("soulseek_transfers").selectAll().execute(),
      candidates: await db.selectFrom("soulseek_candidate_snapshots").selectAll().execute(),
      plans: await db.selectFrom("import_plans").selectAll().execute(),
      mappings: await db.selectFrom("music_representation_files").selectAll().execute(),
      configuration: await db
        .selectFrom("music_representations")
        .selectAll()
        .orderBy("id")
        .execute(),
    };
  }
  it("denies legacy confirmation with a truthful separate-review reason for desired settings", async () => {
    const previous = await review();
    const db = ctx.handle.db;
    const row = await db
      .selectFrom("music_representations")
      .selectAll()
      .where("id", "=", slots[0]!)
      .executeTakeFirstOrThrow();
    const now = new Date().toISOString();
    await db
      .insertInto("music_rendition_desired_assignments")
      .values({
        representation_id: row.id,
        profile_id: row.profile_id,
        root_folder_id: row.root_folder_id,
        audio_target: row.audio_target,
        revision: 1,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const before = await inventory();
    const current = await review();
    expect(current.access).toEqual({
      canAcquire: false,
      reason: "Desired Music settings require a separate acquisition review",
    });
    expect((await confirm(previous)).statusCode).toBe(409);
    expect((await confirm(current)).statusCode).toBe(503);
    expect(await inventory()).toEqual(before);
  });
  it("refuses newly registered tracks between confirmation recapture and enqueue admission", async () => {
    const value = await review();
    const db = ctx.handle.db;
    const file = await new FileAssetRepository(db).upsertByPath({
      path: path.join(folder, "late-slot.flac"),
      sizeBytes: 32,
    });
    const track = await db
      .selectFrom("tracks")
      .select("id")
      .where("album_edition_id", "=", editionId)
      .executeTakeFirstOrThrow();
    const before = await inventory();
    let introduced = false;
    admissionBoundary = async (connection, operation) => {
      if (!introduced && !connection.isTransaction && operation === "music.rendition.acquire") {
        introduced = true;
        await db
          .insertInto("music_representation_files")
          .values({
            representation_id: slots[0]!,
            edition_id: editionId,
            track_id: track.id,
            file_asset_id: file.id,
          })
          .execute();
      }
    };
    try {
      const response = await confirm(value);
      expect(introduced).toBe(true);
      expect(response.statusCode, response.body).toBe(409);
      const after = await inventory();
      expect(after.jobs).toEqual(before.jobs);
      expect(after.events).toEqual(before.events);
      expect(after.transfers).toEqual(before.transfers);
      expect(after.plans).toEqual(before.plans);
      expect(after.mappings).toEqual([
        {
          representation_id: slots[0],
          edition_id: editionId,
          track_id: track.id,
          file_asset_id: file.id,
        },
      ]);
      expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
    } finally {
      admissionBoundary = undefined;
    }
  });

  it("returns a pure actor-bound review with labels and goals, preserving configuration-only readiness", async () => {
    const before = await inventory();
    const result = await review();
    expect(result).toMatchObject({
      version: 1,
      actorUserId,
      target: target(),
      slotKey: "flac",
      root: { id: roots[0], label: "FLAC" },
      audioGoal: { version: 1, tier: "lossless", codec: "flac" },
      tracks: { total: 1, registered: 0, unmapped: 1, registeredMissing: 0 },
      access: { canAcquire: true, reason: null },
    });
    expect(result.bindingRevision).toBe(
      (await captureMusicRenditionBinding(ctx.handle.db, target())).revision
    );
    expect(JSON.stringify(result)).not.toContain(folder);
    expect(await inventory()).toEqual(before);
    const readiness = await app.inject({
      url: `/api/v1/music/albums/${albumId}/representations/readiness`,
      headers,
    });
    expect(readiness.json().canActivate).toBe(false);
    expect(
      readiness.json().slots.every((slot: { canAcquire: boolean }) => slot.canAcquire === false)
    ).toBe(true);
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
  });
  it("queues exactly one actual job for a confirmed review and returns the same actor's repeat", async () => {
    const value = await review();
    const first = await confirm(value);
    expect(first.statusCode, first.body).toBe(202);
    const queued = musicRenditionAcquisitionQueuedSchema.parse(first.json());
    expect(queued).toMatchObject({ version: 1, target: target(), disposition: "queued" });
    const beforeRepeat = await inventory();
    const repeat = await confirm(value);
    expect(repeat.statusCode, repeat.body).toBe(202);
    expect(repeat.json()).toEqual({ ...queued, disposition: "already_queued" });
    expect(await inventory()).toEqual(beforeRepeat);
    expect(beforeRepeat.jobs).toHaveLength(1);
    expect(
      beforeRepeat.events.filter((event) => event.type === "music.rendition.queued")
    ).toHaveLength(1);
    expect(JSON.parse(beforeRepeat.jobs[0]!.payload)).toEqual({
      version: 1,
      actorUserId,
      target: target(),
      expectedBindingRevision: value.bindingRevision,
    });
    expect(beforeRepeat.configuration.every((slot) => slot.status === "prepared")).toBe(true);
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
  });
  it("queues the sibling slot independently with its own actor-bound root and audio goal", async () => {
    const first = await review(0),
      second = await review(1);
    expect(second.root).toEqual({ id: roots[1], label: "MP3" });
    expect(second.audioGoal).toMatchObject({ tier: "lossy", codec: "mp3" });
    expect(second.reviewToken).not.toBe(first.reviewToken);
    expect((await confirm(first)).statusCode).toBe(202);
    expect((await confirm(second, headers, 1)).statusCode).toBe(202);
    const after = await inventory();
    expect(after.jobs).toHaveLength(2);
    expect(after.events.filter((event) => event.type === "music.rendition.queued")).toHaveLength(2);
    expect(new Set(after.jobs.map((job) => job.resource_ref))).toEqual(
      new Set(slots.map((id) => `music-rendition:${id}`))
    );
    expect(after.transfers).toEqual([]);
    expect(after.plans).toEqual([]);
    expect(after.configuration.every((slot) => slot.status === "prepared")).toBe(true);
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
  });
  it("offers a pure denied review in Observe and refuses confirmation without evidence writes", async () => {
    await runtime.mode.setObserve(true);
    const before = await inventory();
    const denied = await review();
    expect(denied.access.canAcquire).toBe(false);
    expect(denied.access.reason).toBeTruthy();
    expect((await confirm(denied)).statusCode).toBe(503);
    expect(await inventory()).toEqual(before);
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
  });
  it.each(["Observe", "exclusion"] as const)(
    "rejects an allowed review after %s revokes admission",
    async (kind) => {
      const value = await review();
      expect(value.access.canAcquire).toBe(true);
      if (kind === "Observe") await runtime.mode.setObserve(true);
      else
        await new AcquisitionExclusionRepository(ctx.handle.db).record({
          scopeType: "representation",
          domain: "music",
          resourceRef: `album:${albumId}`,
          representationSlot: "flac",
          reason: "operator",
          title: "Revoked fixture",
        });
      const before = await inventory();
      expect((await confirm(value)).statusCode).toBe(kind === "Observe" ? 503 : 409);
      expect((await review()).access.canAcquire).toBe(false);
      expect(await inventory()).toEqual(before);
      expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
    }
  );
  it("does not let another freshly reviewed admin adopt an active actor-owned job", async () => {
    const first = await review();
    expect((await confirm(first)).statusCode).toBe(202);
    const db = ctx.handle.db;
    const id = randomUUID(),
      now = new Date().toISOString();
    await db
      .insertInto("users")
      .values({
        id,
        username: "fresh-review-admin",
        password_hash: "not-login",
        role: "admin",
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const session = await createSession(db, id, {});
    const actorHeaders = { cookie: `mediarr_session=${app.signCookie(session.token)}` };
    const second = await review(0, actorHeaders);
    expect(second.actorUserId).toBe(id);
    expect(second.reviewToken).not.toBe(first.reviewToken);
    const before = await inventory();
    expect((await confirm(second, actorHeaders)).statusCode).toBe(409);
    expect(await inventory()).toEqual(before);
    expect(JSON.parse(before.jobs[0]!.payload).actorUserId).toBe(actorUserId);
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
  });
  it.each(["user", "disabled"] as const)(
    "refuses a %s actor on actual GET and POST",
    async (kind) => {
      const value = await review();
      await ctx.handle.db
        .updateTable("users")
        .set(
          kind === "user"
            ? { role: "user" }
            : {
                disabled_at: new Date().toISOString(),
              }
        )
        .where("id", "=", actorUserId)
        .execute();
      const before = await inventory();
      const get = await app.inject({
        url: `${base()}/acquisition-review?editionId=${editionId}`,
        headers,
      });
      expect(get.statusCode).toBe(kind === "user" ? 403 : 401);
      expect((await confirm(value)).statusCode).toBe(kind === "user" ? 403 : 401);
      expect(await inventory()).toEqual(before);
      expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
    }
  );
  it.each(["global", "domain", "item", "representation"] as const)(
    "keeps a %s exclusion default-closed without jobs, audits, candidates or transport",
    async (scopeType) => {
      await new AcquisitionExclusionRepository(ctx.handle.db).record({
        scopeType,
        domain: scopeType === "global" ? null : "music",
        resourceRef: ["item", "representation"].includes(scopeType) ? `album:${albumId}` : null,
        ...(scopeType === "representation" ? { representationSlot: "flac" } : {}),
        reason: "operator",
        title: "Excluded fixture",
      });
      const before = await inventory();
      const value = await review();
      expect(value.access.canAcquire).toBe(false);
      expect((await confirm(value)).statusCode).toBe(503);
      expect(await inventory()).toEqual(before);
      expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
    }
  );
  it.each([
    "actor",
    "policy",
    "profile",
    "root",
    "root-label",
    "edition",
    "track",
    "counts",
  ] as const)(
    "rejects %s drift after the actual review without fresh queue or audit effects",
    async (kind) => {
      const value = await review();
      let actorHeaders = headers;
      const db = ctx.handle.db;
      if (kind === "actor") {
        const id = randomUUID(),
          now = new Date().toISOString();
        await db
          .insertInto("users")
          .values({
            id,
            username: "another-admin",
            password_hash: "not-login",
            role: "admin",
            disabled_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
        const session = await createSession(db, id, {});
        actorHeaders = { cookie: `mediarr_session=${app.signCookie(session.token)}` };
      } else if (kind === "policy") {
        await new PolicyRepository(db).setFields(
          { scopeType: "representation", scopeId: slots[0]! },
          { requireComplete: false }
        );
      } else if (kind === "profile") {
        await db
          .updateTable("representation_profiles")
          .set({ name: "Changed profile" })
          .where("id", "=", profileId)
          .execute();
      } else if (kind === "root" || kind === "root-label") {
        await db
          .updateTable("root_folders")
          .set(
            kind === "root"
              ? {
                  path: path.join(folder, "changed-root"),
                }
              : { label: "Changed root label" }
          )
          .where("id", "=", roots[0]!)
          .execute();
      } else if (kind === "edition") {
        await db
          .updateTable("album_editions")
          .set({ name: "Changed edition" })
          .where("id", "=", editionId)
          .execute();
      } else if (kind === "track") {
        await db
          .updateTable("tracks")
          .set({ title: "Changed track" })
          .where("album_edition_id", "=", editionId)
          .execute();
      } else {
        const binding = await captureMusicRenditionBinding(db, target());
        const file = await new FileAssetRepository(db).upsertByPath({
          path: path.join(folder, "recorded-flac.flac"),
          sizeBytes: 12,
        });
        await db
          .insertInto("music_representation_files")
          .values({
            representation_id: slots[0]!,
            edition_id: editionId,
            track_id: binding.tracks[0]!.id,
            file_asset_id: file.id,
          })
          .execute();
      }
      const before = await inventory();
      const response = await confirm(value, actorHeaders);
      expect(response.statusCode, response.body).toBe(409);
      expect(await inventory()).toEqual(before);
      expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
    }
  );
  it.each(["token", "revision", "other-edition", "other-slot", "unknown-field"] as const)(
    "refuses a forged or mismatched %s confirmation before queue admission",
    async (kind) => {
      const value = await review();
      const before = await inventory();
      const payload = {
        ...confirmBody(value),
        ...(kind === "token" ? { reviewToken: "0".repeat(64) } : {}),
        ...(kind === "revision" ? { expectedBindingRevision: "0".repeat(64) } : {}),
        ...(kind === "other-edition" ? { editionId: randomUUID() } : {}),
        ...(kind === "unknown-field" ? { actorUserId } : {}),
      };
      const response = await app.inject({
        method: "POST",
        url: `${base(kind === "other-slot" ? 1 : 0)}/acquire`,
        headers,
        payload,
      });
      expect(response.statusCode, response.body).toBe(kind === "unknown-field" ? 400 : 409);
      expect(await inventory()).toEqual(before);
      expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
    }
  );
  it("rejects unknown review query fields and anonymous requests without writes", async () => {
    const before = await inventory();
    const url = `${base()}/acquisition-review?editionId=${editionId}`;
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect((await app.inject({ url: `${url}&unsafe=true`, headers })).statusCode).toBe(400);
    expect(await inventory()).toEqual(before);
  });
  it("does not turn a registered-missing mapping into replacement permission", async () => {
    const binding = await captureMusicRenditionBinding(ctx.handle.db, target());
    const files = new FileAssetRepository(ctx.handle.db);
    const file = await files.upsertByPath({
      path: path.join(folder, "missing.flac"),
      sizeBytes: 12,
    });
    await files.markMissing(file.id);
    await ctx.handle.db
      .insertInto("music_representation_files")
      .values({
        representation_id: slots[0]!,
        edition_id: editionId,
        track_id: binding.tracks[0]!.id,
        file_asset_id: file.id,
      })
      .execute();
    const before = await inventory();
    const value = await review();
    expect(value.tracks).toEqual({ total: 1, registered: 1, unmapped: 0, registeredMissing: 1 });
    expect(value.access.canAcquire).toBe(false);
    expect((await confirm(value)).statusCode).toBe(503);
    expect(await inventory()).toEqual(before);
  });
  it("rolls the actual queued job back when the canonical audit insert fails", async () => {
    const value = await review();
    await sql`create trigger fixture_rendition_audit_failure before insert on events
      when new.type = 'music.rendition.queued'
      begin select raise(abort, 'fixture audit failure'); end`.execute(ctx.handle.db);
    const before = await inventory();
    const response = await confirm(value);
    expect(response.statusCode).toBe(500);
    expect(await inventory()).toEqual(before);
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
  });
});

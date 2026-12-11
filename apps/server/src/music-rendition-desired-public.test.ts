import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import {
  MusicRenditionDesiredAssignmentSnapshotSchema,
  musicRenditionAcquisitionReviewSchema,
  musicRenditionDesiredAcquisitionQueuedSchema,
  musicRenditionDesiredAcquisitionReviewSchema,
  musicRenditionDesiredSettingsReviewSchema,
  type MusicRenditionDesiredAcquisitionReview,
  type MusicRenditionDesiredSettingsReview,
} from "@mediarr/contracts";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createSession } from "./services/sessions.js";

const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };

describe("public desired Music settings and acquisition", () => {
  let ctx: TestDbContext, folder: string, runtime: Runtime;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let albumId: string, editionId: string, representationId: string, profileId: string;
  let preparedRoot: string, desiredRoot: string, actorUserId: string;
  let headers: { cookie: string }, viewerHeaders: { cookie: string };
  let trackIds: string[];

  const user = async (role: "admin" | "user") => {
    const id = randomUUID();
    const now = new Date().toISOString();
    await ctx.handle.db
      .insertInto("users")
      .values({
        id,
        username: `desired-${role}-${id.slice(0, 8)}`,
        password_hash: "not-login",
        role,
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const session = await createSession(ctx.handle.db, id, {});
    return { id, headers: { cookie: `mediarr_session=${app.signCookie(session.token)}` } };
  };

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    folder = await mkdtemp(path.join(tmpdir(), "mediarr-desired-public-"));
    const db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Desired public artist" });
    ({ albumId, editionId } = await music.addAlbum(artist, {
      title: "Desired public album",
      tracks: [
        { disc: 1, track: 1, title: "First", durationSeconds: 60 },
        { disc: 1, track: 2, title: "Second", durationSeconds: 61 },
      ],
    }));
    trackIds = (
      await db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", editionId)
        .orderBy("track_number")
        .execute()
    ).map((row) => row.id);
    const library = path.join(folder, "library");
    preparedRoot = await new RootFolderRepository(db).create({
      domain: "music",
      label: "Prepared FLAC",
      path: path.join(library, "prepared"),
    });
    desiredRoot = await new RootFolderRepository(db).create({
      domain: "music",
      label: "Desired FLAC",
      path: path.join(library, "desired"),
    });
    const slot = {
      key: "flac",
      label: "FLAC",
      qualityProfileId: null,
      rootFolderId: preparedRoot,
      clientTag: "music-flac",
      required: true,
      audioTarget: flac,
    };
    profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Desired public profile",
      slots: [slot],
    });
    representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: editionId,
        profile_id: profileId,
        root_folder_id: preparedRoot,
        slot_key: slot.key,
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
    runtime = createRuntime(db, { dataDir: folder });
    vi.spyOn(runtime.workbench, "roots").mockReturnValue([
      { id: "library:music", kind: "library", domain: "music", path: library, writable: true },
    ]);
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
    const admin = await user("admin");
    actorUserId = admin.id;
    headers = admin.headers;
    viewerHeaders = (await user("user")).headers;
    vi.spyOn(runtime.soulseek, "acquireDesiredRendition");
  }, 120_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await app?.close();
    await ctx.cleanup();
    await rm(folder, { recursive: true, force: true });
  });

  const base = () => `/api/v1/music/albums/${albumId}/representations/${representationId}`;
  const target = () => ({ albumIdentityId: albumId, editionId, representationId });
  async function inventory() {
    const db = ctx.handle.db;
    return {
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      events: await db
        .selectFrom("events")
        .select(["type", "resource_ref"])
        .where("type", "like", "music.rendition%")
        .orderBy("id")
        .execute(),
      assignments: await db.selectFrom("music_rendition_desired_assignments").selectAll().execute(),
      transfers: await db.selectFrom("soulseek_transfers").selectAll().execute(),
      mappings: await db.selectFrom("music_representation_files").selectAll().execute(),
      configuration: await db.selectFrom("music_representations").selectAll().execute(),
    };
  }
  async function settings(query: Record<string, string> = {}, actorHeaders = headers) {
    const response = await app.inject({
      url: `${base()}/desired-settings?${new URLSearchParams({ editionId, ...query })}`,
      headers: actorHeaders,
    });
    expect(response.statusCode, response.body).toBe(200);
    return musicRenditionDesiredSettingsReviewSchema.parse(response.json());
  }
  const saveBody = (review: MusicRenditionDesiredSettingsReview) => ({
    version: 1,
    editionId,
    assignment: review.assignment,
    expectedRevision: review.snapshot.revision,
    expectedCandidateRevision: review.candidateRevision,
    reviewToken: review.reviewToken,
  });
  const save = (review: MusicRenditionDesiredSettingsReview, actorHeaders = headers) =>
    app.inject({
      method: "PUT",
      url: `${base()}/desired-settings`,
      headers: actorHeaders,
      payload: saveBody(review),
    });
  async function saveDesiredRoot() {
    const review = await settings({ rootFolderId: desiredRoot });
    const response = await save(review);
    expect(response.statusCode, response.body).toBe(200);
    return MusicRenditionDesiredAssignmentSnapshotSchema.parse(response.json());
  }
  async function acquisition(trackId?: string, actorHeaders = headers) {
    const query = new URLSearchParams({ editionId, ...(trackId ? { trackId } : {}) });
    const response = await app.inject({
      url: `${base()}/desired-acquisition-review?${query}`,
      headers: actorHeaders,
    });
    expect(response.statusCode, response.body).toBe(200);
    return musicRenditionDesiredAcquisitionReviewSchema.parse(response.json());
  }
  const confirm = (
    review: MusicRenditionDesiredAcquisitionReview,
    overrides: Record<string, unknown> = {},
    actorHeaders = headers
  ) =>
    app.inject({
      method: "POST",
      url: `${base()}/desired-acquire`,
      headers: actorHeaders,
      payload: {
        version: 1,
        editionId,
        trackId: review.track?.id,
        expectedPreparedRevision: review.preparedRevision,
        expectedDesiredRevision: review.desiredRevision,
        reviewToken: review.reviewToken,
        ...overrides,
      },
    });

  it("reviews the current legacy wish with bounded options and writes nothing", async () => {
    const before = await inventory();
    const review = await settings();
    expect(review.snapshot.source).toBe("legacy");
    expect(review.assignment).toEqual({
      profileId,
      rootFolderId: preparedRoot,
      audioTarget: flac,
    });
    expect(review.editable).toBe(true);
    expect(review.rootOptions.map((root) => root.label)).toEqual(["Desired FLAC", "Prepared FLAC"]);
    expect(review.profileOptions).toEqual([{ id: profileId, label: "Desired public profile" }]);
    expect(JSON.stringify(review)).not.toContain(folder);
    expect((await settings({ rootFolderId: desiredRoot })).root).toEqual({
      id: desiredRoot,
      label: "Desired FLAC",
    });
    expect(await inventory()).toEqual(before);
  });

  it("saves one reviewed wish with an audit event and moves legacy Acquire to the desired review", async () => {
    const snapshot = await saveDesiredRoot();
    expect(snapshot).toMatchObject({
      source: "desired",
      sequence: 1,
      assignment: { profileId, rootFolderId: desiredRoot, audioTarget: flac },
    });
    const { events, assignments, configuration } = await inventory();
    expect(events).toEqual([
      {
        type: "music.rendition.desired-assignment.saved",
        resource_ref: `music-rendition:${representationId}`,
      },
    ]);
    expect(assignments).toHaveLength(1);
    expect(configuration[0]!.root_folder_id).toBe(preparedRoot);
    const legacy = await app.inject({
      url: `${base()}/acquisition-review?editionId=${editionId}`,
      headers,
    });
    expect(musicRenditionAcquisitionReviewSchema.parse(legacy.json()).access.reason).toBe(
      "Desired Music settings require a separate acquisition review"
    );
  });

  it("refuses stale, tampered, non-admin and Observe settings writes without changing state", async () => {
    const review = await settings({ rootFolderId: desiredRoot });
    const before = await inventory();
    const tampered = { ...saveBody(review), reviewToken: "f".repeat(64) };
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `${base()}/desired-settings`,
          headers,
          payload: tampered,
        })
      ).statusCode
    ).toBe(409);
    expect((await save(review, viewerHeaders)).statusCode).toBe(403);
    await runtime.mode.setObserve(true);
    const observed = await settings({ rootFolderId: desiredRoot });
    expect(observed.editable).toBe(false);
    expect(observed.reason).toBe("Desired Music editing is disabled in the current runtime mode");
    expect((await save(observed)).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    expect(await inventory()).toEqual(before);
    expect((await save(review)).statusCode).toBe(200);
    expect((await save(review)).statusCode).toBe(409);
  });

  it("holds desired acquisition until desired settings are saved", async () => {
    const before = await inventory();
    const review = await acquisition();
    expect(review).toMatchObject({
      track: { id: trackIds[0], trackNumber: 1, title: "First" },
      desiredRevision: null,
      access: {
        canAcquire: false,
        reason: "Save desired Music settings before acquiring a desired track",
      },
    });
    expect((await confirm(review, { expectedDesiredRevision: "a".repeat(64) })).statusCode).toBe(
      409
    );
    expect(await inventory()).toEqual(before);
  });

  it("queues exactly one reviewed desired track and holds the slot while it is queued", async () => {
    await saveDesiredRoot();
    const review = await acquisition();
    expect(review).toMatchObject({
      track: { id: trackIds[0], title: "First" },
      root: { id: desiredRoot, label: "Desired FLAC" },
      audioGoal: flac,
      tracks: { total: 2, unmapped: 2 },
      activeJobId: null,
      access: { canAcquire: true, reason: null },
    });
    expect(JSON.stringify(review)).not.toContain(folder);
    const response = await confirm(review);
    expect(response.statusCode, response.body).toBe(202);
    const queued = musicRenditionDesiredAcquisitionQueuedSchema.parse(response.json());
    expect(queued).toMatchObject({ target: target(), trackId: trackIds[0], disposition: "queued" });
    const { jobs } = await inventory();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      id: queued.jobId,
      type: "music.rendition.desired.acquire",
      status: "queued",
      resource_ref: `music-rendition-desired:${representationId}`,
    });
    expect(JSON.parse(jobs[0]!.payload)).toEqual({
      version: 2,
      actorUserId,
      target: target(),
      trackId: trackIds[0],
      expectedPreparedRevision: review.preparedRevision,
      expectedDesiredRevision: review.desiredRevision,
    });
    const held = await acquisition(trackIds[1]);
    expect(held.activeJobId).toBe(queued.jobId);
    expect(held.access).toEqual({
      canAcquire: false,
      reason: "A desired acquisition for this slot is already queued",
      reasonMessage: { key: "successMessage.desired.musicQueued", params: {} },
    });
    expect((await confirm(review)).statusCode).toBe(409);
    expect((await confirm(held)).statusCode).toBe(409);
    expect((await inventory()).jobs).toHaveLength(1);
    expect(runtime.soulseek.acquireDesiredRendition).not.toHaveBeenCalled();
  });

  it("refuses a different track, non-admin and Observe confirmations without a job", async () => {
    await saveDesiredRoot();
    const review = await acquisition();
    const before = await inventory();
    expect((await confirm(review, { trackId: trackIds[1] })).statusCode).toBe(409);
    expect((await confirm(review, {}, viewerHeaders)).statusCode).toBe(403);
    await runtime.mode.setObserve(true);
    const observed = await acquisition();
    expect(observed.access).toEqual({
      canAcquire: false,
      reason: "Music acquisition is disabled in the current runtime mode",
      reasonMessage: { key: "successMessage.desired.musicAcquisitionDenied", params: {} },
    });
    // Observe denies the mutating request before any reviewed token can be compared.
    expect((await confirm(observed)).statusCode).toBe(503);
    expect((await confirm(review)).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    expect((await confirm(observed)).statusCode).toBe(409);
    expect(await inventory()).toEqual(before);
  });

  it("answers unknown tracks with 404 and viewers with 403", async () => {
    const missing = await app.inject({
      url: `${base()}/desired-acquisition-review?editionId=${editionId}&trackId=${randomUUID()}`,
      headers,
    });
    expect(missing.statusCode).toBe(404);
    for (const path of ["desired-acquisition-review", "desired-settings"]) {
      const foreign = await app.inject({
        url: `${base()}/${path}?editionId=${randomUUID()}`,
        headers,
      });
      expect(foreign.statusCode, `${path}: ${foreign.body}`).toBe(404);
    }
    const viewer = await app.inject({
      url: `${base()}/desired-settings?editionId=${editionId}`,
      headers: viewerHeaders,
    });
    expect(viewer.statusCode).toBe(403);
  });
});

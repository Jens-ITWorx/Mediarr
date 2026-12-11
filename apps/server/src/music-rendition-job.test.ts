import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import {
  AcquisitionExclusionRepository,
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { EventLog, JobEngine, type JobContext } from "@mediarr/jobs";
import { mintTestCapability } from "@mediarr/effects/testing";
import { captureMusicRenditionBinding } from "@mediarr/soulseek";
import {
  enqueueMusicRenditionAcquisition,
  executeMusicRenditionAcquisition,
  type MusicRenditionAcquisitionRuntime,
} from "./services/musicRenditionAcquisition.js";

describe("internal durable Music rendition jobs", () => {
  let ctx: TestDbContext, db: Db, actorUserId: string;
  let targets: { albumIdentityId: string; editionId: string; representationId: string }[];
  let engine: JobEngine, runtime: MusicRenditionAcquisitionRuntime;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    db = ctx.handle.db;
    actorUserId = randomUUID();
    const now = new Date().toISOString();
    await db
      .insertInto("users")
      .values({
        id: actorUserId,
        username: "job-fixture",
        password_hash: "not-login",
        role: "admin",
        disabled_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Durable artist" });
    const album = await music.addAlbum(artist, {
      title: "Durable album",
      tracks: [{ disc: 1, track: 1, title: "First" }],
    });
    const roots: string[] = [];
    for (const codec of ["flac", "mp3"])
      roots.push(
        await new RootFolderRepository(db).create({
          domain: "music",
          label: codec,
          path: `/disposable/${codec}`,
        })
      );
    const slots = ["flac", "mp3"].map((codec, i) => ({
      key: codec,
      label: codec,
      rootFolderId: roots[i]!,
      qualityProfileId: null,
      clientTag: `music-${codec}`,
      required: true,
      audioTarget: {
        version: 1 as const,
        tier: codec === "flac" ? ("lossless" as const) : ("lossy" as const),
        codec,
      },
    }));
    const profile = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Both",
      slots,
    });
    targets = [];
    for (const slot of slots) {
      const representationId = randomUUID();
      targets.push({
        albumIdentityId: album.albumId,
        editionId: album.editionId,
        representationId,
      });
      await db
        .insertInto("music_representations")
        .values({
          id: representationId,
          edition_id: album.editionId,
          profile_id: profile,
          root_folder_id: slot.rootFolderId,
          slot_key: slot.key,
          audio_target: JSON.stringify(slot.audioTarget),
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: now,
        })
        .execute();
    }
    await new PolicyRepository(db).setFields(
      { scopeType: "representation", scopeId: targets[1]!.representationId },
      { minFormatTier: "lossy" }
    );
    engine = new JobEngine(db, { pollMs: 10, maxConcurrent: 2 });
    runtime = {
      engine,
      events: { publishCommitted: vi.fn(async () => {}) },
      authorizeDatabaseMutation: vi.fn(async (connection) => {
        await connection.selectFrom("users").select("id").where("id", "=", actorUserId).execute();
        return mintTestCapability("DB_MUTATE", "music.rendition.acquire");
      }),
      authorizeAcquisition: vi.fn(async (connection) => {
        // SQL on the supplied connection detects accidental base-pool reads in a writer transaction.
        await connection.selectFrom("users").select("id").where("id", "=", actorUserId).execute();
        return mintTestCapability("ACQUISITION", "music.rendition.acquire");
      }),
      soulseek: {
        acquireRendition: vi.fn(
          async (
            input: Parameters<MusicRenditionAcquisitionRuntime["soulseek"]["acquireRendition"]>[0]
          ) => {
            await input.assertActive();
            await db.transaction().execute(async (trx) => {
              await input.assertActive(trx);
              expect(await input.authorizeDownload(trx)).not.toBeNull();
            });
            return {
              status: "partial" as const,
              reason: null,
              fulfilledTracks: 1,
              winnerUsername: "fixture",
            };
          }
        ),
      },
    };
  });
  afterEach(async () => {
    await engine.stop();
    await ctx.cleanup();
    vi.restoreAllMocks();
  });
  async function payload(i = 0) {
    const target = targets[i]!;
    return {
      version: 1 as const,
      actorUserId,
      target,
      expectedBindingRevision: (await captureMusicRenditionBinding(db, target)).revision,
    };
  }
  async function running(input: Awaited<ReturnType<typeof payload>>) {
    const queued = await enqueueMusicRenditionAcquisition(db, runtime, input, "job-correlation");
    await db
      .updateTable("jobs")
      .set({
        status: "running",
        worker_id: "fixture",
        lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
      .where("id", "=", queued.id)
      .execute();
    return {
      jobId: queued.id,
      correlationId: queued.correlationId,
      payload: input,
      signal: new AbortController().signal,
      assertActive: vi.fn(async () => {}),
      setPhase: vi.fn(async () => {}),
      setProgress: vi.fn(async () => {}),
      enqueueChild: vi.fn(async () => "unused"),
    } satisfies JobContext;
  }
  async function retainDesiredSettings() {
    const row = await db
      .selectFrom("music_representations")
      .selectAll()
      .where("id", "=", targets[0]!.representationId)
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
  }
  it("does not admit a legacy recipe that ignores retained desired settings", async () => {
    const input = await payload();
    await retainDesiredSettings();
    await expect(
      enqueueMusicRenditionAcquisition(db, runtime, input, "desired-review")
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("events").selectAll().execute()).toEqual([]);
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
  });
  it("does not execute a retained legacy job after desired settings appear", async () => {
    const input = await payload();
    const job = await running(input);
    await retainDesiredSettings();
    const before = await db.selectFrom("jobs").selectAll().execute();
    await expect(executeMusicRenditionAcquisition(db, runtime, job)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(before);
  });
  it("atomically queues a reviewed slot and reuses its exact payload, independently of its sibling", async () => {
    const input = await payload();
    const [first, again] = await Promise.all([
      enqueueMusicRenditionAcquisition(db, runtime, input, "first-correlation"),
      enqueueMusicRenditionAcquisition(db, runtime, input, "second-correlation"),
    ]);
    expect(first.disposition).toBe("queued");
    expect(again.disposition).toBe("reused");
    expect(again.id).toBe(first.id);
    expect(again.correlationId).toBe("first-correlation");
    const sibling = await enqueueMusicRenditionAcquisition(
      db,
      runtime,
      await payload(1),
      "sibling"
    );
    expect(sibling.id).not.toBe(first.id);
    expect(await db.selectFrom("jobs").selectAll().execute()).toHaveLength(2);
    const events = await db.selectFrom("events").selectAll().execute();
    expect(events).toHaveLength(2);
    expect(runtime.events.publishCommitted).toHaveBeenCalledTimes(2);
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
    expect(await db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });
  it.each(["actor", "revision", "resource", "key", "oversize"])(
    "refuses %s drift on idempotent reuse",
    async (kind) => {
      const input = await payload();
      const queued = await enqueueMusicRenditionAcquisition(db, runtime, input, "first");
      const other = { ...input };
      if (kind === "actor") {
        other.actorUserId = randomUUID();
        await db
          .insertInto("users")
          .values({
            id: other.actorUserId,
            username: "other",
            role: "admin",
            password_hash: "not-login",
            disabled_at: null,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          })
          .execute();
      }
      if (kind === "revision") other.expectedBindingRevision = "b".repeat(64);
      if (kind === "resource")
        await db
          .updateTable("jobs")
          .set({ resource_ref: "album:wrong" })
          .where("id", "=", queued.id)
          .execute();
      if (kind === "key")
        await db
          .updateTable("jobs")
          .set({ idempotency_key: "alternate" })
          .where("id", "=", queued.id)
          .execute();
      if (kind === "oversize")
        await db
          .updateTable("jobs")
          .set({ payload: "x".repeat(4097) })
          .where("id", "=", queued.id)
          .execute();
      await expect(enqueueMusicRenditionAcquisition(db, runtime, other, "retry")).rejects.toThrow();
      expect(await db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
      expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(1);
    }
  );
  it.each([
    "user",
    "disabled",
    "Observe",
    "acquisition-denied",
    "global",
    "domain",
    "item",
    "slot",
  ])("refuses %s before admitting a job or audit", async (kind) => {
    const input = await payload();
    if (kind === "user") await db.updateTable("users").set({ role: "user" }).execute();
    if (kind === "disabled")
      await db.updateTable("users").set({ disabled_at: new Date().toISOString() }).execute();
    if (kind === "Observe") runtime.authorizeDatabaseMutation = async () => null;
    if (kind === "acquisition-denied") runtime.authorizeAcquisition = async () => null;
    if (["global", "domain", "item", "slot"].includes(kind))
      await new AcquisitionExclusionRepository(db).record({
        scopeType: kind === "slot" ? "representation" : (kind as "global" | "domain" | "item"),
        domain: kind === "global" ? null : "music",
        resourceRef: ["item", "slot"].includes(kind)
          ? `album:${input.target.albumIdentityId}`
          : null,
        ...(kind === "slot" ? { representationSlot: "flac" } : {}),
        reason: "operator",
        title: "Operator exclusion",
      });
    await expect(enqueueMusicRenditionAcquisition(db, runtime, input, "refused")).rejects.toThrow();
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("events").selectAll().execute()).toEqual([]);
  });
  it("rolls job and audit back when current actor authority changes after audit append", async () => {
    const input = await payload();
    const original = EventLog.prototype.append;
    const append = vi.spyOn(EventLog.prototype, "append");
    append.mockImplementation(async function (
      this: EventLog,
      ...args: Parameters<EventLog["append"]>
    ) {
      const event = await original.apply(this, args);
      // The transaction connection is captured from the mutation authorization immediately before append.
      const calls = vi.mocked(runtime.authorizeDatabaseMutation).mock.calls;
      await calls
        .at(-1)![0]
        .updateTable("users")
        .set({ role: "user" })
        .where("id", "=", actorUserId)
        .execute();
      return event;
    });
    await expect(
      enqueueMusicRenditionAcquisition(db, runtime, input, "late-revoke")
    ).rejects.toThrow();
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("events").selectAll().execute()).toEqual([]);
    expect(runtime.events.publishCommitted).not.toHaveBeenCalled();
  });
  it.each([
    "context-payload",
    "correlation",
    "cancel",
    "expired",
    "stored-payload",
    "resource",
    "no-fence",
    "actor",
    "slot-exclusion",
  ])("refuses %s on execution before the consumer", async (kind) => {
    const input = await payload();
    const job: JobContext = await running(input);
    if (kind === "context-payload") job.payload = { ...input, unexpected: true };
    if (kind === "correlation") job.correlationId = "wrong";
    if (kind === "cancel") await db.updateTable("jobs").set({ cancel_requested: 1 }).execute();
    if (kind === "expired")
      await db
        .updateTable("jobs")
        .set({ lease_expires_at: new Date(0).toISOString() })
        .execute();
    if (kind === "stored-payload")
      await db
        .updateTable("jobs")
        .set({ payload: JSON.stringify({ ...input, expectedBindingRevision: "b".repeat(64) }) })
        .execute();
    if (kind === "resource")
      await db.updateTable("jobs").set({ resource_ref: "album:wrong" }).execute();
    if (kind === "no-fence") delete job.assertActive;
    if (kind === "actor") await db.updateTable("users").set({ role: "user" }).execute();
    if (kind === "slot-exclusion")
      await new AcquisitionExclusionRepository(db).record({
        scopeType: "representation",
        domain: "music",
        resourceRef: `album:${input.target.albumIdentityId}`,
        representationSlot: "flac",
        title: "Operator exclusion",
        reason: "operator",
      });
    await expect(executeMusicRenditionAcquisition(db, runtime, job)).rejects.toThrow();
    expect(runtime.soulseek.acquireRendition).not.toHaveBeenCalled();
  });
  it("executes with the real engine lease and writes scoped durable feedback without activating slots", async () => {
    engine.registerHandler("music.rendition.acquire", (job) =>
      executeMusicRenditionAcquisition(db, runtime, job)
    );
    const input = await payload();
    const queued = await enqueueMusicRenditionAcquisition(db, runtime, input, "actual-worker");
    await engine.start();
    await vi.waitFor(
      async () => {
        const row = await db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", queued.id)
          .executeTakeFirstOrThrow();
        expect(row.status, row.error ?? "").toBe("succeeded");
        expect(JSON.parse(row.result!)).toMatchObject({ status: "partial", fulfilledTracks: 1 });
      },
      { timeout: 10_000, interval: 25 }
    );
    expect(runtime.soulseek.acquireRendition).toHaveBeenCalledTimes(1);
    // events have no insertion order of their own (the type index may serve this read), so compare the set
    expect((await db.selectFrom("events").select("type").execute()).map((row) => row.type).sort()).toEqual([
      "music.rendition.partial",
      "music.rendition.queued",
    ]);
    expect(
      (await db.selectFrom("music_representations").select("status").execute()).every(
        (row) => row.status === "prepared"
      )
    ).toBe(true);
  });
  it("rechecks the persisted job after asynchronous authority validation before dispatch", async () => {
    const job = await running(await payload());
    let dispatches = 0,
      armed = false,
      changed = false;
    const authorize = runtime.authorizeDatabaseMutation;
    runtime.authorizeDatabaseMutation = async (connection, operation) => {
      const grant = await authorize(connection, operation);
      if (armed && !changed) {
        changed = true;
        await connection
          .updateTable("jobs")
          .set({ resource_ref: "album:changed" })
          .where("id", "=", job.jobId)
          .execute();
      }
      return grant;
    };
    runtime.soulseek.acquireRendition = async (input) => {
      armed = true;
      await input.assertActive();
      dispatches++;
      return { status: "no-winner", reason: null, fulfilledTracks: 0, winnerUsername: null };
    };
    await expect(executeMusicRenditionAcquisition(db, runtime, job)).rejects.toThrow();
    expect(changed).toBe(true);
    expect(dispatches).toBe(0);
  });
});

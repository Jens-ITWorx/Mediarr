import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { EventLog, JobEngine } from "@mediarr/jobs";
import type { JobContext } from "@mediarr/jobs";
import {
  captureMusicDesiredRenditionBinding,
  captureMusicRenditionBinding,
} from "@mediarr/soulseek";
import {
  executeMusicRenditionDesiredAcquisition,
  enqueueMusicRenditionDesiredAcquisition,
  musicRenditionDesiredAcquisitionPayload,
  type MusicRenditionDesiredAcquisitionRuntime,
} from "./musicRenditionDesiredAcquisition.js";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "@mediarr/soulseek";

const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };

describe.each(await testDialects())(
  "desired rendition acquisition admission [$name]",
  ({ name, create }) => {
    let ctx: TestDbContext;
    let db: Db;
    let actorUserId: string;
    let target: { albumIdentityId: string; editionId: string; representationId: string };
    let trackIds: string[];
    let published: unknown[];
    let runtime: MusicRenditionDesiredAcquisitionRuntime;

    beforeEach(async () => {
      ctx = await create();
      db = ctx.handle.db;
      const now = new Date().toISOString();
      actorUserId = randomUUID();
      await db
        .insertInto("users")
        .values({
          id: actorUserId,
          username: `desired-acquire-${name}`,
          password_hash: "fixture-only",
          role: "admin",
          disabled_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      const music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: `Desired acquire ${name}` });
      const album = await music.addAlbum(artistId, {
        title: `Desired acquire album ${name}`,
        releaseYear: 2024,
        tracks: [
          { disc: 1, track: 1, title: "One", durationSeconds: 60 },
          { disc: 1, track: 2, title: "Two", durationSeconds: 90 },
        ],
      });
      target = {
        albumIdentityId: album.albumId,
        editionId: album.editionId,
        representationId: randomUUID(),
      };
      trackIds = await db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", target.editionId)
        .orderBy("track_number")
        .execute()
        .then((rows) => rows.map((row) => row.id));
      const roots = new RootFolderRepository(db);
      const preparedRoot = await roots.create({
        domain: "music",
        path: `/synthetic/desired-acquire-prepared-${name}`,
        label: "Prepared",
      });
      const desiredRoot = await roots.create({
        domain: "music",
        path: `/synthetic/desired-acquire-target-${name}`,
        label: "Desired",
      });
      const profiles = new RepresentationProfileRepository(db);
      const slot = (rootFolderId: string, audioTarget: typeof flac | typeof mp3) => [
        {
          key: "primary",
          label: "Primary",
          qualityProfileId: null,
          rootFolderId,
          clientTag: "music-primary",
          required: true,
          audioTarget,
        },
      ];
      const preparedProfile = await profiles.create({
        domain: "music",
        name: `Prepared profile ${name}`,
        slots: slot(preparedRoot, flac),
      });
      const desiredProfile = await profiles.create({
        domain: "music",
        name: `Desired profile ${name}`,
        slots: slot(desiredRoot, mp3),
      });
      await db
        .insertInto("music_representations")
        .values({
          id: target.representationId,
          edition_id: target.editionId,
          slot_key: "primary",
          profile_id: preparedProfile,
          root_folder_id: preparedRoot,
          audio_target: JSON.stringify(flac),
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: now,
        })
        .execute();
      const assignment = await readMusicRenditionDesiredAssignment(db, target);
      await saveMusicRenditionDesiredAssignment(
        db,
        target,
        {
          expectedRevision: assignment.revision,
          assignment: { profileId: desiredProfile, rootFolderId: desiredRoot, audioTarget: mp3 },
        },
        async () => {}
      );
      await new PolicyRepository(db).setFields(
        { scopeType: "library", scopeId: desiredRoot },
        { minFormatTier: "lossy" }
      );
      published = [];
      const engine = new JobEngine(db);
      runtime = {
        authorizeDatabaseMutation: async () =>
          mintTestCapability("DB_MUTATE", "music.rendition.desired.acquire"),
        authorizeAcquisition: async () =>
          mintTestCapability("ACQUISITION", "music.rendition.desired.acquire"),
        soulseek: {
          acquireDesiredRendition: vi.fn(),
          verifyDesiredRenditionAcquisition: vi.fn(),
        } as unknown as MusicRenditionDesiredAcquisitionRuntime["soulseek"],
        engine,
        events: {
          publishCommitted: async (event) => {
            published.push(event);
          },
        },
      };
    });

    afterEach(async () => ctx.cleanup());

    async function payload(trackId = trackIds[0]!) {
      const prepared = await captureMusicRenditionBinding(db, target);
      const track = prepared.tracks.find((item) => item.id === trackId)!;
      const desired = await captureMusicDesiredRenditionBinding(db, {
        target,
        preparedBinding: prepared,
        track,
      });
      return {
        version: 2 as const,
        actorUserId,
        target,
        trackId,
        expectedPreparedRevision: prepared.revision,
        expectedDesiredRevision: desired.revision,
      };
    }

    it("admits only the exact current desired track into a distinct durable v2 job", async () => {
      const input = await payload();
      const result = await enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "corr-1");
      expect(result).toMatchObject({ disposition: "queued", correlationId: "corr-1" });
      const row = await db
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", result.id)
        .executeTakeFirstOrThrow();
      expect(row.type).toBe("music.rendition.desired.acquire");
      expect(row.resource_ref).toBe(`music-rendition-desired:${target.representationId}`);
      expect(JSON.parse(row.payload!)).toEqual(
        musicRenditionDesiredAcquisitionPayload.parse(input)
      );
      expect(row.idempotency_key).toContain(input.trackId);
      expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(1);
      expect(published).toHaveLength(1);
      expect(published[0]).toMatchObject({
        type: "music.rendition.desired.queued",
        jobId: result.id,
        correlationId: "corr-1",
      });
      expect(await db.selectFrom("music_representation_files").selectAll().execute()).toEqual([]);
    });

    async function runningJob(input: Awaited<ReturnType<typeof payload>>) {
      const admitted = await enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "execute");
      const leaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
      await db
        .updateTable("jobs")
        .set({ status: "running", lease_expires_at: leaseExpiresAt, execution_generation: 1 })
        .where("id", "=", admitted.id)
        .execute();
      let generation = 1;
      const context: JobContext = {
        jobId: admitted.id,
        correlationId: admitted.correlationId,
        payload: input,
        signal: new AbortController().signal,
        assertActive: async () => {
          if (generation !== 1) throw new Error("stale execution generation");
        },
        setProgress: async () => {},
        setPhase: async () => {},
        enqueueChild: async () => randomUUID(),
      };
      return { id: admitted.id, input, context, changeGeneration: () => (generation = 2) };
    }

    function installAcquirer(result: {
      status: "fulfilled" | "blocked";
      reason: string | null;
      fulfilledTracks: number;
      winnerUsername: string | null;
      transferId: string | null;
    }) {
      runtime.soulseek = {
        acquireDesiredRendition: vi.fn(async () => result),
        verifyDesiredRenditionAcquisition: async () => true,
      } as MusicRenditionDesiredAcquisitionRuntime["soulseek"];
      runtime.soulseek.verifyDesiredRenditionAcquisition = vi.fn(async () => true);
    }

    it("executes the immutable admitted payload and accepts fulfilled only with its exact import proof", async () => {
      const input = await payload();
      const running = await runningJob(input);
      const transferId = randomUUID();
      installAcquirer({
        status: "fulfilled",
        reason: null,
        fulfilledTracks: 1,
        winnerUsername: "synthetic-peer",
        transferId,
      });
      const result = await executeMusicRenditionDesiredAcquisition(db, runtime, running.context);
      expect(result).toMatchObject({
        status: "fulfilled",
        fulfilledTracks: 1,
        transferId,
        executionProof: {
          version: 1,
          transferId,
          trackId: input.trackId,
          preparedRevision: input.expectedPreparedRevision,
          desiredRevision: input.expectedDesiredRevision,
        },
      });
      expect(runtime.soulseek.acquireDesiredRendition).toHaveBeenCalledWith(
        expect.objectContaining({
          target: input.target,
          trackId: input.trackId,
          expectedPreparedRevision: input.expectedPreparedRevision,
          expectedDesiredRevision: input.expectedDesiredRevision,
          executionJobId: running.id,
          executionOwnerId: `job:${running.id}`,
        })
      );
      expect(runtime.soulseek.verifyDesiredRenditionAcquisition).toHaveBeenCalledWith(
        expect.objectContaining({
          target: input.target,
          trackId: input.trackId,
          expectedPreparedRevision: input.expectedPreparedRevision,
          expectedDesiredRevision: input.expectedDesiredRevision,
          executionJobId: running.id,
          transferId,
        }),
        expect.anything()
      );
    });

    it("does not accept fulfilledTracks without a transfer and original import receipt proof", async () => {
      const running = await runningJob(await payload());
      installAcquirer({
        status: "fulfilled",
        reason: null,
        fulfilledTracks: 1,
        winnerUsername: null,
        transferId: null,
      });
      runtime.soulseek.verifyDesiredRenditionAcquisition = vi.fn(async () => false);
      await expect(
        executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });
    it("refuses a valid transfer ID when original receipt verification fails", async () => {
      const running = await runningJob(await payload());
      installAcquirer({
        status: "fulfilled",
        reason: null,
        fulfilledTracks: 1,
        winnerUsername: null,
        transferId: randomUUID(),
      });
      runtime.soulseek.verifyDesiredRenditionAcquisition = async () => false;
      await expect(
        executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(1);
    });
    it.each(["abort", "lease"])(
      "does not publish fulfillment after %s during receipt verification",
      async (kind) => {
        const running = await runningJob(await payload());
        const controller = new AbortController();
        running.context.signal = controller.signal;
        installAcquirer({
          status: "fulfilled",
          reason: null,
          fulfilledTracks: 1,
          winnerUsername: null,
          transferId: randomUUID(),
        });
        runtime.soulseek.verifyDesiredRenditionAcquisition = async (_input, connection) => {
          if (kind === "abort") controller.abort();
          else
            await connection!
              .updateTable("jobs")
              .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
              .where("id", "=", running.id)
              .execute();
          return true;
        };
        await expect(
          executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(1);
      }
    );

    it.each(["abort", "lease"])(
      "rolls back fulfillment after %s during final event append",
      async (kind) => {
        const running = await runningJob(await payload());
        const controller = new AbortController();
        running.context.signal = controller.signal;
        installAcquirer({
          status: "fulfilled",
          reason: null,
          fulfilledTracks: 1,
          winnerUsername: null,
          transferId: randomUUID(),
        });
        let proofConnection: Db | undefined;
        runtime.soulseek.verifyDesiredRenditionAcquisition = async (_input, connection) => {
          proofConnection = connection;
          return true;
        };
        const append = EventLog.prototype.append;
        const spy = vi.spyOn(EventLog.prototype, "append").mockImplementation(async function (
          this: EventLog,
          ...args
        ) {
          const event = await append.apply(this, args);
          if (kind === "abort") controller.abort();
          else
            await proofConnection!
              .updateTable("jobs")
              .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
              .where("id", "=", running.id)
              .execute();
          return event;
        });
        try {
          await expect(
            executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
          ).rejects.toMatchObject({ code: "CONFLICT" });
          expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(1);
          expect(published).toHaveLength(1);
        } finally {
          spy.mockRestore();
        }
      }
    );

    it("rechecks cancellation, current authorization, and the unique active job after callbacks", async () => {
      const running = await runningJob(await payload());
      installAcquirer({
        status: "blocked",
        reason: "pending",
        fulfilledTracks: 0,
        winnerUsername: null,
        transferId: null,
      });
      const authorize = runtime.authorizeAcquisition;
      runtime.authorizeAcquisition = async (trx) => {
        await trx
          .updateTable("jobs")
          .set({ cancel_requested: 1 })
          .where("id", "=", running.id)
          .execute();
        return authorize(trx);
      };
      await expect(
        executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("detects callback-time generation drift before accepting a terminal result", async () => {
      const running = await runningJob(await payload());
      installAcquirer({
        status: "fulfilled",
        reason: null,
        fulfilledTracks: 1,
        winnerUsername: null,
        transferId: randomUUID(),
      });
      runtime.soulseek.acquireDesiredRendition = vi.fn(async () => {
        running.changeGeneration();
        return {
          status: "fulfilled" as const,
          reason: null,
          fulfilledTracks: 1,
          winnerUsername: null,
          transferId: randomUUID(),
        };
      });
      await expect(
        executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
      ).rejects.toThrow("stale execution generation");
      expect(runtime.soulseek.verifyDesiredRenditionAcquisition).not.toHaveBeenCalled();
    });

    it("rechecks desired-slot exclusions after authorization callbacks", async () => {
      const running = await runningJob(await payload());
      installAcquirer({
        status: "blocked",
        reason: "pending",
        fulfilledTracks: 0,
        winnerUsername: null,
        transferId: null,
      });
      const authorize = runtime.authorizeAcquisition;
      let calls = 0;
      runtime.authorizeAcquisition = async (trx) => {
        if (++calls === 2)
          await new (await import("@mediarr/domain")).AcquisitionExclusionRepository(trx).record({
            scopeType: "representation",
            domain: "music",
            resourceRef: `album:${target.albumIdentityId}`,
            representationSlot: "primary",
            reason: "operator",
            title: "Changed while executing",
          });
        return authorize(trx);
      };
      await expect(
        executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("does not recapture current desired state when resuming its own completed mapping", async () => {
      const input = await payload();
      const running = await runningJob(input);
      const assets = new FileAssetRepository(db);
      const asset = await assets.upsertByPath({
        path: `/synthetic/own-completed-${name}.mp3`,
        sizeBytes: 32,
      });
      await db
        .insertInto("music_representation_files")
        .values({
          representation_id: target.representationId,
          edition_id: target.editionId,
          track_id: input.trackId,
          file_asset_id: asset.id,
        })
        .execute();
      installAcquirer({
        status: "fulfilled",
        reason: null,
        fulfilledTracks: 1,
        winnerUsername: "synthetic-peer",
        transferId: randomUUID(),
      });
      await expect(
        executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
      ).resolves.toMatchObject({ status: "fulfilled" });
    });

    it("reuses the exact active intent without publishing a second event", async () => {
      const input = await payload();
      const first = await enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "corr-first");
      const second = await enqueueMusicRenditionDesiredAcquisition(
        db,
        runtime,
        input,
        "corr-second"
      );
      expect(second).toEqual({ ...first, disposition: "reused" });
      expect(await db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
      expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(1);
      expect(published).toHaveLength(1);
    });
    it("rejects a user disabled by the final execution authority callback", async () => {
      const running = await runningJob(await payload());
      installAcquirer({
        status: "blocked",
        reason: null,
        fulfilledTracks: 0,
        winnerUsername: null,
        transferId: null,
      });
      let calls = 0;
      running.context.assertActive = async (trx) => {
        if (++calls === 2)
          await (trx ?? db)
            .updateTable("users")
            .set({ disabled_at: new Date().toISOString() })
            .where("id", "=", actorUserId)
            .execute();
      };
      await expect(
        executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
      ).rejects.toThrow();
      expect(runtime.soulseek.acquireDesiredRendition).not.toHaveBeenCalled();
    });
    it("retains the exact result validated before a proof callback mutates its caller object", async () => {
      const running = await runningJob(await payload());
      const transferId = randomUUID();
      const result = {
        status: "fulfilled" as const,
        reason: null,
        fulfilledTracks: 1,
        winnerUsername: "synthetic-peer",
        transferId,
      };
      installAcquirer(result);
      runtime.soulseek.verifyDesiredRenditionAcquisition = async () => {
        result.transferId = randomUUID();
        result.fulfilledTracks = 99;
        return true;
      };
      expect(
        await executeMusicRenditionDesiredAcquisition(db, runtime, running.context)
      ).toMatchObject({ fulfilledTracks: 1, transferId, executionProof: { transferId } });
    });

    it("refuses a second active intent for the same representation", async () => {
      const first = await payload();
      await enqueueMusicRenditionDesiredAcquisition(db, runtime, first, "first");
      const second = await payload(trackIds[1]!);
      await expect(
        enqueueMusicRenditionDesiredAcquisition(db, runtime, second, "second")
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
    });

    it("rolls back when a callback installs an exclusion after initial admission", async () => {
      const input = await payload();
      const engine = runtime.engine;
      runtime.engine = {
        enqueueInTransaction: async (trx, ...args) => {
          const result = await engine.enqueueInTransaction(trx, ...args);
          await new (await import("@mediarr/domain")).AcquisitionExclusionRepository(trx).record({
            scopeType: "representation",
            domain: "music",
            resourceRef: `album:${target.albumIdentityId}`,
            representationSlot: "primary",
            title: "Changed during admission",
            reason: "operator",
          });
          return result;
        },
      };
      await expect(
        enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "changed")
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("events").selectAll().execute()).toEqual([]);
      expect(published).toEqual([]);
    });

    it("revalidates a reused job after authorization callbacks", async () => {
      const input = await payload();
      const first = await enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "first");
      let calls = 0;
      const authorize = runtime.authorizeAcquisition;
      runtime.authorizeAcquisition = async (trx) => {
        if (++calls === 3)
          await trx
            .updateTable("jobs")
            .set({ cancel_requested: 1 })
            .where("id", "=", first.id)
            .execute();
        return authorize(trx);
      };
      await expect(
        enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "again")
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        (
          await db
            .selectFrom("jobs")
            .select("cancel_requested")
            .where("id", "=", first.id)
            .executeTakeFirstOrThrow()
        ).cancel_requested
      ).toBe(0);
      expect(published).toHaveLength(1);
    });

    it("rejects stale revisions and caller supplied bindings", async () => {
      const input = await payload();
      await expect(
        enqueueMusicRenditionDesiredAcquisition(
          db,
          runtime,
          { ...input, expectedDesiredRevision: "f".repeat(64) },
          "corr-stale"
        )
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        enqueueMusicRenditionDesiredAcquisition(
          db,
          runtime,
          { ...input, preparedBinding: { forged: true }, desiredBinding: { forged: true } },
          "corr-forged"
        )
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    });

    it("does not let an engine callback rewrite the admitted target", async () => {
      const input = await payload();
      const engine = runtime.engine;
      runtime.engine = {
        enqueueInTransaction: async (trx, type, raw, options) => {
          const value = raw as typeof input;
          value.target.albumIdentityId = randomUUID();
          return engine.enqueueInTransaction(trx, type, raw, options);
        },
      };
      await expect(
        enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "mutated")
      ).rejects.toThrow();
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("events").selectAll().execute()).toEqual([]);
      expect(published).toEqual([]);
    });

    for (const reused of [false, true]) {
      it(`rolls back callback-inserted duplicates on the ${reused ? "reused" : "new"} path`, async () => {
        const input = await payload();
        const first = reused
          ? await enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "original")
          : null;
        const duplicate = async (trx: Db, id: string) => {
          const row = await trx
            .selectFrom("jobs")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          await trx
            .insertInto("jobs")
            .values({ ...row, id: randomUUID(), idempotency_key: randomUUID() })
            .execute();
        };
        if (first) {
          let calls = 0;
          const authorize = runtime.authorizeAcquisition;
          runtime.authorizeAcquisition = async (trx) => {
            if (++calls === 3) await duplicate(trx, first.id);
            return authorize(trx);
          };
        } else {
          const engine = runtime.engine;
          runtime.engine = {
            enqueueInTransaction: async (trx, ...args) => {
              const result = await engine.enqueueInTransaction(trx, ...args);
              await duplicate(trx, result.id);
              return result;
            },
          };
        }
        await expect(
          enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "duplicate")
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await db.selectFrom("jobs").selectAll().execute()).toHaveLength(reused ? 1 : 0);
        expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(reused ? 1 : 0);
        expect(published).toHaveLength(reused ? 1 : 0);
      });
    }

    it("refuses any mapping for a desired track, including a missing asset mapping", async () => {
      const input = await payload();
      const assets = new FileAssetRepository(db);
      const assetId = await assets.upsertByPath({
        path: `/synthetic/missing-${name}.flac`,
        sizeBytes: 512,
      });
      await assets.markMissing(assetId.id);
      await db
        .insertInto("music_representation_files")
        .values({
          representation_id: target.representationId,
          edition_id: target.editionId,
          track_id: input.trackId,
          file_asset_id: assetId.id,
        })
        .execute();
      await expect(
        enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "corr-mapped")
      ).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    });

    it("requires an enabled administrator and both mutation capabilities", async () => {
      const input = await payload();
      await db
        .updateTable("users")
        .set({ disabled_at: new Date().toISOString() })
        .where("id", "=", actorUserId)
        .execute();
      await expect(
        enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "corr-disabled")
      ).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await db
        .updateTable("users")
        .set({ disabled_at: null })
        .where("id", "=", actorUserId)
        .execute();
      runtime.authorizeAcquisition = async () => null;
      await expect(
        enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "corr-denied")
      ).rejects.toMatchObject({
        code: "EFFECT_DENIED",
      });
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    });

    it("refuses an acquisition exclusion on the selected desired slot", async () => {
      const input = await payload();
      await new (await import("@mediarr/domain")).AcquisitionExclusionRepository(db).record({
        scopeType: "representation",
        domain: "music",
        resourceRef: `album:${target.albumIdentityId}`,
        representationSlot: "primary",
        reason: "operator",
        title: "Blocked desired slot",
      });
      await expect(
        enqueueMusicRenditionDesiredAcquisition(db, runtime, input, "corr-excluded")
      ).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    });
  }
);

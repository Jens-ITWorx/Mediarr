import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import * as receiptAdmission from "./desired-receipt-admission.js";
import { SlskdClient } from "./client.js";
import { SlskdDownloadExecutor } from "./executor.js";
import { captureMusicRenditionBinding } from "./rendition-binding.js";
import { captureMusicDesiredRenditionBinding } from "./desired-rendition-binding.js";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "./rendition-desired-assignment.js";
import { parseDesiredRenditionTransferEnvelope } from "./desired-rendition-transfer-envelope.js";
import { SoulseekTransferManager } from "./transfer.js";
import type { PeerCandidate } from "./types.js";

describe.each(await testDialects())("desired transfer consumer [$name]", ({ create }) => {
  let ctx: TestDbContext, db: Db, temp: string;
  let binding: Awaited<ReturnType<typeof captureMusicRenditionBinding>>;
  let desired: Awaited<ReturnType<typeof captureMusicDesiredRenditionBinding>>;
  let albumId: string, dispatches: number, remoteState: string, remoteFiles: string[];
  let loseAcknowledgement: boolean, failPoll: boolean;
  let applicationReads: number;
  const jobId = randomUUID();
  const candidate: PeerCandidate = {
    id: "desired-peer",
    username: "desired-peer",
    online: true,
    hasFreeUploadSlot: true,
    uploadSpeed: 1000,
    queueLength: 0,
    folder: "@@/Album",
    files: [{ filename: "@@/Album/01 First track.mp3", sizeBytes: 123, extension: "mp3" }],
    totalSizeBytes: 123,
    audioFileCount: 1,
    observedAt: new Date().toISOString(),
  };
  const authority = (mutate = true) => ({
    assertActive: vi.fn(async () => {}),
    authorizeMutate: vi.fn(async () =>
      mutate ? mintTestCapability("DB_MUTATE", "music.rendition.transfer") : null
    ),
    authorizeDownload: vi.fn(async () =>
      mintTestCapability("ACQUISITION", "music.rendition.download")
    ),
  });
  const manager = () =>
    new SoulseekTransferManager(
      db,
      new SlskdDownloadExecutor(
        new SlskdClient(
          {
            request: async (url: string | URL, options?: { method?: string; body?: string }) => {
              const p = new URL(String(url)).pathname;
              let body: unknown = {};
              if (p === "/api/v0/application") {
                applicationReads++;
                body = { version: "0.26.0" };
              } else if (
                p === "/api/v0/transfers/downloads/batches" &&
                options?.method === "POST"
              ) {
                dispatches++;
                if (loseAcknowledgement) throw new Error("Synthetic lost acknowledgement");
                const request = JSON.parse(options.body ?? "{}") as { id: string };
                body = {
                  batch: { id: request.id, username: candidate.username, transfers: [] },
                  failures: [],
                };
              } else if (p.includes("/batches/")) {
                if (failPoll) throw new Error("Synthetic transport timeout");
                const id = p.split("/").pop();
                body = {
                  id,
                  transfers: remoteFiles.map((filename) => ({
                    filename,
                    state: remoteState === "completed" ? "Completed, Succeeded" : "InProgress",
                    bytesTransferred: 123,
                    size: 123,
                  })),
                };
              }
              const text = JSON.stringify(body);
              return {
                statusCode: 200,
                headers: {},
                body: Buffer.from(text),
                url: String(url),
                text: () => text,
                json: () => JSON.parse(text),
              };
            },
          } as never,
          { baseUrl: "http://slskd.local", getApiKey: async () => "key" }
        )
      )
    );

  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    temp = await mkdtemp(path.join(tmpdir(), "desired-transfer-"));
    dispatches = 0;
    applicationReads = 0;
    loseAcknowledgement = false;
    failPoll = false;
    remoteState = "queued";
    remoteFiles = candidate.files.map((f) => f.filename);
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Transfer artist" });
    const { albumId: id, editionId } = await music.addAlbum(artist, {
      title: "Transfer album",
      tracks: [
        { disc: 1, track: 1, title: "First track", durationSeconds: 60 },
        { disc: 1, track: 2, title: "Second track", durationSeconds: 90 },
      ],
    });
    albumId = id;
    const roots = new RootFolderRepository(db);
    const preparedRoot = await roots.create({
      domain: "music",
      path: path.join(temp, "prepared"),
      label: "Prepared",
    });
    const desiredRoot = await roots.create({
      domain: "music",
      path: path.join(temp, "desired"),
      label: "Desired",
    });
    const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
    const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
    const profiles = new RepresentationProfileRepository(db);
    const slots = (rootFolderId: string, audioTarget: typeof flac | typeof mp3) => [
      {
        key: "primary",
        label: "Primary",
        qualityProfileId: null,
        rootFolderId,
        clientTag: "music",
        required: true,
        audioTarget,
      },
    ];
    const preparedProfile = await profiles.create({
      domain: "music",
      name: "Prepared",
      slots: slots(preparedRoot, flac),
    });
    const desiredProfile = await profiles.create({
      domain: "music",
      name: "Desired",
      slots: slots(desiredRoot, mp3),
    });
    const representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: editionId,
        profile_id: preparedProfile,
        root_folder_id: preparedRoot,
        slot_key: "primary",
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
    const target = { albumIdentityId: albumId, editionId, representationId };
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
    binding = await captureMusicRenditionBinding(db, target);
    desired = await captureMusicDesiredRenditionBinding(db, {
      target,
      preparedBinding: binding,
      track: binding.tracks.find((track) => track.trackNumber === 1)!,
    });
  });
  afterEach(async () => {
    await ctx?.cleanup();
    if (temp) await rm(temp, { recursive: true, force: true });
  });

  const input = (overrides: Record<string, unknown> = {}) => ({
    resourceRef: `music-rendition-desired:${binding.representationId}`,
    albumIdentityId: albumId,
    candidate,
    binding,
    desiredBinding: desired,
    correlationId: `music-rendition-desired-job:${jobId}`,
    ...authority(),
    ...overrides,
  });

  it("persists strict v4 evidence and dispatches one exact desired track, then recovers its execution association", async () => {
    const id = await manager().startDesiredRendition(input());
    const row = await db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(dispatches, JSON.stringify({ state: row.state, error: row.error })).toBe(1);
    const envelope = parseDesiredRenditionTransferEnvelope(row.candidate);
    expect(envelope).toMatchObject({
      version: 4,
      binding,
      desiredBinding: desired,
      trackId: desired.track.id,
      policy: { requireLossless: false, allowUpgrade: false, preserveSource: true },
    });
    expect(row.resource_ref).toBe(`music-rendition-desired:${binding.representationId}`);
    expect(
      await manager().forDesiredRenditionExecution(jobId, {
        albumIdentityId: albumId,
        editionId: binding.editionId,
        representationId: binding.representationId,
        preparedRevision: binding.revision,
        desiredRevision: desired.revision,
        trackId: desired.track.id,
      })
    ).toMatchObject({
      id,
      binding,
      desiredBinding: desired,
      trackId: desired.track.id,
      state: "downloading",
      completedPath: null,
    });
    expect(await db.selectFrom("music_representation_files").selectAll().execute()).toEqual([]);
  });

  it("denies authority, rejects prepared/desired drift and refuses wrong or multi-track candidates", async () => {
    await expect(
      manager().startDesiredRendition(input({ authorizeMutate: async () => null }))
    ).rejects.toThrow();
    expect(dispatches).toBe(0);
    await expect(
      manager().startDesiredRendition(
        input({ resourceRef: `music-rendition:${binding.representationId}` })
      )
    ).rejects.toThrow();
    await expect(
      manager().startDesiredRendition(
        input({
          candidate: {
            ...candidate,
            files: [{ ...candidate.files[0]!, filename: "@@/Album/02 Second track.mp3" }],
          },
        })
      )
    ).rejects.toThrow();
    await expect(
      manager().startDesiredRendition(
        input({
          candidate: {
            ...candidate,
            files: [
              candidate.files[0]!,
              { ...candidate.files[0]!, filename: "@@/Album/02 Second track.mp3" },
            ],
            audioFileCount: 2,
          },
        })
      )
    ).rejects.toThrow();
    await expect(
      manager().startDesiredRendition(
        input({
          authorizeDownload: async (trx: Db) => {
            await trx
              .updateTable("root_folders")
              .set({ path: path.join(temp, "drifted-desired-root") })
              .where("id", "=", desired.root.id)
              .execute();
            return mintTestCapability("ACQUISITION", "music.rendition.download");
          },
        })
      )
    ).rejects.toThrow();
    expect(dispatches).toBe(0);
    await db
      .updateTable("music_representations")
      .set({ configuration_revision: "f".repeat(64) })
      .where("id", "=", binding.representationId)
      .execute();
    await expect(manager().startDesiredRendition(input())).rejects.toThrow();
    expect(dispatches).toBe(0);
  });

  it("keeps the original immutable caller scope across authority callbacks", async () => {
    const request = input();
    const original = request.resourceRef;
    request.authorizeMutate.mockImplementation(async () => {
      request.resourceRef = `music-rendition-desired:${randomUUID()}`;
      request.correlationId = `music-rendition-desired-job:${randomUUID()}`;
      return mintTestCapability("DB_MUTATE", "music.rendition.transfer");
    });
    await manager().startDesiredRendition(request);
    const rows = await db
      .selectFrom("soulseek_transfers")
      .select(["resource_ref", "correlation_id"])
      .execute();
    expect(rows).toEqual([
      { resource_ref: original, correlation_id: `music-rendition-desired-job:${jobId}` },
    ]);
  });

  it.each([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24])(
    "rechecks the queued row after authority callback %i",
    async (at) => {
      let callbacks = 0,
        tamperedBeforeDispatch = false;
      const request = input({
        authorizeMutate: async (trx: Db) => {
          if (++callbacks === at && trx.isTransaction && dispatches === 0) {
            const row = await trx
              .selectFrom("soulseek_transfers")
              .select("id")
              .where("state", "=", "queued")
              .executeTakeFirst();
            if (row) {
              await trx
                .updateTable("soulseek_transfers")
                .set({ correlation_id: `music-rendition-desired-job:${randomUUID()}` })
                .where("id", "=", row.id)
                .execute();
              tamperedBeforeDispatch = true;
            }
          }
          return mintTestCapability("DB_MUTATE", "music.rendition.transfer");
        },
      });
      await manager()
        .startDesiredRendition(request)
        .catch(() => undefined);
      if (tamperedBeforeDispatch) expect(dispatches).toBe(0);
    }
  );

  it("keeps a transient polling failure exclusive and resumes the same batch", async () => {
    const id = await manager().startDesiredRendition(input());
    failPoll = true;
    const importer = {
      importDesiredRenditionTransfer: vi.fn(),
      reconcileDesiredRenditionTransfer: vi.fn(async () => ({
        status: "needs_review" as const,
        fulfilled: [],
        rejected: [],
        reason: null,
      })),
    };
    await manager().pollDesiredRenditionOnce(id, importer, authority());
    await expect(
      manager().startDesiredRendition(
        input({ correlationId: `music-rendition-desired-job:${randomUUID()}` })
      )
    ).rejects.toThrow();
    expect(dispatches).toBe(1);
    failPoll = false;
    expect((await manager().pollDesiredRenditionOnce(id, importer, authority())).state).not.toBe(
      "needs_review"
    );
    expect(dispatches).toBe(1);
  });
  it.each(["imported", "failed"])(
    "does not treat a %s label without an original receipt as settled history",
    async (state) => {
      const id = await manager().startDesiredRendition(input());
      await db.updateTable("soulseek_transfers").set({ state }).where("id", "=", id).execute();
      await expect(
        manager().startDesiredRendition(
          input({ correlationId: `music-rendition-desired-job:${randomUUID()}` })
        )
      ).rejects.toThrow();
      expect(dispatches).toBe(1);
    }
  );

  it("refuses failed history inserted by the last admission callback", async () => {
    const id = await manager().startDesiredRendition(input());
    const previous = await db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    await db.deleteFrom("soulseek_transfers").where("id", "=", id).execute();
    let inserted = false;
    await expect(
      manager().startDesiredRendition(
        input({
          correlationId: `music-rendition-desired-job:${randomUUID()}`,
          authorizeDownload: async (trx: Db) => {
            if (!inserted) {
              await trx
                .insertInto("soulseek_transfers")
                .values({ ...previous, state: "failed" })
                .execute();
              inserted = true;
            }
            return mintTestCapability("ACQUISITION", "test.failed-history");
          },
        })
      )
    ).rejects.toThrow();
    expect(dispatches).toBe(1);
  });

  it.each(["abort", "lease"])(
    "does not POST after %s during final history verification",
    async (kind) => {
      const execution = { id: randomUUID() };
      await db
        .insertInto("jobs")
        .values({
          id: execution.id,
          type: "music.rendition.desired.acquire",
          resource_ref: input().resourceRef,
          payload: "{}",
          priority: 0,
          attempt: 0,
          max_attempts: 1,
          backoff_base_ms: 5000,
          run_at: new Date().toISOString(),
          queued_at: new Date().toISOString(),
          correlation_id: randomUUID(),
          cancel_requested: 0,
          status: "running",
          execution_generation: 1,
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        })
        .execute();
      const controller = new AbortController();
      let reads = 0;
      let injected = false;
      const verify = receiptAdmission.verifyDesiredReceiptAdmissions;
      const spy = vi
        .spyOn(receiptAdmission, "verifyDesiredReceiptAdmissions")
        .mockImplementation(async (trx, proofs) => {
          const valid = await verify(trx, proofs);
          reads++;
          if (applicationReads > 0 && !injected) {
            injected = true;
            if (kind === "abort") controller.abort();
            else
              await trx
                .updateTable("jobs")
                .set({ lease_expires_at: "2000-01-01T00:00:00.000Z" })
                .where("id", "=", execution.id)
                .execute();
          }
          return valid;
        });
      try {
        await manager().startDesiredRendition(
          input({
            correlationId: `music-rendition-desired-job:${execution.id}`,
            signal: controller.signal,
          })
        );
        expect(reads).toBeGreaterThanOrEqual(5);
        expect(injected).toBe(true);
        expect(dispatches).toBe(0);
      } finally {
        spy.mockRestore();
      }
    }
  );

  it("reconciles a lost enqueue acknowledgement without another POST", async () => {
    loseAcknowledgement = true;
    const id = await manager().startDesiredRendition(input());
    loseAcknowledgement = false;
    const importer = {
      importDesiredRenditionTransfer: vi.fn(),
      reconcileDesiredRenditionTransfer: vi.fn(async () => ({
        status: "needs_review" as const,
        fulfilled: [],
        rejected: [],
        reason: null,
      })),
    };
    expect((await manager().pollDesiredRenditionOnce(id, importer, authority())).state).not.toBe(
      "needs_review"
    );
    expect(dispatches).toBe(1);
  });
  it("rolls back a post-dispatch callback that changes the completed path", async () => {
    let changed = false;
    const request = input({
      authorizeMutate: async (trx: Db) => {
        if (dispatches === 1 && !changed && trx.isTransaction) {
          changed = true;
          await trx
            .updateTable("soulseek_transfers")
            .set({ completed_path: "outside/saved/batch" })
            .where("state", "=", "queued")
            .execute();
        }
        return mintTestCapability("DB_MUTATE", "music.rendition.transfer");
      },
    });
    const id = await manager().startDesiredRendition(request);
    expect(changed).toBe(true);
    expect(dispatches).toBe(1);
    expect(
      (
        await db
          .selectFrom("soulseek_transfers")
          .select("completed_path")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).completed_path
    ).toBeNull();
  });

  it("polls completed transport into the importer and uses receipt-only recovery without authority", async () => {
    const id = await manager().startDesiredRendition(input());
    remoteState = "completed";
    let imported = false;
    const fulfilled = () => [
      {
        trackId: desired.track.id,
        discNumber: 1,
        trackNumber: 1,
        title: "First track",
        file: "synthetic-proof",
        codec: "mp3",
        durationSeconds: 60,
        durationConfidence: 1,
      },
    ];
    const importer = {
      importDesiredRenditionTransfer: vi.fn(async () => {
        imported = true;
        return {
          status: "imported" as const,
          fulfilled: fulfilled(),
          rejected: [],
          reason: null,
        };
      }),
      reconcileDesiredRenditionTransfer: vi.fn(async () => ({
        status: imported ? ("imported" as const) : ("needs_review" as const),
        fulfilled: imported ? fulfilled() : [],
        rejected: [],
        reason: null,
      })),
    };
    const polled = await manager().pollDesiredRenditionOnce(id, importer, authority());
    expect(polled.state).toBe("imported");
    expect(importer.importDesiredRenditionTransfer).toHaveBeenCalledWith({ transferId: id });
    const receipt = await manager().pollDesiredRenditionOnce(id, importer, {
      assertActive: async () => {
        throw new Error("receipt must not request authority");
      },
      authorizeMutate: async () => {
        throw new Error("receipt must not request authority");
      },
    });
    expect(receipt.state).toBe("imported");
    expect(importer.reconcileDesiredRenditionTransfer).toHaveBeenCalledWith({ transferId: id });
  });
});

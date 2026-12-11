import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import type { FfprobeRunner } from "@mediarr/storage";
import { SlskdClient } from "./client.js";
import { SlskdDownloadExecutor } from "./executor.js";
import { SoulseekMusicImport } from "./import.js";
import { RemotePathMapper } from "@mediarr/storage";
import {
  SoulseekTransferManager,
  parseRenditionTransferEnvelope,
  type SoulseekRenditionImportInput,
  type SoulseekRenditionTransferInput,
} from "./transfer.js";
import type { PeerCandidate } from "./types.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { captureMusicImportBinding } from "./binding.js";
import { SoulseekAcquisition } from "./acquisition.js";
import { CandidateSnapshotStore } from "./snapshot.js";
import { readMusicQualityPolicy } from "./quality-policy.js";
import { captureMusicRenditionBinding } from "./rendition-binding.js";

/**
 * Full durable Soulseek transfer → import flow with restart-safety. Uses a fake SlskdClient (via a
 * fake HttpRequester) so we can drive transfer state; the IMPORT is the real journaled path.
 */
let ctx: TestDbContext;
let tmp: string;
let music: MusicRepository;
let transferFiles: Record<string, unknown[]> = {};
let downloadsRoot: string;
let lastBatchId = "";
let lastDestination = "";
let searchResponses: unknown[] = [];
let lastBatchFiles: { filename: string; size: number }[] = [];

const ffprobe: FfprobeRunner = async () =>
  JSON.stringify({
    format: { format_name: "flac", duration: "163" },
    streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
  });

/** minimal fake HttpRequester routing slskd endpoints. */
function fakeHttp() {
  return {
    request: async (rawUrl: string | URL, options?: { method?: string; body?: string }) => {
      const url = new URL(String(rawUrl));
      const p = url.pathname;
      const status = 200;
      let body: unknown = {};
      if (p === "/api/v0/application") body = { version: "0.26.0" };
      else if (p === "/api/v0/searches" && options?.method === "POST") body = { id: "disc-search" };
      else if (p === "/api/v0/searches/disc-search")
        body = { isComplete: true, responses: searchResponses };
      else if (p === "/api/v0/transfers/downloads/batches" && options?.method === "POST") {
        const request = JSON.parse(options.body ?? "{}") as {
          id: string;
          username: string;
          files: { filename: string; size: number }[];
          options: { destination: string };
        };
        lastBatchId = request.id;
        lastDestination = request.options.destination;
        lastBatchFiles = request.files;
        body = {
          batch: { id: request.id, username: request.username, transfers: [] },
          failures: [],
        };
      } else if (p.startsWith("/api/v0/transfers/downloads/batches/")) {
        const id = p.split("/").pop()!;
        body = { id, transfers: transferFiles[id] ?? [] };
      } else if (p.startsWith("/api/v0/transfers/downloads/")) {
        const username = decodeURIComponent(p.split("/").pop()!);
        body =
          options?.method === "POST"
            ? {}
            : { directories: [{ files: transferFiles[username] ?? [] }] };
      }
      const text = JSON.stringify(body);
      return {
        statusCode: status,
        headers: {},
        body: Buffer.from(text),
        url: String(rawUrl),
        text: () => text,
        json: () => JSON.parse(text),
      };
    },
  };
}

function candidate(username: string): PeerCandidate {
  return {
    id: username,
    username,
    online: true,
    hasFreeUploadSlot: true,
    uploadSpeed: 5_000_000,
    queueLength: 0,
    folder: "@@/DSotM",
    files: [{ filename: "@@/DSotM/01 Breathe.flac", sizeBytes: 30_000_000, extension: "flac" }],
    totalSizeBytes: 30_000_000,
    audioFileCount: 1,
    observedAt: new Date().toISOString(),
  };
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  music = new MusicRepository(ctx.handle.db);
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-sl-xfer-"));
  downloadsRoot = path.join(tmp, "downloads");
  transferFiles = {};
  lastBatchId = "";
  lastDestination = "";
  searchResponses = [];
  lastBatchFiles = [];
});

describe("separate guarded rendition transfers", () => {
  const authority = () => ({
    assertActive: vi.fn(async () => {}),
    authorizeMutate: vi.fn(async () => mintTestCapability("DB_MUTATE", "music.rendition.transfer")),
    authorizeDownload: vi.fn(async () =>
      mintTestCapability("ACQUISITION", "music.rendition.download")
    ),
  });
  async function renditions(partial = false) {
    const albumId = partial
      ? (
          await music.addAlbum(await music.createArtist({ name: "Partial artist" }), {
            title: "Partial album",
            tracks: [
              { disc: 1, track: 1, title: "Breathe", durationSeconds: 163 },
              { disc: 1, track: 2, title: "Second", durationSeconds: 163 },
            ],
          })
        ).albumId
      : await seed();
    const db = ctx.handle.db;
    const editionId = (await music.getAlbum(albumId))!.editions[0]!.id;
    if (partial) {
      // Force UUID order to differ from musical position; the v1 binding owns UUID order.
      for (const [trackNumber, id] of [
        [1, "ffffffff-ffff-4fff-8fff-ffffffffffff"],
        [2, "00000000-0000-4000-8000-000000000001"],
      ] as const)
        await db
          .updateTable("tracks")
          .set({ id })
          .where("album_edition_id", "=", editionId)
          .where("track_number", "=", trackNumber)
          .execute();
    }
    const roots = await Promise.all(
      ["flac", "mp3"].map((codec) =>
        new RootFolderRepository(db).create({
          domain: "music",
          path: path.join(tmp, codec),
          label: codec,
        })
      )
    );
    const goals = [
      { version: 1, tier: "lossless", codec: "flac" },
      { version: 1, tier: "lossy", codec: "mp3" },
    ] as const;
    const profileId = await new RepresentationProfileRepository(db).create({
      domain: "music",
      name: "Exact slots",
      slots: goals.map((audioTarget, index) => ({
        key: audioTarget.codec,
        label: audioTarget.codec,
        qualityProfileId: null,
        rootFolderId: roots[index]!,
        clientTag: `music-${audioTarget.codec}`,
        required: true,
        audioTarget,
      })),
    });
    const ids = [randomUUID(), randomUUID()];
    for (const [index, id] of ids.entries()) {
      await db
        .insertInto("music_representations")
        .values({
          id,
          edition_id: editionId,
          profile_id: profileId,
          root_folder_id: roots[index]!,
          slot_key: goals[index]!.codec,
          audio_target: JSON.stringify(goals[index]),
          configuration_revision: String(index + 1).repeat(64),
          status: "prepared",
          created_at: new Date().toISOString(),
        })
        .execute();
    }
    await new PolicyRepository(db).setFields(
      { scopeType: "representation", scopeId: ids[1]! },
      { minFormatTier: "lossy", renditionTarget: goals[1] }
    );
    if (partial)
      await new PolicyRepository(db).setFields(
        { scopeType: "entity", scopeId: albumId },
        { requireComplete: false }
      );
    return {
      albumId,
      profileId,
      bindings: await Promise.all(
        ids.map((representationId) =>
          captureMusicRenditionBinding(db, {
            albumIdentityId: albumId,
            editionId,
            representationId,
          })
        )
      ),
    };
  }
  const offered = (codec: string) => ({
    ...candidate(`peer-${codec}`),
    folder: `@@/${codec}`,
    files: [{ filename: `@@/${codec}/01 Breathe.${codec}`, sizeBytes: 100, extension: codec }],
    totalSizeBytes: 100,
  });
  const manager = () =>
    new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
  const review = () => ({
    status: "needs_review" as const,
    fulfilled: [],
    rejected: [],
    reason: "fixture importer holds; physical execution is not simulated",
  });
  async function change(
    kind: string,
    binding: Awaited<ReturnType<typeof captureMusicRenditionBinding>>,
    connection = ctx.handle.db
  ) {
    if (kind === "root")
      await connection
        .updateTable("root_folders")
        .set({ path: path.join(tmp, "changed-root") })
        .where("id", "=", binding.root.id)
        .execute();
    if (kind === "profile")
      await connection
        .updateTable("representation_profiles")
        .set({ name: "Changed profile" })
        .where("id", "=", binding.profileId)
        .execute();
    if (kind === "policy") {
      const assignment = await connection
        .selectFrom("policy_assignments")
        .selectAll()
        .where("scope_type", "=", "representation")
        .where("scope_id", "=", binding.representationId)
        .executeTakeFirst();
      if (assignment)
        await connection
          .updateTable("policy_assignments")
          .set({ version: assignment.version + 1 })
          .where("id", "=", assignment.id)
          .execute();
      else
        await new PolicyRepository(connection).setFields(
          { scopeType: "representation", scopeId: binding.representationId },
          { requireComplete: false }
        );
    }
    if (kind === "revision")
      await connection
        .updateTable("music_representations")
        .set({ configuration_revision: "f".repeat(64) })
        .where("id", "=", binding.representationId)
        .execute();
    if (kind === "track")
      await connection
        .updateTable("tracks")
        .set({ title: "Changed recording" })
        .where("album_edition_id", "=", binding.editionId)
        .execute();
  }

  it("enqueues exact independent FLAC/MP3 batches and saves the full v3 slot envelope", async () => {
    const { albumId, bindings } = await renditions();
    const batches = [];
    for (const binding of bindings) {
      const codec = binding.audioGoal.codec!;
      const id = await manager().startRendition({
        resourceRef: `music-rendition:${binding.representationId}`,
        albumIdentityId: albumId,
        candidate: offered(codec),
        binding,
        ...authority(),
      });
      batches.push(lastBatchId);
      expect(lastBatchFiles).toEqual([{ filename: `@@/${codec}/01 Breathe.${codec}`, size: 100 }]);
      const row = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const envelope = JSON.parse(row.candidate);
      expect(envelope).toMatchObject({
        version: 3,
        binding,
        batchId: lastBatchId,
        destination: lastDestination,
        policy: { requireLossless: codec === "flac", allowUpgrade: false, preserveSource: true },
      });
      expect(row.state).toBe("downloading");
      expect((await manager().activeFor(`music-rendition:${binding.representationId}`))?.id).toBe(
        id
      );
    }
    expect(new Set(batches).size).toBe(2);
    expect(await manager().activeFor(`album:${albumId}`)).toBeNull();
    for (const table of [
      "file_assets",
      "music_representation_files",
      "track_file_mappings",
      "music_import_fulfillments",
    ] as const)
      expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
  });

  it("refuses a same-slot duplicate while the sibling remains independently admissible", async () => {
    const { albumId, bindings } = await renditions();
    const binding = bindings[0]!;
    const input = {
      resourceRef: `music-rendition:${binding.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("flac"),
      binding,
      ...authority(),
    };
    const attempts = await Promise.allSettled([
      manager().startRendition(input),
      manager().startRendition(input),
    ]);
    expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected")).toHaveLength(1);
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toHaveLength(
      1
    );
    const other = bindings[1]!;
    await manager().startRendition({
      ...input,
      resourceRef: `music-rendition:${other.representationId}`,
      binding: other,
      candidate: offered("mp3"),
    });
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toHaveLength(
      2
    );
  });

  it("an active mapped FLAC slot cannot suppress the sibling MP3 slot", async () => {
    const { albumId, bindings } = await renditions();
    const flac = bindings[0]!,
      mp3 = bindings[1]!;
    const id = await manager().startRendition({
      resourceRef: `music-rendition:${flac.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("flac"),
      binding: flac,
      ...authority(),
    });
    const asset = await new FileAssetRepository(ctx.handle.db).upsertByPath({
      path: path.join(tmp, "flac", "existing.flac"),
      sizeBytes: 4,
    });
    await ctx.handle.db
      .insertInto("music_representation_files")
      .values({
        representation_id: flac.representationId,
        edition_id: flac.editionId,
        track_id: flac.tracks[0]!.id,
        file_asset_id: asset.id,
      })
      .execute();
    await manager().startRendition({
      resourceRef: `music-rendition:${mp3.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("mp3"),
      binding: mp3,
      ...authority(),
    });
    expect(lastBatchFiles).toEqual([{ filename: "@@/mp3/01 Breathe.mp3", size: 100 }]);
    expect((await manager().activeFor(`music-rendition:${flac.representationId}`))?.id).toBe(id);
    expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual([]);
  });

  it("retains an uncertain post-enqueue batch for review and never re-enqueues on restart", async () => {
    const { albumId, bindings } = await renditions();
    const binding = bindings[0]!;
    const http = fakeHttp();
    const requests: string[] = [];
    const checkedClient = new SlskdClient(
      {
        request: async (url: string | URL, options?: { method?: string; body?: string }) => {
          requests.push(`${options?.method ?? "GET"} ${new URL(String(url)).pathname}`);
          const response = await http.request(url, options);
          if (options?.method === "POST")
            throw new Error("fixture response lost after remote acceptance");
          return response;
        },
      } as never,
      { baseUrl: "http://slskd.local", getApiKey: async () => "k" }
    );
    const id = await new SoulseekTransferManager(
      ctx.handle.db,
      new SlskdDownloadExecutor(checkedClient)
    ).startRendition({
      resourceRef: `music-rendition:${binding.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("flac"),
      binding,
      ...authority(),
    });
    const row = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(row.state).toBe("needs_review");
    expect(parseRenditionTransferEnvelope(row.candidate).batchId).toBe(lastBatchId);
    const importRenditionTransfer = vi.fn(async () => review());
    expect(
      (
        await new SoulseekTransferManager(
          ctx.handle.db,
          new SlskdDownloadExecutor(checkedClient)
        ).pollRenditionOnce(id, { importRenditionTransfer }, authority())
      ).state
    ).toBe("needs_review");
    expect(requests.filter((request) => request.startsWith("POST"))).toHaveLength(1);
    expect(importRenditionTransfer).not.toHaveBeenCalled();
  });

  it.each(["root", "actor", "Observe"])(
    "refuses %s drift during transport polling before import or unauthorized writes",
    async (kind) => {
      const { albumId, bindings } = await renditions();
      const binding = bindings[0]!;
      const id = await manager().startRendition({
        resourceRef: `music-rendition:${binding.representationId}`,
        albumIdentityId: albumId,
        candidate: offered("flac"),
        binding,
        ...authority(),
      });
      const before = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      let revoked = false;
      const executor = new SlskdDownloadExecutor(client());
      vi.spyOn(executor, "poll").mockImplementation(async () => {
        await change(kind, binding);
        revoked = true;
        return {
          state: "completed",
          bytesTransferred: 100,
          totalBytes: 100,
          speed: null,
          completedFiles: [offered("flac").files[0]!.filename],
          error: null,
        };
      });
      const permissions = {
        ...authority(),
        assertActive: async () => {
          if (revoked && kind === "actor") throw new Error("revoked");
        },
        authorizeMutate: async () =>
          revoked && kind === "Observe" ? null : mintTestCapability("DB_MUTATE", "fixture"),
      };
      const importRenditionTransfer = vi.fn(async () => review());
      expect(
        (
          await new SoulseekTransferManager(ctx.handle.db, executor).pollRenditionOnce(
            id,
            { importRenditionTransfer },
            permissions
          )
        ).state
      ).toBe("needs_review");
      expect(importRenditionTransfer).not.toHaveBeenCalled();
      const after = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      if (kind === "root") expect(after.state).toBe("needs_review");
      else expect(after).toEqual(before);
    }
  );

  it("refuses polling after revocation during asynchronous binding validation", async () => {
    const { albumId, bindings } = await renditions();
    const binding = bindings[0]!;
    const id = await manager().startRendition({
      resourceRef: `music-rendition:${binding.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("flac"),
      binding,
      ...authority(),
    });
    let revoked = false;
    const db = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          result.rows.some(
            (row) =>
              typeof row === "object" &&
              row !== null &&
              "artist_identity_id" in row &&
              "album_type" in row
          )
        )
          revoked = true;
        return result;
      },
    });
    const requests: string[] = [];
    const http = fakeHttp();
    const guardedClient = new SlskdClient(
      {
        request: async (url: string | URL, options?: { method?: string; body?: string }) => {
          requests.push(String(url));
          return http.request(url, options);
        },
      } as never,
      { baseUrl: "http://slskd.local", getApiKey: async () => "k" }
    );
    const importRenditionTransfer = vi.fn(async () => review());
    const permissions = {
      ...authority(),
      assertActive: async () => {
        if (revoked) throw new Error("revoked during binding read");
      },
    };
    const step = await new SoulseekTransferManager(
      db,
      new SlskdDownloadExecutor(guardedClient)
    ).pollRenditionOnce(id, { importRenditionTransfer }, permissions);
    expect(revoked).toBe(true);
    expect(requests).toEqual([]);
    expect(step.state).toBe("needs_review");
    expect(importRenditionTransfer).not.toHaveBeenCalled();
  });

  it("bounds stored v3 JSON in SQL before hydration", async () => {
    const { albumId, bindings } = await renditions();
    const binding = bindings[0]!;
    const id = await manager().startRendition({
      resourceRef: `music-rendition:${binding.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("flac"),
      binding,
      ...authority(),
    });
    await ctx.handle.db
      .updateTable("soulseek_transfers")
      .set({ candidate: "x".repeat(64 * 1024 * 1024 + 1) })
      .where("id", "=", id)
      .execute();
    const executor = new SlskdDownloadExecutor(client()),
      poll = vi.spyOn(executor, "poll"),
      importRenditionTransfer = vi.fn(async () => review());
    expect(
      (
        await new SoulseekTransferManager(ctx.handle.db, executor).pollRenditionOnce(
          id,
          { importRenditionTransfer },
          authority()
        )
      ).state
    ).toBe("needs_review");
    expect(poll).not.toHaveBeenCalled();
    expect(importRenditionTransfer).not.toHaveBeenCalled();
  });
  it("rechecks revocation after the scoped frame postcheck immediately before polling dispatch", async () => {
    const { albumId, bindings } = await renditions();
    const binding = bindings[0]!;
    const id = await manager().startRendition({
      resourceRef: `music-rendition:${binding.representationId}`,
      albumIdentityId: albumId,
      binding,
      candidate: offered("flac"),
      ...authority(),
    });
    let checks = 0,
      revoked = false;
    const db = ctx.handle.db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        if (
          result.rows.some(
            (row) =>
              typeof row === "object" &&
              row !== null &&
              "audio_target" in row &&
              "created_at" in row
          ) &&
          ++checks === 4
        )
          revoked = true;
        return result;
      },
    });
    const requests: string[] = [],
      http = fakeHttp();
    const guardedClient = new SlskdClient(
      {
        request: async (url: string | URL, options?: { method?: string; body?: string }) => {
          requests.push(String(url));
          return http.request(url, options);
        },
      } as never,
      { baseUrl: "http://slskd.local", getApiKey: async () => "k" }
    );
    const step = await new SoulseekTransferManager(
      db,
      new SlskdDownloadExecutor(guardedClient)
    ).pollRenditionOnce(
      id,
      { importRenditionTransfer: async () => review() },
      {
        ...authority(),
        assertActive: async () => {
          if (revoked) throw new Error("revoked at frame postcheck");
        },
      }
    );
    expect(revoked).toBe(true);
    expect(requests).toEqual([]);
    expect(step.state).toBe("needs_review");
  });

  it.each([false, true])(
    "connects real rendition imports and terminal job association (partial=%s)",
    async (partial) => {
      const { albumId, bindings } = await renditions(partial);
      if (partial)
        expect(bindings.every((binding) => binding.tracks[0]!.trackNumber === 2)).toBe(true);
      const ids: string[] = [];
      const jobIds: string[] = [];
      const bytes = Buffer.from("synthetic transfer fixture; not native codec evidence");
      for (const binding of bindings) {
        const codec = binding.audioGoal.codec!;
        const candidate = offered(codec);
        const jobId = randomUUID();
        jobIds.push(jobId);
        const id = await manager().startRendition({
          resourceRef: `music-rendition:${binding.representationId}`,
          albumIdentityId: albumId,
          candidate,
          binding,
          correlationId: `music-rendition-job:${jobId}`,
          ...authority(),
        });
        ids.push(id);
        const row = await ctx.handle.db
          .selectFrom("soulseek_transfers")
          .select("candidate")
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        const saved = parseRenditionTransferEnvelope(row.candidate);
        expect(saved).toEqual({
          version: 3,
          candidate,
          batchId: saved.batchId,
          destination: `mediarr/${saved.batchId}`,
          binding,
          policy: { requireLossless: codec === "flac", allowUpgrade: false, preserveSource: true },
          integrity: saved.integrity,
        });
        expect(JSON.stringify(saved)).toBe(row.candidate);
        const batch = path.join(downloadsRoot, saved.destination);
        await mkdir(batch, { recursive: true });
        const source = path.join(batch, `01 Breathe.${codec}`);
        await writeFile(source, bytes);
        transferFiles[saved.batchId] = [
          {
            filename: saved.candidate.files[0]!.filename,
            state: "Completed, Succeeded",
            size: 100,
            bytesTransferred: 100,
          },
        ];
        const probe: FfprobeRunner = async () =>
          JSON.stringify({
            format: { format_name: codec, duration: "163" },
            streams: [{ codec_type: "audio", codec_name: codec, channels: 2 }],
          });
        const result = await manager().pollRenditionOnce(id, importer(probe), authority());
        expect(result.state, JSON.stringify(result)).toBe("imported");
        expect(result.import?.status).toBe(partial ? "partial" : "imported");
        expect(result.import?.fulfilled).toHaveLength(1);
        const target = result.import!.fulfilled[0]!.file;
        const relative = path.relative(binding.root.path, target);
        expect(
          relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative)
        ).toBe(true);
        expect(await readFile(target)).toEqual(bytes);
        expect(await readFile(source)).toEqual(bytes);
        const mapping = await ctx.handle.db
          .selectFrom("music_representation_files")
          .selectAll()
          .where("representation_id", "=", binding.representationId)
          .executeTakeFirstOrThrow();
        expect(mapping.edition_id).toBe(binding.editionId);
        expect(mapping.track_id).toBe(
          binding.tracks.find((track) => track.discNumber === 1 && track.trackNumber === 1)!.id
        );
        const asset = await ctx.handle.db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", mapping.file_asset_id)
          .executeTakeFirstOrThrow();
        expect(asset.path).toBe(target);
        const owner = await ctx.handle.db
          .selectFrom("ownership_claims")
          .selectAll()
          .where("owner_kind", "=", "library")
          .where("owner_ref", "=", asset.id)
          .where("active", "=", 1)
          .executeTakeFirstOrThrow();
        expect(owner.path).toBe(target);
        expect(
          (
            await ctx.handle.db
              .selectFrom("soulseek_transfers")
              .select("candidate")
              .where("id", "=", id)
              .executeTakeFirstOrThrow()
          ).candidate
        ).toBe(row.candidate);
      }
      const mappings = await ctx.handle.db
        .selectFrom("music_representation_files")
        .selectAll()
        .execute();
      expect(mappings).toHaveLength(2);
      expect(new Set(mappings.map((row) => row.file_asset_id)).size).toBe(2);
      expect(new Set(mappings.map((row) => row.track_id)).size).toBe(1);
      expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(
        []
      );
      expect(
        (await ctx.handle.db.selectFrom("music_representations").select("status").execute()).map(
          (row) => row.status
        )
      ).toEqual(["prepared", "prepared"]);
      await new PolicyRepository(ctx.handle.db).setFields(
        { scopeType: "representation", scopeId: bindings[0]!.representationId },
        { preferredPeers: ["Changed after receipt"] }
      );
      const tables = [
        "app_settings",
        "file_assets",
        "music_representation_files",
        "track_file_mappings",
        "music_import_fulfillments",
        "music_rendition_imports",
        "import_plans",
        "file_operations",
        "physical_files",
        "ownership_claims",
        "soulseek_candidate_snapshots",
        "soulseek_transfers",
        "soulseek_peer_history",
      ] as const;
      const inventory = async () =>
        Promise.all(tables.map((table) => ctx.handle.db.selectFrom(table).selectAll().execute()));
      const before = await inventory();
      for (const [index, binding] of bindings.entries()) {
        expect(await manager().forRenditionExecution(jobIds[index]!, binding)).toEqual({
          id: ids[index],
          username: offered(binding.audioGoal.codec!).username,
        });
        const noProbe = vi.fn(async () => {
          throw new Error("terminal rows may only confirm receipts");
        });
        expect(
          (await manager().pollRenditionOnce(ids[index]!, importer(noProbe), authority())).import
            ?.status
        ).toBe(partial ? "partial" : "imported");
        expect(noProbe).not.toHaveBeenCalled();
      }
      expect(await inventory()).toEqual(before);
      const discovery = vi.fn(async () => {
        throw new Error("must not discover source files");
      });
      const probe = vi.fn(async () => {
        throw new Error("must not probe receipt replay");
      });
      const authorizeWrite = vi.fn(async () => null),
        authorizeMutate = vi.fn(async () => null);
      const receiptReader = new SoulseekMusicImport(ctx.handle.db, {
        musicLibraryRoot: path.join(tmp, "forbidden-legacy-root"),
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
        pathMapper: { toContainedRelative: discovery },
        ffprobeRunner: probe,
        authorizeWrite,
        authorizeMutate,
      });
      const permissions = {
        assertActive: async () => {
          throw new Error("actor revoked");
        },
        authorizeMutate: async () => null,
      };
      for (const id of ids)
        expect((await manager().pollRenditionOnce(id, receiptReader, permissions)).state).toBe(
          "imported"
        );
      expect(discovery).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      expect(authorizeWrite).not.toHaveBeenCalled();
      expect(authorizeMutate).not.toHaveBeenCalled();
      expect(await inventory()).toEqual(before);
    }
  );

  it.each(["root", "profile", "policy", "revision", "track"])(
    "refuses stale %s before inserting or enqueueing",
    async (kind) => {
      const { albumId, bindings } = await renditions();
      const binding = bindings[0]!;
      await change(kind, binding);
      await expect(
        manager().startRendition({
          resourceRef: `music-rendition:${binding.representationId}`,
          albumIdentityId: albumId,
          candidate: offered("flac"),
          binding,
          ...authority(),
        })
      ).rejects.toThrow();
      expect(lastBatchId).toBe("");
      expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual(
        []
      );
    }
  );

  it.each([
    "inactive",
    "DB denied",
    "DB forged",
    "DB wrong class",
    "download denied",
    "download wrong class",
    "missing active",
    "wrong resource",
    "wrong album",
    "legacy binding",
    "candidate goal",
    "policy override",
  ])("prepared rows do not bypass %s", async (kind) => {
    const { albumId, bindings } = await renditions();
    const binding = bindings[0]!;
    const input: SoulseekRenditionTransferInput = {
      resourceRef: `music-rendition:${binding.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("flac"),
      binding,
      ...authority(),
    };
    if (kind === "inactive")
      input.assertActive = async () => {
        throw new Error("actor revoked");
      };
    if (kind === "DB denied") input.authorizeMutate = async () => null;
    if (kind === "DB forged")
      input.authorizeMutate = async () => ({ effectClass: "DB_MUTATE" }) as never;
    if (kind === "DB wrong class")
      input.authorizeMutate = async () => mintTestCapability("READ", "fixture");
    if (kind === "download denied") input.authorizeDownload = async () => null;
    if (kind === "download wrong class")
      input.authorizeDownload = async () => mintTestCapability("DB_MUTATE", "fixture");
    if (kind === "missing active") input.assertActive = undefined as never;
    if (kind === "wrong resource")
      input.resourceRef = `music-rendition:${bindings[1]!.representationId}`;
    if (kind === "wrong album") input.albumIdentityId = randomUUID();
    if (kind === "legacy binding")
      input.binding = (await captureMusicImportBinding(ctx.handle.db, albumId)) as never;
    if (kind === "candidate goal") input.candidate = offered("mp3");
    if (kind === "policy override") Object.assign(input, { policy: { allowUpgrade: true } });
    await expect(manager().startRendition(input)).rejects.toThrow();
    expect(lastBatchId).toBe("");
    expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual([]);
  });

  for (const phase of ["capabilities", "credentials"] as const) {
    it.each(["root", "profile", "policy", "revision", "actor", "Observe", "download"])(
      `rechecks %s after ${phase}, before actual download POST`,
      async (kind) => {
        const { albumId, bindings } = await renditions();
        const binding = bindings[1]!;
        let transaction: Db | undefined,
          changed = false,
          keys = 0;
        const mutate = async () => {
          changed = true;
          if (!["actor", "Observe", "download"].includes(kind))
            await change(kind, binding, transaction!);
        };
        const http = fakeHttp();
        const checkedClient = new SlskdClient(
          {
            request: async (url: string | URL, options?: { method?: string; body?: string }) => {
              const response = await http.request(url, options);
              if (
                phase === "capabilities" &&
                new URL(String(url)).pathname === "/api/v0/application"
              )
                await mutate();
              return response;
            },
          } as never,
          {
            baseUrl: "http://slskd.local",
            getApiKey: async () => {
              if (++keys === 2 && phase === "credentials") await mutate();
              return "k";
            },
          }
        );
        const input = {
          resourceRef: `music-rendition:${binding.representationId}`,
          albumIdentityId: albumId,
          candidate: offered("mp3"),
          binding,
          assertActive: async () => {
            if (changed && kind === "actor") throw new Error("actor revoked");
          },
          authorizeMutate: async (trx: Db) => {
            transaction = trx;
            return changed && kind === "Observe"
              ? null
              : mintTestCapability("DB_MUTATE", "fixture");
          },
          authorizeDownload: async () =>
            changed && kind === "download" ? null : mintTestCapability("ACQUISITION", "fixture"),
        };
        const id = await new SoulseekTransferManager(
          ctx.handle.db,
          new SlskdDownloadExecutor(checkedClient)
        ).startRendition(input);
        expect(changed).toBe(true);
        expect(lastBatchId).toBe("");
        const row = await ctx.handle.db
          .selectFrom("soulseek_transfers")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        expect(row.state).toBe(["actor", "Observe"].includes(kind) ? "queued" : "needs_review");
        expect((await manager().activeFor(input.resourceRef))?.id).toBe(id);
        expect(
          await ctx.handle.db.selectFrom("soulseek_peer_history").selectAll().execute()
        ).toEqual([]);
      }
    );
  }

  it.each(["root", "profile", "policy", "revision", "track", "actor", "Observe"])(
    "holds a restarted %s drift without polling or importing",
    async (kind) => {
      const { albumId, bindings } = await renditions();
      const binding = bindings[0]!;
      const input = {
        resourceRef: `music-rendition:${binding.representationId}`,
        albumIdentityId: albumId,
        candidate: offered("flac"),
        binding,
        ...authority(),
      };
      const id = await manager().startRendition(input);
      const before = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      await change(kind, binding);
      const executor = new SlskdDownloadExecutor(client()),
        poll = vi.spyOn(executor, "poll");
      const importRenditionTransfer = vi.fn(async () => review());
      const permissions = {
        ...authority(),
        ...(kind === "actor"
          ? {
              assertActive: async () => {
                throw new Error("revoked");
              },
            }
          : {}),
        ...(kind === "Observe" ? { authorizeMutate: async () => null } : {}),
      };
      expect(
        (
          await new SoulseekTransferManager(ctx.handle.db, executor).pollRenditionOnce(
            id,
            { importRenditionTransfer },
            permissions
          )
        ).state
      ).toBe("needs_review");
      expect(poll).not.toHaveBeenCalled();
      expect(importRenditionTransfer).not.toHaveBeenCalled();
      if (["actor", "Observe"].includes(kind))
        expect(
          await ctx.handle.db
            .selectFrom("soulseek_transfers")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).toEqual(before);
      else
        expect(
          (
            await ctx.handle.db
              .selectFrom("soulseek_transfers")
              .select("state")
              .where("id", "=", id)
              .executeTakeFirstOrThrow()
          ).state
        ).toBe("needs_review");
    }
  );

  it("restarts the exact batch and delegates only the saved slot to the structural importer", async () => {
    const { albumId, bindings } = await renditions();
    for (const binding of bindings) {
      const id = await manager().startRendition({
        resourceRef: `music-rendition:${binding.representationId}`,
        albumIdentityId: albumId,
        candidate: offered(binding.audioGoal.codec!),
        binding,
        ...authority(),
      });
      const row = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .select("candidate")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const saved = parseRenditionTransferEnvelope(row.candidate);
      transferFiles[saved.batchId] = [
        {
          filename: saved.candidate.files[0]!.filename,
          state: "Completed, Succeeded",
          size: 100,
          bytesTransferred: 100,
        },
      ];
      const importRenditionTransfer = vi.fn(async (input: SoulseekRenditionImportInput) => {
        expect(input).toEqual({
          resourceRef: `music-rendition:${binding.representationId}`,
          albumIdentityId: albumId,
          completedPath: saved.destination,
          policy: saved.policy,
          binding,
          transferId: id,
        });
        return review();
      });
      expect(
        (await manager().pollRenditionOnce(id, { importRenditionTransfer }, authority())).state
      ).toBe("needs_review");
      expect(importRenditionTransfer).toHaveBeenCalledTimes(1);
      const current = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(current.completed_path).toBe(saved.destination);
      expect(current.candidate).toBe(row.candidate);
    }
    for (const table of [
      "file_assets",
      "music_representation_files",
      "track_file_mappings",
      "music_import_fulfillments",
    ] as const)
      expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
  });

  it.each([
    "JSON",
    "legacy",
    "extra",
    "unknown binding",
    "cross-slot",
    "binding hash",
    "destination",
    "candidate",
    "policy",
    "root",
    "resource",
    "album",
    "username",
    "unknown candidate",
    "completed path",
  ])("refuses %s restart envelope without any executor/import calls", async (kind) => {
    const { albumId, bindings } = await renditions();
    const binding = bindings[0]!;
    const id = await manager().startRendition({
      resourceRef: `music-rendition:${binding.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("flac"),
      binding,
      ...authority(),
    });
    const row = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const saved = JSON.parse(row.candidate);
    if (kind === "legacy") saved.version = 2;
    if (kind === "extra") saved.extra = true;
    if (kind === "unknown binding") saved.binding.extra = true;
    if (kind === "cross-slot") saved.binding = bindings[1];
    if (kind === "binding hash") saved.binding.revision = "a".repeat(64);
    if (kind === "destination") saved.destination = "../../outside";
    if (kind === "candidate") saved.candidate.files[0].filename = "@@/other.flac";
    if (kind === "unknown candidate") saved.candidate.extra = true;
    if (kind === "policy") saved.policy.allowUpgrade = true;
    if (kind === "root") saved.binding.root.id = bindings[1]!.root.id;
    if (["extra", "unknown binding", "unknown candidate", "binding hash", "root"].includes(kind)) {
      const { integrity: _integrity, ...payload } = saved;
      saved.integrity = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    }
    await ctx.handle.db
      .updateTable("soulseek_transfers")
      .set({
        candidate: kind === "JSON" ? "{" : JSON.stringify(saved),
        ...(kind === "resource"
          ? { resource_ref: `music-rendition:${bindings[1]!.representationId}` }
          : {}),
        ...(kind === "album" ? { album_identity_id: randomUUID() } : {}),
        ...(kind === "username" ? { username: "other-peer" } : {}),
        ...(kind === "completed path" ? { state: "completed", completed_path: "../other" } : {}),
      })
      .where("id", "=", id)
      .execute();
    const executor = new SlskdDownloadExecutor(client()),
      poll = vi.spyOn(executor, "poll");
    const importRenditionTransfer = vi.fn(async () => review()),
      reconcileRenditionTransfer = vi.fn(async () => review());
    expect(
      (
        await new SoulseekTransferManager(ctx.handle.db, executor).pollRenditionOnce(
          id,
          { importRenditionTransfer, reconcileRenditionTransfer },
          authority()
        )
      ).state
    ).toBe("needs_review");
    expect(poll).not.toHaveBeenCalled();
    expect(importRenditionTransfer).not.toHaveBeenCalled();
    expect(reconcileRenditionTransfer).not.toHaveBeenCalled();
  });

  it("never routes a v3 rendition through the legacy album importer", async () => {
    const { albumId, bindings } = await renditions();
    const binding = bindings[0]!;
    const id = await manager().startRendition({
      resourceRef: `music-rendition:${binding.representationId}`,
      albumIdentityId: albumId,
      candidate: offered("flac"),
      binding,
      ...authority(),
    });
    const importAlbumTransfer = vi.fn(async () => review());
    const before = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(
      (await manager().pollOnce(id, { importAlbumTransfer } as unknown as SoulseekMusicImport))
        .state
    ).toBe("needs_review");
    expect(importAlbumTransfer).not.toHaveBeenCalled();
    expect(
      await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).toEqual(before);
  });

  it.each(["missing", "duplicate"])(
    "holds %s completed manifest coverage before invoking the importer",
    async (kind) => {
      const { albumId, bindings } = await renditions();
      const binding = bindings[0]!;
      const candidate = offered("flac");
      // Prove the album independently of the extra file whose manifest coverage is under test.
      candidate.folder = `@@/${binding.artist}/${binding.title}`;
      candidate.files[0]!.filename = `${candidate.folder}/01 Breathe.flac`;
      candidate.files.push({
        filename: `${candidate.folder}/02 Time.flac`,
        sizeBytes: 100,
        extension: "flac",
      });
      candidate.totalSizeBytes = 200;
      candidate.audioFileCount = 2;
      const id = await manager().startRendition({
        resourceRef: `music-rendition:${binding.representationId}`,
        albumIdentityId: albumId,
        candidate,
        binding,
        ...authority(),
      });
      const row = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const saved = parseRenditionTransferEnvelope(row.candidate);
      const first = {
        filename: candidate.files[0]!.filename,
        state: "Completed, Succeeded",
        size: 100,
        bytesTransferred: 100,
      };
      transferFiles[saved.batchId] = kind === "missing" ? [first] : [first, first];
      const importRenditionTransfer = vi.fn(async () => ({
        status: "imported" as const,
        fulfilled: [],
        rejected: [],
        reason: null,
      }));
      expect(
        (await manager().pollRenditionOnce(id, { importRenditionTransfer }, authority())).state
      ).toBe("needs_review");
      expect(importRenditionTransfer).not.toHaveBeenCalled();
      const current = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(current.completed_path).toBeNull();
      expect(current.candidate).toBe(row.candidate);
    }
  );

  it.each(["root", "actor", "Observe"])(
    "completed %s drift only permits an explicit proof-only reconciliation method",
    async (kind) => {
      const { albumId, bindings } = await renditions();
      const binding = bindings[0]!;
      const id = await manager().startRendition({
        resourceRef: `music-rendition:${binding.representationId}`,
        albumIdentityId: albumId,
        candidate: offered("flac"),
        binding,
        ...authority(),
      });
      const row = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const saved = parseRenditionTransferEnvelope(row.candidate);
      await ctx.handle.db
        .updateTable("soulseek_transfers")
        .set({ state: "completed", completed_path: saved.destination })
        .where("id", "=", id)
        .execute();
      await change(kind, binding);
      const permissions = {
        ...authority(),
        ...(kind === "actor"
          ? {
              assertActive: async () => {
                throw new Error("revoked");
              },
            }
          : {}),
        ...(kind === "Observe" ? { authorizeMutate: async () => null } : {}),
      };
      const importRenditionTransfer = vi.fn(async () => review()),
        reconcileRenditionTransfer = vi.fn(async () => review());
      expect(
        (
          await manager().pollRenditionOnce(
            id,
            { importRenditionTransfer, reconcileRenditionTransfer },
            permissions
          )
        ).state
      ).toBe("needs_review");
      expect(importRenditionTransfer).not.toHaveBeenCalled();
      expect(reconcileRenditionTransfer).toHaveBeenCalledTimes(1);
      expect(reconcileRenditionTransfer.mock.calls[0]).toEqual([
        {
          resourceRef: `music-rendition:${binding.representationId}`,
          albumIdentityId: albumId,
          completedPath: saved.destination,
          policy: saved.policy,
          binding,
          transferId: id,
        },
      ]);
      expect(await ctx.handle.db.selectFrom("file_assets").selectAll().execute()).toEqual([]);
    }
  );
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function seed() {
  const artistId = await music.createArtist({ name: "Pink Floyd" });
  const { albumId } = await music.addAlbum(artistId, {
    title: "DSotM",
    releaseYear: 1973,
    tracks: [{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }],
  });
  return albumId;
}

const client = () =>
  new SlskdClient(fakeHttp() as never, {
    baseUrl: "http://slskd.local",
    getApiKey: async () => "k",
  });
const importer = (probe: FfprobeRunner = ffprobe) =>
  new SoulseekMusicImport(ctx.handle.db, {
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.music.fulfill"),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    musicLibraryRoot: path.join(tmp, "library"),
    ffprobeRunner: probe,
    pathMapper: new RemotePathMapper([{ remotePrefix: "/downloads", localPrefix: downloadsRoot }]),
  });
const POLICY = { requireLossless: true };

describe("durable transfer → import flow", () => {
  it("retains an exact MP3 goal through search, journal import and receipt-first restart", async () => {
    const albumId = await seed();
    const target = { version: 1, tier: "lossy", codec: "mp3" } as const;
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "domain", scopeId: "music" },
      { minFormatTier: "lossy", renditionTarget: target }
    );
    const binding = await captureMusicImportBinding(ctx.handle.db, albumId);
    const qualityPolicy = await readMusicQualityPolicy(ctx.handle.db, binding);
    searchResponses = [
      {
        username: "target-peer",
        hasFreeUploadSlot: true,
        files: ["01 Breathe.flac", "01 Breathe.mp3"].map((name) => ({
          filename: `@@/${name.endsWith("mp3") ? "MP3" : "FLAC"}/${name}`,
          size: 100,
        })),
      },
    ];
    const decision = await new SoulseekAcquisition(ctx.handle.db, client()).searchAndDecide(
      `album:${albumId}`,
      [{ strategy: "album", query: "DSotM" }],
      binding.tracks,
      qualityPolicy.policy,
      { qualityPolicy, assertCurrent: async () => {} }
    );
    expect(decision.winner?.candidate.folder).toBe("@@/MP3");
    const manager = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await manager.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: decision.winner!.candidate,
      snapshotId: decision.selectedSnapshotId!,
      binding,
      qualityPolicy,
      policy: { requireLossless: false },
    });
    expect(lastBatchFiles).toEqual([{ filename: "@@/MP3/01 Breathe.mp3", size: 100 }]);
    const batch = path.join(downloadsRoot, lastDestination);
    await mkdir(batch, { recursive: true });
    const source = path.join(batch, "01 Breathe.mp3");
    await writeFile(source, Buffer.from("exact-mp3-source"));
    transferFiles[lastBatchId] = [
      {
        filename: lastBatchFiles[0]!.filename,
        state: "Completed, Succeeded",
        size: 100,
        bytesTransferred: 100,
      },
    ];
    const probe = vi.fn(async () =>
      JSON.stringify({
        format: { format_name: "mp3", duration: "163" },
        streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2 }],
      })
    );
    const result = await manager.pollOnce(id, importer(probe));
    expect(result.state, JSON.stringify(result)).toBe("imported");
    expect(result.import?.fulfilled).toHaveLength(1);
    expect(await readFile(result.import!.fulfilled[0]!.file)).toEqual(await readFile(source));
    const saved = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .select("candidate")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(saved.candidate).qualityPolicy.policy.renditionTarget).toEqual(target);
    const mappings = await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute();
    const operations = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
    await ctx.handle.db
      .updateTable("soulseek_transfers")
      .set({ state: "completed", completed_path: lastDestination })
      .where("id", "=", id)
      .execute();
    const noProbe = vi.fn(async () => {
      throw new Error("completed receipts must not probe");
    });
    expect(
      (
        await new SoulseekTransferManager(
          ctx.handle.db,
          new SlskdDownloadExecutor(client())
        ).pollOnce(id, importer(noProbe))
      ).state
    ).toBe("imported");
    expect(noProbe).not.toHaveBeenCalled();
    expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(
      mappings
    );
    expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual(
      operations
    );
    expect(await readFile(source)).toEqual(Buffer.from("exact-mp3-source"));
  });

  it.each(["before-dispatch", "restart"])(
    "holds a changed exact target at %s without file effects",
    async (phase) => {
      const albumId = await seed();
      const policy = new PolicyRepository(ctx.handle.db);
      await policy.setFields(
        { scopeType: "domain", scopeId: "music" },
        { minFormatTier: "lossy", renditionTarget: { version: 1, tier: "lossy", codec: "mp3" } }
      );
      const binding = await captureMusicImportBinding(ctx.handle.db, albumId);
      const qualityPolicy = await readMusicQualityPolicy(ctx.handle.db, binding);
      const offered = candidate("exact-target");
      offered.files = [{ filename: "@@/DSotM/01 Breathe.mp3", extension: "mp3", sizeBytes: 100 }];
      const manager = new SoulseekTransferManager(
        ctx.handle.db,
        new SlskdDownloadExecutor(client())
      );
      const input = {
        resourceRef: `album:${albumId}`,
        albumIdentityId: albumId,
        candidate: offered,
        binding,
        qualityPolicy,
      };
      const id = phase === "restart" ? await manager.start(input) : null;
      await policy.setFields(
        { scopeType: "domain", scopeId: "music" },
        { renditionTarget: { version: 1, tier: "lossy", codec: "aac" } }
      );
      if (id) {
        const importAlbumTransfer = vi.fn(async () => {
          throw new Error("must not import stale target");
        });
        const result = await new SoulseekTransferManager(
          ctx.handle.db,
          new SlskdDownloadExecutor(client())
        ).pollOnce(id, { importAlbumTransfer } as unknown as SoulseekMusicImport);
        expect(result.state).toBe("needs_review");
        expect(importAlbumTransfer).not.toHaveBeenCalled();
      } else {
        await expect(manager.start(input)).rejects.toThrow(/changed|review/i);
        expect(lastBatchId).toBe("");
        expect(await ctx.handle.db.selectFrom("soulseek_transfers").selectAll().execute()).toEqual(
          []
        );
      }
      for (const table of [
        "file_assets",
        "track_file_mappings",
        "import_plans",
        "file_operations",
        "music_import_fulfillments",
      ] as const)
        expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
    }
  );

  it.each(["flat", "nested"])(
    "searches two disc folders and recovers their %s batch through the real journal",
    async (layout) => {
      const artist = await music.createArtist({ name: "Disc proof artist" });
      const { albumId } = await music.addAlbum(artist, {
        title: "Disc album",
        discCount: 2,
        tracks: [
          { disc: 1, track: 1, title: "Opening", durationSeconds: 163 },
          { disc: 2, track: 1, title: "Closing", durationSeconds: 163 },
        ],
      });
      const binding = await captureMusicImportBinding(ctx.handle.db, albumId);
      const filenames = ["@@/Album/CD1/01 Opening.flac", "@@/Album/CD2/01 Closing.flac"];
      searchResponses = [
        {
          username: "disc-peer",
          hasFreeUploadSlot: true,
          files: filenames.map((filename) => ({ filename, size: 30_000_000 })),
        },
      ];
      const decision = await new SoulseekAcquisition(ctx.handle.db, client()).searchAndDecide(
        `album:${albumId}`,
        [{ strategy: "album", query: "Disc album" }],
        binding.tracks,
        { requireComplete: true, minFormatTier: "lossless" }
      );
      expect(decision.winner?.candidate.folder).toBe("@@/Album");
      expect(decision.selectedSnapshotId).toBeTruthy();
      const snapshots = new CandidateSnapshotStore(ctx.handle.db);
      const selected = await snapshots.get(decision.selectedSnapshotId!);
      const manager = new SoulseekTransferManager(
        ctx.handle.db,
        new SlskdDownloadExecutor(client())
      );
      const id = await manager.start({
        resourceRef: `album:${albumId}`,
        albumIdentityId: albumId,
        candidate: decision.winner!.candidate,
        snapshotId: decision.selectedSnapshotId!,
        binding,
      });
      expect(lastBatchFiles).toEqual(filenames.map((filename) => ({ filename, size: 30_000_000 })));
      const batch = path.join(downloadsRoot, lastDestination);
      const sources: string[] = [];
      for (let index = 0; index < filenames.length; index++) {
        const dir = layout === "nested" ? path.join(batch, `CD${index + 1}`) : batch;
        await mkdir(dir, { recursive: true });
        const source = path.join(dir, filenames[index]!.split("/").at(-1)!);
        await writeFile(source, Buffer.from(`original-disc-${index + 1}`));
        sources.push(source);
      }
      transferFiles[lastBatchId] = filenames.map((filename) => ({
        filename,
        state: "Completed, Succeeded",
        size: 30_000_000,
        bytesTransferred: 30_000_000,
      }));
      searchResponses = [];
      const restarted = new SoulseekTransferManager(
        ctx.handle.db,
        new SlskdDownloadExecutor(client())
      );
      const result = await restarted.pollOnce(id, importer());
      expect(result.state).toBe("imported");
      expect(result.import?.status).toBe("imported");
      expect(result.import?.fulfilled.map((track) => track.discNumber).sort()).toEqual([1, 2]);
      expect(new Set(result.import!.fulfilled.map((track) => track.file)).size).toBe(2);
      for (let index = 0; index < sources.length; index++) {
        expect(await readFile(sources[index]!)).toEqual(Buffer.from(`original-disc-${index + 1}`));
        const fulfilled = result.import!.fulfilled.find((track) => track.discNumber === index + 1)!;
        expect(await readFile(fulfilled.file)).toEqual(await readFile(sources[index]!));
      }
      expect(await snapshots.get(decision.selectedSnapshotId!)).toEqual(selected);
      const intents = await ctx.handle.db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .orderBy("plan_id")
        .execute();
      const mappings = await ctx.handle.db
        .selectFrom("track_file_mappings")
        .selectAll()
        .orderBy("track_id")
        .execute();
      const operations = await ctx.handle.db
        .selectFrom("file_operations")
        .selectAll()
        .orderBy("id")
        .execute();
      expect(intents).toHaveLength(2);
      expect(intents.every((intent) => intent.status === "completed")).toBe(true);
      expect(mappings).toHaveLength(2);
      await ctx.handle.db
        .updateTable("soulseek_transfers")
        .set({ state: "completed", completed_path: lastDestination })
        .where("id", "=", id)
        .execute();
      const probe = vi.fn(async () => {
        throw new Error("Completed receipts must recover without probing");
      });
      const recovered = await new SoulseekTransferManager(
        ctx.handle.db,
        new SlskdDownloadExecutor(client())
      ).pollOnce(id, importer(probe));
      expect(recovered.state).toBe("imported");
      expect(recovered.import?.fulfilled).toHaveLength(2);
      expect(probe).not.toHaveBeenCalled();
      expect(
        await ctx.handle.db
          .selectFrom("music_import_fulfillments")
          .selectAll()
          .orderBy("plan_id")
          .execute()
      ).toEqual(intents);
      expect(
        await ctx.handle.db
          .selectFrom("track_file_mappings")
          .selectAll()
          .orderBy("track_id")
          .execute()
      ).toEqual(mappings);
      expect(
        await ctx.handle.db.selectFrom("file_operations").selectAll().orderBy("id").execute()
      ).toEqual(operations);
    }
  );

  it("refuses a changed edition after selecting a multi-disc candidate without dispatching a batch", async () => {
    const artist = await music.createArtist({ name: "Stale disc artist" });
    const { albumId } = await music.addAlbum(artist, {
      title: "Stale discs",
      discCount: 2,
      tracks: [
        { disc: 1, track: 1, title: "Opening" },
        { disc: 2, track: 1, title: "Closing" },
      ],
    });
    const binding = await captureMusicImportBinding(ctx.handle.db, albumId);
    searchResponses = [
      {
        username: "peer",
        files: ["CD1/01 Opening.flac", "CD2/01 Closing.flac"].map((name) => ({
          filename: `@@/Album/${name}`,
          size: 100,
        })),
      },
    ];
    const decision = await new SoulseekAcquisition(ctx.handle.db, client()).searchAndDecide(
      `album:${albumId}`,
      [{ strategy: "album", query: "Stale discs" }],
      binding.tracks,
      { requireComplete: true, minFormatTier: "lossless" }
    );
    expect(decision.winner).not.toBeNull();
    await ctx.handle.db
      .updateTable("tracks")
      .set({ title: "Changed canonical title" })
      .where("id", "=", binding.tracks[0]!.id)
      .execute();
    const manager = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    await expect(
      manager.start({
        resourceRef: `album:${albumId}`,
        albumIdentityId: albumId,
        candidate: decision.winner!.candidate,
        binding,
      })
    ).rejects.toThrow(/changed|review/i);
    expect(lastBatchId).toBe("");
    for (const table of [
      "soulseek_transfers",
      "import_plans",
      "file_operations",
      "track_file_mappings",
    ] as const)
      expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
  });

  it("keeps full edition disc context while searching only a missing second-disc track", async () => {
    const artist = await music.createArtist({ name: "Missing disc artist" });
    const { albumId } = await music.addAlbum(artist, {
      title: "Missing discs",
      discCount: 2,
      tracks: [
        { disc: 1, track: 1, title: "Opening" },
        { disc: 2, track: 1, title: "Closing" },
      ],
    });
    const binding = await captureMusicImportBinding(ctx.handle.db, albumId);
    const qualityPolicy = await readMusicQualityPolicy(ctx.handle.db, binding);
    const wanted = binding.tracks.filter((track) => track.discNumber === 2);
    searchResponses = [
      {
        username: "peer",
        files: ["CD1/01 Opening.flac", "CD2/01 Closing.flac"].map((name) => ({
          filename: `@@/Album/${name}`,
          size: 100,
        })),
      },
    ];
    const assertCurrent = vi.fn(async () => {});
    const decision = await new SoulseekAcquisition(ctx.handle.db, client()).searchAndDecide(
      `album:${albumId}`,
      [{ strategy: "missing track", query: "Closing" }],
      wanted,
      { requireComplete: false, minFormatTier: "lossless" },
      { qualityPolicy, assertCurrent, editionTracks: binding.tracks }
    );
    expect(assertCurrent).toHaveBeenCalledTimes(4);
    expect(
      decision.evaluations.find((evaluation) => evaluation.candidate.folder === "@@/Album")
        ?.completeness
    ).toMatchObject({ expectedTracks: 1, matchedTracks: 1, complete: true });
    expect(
      decision.evaluations.find((evaluation) => evaluation.candidate.folder.endsWith("CD1"))
        ?.completeness.matchedTracks
    ).toBe(0);
    expect(decision.winner?.candidate.folder).toBe("@@/Album/CD2");
    const selected = await new CandidateSnapshotStore(ctx.handle.db).get(
      decision.selectedSnapshotId!
    );
    expect(selected?.matchEvidence.editionTrackPositions).toHaveLength(2);
    expect(selected?.matchEvidence.wantedTrackIds).toEqual(wanted.map((track) => track.id));
    expect(lastBatchId).toBe("");
  });

  it.each(["missing", "duplicate"])(
    "holds %s remote/local association before probing or journal writes",
    async (kind) => {
      const albumId = await seed();
      const offered = candidate("association");
      offered.files = [
        { filename: "@@/CD1/01 Breathe.flac", extension: "flac", sizeBytes: 30_000_000 },
      ];
      if (kind === "duplicate")
        offered.files.push({ ...offered.files[0]!, filename: "@@/CD2/01 Breathe.flac" });
      const manager = new SoulseekTransferManager(
        ctx.handle.db,
        new SlskdDownloadExecutor(client())
      );
      const id = await manager.start({
        resourceRef: `album:${albumId}`,
        albumIdentityId: albumId,
        candidate: offered,
      });
      const batch = path.join(downloadsRoot, lastDestination);
      await mkdir(batch, { recursive: true });
      const source = path.join(batch, kind === "missing" ? "renamed.flac" : "01 Breathe.flac");
      await writeFile(source, Buffer.from("unassociated-source"));
      transferFiles[lastBatchId] = offered.files.map((file) => ({
        filename: file.filename,
        state: "Completed, Succeeded",
        size: 30_000_000,
        bytesTransferred: 30_000_000,
      }));
      const probe = vi.fn(ffprobe);
      const result = await manager.pollOnce(id, importer(probe));
      expect(result.state).toBe("needs_review");
      expect(result.import?.reason).toMatch(/file evidence.*ambiguous/i);
      expect(probe).not.toHaveBeenCalled();
      expect(await readFile(source)).toEqual(Buffer.from("unassociated-source"));
      for (const table of [
        "file_assets",
        "track_file_mappings",
        "import_plans",
        "file_operations",
        "music_import_fulfillments",
      ] as const)
        expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
    }
  );

  it.each([1, 2])(
    "retains a remote disc %i constraint through a flat local batch",
    async (disc) => {
      const artist = await music.createArtist({ name: "Disc proof artist" });
      const { albumId } = await music.addAlbum(artist, {
        title: "Disc proof",
        discCount: 2,
        tracks: [
          { disc: 1, track: 1, title: "Intro", durationSeconds: 60 },
          { disc: 2, track: 1, title: "Reprise", durationSeconds: 163 },
        ],
      });
      const offered = candidate("wrong-disc");
      offered.folder = `@@/Album/CD${disc}`;
      offered.files = [
        {
          filename: `@@/Album/CD${disc}/01 Reprise.flac`,
          sizeBytes: 30_000_000,
          extension: "flac",
        },
      ];
      const manager = new SoulseekTransferManager(
        ctx.handle.db,
        new SlskdDownloadExecutor(client())
      );
      const id = await manager.start({
        resourceRef: `album:${albumId}`,
        albumIdentityId: albumId,
        candidate: offered,
      });
      const batch = path.join(downloadsRoot, lastDestination);
      await mkdir(batch, { recursive: true });
      const source = path.join(batch, "01 Reprise.flac");
      await writeFile(source, Buffer.from("wrong-disc-source-preserved"));
      transferFiles[lastBatchId] = [
        {
          filename: offered.files[0]!.filename,
          state: "Completed, Succeeded",
          size: 30_000_000,
          bytesTransferred: 30_000_000,
        },
      ];
      const result = await manager.pollOnce(id, importer());
      expect(result.state).toBe(disc === 1 ? "failed" : "imported");
      expect(await readFile(source)).toEqual(Buffer.from("wrong-disc-source-preserved"));
      if (disc === 1) {
        for (const table of [
          "file_assets",
          "track_file_mappings",
          "import_plans",
          "file_operations",
          "music_import_fulfillments",
        ] as const)
          expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
      } else {
        expect(result.import?.fulfilled[0]?.discNumber).toBe(2);
        expect(result.import?.fulfilled).toHaveLength(1);
        expect(await readFile(result.import!.fulfilled[0]!.file)).toEqual(
          Buffer.from("wrong-disc-source-preserved")
        );
        expect(
          (await ctx.handle.db.selectFrom("music_import_fulfillments").selectAll().execute())[0]
            ?.status
        ).toBe("completed");
        const intents = await ctx.handle.db
          .selectFrom("music_import_fulfillments")
          .selectAll()
          .execute();
        const mappings = await ctx.handle.db
          .selectFrom("track_file_mappings")
          .selectAll()
          .execute();
        const operations = await ctx.handle.db.selectFrom("file_operations").selectAll().execute();
        const saved = await ctx.handle.db
          .selectFrom("soulseek_transfers")
          .select("candidate")
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        const envelope = JSON.parse(saved.candidate);
        envelope.candidate.files = [null];
        await ctx.handle.db
          .updateTable("soulseek_transfers")
          .set({
            state: "completed",
            completed_path: lastDestination,
            candidate: JSON.stringify(envelope),
          })
          .where("id", "=", id)
          .execute();
        const recovered = await manager.pollOnce(id, importer());
        expect(recovered.state).toBe("imported");
        expect(recovered.import?.fulfilled[0]?.trackId).toBe(result.import?.fulfilled[0]?.trackId);
        expect(
          await ctx.handle.db.selectFrom("music_import_fulfillments").selectAll().execute()
        ).toEqual(intents);
        expect(await ctx.handle.db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(
          mappings
        );
        expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual(
          operations
        );
        expect(await readFile(source)).toEqual(Buffer.from("wrong-disc-source-preserved"));
      }
    }
  );

  it.each(["changed", "missing", "artist-changed"])(
    "holds a restarted transfer with %s quality evidence without importing",
    async (kind) => {
      const albumId = await seed();
      const manager = new SoulseekTransferManager(
        ctx.handle.db,
        new SlskdDownloadExecutor(client())
      );
      const id = await manager.start({
        resourceRef: `album:${albumId}`,
        albumIdentityId: albumId,
        candidate: candidate("policy-restart"),
      });
      const original = await ctx.handle.db
        .selectFrom("soulseek_transfers")
        .select("candidate")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      if (kind === "changed")
        await new PolicyRepository(ctx.handle.db).setFields(
          { scopeType: "domain", scopeId: "music" },
          { requireComplete: false }
        );
      else if (kind === "artist-changed") {
        const album = await ctx.handle.db
          .selectFrom("album_groups")
          .select("artist_identity_id")
          .where("identity_id", "=", albumId)
          .executeTakeFirstOrThrow();
        await new PolicyRepository(ctx.handle.db).setFields(
          { scopeType: "source", scopeId: `artist:${album.artist_identity_id}` },
          { requireComplete: false }
        );
      } else {
        const envelope = JSON.parse(original.candidate);
        delete envelope.qualityPolicy;
        await ctx.handle.db
          .updateTable("soulseek_transfers")
          .set({ candidate: JSON.stringify(envelope) })
          .where("id", "=", id)
          .execute();
      }
      await ctx.handle.db
        .updateTable("soulseek_transfers")
        .set({ state: "downloading", completed_path: null })
        .where("id", "=", id)
        .execute();
      const importAlbumTransfer = vi.fn(async () => {
        throw new Error("must not import");
      });
      const fakeImporter = { importAlbumTransfer } as unknown as SoulseekMusicImport;
      const restarted = new SoulseekTransferManager(
        ctx.handle.db,
        new SlskdDownloadExecutor(client())
      );
      expect((await restarted.pollOnce(id, fakeImporter)).state).toBe("needs_review");
      expect(importAlbumTransfer).not.toHaveBeenCalled();
      if (kind !== "missing")
        expect(
          (
            await ctx.handle.db
              .selectFrom("soulseek_transfers")
              .select("candidate")
              .where("id", "=", id)
              .executeTakeFirstOrThrow()
          ).candidate
        ).toBe(original.candidate);
      expect(await ctx.handle.db.selectFrom("soulseek_peer_history").selectAll().execute()).toEqual(
        []
      );
    }
  );

  for (const phase of ["capabilities", "credentials"] as const) {
    for (const change of ["authority", "binding"] as const) {
      it(`rechecks ${change} after ${phase} before the download POST`, async () => {
        const albumId = await seed();
        let allowed = true;
        let keys = 0;
        const mutate = async () => {
          if (change === "authority") allowed = false;
          else
            await ctx.handle.db
              .updateTable("tracks")
              .set({ title: "Changed at request boundary" })
              .execute();
        };
        const http = fakeHttp();
        const guardedClient = new SlskdClient(
          {
            request: async (url: string | URL, options?: { method?: string; body?: string }) => {
              const response = await http.request(url, options);
              if (
                phase === "capabilities" &&
                new URL(String(url)).pathname === "/api/v0/application"
              )
                await mutate();
              return response;
            },
          } as never,
          {
            baseUrl: "http://slskd.local",
            getApiKey: async () => {
              if (++keys === 2 && phase === "credentials") await mutate();
              return "k";
            },
          }
        );
        const manager = new SoulseekTransferManager(
          ctx.handle.db,
          new SlskdDownloadExecutor(guardedClient)
        );
        const id = await manager.start({
          resourceRef: `album:${albumId}`,
          albumIdentityId: albumId,
          candidate: candidate("preflight"),
          assertActive: async () => {
            if (!allowed) throw new Error("execution no longer authorized");
          },
        });
        expect(lastBatchId).toBe("");
        const row = await ctx.handle.db
          .selectFrom("soulseek_transfers")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        expect(row.state).toBe("needs_review");
        expect((await manager.activeFor(`album:${albumId}`))?.id).toBe(id);
        expect(
          await ctx.handle.db.selectFrom("soulseek_peer_history").selectAll().execute()
        ).toEqual([]);
      });
    }
  }

  it("refuses stale reviewed metadata before enqueue or durable transfer insertion", async () => {
    const albumId = await seed();
    const binding = await captureMusicImportBinding(ctx.handle.db, albumId);
    await ctx.handle.db.updateTable("tracks").set({ title: "Changed while searching" }).execute();
    const manager = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    await expect(
      manager.start({
        resourceRef: `album:${albumId}`,
        albumIdentityId: albumId,
        candidate: candidate("changed"),
        binding,
      })
    ).rejects.toThrow(/changed/);
    expect(lastBatchId).toBe("");
    expect(await manager.active()).toEqual([]);
  });

  it("retains unresolved journal work instead of starting another acquisition", async () => {
    const albumId = await seed();
    const manager = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await manager.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: candidate("pending"),
    });
    await ctx.handle.db
      .updateTable("soulseek_transfers")
      .set({ state: "completed", completed_path: lastDestination })
      .where("id", "=", id)
      .execute();
    const fakeImporter = {
      importAlbumTransfer: async () => ({
        status: "needs_review",
        fulfilled: [],
        rejected: [],
        reason: "placed target changed",
      }),
    } as unknown as SoulseekMusicImport;
    expect((await manager.pollOnce(id, fakeImporter)).state).toBe("needs_review");
    expect((await manager.activeFor(`album:${albumId}`))?.id).toBe(id);
    const recovered = {
      importAlbumTransfer: async () => ({
        status: "imported",
        fulfilled: [],
        rejected: [],
        reason: null,
      }),
    } as unknown as SoulseekMusicImport;
    expect((await manager.pollOnce(id, recovered)).state).toBe("imported");
    expect(
      (
        await ctx.handle.db
          .selectFrom("soulseek_transfers")
          .select("error")
          .where("id", "=", id)
          .executeTakeFirst()
      )?.error
    ).toBeNull();
  });

  it("resumes with the persisted policy and target, not caller overrides", async () => {
    const albumId = await seed();
    const manager = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await manager.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: candidate("policy"),
    });
    await ctx.handle.db
      .updateTable("soulseek_transfers")
      .set({ state: "completed", completed_path: lastDestination })
      .where("id", "=", id)
      .execute();
    const fakeImporter = {
      importAlbumTransfer: async (
        input: Parameters<SoulseekMusicImport["importAlbumTransfer"]>[0]
      ) => {
        expect(input).toMatchObject({
          transferId: id,
          binding: { albumIdentityId: albumId },
          policy: { requireLossless: true, preserveSource: false, allowUpgrade: false },
        });
        return { status: "imported", fulfilled: [], rejected: [], reason: null };
      },
    } as unknown as SoulseekMusicImport;
    expect(
      (await manager.pollOnce(id, fakeImporter, { requireLossless: false, allowUpgrade: true }))
        .state
    ).toBe("imported");
  });

  it("retains a legacy unbound transfer for review instead of guessing current targets", async () => {
    const albumId = await seed();
    const manager = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await manager.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: candidate("legacy"),
    });
    const row = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const stored = JSON.parse(row.candidate);
    delete stored.binding;
    await ctx.handle.db
      .updateTable("soulseek_transfers")
      .set({ candidate: JSON.stringify(stored) })
      .where("id", "=", id)
      .execute();
    const fakeImporter = {
      importAlbumTransfer: async () => {
        throw new Error("must not import");
      },
    } as unknown as SoulseekMusicImport;
    expect((await manager.pollOnce(id, fakeImporter)).state).toBe("needs_review");
    expect((await manager.activeFor(`album:${albumId}`))?.id).toBe(id);
    expect(
      await ctx.handle.db.selectFrom("soulseek_peer_history").selectAll().execute()
    ).toHaveLength(0);
  });

  it("persists the exact edition and import policy before enqueue", async () => {
    const albumId = await seed();
    const manager = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await manager.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: candidate("bound"),
    });
    const row = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(row.candidate)).toMatchObject({
      version: 2,
      binding: {
        version: 1,
        albumIdentityId: albumId,
        editionId: (await music.getAlbum(albumId))!.editions[0]!.id,
      },
      policy: { requireLossless: true, preserveSource: false },
    });
  });

  it("refuses a changed edition on restart without calling the importer", async () => {
    const albumId = await seed();
    const c = candidate("stale");
    const manager = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await manager.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: c,
    });
    await ctx.handle.db.updateTable("tracks").set({ title: "Changed during download" }).execute();
    transferFiles[lastBatchId] = [
      {
        id: "f1",
        filename: c.files[0]!.filename,
        size: 30_000_000,
        bytesTransferred: 30_000_000,
        state: "Completed, Succeeded",
      },
    ];
    let imports = 0;
    const fakeImporter = {
      importAlbumTransfer: async () => {
        imports++;
        return { status: "imported", fulfilled: [], rejected: [], reason: null };
      },
    } as unknown as SoulseekMusicImport;
    const result = await manager.pollOnce(id, fakeImporter, POLICY);
    expect(result.state).toBe("needs_review");
    expect(imports).toBe(0);
    expect((await manager.activeFor(`album:${albumId}`))?.id).toBe(id);
  });

  it("persists the batch identity before the remote enqueue side effect", async () => {
    const albumId = await seed();
    const c = candidate("crashPeer");
    const prepared = {
      batchId: "11111111-1111-4111-8111-111111111111",
      destination: "mediarr/11111111-1111-4111-8111-111111111111",
    };
    const fakeExecutor = {
      prepare: () => prepared,
      start: async () => {
        const row = await ctx.handle.db
          .selectFrom("soulseek_transfers")
          .select(["candidate", "state"])
          .where("resource_ref", "=", `album:${albumId}`)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(row.candidate)).toMatchObject(prepared);
        expect(row.state).toBe("queued");
        throw new Error("simulated interruption after remote acceptance");
      },
    } as unknown as SlskdDownloadExecutor;
    const manager = new SoulseekTransferManager(ctx.handle.db, fakeExecutor);
    const id = await manager.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: c,
    });
    const stored = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(stored.candidate)).toMatchObject(prepared);
  });

  it("start → poll(in-progress) → complete → journaled import → album fulfilled", async () => {
    const albumId = await seed();
    const c = candidate("peerA");
    const mgr = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await mgr.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: c,
    });

    // slskd reports the file still downloading
    transferFiles[lastBatchId] = [
      {
        id: "f1",
        filename: c.files[0]!.filename,
        size: 30_000_000,
        bytesTransferred: 10_000_000,
        state: "InProgress",
      },
    ];
    let step = await mgr.pollOnce(id, importer(), POLICY);
    expect(step.state).toBe("in-progress");

    // the downloaded file now exists on disk and slskd reports completed
    const completedDir = path.join(downloadsRoot, lastDestination);
    await mkdir(completedDir, { recursive: true });
    await writeFile(path.join(completedDir, "01 Breathe.flac"), Buffer.from("flac"));
    transferFiles[lastBatchId] = [
      {
        id: "f1",
        filename: c.files[0]!.filename,
        size: 30_000_000,
        bytesTransferred: 30_000_000,
        state: "Completed, Succeeded",
      },
    ];
    step = await mgr.pollOnce(id, importer(), POLICY);
    expect(step.state).toBe("imported");
    expect(step.import?.fulfilled).toHaveLength(1);
    // the album track is fulfilled
    expect((await music.getAlbum(albumId))!.editions[0]!.tracks[0]!.files).toHaveLength(1);
    // peer credited with a success
    expect(
      (
        await ctx.handle.db
          .selectFrom("soulseek_peer_history")
          .selectAll()
          .where("username", "=", "peerA")
          .executeTakeFirst()
      )?.successes
    ).toBe(1);
  });

  it("resumes after a restart without state loss (durable record + idempotent import)", async () => {
    const albumId = await seed();
    const c = candidate("peerB");
    const mgr1 = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await mgr1.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: c,
    });

    // "process restarts" — a brand new manager reads the durable transfer and resumes
    const mgr2 = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const active = await mgr2.active();
    expect(active.map((a) => a.id)).toContain(id);
    expect((await mgr2.activeFor(`album:${albumId}`))?.id).toBe(id);

    const completedDir = path.join(downloadsRoot, lastDestination);
    await mkdir(completedDir, { recursive: true });
    await writeFile(path.join(completedDir, "01 Breathe.flac"), Buffer.from("flac"));
    transferFiles[lastBatchId] = [
      {
        id: "f1",
        filename: c.files[0]!.filename,
        size: 30_000_000,
        bytesTransferred: 30_000_000,
        state: "Completed, Succeeded",
      },
    ];
    const step = await mgr2.pollOnce(id, importer(), POLICY);
    expect(step.state).toBe("imported");
    // polling again is a no-op (idempotent)
    expect((await mgr2.pollOnce(id, importer(), POLICY)).state).toBe("imported");
    expect((await music.getAlbum(albumId))!.editions[0]!.tracks[0]!.files).toHaveLength(1);
  });

  it("a peer disappearing during transfer is a normal failure (Hunt can pick another)", async () => {
    const albumId = await seed();
    const c = candidate("gonePeer");
    const mgr = new SoulseekTransferManager(ctx.handle.db, new SlskdDownloadExecutor(client()));
    const id = await mgr.start({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      candidate: c,
    });
    transferFiles[lastBatchId] = []; // no transfers => peer offline
    const step = await mgr.pollOnce(id, importer(), POLICY);
    expect(step.state).toBe("failed");
    const row = await ctx.handle.db
      .selectFrom("soulseek_transfers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    expect(row?.state).toBe("failed");
    expect(
      (
        await ctx.handle.db
          .selectFrom("soulseek_peer_history")
          .selectAll()
          .where("username", "=", "gonePeer")
          .executeTakeFirst()
      )?.failures
    ).toBe(1);
  });
});

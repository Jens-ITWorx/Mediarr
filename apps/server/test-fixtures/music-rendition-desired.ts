import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import {
  captureMusicImportBinding,
  captureMusicRenditionBinding,
  captureMusicDesiredRenditionBinding,
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
  type MusicDesiredRenditionBinding,
  SlskdClient,
  SlskdDownloadExecutor,
  SoulseekTransferManager,
  SoulseekMusicImport,
} from "@mediarr/soulseek";
import { RemotePathMapper } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";

/** Disposable registered rendition plus a real journaled synthetic import; no native codec claim. */
export async function createMusicDesiredFixture(
  create: () => Promise<TestDbContext>,
  legacyFirst = false
) {
  const ctx = await create();
  const db = ctx.handle.db;
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-music-desired-"));
  const library = path.join(directory, "music");
  const downloads = path.join(directory, "downloads");
  await mkdir(path.join(downloads, "source"), { recursive: true });
  const bytes = Buffer.from("synthetic Music desired-settings import, not native codec evidence");
  await writeFile(path.join(downloads, "source", "01 One.flac"), bytes);
  const music = new MusicRepository(db);
  const artistId = await music.createArtist({ name: "Desired journal artist" });
  const album = await music.addAlbum(artistId, {
    title: "Desired journal album",
    tracks: [{ disc: 1, track: 1, title: "One", durationSeconds: 60 }],
  });
  const rootId = await new RootFolderRepository(db).create({
    domain: "music",
    path: library,
    label: "Music",
  });
  const goal = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
  const profileId = await new RepresentationProfileRepository(db).create({
    domain: "music",
    name: "Desired journal profile",
    slots: [
      {
        key: "primary",
        label: "Primary",
        rootFolderId: rootId,
        qualityProfileId: null,
        audioTarget: goal,
        clientTag: null,
        required: true,
      },
    ],
  });
  const target = {
    albumIdentityId: album.albumId,
    editionId: album.editionId,
    representationId: randomUUID(),
  };
  const importerFor = (musicLibraryRoot: string) =>
    new SoulseekMusicImport(db, {
      musicLibraryRoot,
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
      pathMapper: new RemotePathMapper([{ remotePrefix: downloads, localPrefix: downloads }]),
      ffprobeRunner: async () =>
        JSON.stringify({
          format: { format_name: "flac", duration: "60" },
          streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
        }),
      authorizeWrite: testWriteAuthorizer(),
      authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.music-desired"),
    });
  if (legacyFirst) {
    const original = await importerFor(library).importAlbumTransfer({
      resourceRef: `album:${target.albumIdentityId}`,
      albumIdentityId: target.albumIdentityId,
      completedPath: "source",
      transferId: randomUUID(),
      binding: await captureMusicImportBinding(db, target.albumIdentityId),
      policy: { requireLossless: true, preserveSource: false },
    });
    if (original.status !== "imported") throw new Error("Synthetic legacy import fixture failed");
  }
  await db
    .insertInto("music_representations")
    .values({
      id: target.representationId,
      edition_id: target.editionId,
      profile_id: profileId,
      root_folder_id: rootId,
      slot_key: "primary",
      audio_target: JSON.stringify(goal),
      configuration_revision: "a".repeat(64),
      status: "prepared",
      created_at: new Date().toISOString(),
    })
    .execute();
  const binding = await captureMusicRenditionBinding(db, target);
  const importer = importerFor(path.join(directory, "must-not-use-legacy"));
  const importFile = () =>
    importer.importRenditionTransfer({
      resourceRef: `music-rendition:${target.representationId}`,
      albumIdentityId: target.albumIdentityId,
      completedPath: "source",
      transferId: randomUUID(),
      binding,
      policy: { requireLossless: true, preserveSource: false },
    });
  const transferFile = async (
    importNow = true,
    peerName = "synthetic-peer",
    desired?: { binding: MusicDesiredRenditionBinding; executionJobId: string }
  ) => {
    let batch:
      | {
          id: string;
          files: { filename: string; size: number }[];
          options: { destination: string };
        }
      | undefined;
    const client = new SlskdClient(
      {
        request: async (raw: string | URL, options?: { method?: string; body?: string }) => {
          const url = new URL(String(raw));
          let body: unknown;
          if (url.pathname === "/api/v0/application" && options?.method !== "POST") {
            body = { version: "0.26.0" };
          } else if (
            url.pathname === "/api/v0/transfers/downloads/batches" &&
            options?.method === "POST"
          ) {
            batch = JSON.parse(options.body ?? "{}");
            if (!batch || !/^mediarr\/[a-f0-9-]{36}$/.test(batch.options.destination))
              throw new Error("Invalid synthetic batch");
            const destination = path.join(downloads, batch.options.destination);
            await mkdir(destination, { recursive: true });
            await writeFile(path.join(destination, "01 One.flac"), bytes);
            body = {
              batch: { id: batch.id, username: peerName, transfers: [] },
              failures: [],
            };
          } else if (
            batch &&
            options?.method !== "POST" &&
            url.pathname === `/api/v0/transfers/downloads/batches/${batch.id}`
          ) {
            body = {
              id: batch.id,
              transfers: batch.files.map((file) => ({
                filename: file.filename,
                size: file.size,
                bytesTransferred: file.size,
                state: "Completed, Succeeded",
              })),
            };
          } else throw new Error("Unexpected synthetic peer request");
          const text = JSON.stringify(body);
          return {
            statusCode: 200,
            headers: {},
            body: Buffer.from(text),
            url: String(raw),
            text: () => text,
            json: () => JSON.parse(text),
          };
        },
      } as never,
      { baseUrl: "http://synthetic-peer.invalid", getApiKey: async () => "synthetic-only" }
    );
    const manager = new SoulseekTransferManager(db, new SlskdDownloadExecutor(client));
    const authority = {
      assertActive: async () => undefined,
      authorizeMutate: async () => mintTestCapability("DB_MUTATE", "test.music-desired-transfer"),
    };
    const request = {
      resourceRef: `${desired ? "music-rendition-desired" : "music-rendition"}:${target.representationId}`,
      albumIdentityId: target.albumIdentityId,
      binding,
      ...authority,
      authorizeDownload: async () =>
        mintTestCapability("ACQUISITION", "test.music-desired-transfer"),
      candidate: {
        id: "synthetic-candidate",
        username: peerName,
        online: true,
        hasFreeUploadSlot: true,
        uploadSpeed: 5000000,
        queueLength: 0,
        folder: `@@/${binding.artist} - ${binding.title}`,
        files: [
          {
            filename: `@@/${binding.artist} - ${binding.title}/01 One.flac`,
            sizeBytes: bytes.length,
            extension: "flac",
            lengthSeconds: 60,
          },
        ],
        totalSizeBytes: bytes.length,
        audioFileCount: 1,
        observedAt: new Date().toISOString(),
      },
    };
    const id = desired
      ? await manager.startDesiredRendition({
          ...request,
          desiredBinding: desired.binding,
          correlationId: `music-rendition-desired-job:${desired.executionJobId}`,
        })
      : await manager.startRendition(request);
    if (importNow) {
      const result = desired
        ? await manager.pollDesiredRenditionOnce(id, importer, authority)
        : await manager.pollRenditionOnce(id, importer, authority);
      if (result.state !== "imported" || result.import?.fulfilled.length !== 1)
        throw new Error(`Synthetic transfer/import failed: ${JSON.stringify(result)}`);
    }
    return id;
  };
  const desiredTransferFile = async (executionJobId = randomUUID()) => {
    const desiredRootId = await new RootFolderRepository(db).create({
      domain: "music",
      path: path.join(directory, "desired-music"),
      label: "Desired Music",
    });
    const assignment = await readMusicRenditionDesiredAssignment(db, target);
    await saveMusicRenditionDesiredAssignment(
      db,
      target,
      {
        expectedRevision: assignment.revision,
        assignment: { profileId, rootFolderId: desiredRootId, audioTarget: goal },
      },
      async () => {}
    );
    const desiredBinding = await captureMusicDesiredRenditionBinding(db, {
      target,
      preparedBinding: binding,
      track: binding.tracks[0]!,
    });
    const id = await transferFile(true, "synthetic-peer", {
      binding: desiredBinding,
      executionJobId,
    });
    return { id, binding: desiredBinding, executionJobId };
  };
  const cleanup = async () => {
    await ctx.cleanup();
    const resolved = path.resolve(directory);
    if (
      path.dirname(resolved) !== path.resolve(tmpdir()) ||
      !path.basename(resolved).startsWith("mediarr-music-desired-")
    )
      throw new Error("Unexpected fixture cleanup target");
    await rm(resolved, { recursive: true, force: true });
  };
  return {
    desiredTransferFile,
    ctx,
    db,
    directory,
    library,
    rootId,
    profileId,
    target,
    binding,
    bytes,
    importFile,
    transferFile,
    cleanup,
  };
}

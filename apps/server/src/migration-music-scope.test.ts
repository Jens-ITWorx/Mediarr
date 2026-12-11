import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { lstatSourceIdentity, RemotePathMapper } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { captureMusicRenditionBinding, SoulseekMusicImport } from "@mediarr/soulseek";
import { MigrationExecution } from "./services/migrationExecution.js";
import { captureMigrationScope, resolveMigrationScopeResource } from "./services/migrationScope.js";

/**
 * Master TODO 218 / 2026-10-29 owner decision 1: Partial takeover of one reviewed Music rendition.
 * Covered tracks import, the rest stays wanted and tracks that already have a file keep it.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture(options: { unmonitoredThird?: boolean } = {}) {
  const ctx = await createSqliteTestDb();
  const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-music-scope-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });
  const db = ctx.handle.db;
  const rootPath = path.join(tmp, "music");
  mkdirSync(rootPath);
  const music = new MusicRepository(db);
  const artistId = await music.createArtist({ name: "Scoped artist" });
  const { albumId, editionId } = await music.addAlbum(artistId, {
    title: "Scoped album",
    tracks: [
      { disc: 1, track: 1, title: "First track", durationSeconds: 60 },
      { disc: 1, track: 2, title: "Second track", durationSeconds: 60 },
      { disc: 1, track: 3, title: "Third track", durationSeconds: 60 },
    ],
  });
  const tracks = await db
    .selectFrom("tracks")
    .select(["id", "track_number"])
    .where("album_edition_id", "=", editionId)
    .orderBy("track_number")
    .execute();
  if (options.unmonitoredThird)
    await db.updateTable("tracks").set({ monitored: 0 }).where("id", "=", tracks[2]!.id).execute();
  const rootId = await new RootFolderRepository(db).create({
    domain: "music",
    path: rootPath,
    label: "Lossless",
  });
  const slot = {
    key: "flac",
    label: "FLAC",
    qualityProfileId: null,
    rootFolderId: rootId,
    clientTag: "music-flac",
    required: true,
    audioTarget: { version: 1 as const, tier: "lossless" as const, codec: "flac" },
  };
  const profileId = await new RepresentationProfileRepository(db).create({
    domain: "music",
    name: "Lossless",
    slots: [slot],
  });
  const representationId = randomUUID();
  await db
    .insertInto("music_representations")
    .values({
      id: representationId,
      edition_id: editionId,
      profile_id: profileId,
      root_folder_id: rootId,
      slot_key: "flac",
      audio_target: JSON.stringify(slot.audioTarget),
      configuration_revision: "a".repeat(64),
      status: "prepared",
      created_at: nowIso(),
    })
    .execute();
  const resourceRef = `music-rendition:${representationId}`;
  const scope = await captureMigrationScope(db, {
    version: 3,
    domain: "music",
    rootFolderIds: [rootId],
    selections: [{ resourceRef, slotKey: "flac" }],
  });
  await db
    .insertInto("app_settings")
    .values([
      {
        key: "migration.takeover.state",
        value: JSON.stringify({ mode: "partial", version: 1, scope }),
        updated_at: nowIso(),
      },
    ])
    .execute();
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({
      value: (eb) => eb.ref("excluded.value"),
      updated_at: (eb) => eb.ref("excluded.updated_at"),
    }))
    .execute();
  const target = { albumIdentityId: albumId, editionId, representationId };
  return {
    db,
    tmp,
    rootPath,
    rootId,
    profileId,
    albumId,
    editionId,
    representationId,
    resourceRef,
    scope,
    target,
    tracks: tracks.map((track) => track.id),
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const downloads = (f: Fixture, files: string[]) => {
  const dir = path.join(f.tmp, "downloads", "flac");
  mkdirSync(dir, { recursive: true });
  for (const name of files) writeFileSync(path.join(dir, name), `rendition bytes ${name}`);
  return dir;
};

async function importInScope(f: Fixture, execution = new MigrationExecution(f.db)) {
  const binding = await captureMusicRenditionBinding(f.db, f.target);
  const importer = new SoulseekMusicImport(f.db, {
    musicLibraryRoot: path.join(f.tmp, "must-not-use-legacy-root"),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    pathMapper: new RemotePathMapper([
      { remotePrefix: path.join(f.tmp, "downloads"), localPrefix: path.join(f.tmp, "downloads") },
    ]),
    ffprobeRunner: async () =>
      JSON.stringify({
        format: { format_name: "flac", duration: "60" },
        streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
      }),
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.music-scope"),
    verifyTarget: (targetPath) => execution.verifyTarget(targetPath),
    verifyImportResources: (refs) => execution.allowsImportResources(refs),
  });
  return execution.runMusicRendition("music.rendition.acquire", f.target, () =>
    importer.importRenditionTransfer({
      resourceRef: f.resourceRef,
      albumIdentityId: f.albumId,
      completedPath: "flac",
      transferId: randomUUID(),
      binding,
      policy: { requireLossless: true, preserveSource: false },
    })
  );
}

it("pins album, edition, profile, root and the edition's monitored tracks under v3 only", async () => {
  const f = await fixture();
  const pin = f.scope.resourcePins![0]!;
  expect(f.scope.version).toBe(3);
  expect(pin).toMatchObject({
    resourceRef: f.resourceRef,
    domain: "music",
    profileId: f.profileId,
    slotKey: "flac",
    rootFolderId: f.rootId,
    albumId: f.albumId,
    editionId: f.editionId,
  });
  expect(pin.trackRefs).toEqual(f.tracks.map((id) => `track:${id}`).sort());
  // v1/v2 never carry a Music unit, and a Music scope always needs v3
  await expect(
    captureMigrationScope(f.db, {
      version: 2,
      domain: "music",
      rootFolderIds: [f.rootId],
      selections: [{ resourceRef: f.resourceRef, slotKey: "flac" }],
    })
  ).rejects.toThrow(/require scope version 3/);
  await expect(
    resolveMigrationScopeResource(f.db, { ...f.scope, version: 2 }, f.resourceRef, "flac")
  ).rejects.toThrow(/requires scope version 3/);
  // album-level and track-level refs are never Partial units
  await expect(
    captureMigrationScope(f.db, {
      version: 3,
      domain: "music",
      rootFolderIds: [f.rootId],
      selections: [{ resourceRef: `album:${f.albumId}`, slotKey: "flac" }],
    })
  ).rejects.toThrow(/not a reviewable Partial unit/);
});

it("goes stale when the edition's tracks, the profile root or the root mount change after review", async () => {
  const f = await fixture();
  expect(
    (await resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, "flac")).trackRefs
  ).toHaveLength(3);
  await f.db.updateTable("tracks").set({ monitored: 0 }).where("id", "=", f.tracks[1]!).execute();
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, "flac")).rejects.toThrow(
    /changed after review/
  );
  await f.db.updateTable("tracks").set({ monitored: 1 }).where("id", "=", f.tracks[1]!).execute();
  await f.db
    .updateTable("album_groups")
    .set({ monitored: 0 })
    .where("identity_id", "=", f.albumId)
    .execute();
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, "flac")).rejects.toThrow(
    /unmonitored/
  );
  await f.db
    .updateTable("album_groups")
    .set({ monitored: 1 })
    .where("identity_id", "=", f.albumId)
    .execute();
  // the root is replaced by another directory at the same path (a remount)
  renameSync(f.rootPath, `${f.rootPath}-old`);
  mkdirSync(f.rootPath);
  await expect(resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, "flac")).rejects.toThrow(
    /remounted after review/
  );
});

it("admits only the reviewed rendition's jobs and never album-level or destructive Music work", async () => {
  const f = await fixture();
  const execution = new MigrationExecution(f.db);
  const payload = { version: 1, target: f.target };
  await execution.runJob("music.rendition.acquire", payload, async () => {
    expect(await execution.allows("job:music.rendition.acquire", "acquire")).toBe(true);
    expect(await execution.allows("music.rendition.acquire", "mutate")).toBe(true);
    expect(await execution.allows("music.import.fulfill", "mutate")).toBe(true);
    expect(await execution.allows("import.execute", "mutate")).toBe(true);
    for (const op of [
      "soulseek.acquire",
      "music.dedup.execute",
      "music.title-copy",
      "music.retag",
      "library.rename",
      "music.release-grant",
    ]) {
      expect(await execution.allows(op, "mutate")).toBe(false);
      expect(await execution.allows(op, "acquire")).toBe(false);
    }
    expect(await execution.allows("import.execute", "destructive")).toBe(false);
    expect(await execution.allowsImportResources([`track:${f.tracks[0]}`])).toBe(true);
    expect(await execution.allowsImportResources([`track:${randomUUID()}`])).toBe(false);
    expect(await execution.allowsImportResources(["unmatched-file:bonus.flac"])).toBe(false);
    expect(await execution.verifyTarget(path.join(f.rootPath, "Artist", "x.flac"))).toBe(true);
    expect(await execution.verifyTarget(path.join(f.tmp, "elsewhere.flac"))).toBe(false);
  });
  for (const type of ["soulseek.acquire", "music.dedup", "music.retag", "library.rename"])
    await expect(
      execution.runJob(type, { albumIdentityId: f.albumId }, async () => true)
    ).rejects.toThrow();
  // a rendition of another edition or album is outside the pin
  await expect(
    execution.runMusicRendition(
      "music.rendition.acquire",
      { ...f.target, albumIdentityId: randomUUID() },
      async () => true
    )
  ).rejects.toThrow();
  await expect(
    execution.runMusicRendition(
      "music.rendition.acquire",
      { ...f.target, representationId: randomUUID() },
      async () => true
    )
  ).rejects.toThrow();
  // a continuation never contacts slskd
  await execution.runMusicRendition("music.import-continue", f.target, async () => {
    expect(await execution.allows("music.rendition.acquire", "acquire")).toBe(false);
    expect(await execution.allows("import.execute", "mutate")).toBe(true);
  });
  // Music renditions are never searched through the generic acquisition path
  await expect(execution.runResource(f.resourceRef, "flac", async () => true)).rejects.toThrow(
    /reviewed rendition job/
  );
});

it("imports covered tracks, keeps the existing track file and leaves missing tracks wanted", async () => {
  const f = await fixture();
  // track 2 already has a file in this rendition: it must stay exactly as it is
  const existingPath = path.join(f.rootPath, "existing", "02 Second track.flac");
  mkdirSync(path.dirname(existingPath), { recursive: true });
  writeFileSync(existingPath, "existing track bytes");
  // a real, identified existing file (an unidentified claim would fail every music import closed)
  const identity = await lstatSourceIdentity(existingPath);
  const existing = await new FileAssetRepository(f.db).upsertByPath({
    path: existingPath,
    sizeBytes: 20,
    mtime: nowIso(),
    deviceId: identity.deviceId,
    inode: identity.inode,
  });
  await f.db
    .insertInto("music_representation_files")
    .values({
      representation_id: f.representationId,
      edition_id: f.editionId,
      track_id: f.tracks[1]!,
      file_asset_id: existing.id,
    })
    .execute();
  // the payload covers tracks 1 and 2; track 3 is missing from it
  downloads(f, ["01 First track.flac", "02 Second track.flac"]);
  const result = await importInScope(f);
  expect(
    result.fulfilled.map((row) => row.trackId),
    JSON.stringify(result)
  ).toEqual([f.tracks[0]]);
  expect(result.rejected.map((row) => row.reason)).toEqual([
    expect.stringMatching(/already present/),
  ]);
  const mapped = await f.db
    .selectFrom("music_representation_files")
    .select(["track_id", "file_asset_id"])
    .where("representation_id", "=", f.representationId)
    .orderBy("track_id")
    .execute();
  expect(mapped.find((row) => row.track_id === f.tracks[1])?.file_asset_id).toBe(existing.id);
  expect(mapped.some((row) => row.track_id === f.tracks[2])).toBe(false);
  expect(readFileSync(existingPath, "utf8")).toBe("existing track bytes");
  const operations = await f.db.selectFrom("file_operations").selectAll().execute();
  expect(operations.length).toBeGreaterThan(0);
  expect(operations.some((op) => op.kind === "recycle" || op.kind === "unlink")).toBe(false);
  expect(
    operations.every((op) =>
      (op.target_path ?? f.rootPath).replace(/\\/g, "/").startsWith(f.rootPath.replace(/\\/g, "/"))
    )
  ).toBe(true);
});

it("refuses the whole import when a file maps to a track outside the reviewed rendition", async () => {
  const f = await fixture({ unmonitoredThird: true });
  // track 3 is part of the edition but not of the reviewed (monitored) pin
  downloads(f, ["01 First track.flac", "03 Third track.flac"]);
  const result = await importInScope(f);
  expect(result.status).toBe("needs_review");
  expect(result.fulfilled).toEqual([]);
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
  expect(await f.db.selectFrom("music_representation_files").select("track_id").execute()).toEqual(
    []
  );
});

it("refuses the whole import when an audio file matches no track of the edition", async () => {
  const f = await fixture();
  downloads(f, ["01 First track.flac", "Bonus remix.flac"]);
  const result = await importInScope(f);
  expect(result.status).toBe("needs_review");
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
});

it("stops before any journal write when the pin went stale after admission", async () => {
  const f = await fixture();
  downloads(f, ["01 First track.flac"]);
  const execution = new MigrationExecution(f.db);
  // a newly added track after review changes the edition's pinned track set
  await f.db
    .insertInto("tracks")
    .values({
      id: randomUUID(),
      album_edition_id: f.editionId,
      disc_number: 1,
      track_number: 4,
      title: "Added later",
      recording_external_id: null,
      duration_seconds: 60,
      monitored: 1,
    })
    .execute();
  await expect(importInScope(f, execution)).rejects.toThrow();
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toHaveLength(0);
});

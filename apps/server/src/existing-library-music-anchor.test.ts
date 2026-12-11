import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, MusicRepository } from "@mediarr/domain";
import { scanExistingLibrary } from "./services/existing-library.js";
import { reconcileDonorFiles, type DonorFileSnapshot } from "@mediarr/migration";

// Automatic writers must not undo explicit Music file-assignment review.
let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>;
let dir: string;
let file: string;
let assetId: string;
let albumId: string;
let editionId: string;
let artistId: string;
let originalTrackId: string;
const bytes = Buffer.from("Disposable anchor compatibility audio fixture; no real media.");
const root = () => ({
  id: "library:music",
  kind: "library" as const,
  domain: "music",
  path: dir,
  writable: false,
});
const probe = async () =>
  JSON.stringify({
    streams: [{ codec_type: "audio", codec_name: "flac" }],
    format: {
      format_name: "flac",
      duration: "150",
      tags: {
        artist: "Anchor Artist",
        album: "Anchor Album",
        title: "Original recording",
        track: "1",
        disc: "1",
      },
    },
  });
async function mappings() {
  return ctx.handle.db
    .selectFrom("track_file_mappings")
    .selectAll()
    .where("file_asset_id", "=", assetId)
    .orderBy("track_id")
    .execute();
}
async function anchor() {
  return (
    await sql`select * from music_file_assignments where file_asset_id = ${assetId}`.execute(
      ctx.handle.db
    )
  ).rows;
}
async function inventory() {
  const db = ctx.handle.db;
  return {
    files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    albums: await db.selectFrom("album_groups").selectAll().orderBy("identity_id").execute(),
    editions: await db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
    tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
    physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
    owners: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
  };
}
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-anchor-compat-"));
  file = path.join(dir, "01.flac");
  await writeFile(file, bytes);
  const db = ctx.handle.db;
  expect(await scanExistingLibrary(db, root(), { mode: "apply", probe })).toMatchObject({
    registered: 1,
    review: 0,
  });
  const mapping = await db
    .selectFrom("track_file_mappings as m")
    .innerJoin("tracks as t", "t.id", "m.track_id")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .innerJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
    .select([
      "m.file_asset_id",
      "m.track_id",
      "e.id as edition_id",
      "a.identity_id as album_id",
      "a.artist_identity_id",
    ])
    .executeTakeFirstOrThrow();
  assetId = mapping.file_asset_id;
  originalTrackId = mapping.track_id;
  editionId = mapping.edition_id;
  albumId = mapping.album_id;
  artistId = mapping.artist_identity_id;
  await sql`insert into music_file_assignments
    (file_asset_id, album_identity_id, edition_id, revision, updated_at)
    values (${assetId}, ${albumId}, ${editionId}, ${randomUUID()}, ${new Date().toISOString()})`.execute(
    db
  );
});
afterEach(async () => {
  await ctx?.cleanup();
  if (dir) {
    const relative = path.relative(path.resolve(tmpdir()), path.resolve(dir));
    if (
      !relative ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      !path.basename(dir).startsWith("mediarr-anchor-compat-")
    )
      throw new Error("Unsafe scratch fixture cleanup");
    await rm(dir, { recursive: true, force: true });
  }
});

describe("retained Music anchor compatibility", () => {
  it("existing-library apply must not restore an explicitly detached anchored file", async () => {
    const music = new MusicRepository(ctx.handle.db);
    await music.unmapTrack(originalTrackId);
    expect(await mappings()).toEqual([]);
    const retained = await anchor();
    const before = await inventory();
    const report = await scanExistingLibrary(ctx.handle.db, root(), { mode: "apply", probe });
    expect(report).toMatchObject({ registered: 0, ownershipReconciled: 0, review: 1 });
    expect(await inventory()).toEqual(before);
    expect(await readFile(file)).toEqual(bytes);
    expect(await anchor()).toEqual(retained);
    expect(
      await mappings(),
      `Future anchor must prevent automatic reattachment; report=${JSON.stringify(report)}`
    ).toEqual([]);
  });

  it("donor reconciliation must not restore the old track after an anchored correction", async () => {
    const db = ctx.handle.db;
    // Donor reconciliation stores normalized slash paths, including on Windows.
    await db
      .updateTable("file_assets")
      .set({ path: file.replaceAll("\\", "/") })
      .where("id", "=", assetId)
      .execute();
    const correctedTrackId = randomUUID();
    await db
      .insertInto("tracks")
      .values({
        id: correctedTrackId,
        album_edition_id: editionId,
        disc_number: 1,
        track_number: 2,
        title: "Reviewed correct recording",
        recording_external_id: null,
        duration_seconds: 150,
        monitored: 0,
      })
      .execute();
    const music = new MusicRepository(db);
    await music.unmapTrack(originalTrackId);
    // Seed the result of explicit manual review; automatic mapFileToTracks must not bypass an anchor.
    await db
      .insertInto("track_file_mappings")
      .values({ file_asset_id: assetId, track_id: correctedTrackId })
      .execute();
    const expected = await mappings();
    expect(expected).toEqual([{ file_asset_id: assetId, track_id: correctedTrackId }]);
    const retained = await anchor();
    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(artistId, {
      provider: "musicbrainz",
      namespace: "artist",
      value: "fixture-artist",
    });
    await identities.setExternalAlias(albumId, {
      provider: "musicbrainz",
      namespace: "album",
      value: "fixture-album",
    });
    const snapshot: DonorFileSnapshot = {
      source: { app: "lidarr", version: null, location: "isolated synthetic snapshot; no network" },
      rootFolders: [dir],
      items: [
        {
          provider: "musicbrainz",
          externalId: "fixture-artist",
          title: "Anchor Artist",
          hasFile: true,
        },
      ],
      files: [
        {
          domain: "track",
          provider: "musicbrainz",
          externalId: "fixture-artist",
          itemTitle: "Anchor Artist",
          album: { musicbrainzId: "fixture-album", title: "Anchor Album" },
          trackNumbers: [{ disc: 1, track: 1 }],
          donorPath: file,
          sizeBytes: bytes.length,
          dateAdded: null,
          quality: null,
          resolution: null,
          languages: [],
          mediaInfo: null,
        },
      ],
    };
    const before = await inventory();
    const report = await reconcileDonorFiles(db, snapshot, {
      mode: "apply",
      stat: async (requested) => {
        expect(path.resolve(requested)).toBe(path.resolve(file));
        const current = await stat(file);
        return {
          sizeBytes: current.size,
          mtime: current.mtime.toISOString(),
          deviceId: String(current.dev),
          inode: String(current.ino),
          linkCount: current.nlink,
        };
      },
    });
    expect(report.counts).toMatchObject({ matchedIdentity: 1, verified: 1 });
    expect(await inventory()).toEqual(before);
    expect(report.changes.assetsCreated).toBe(0);
    expect(await readFile(file)).toEqual(bytes);
    expect(await anchor()).toEqual(retained);
    expect(
      await mappings(),
      `Future anchor must preserve the reviewed mapping; report=${JSON.stringify(report.changes)}`
    ).toEqual(expected);
    expect(report.changes.linksCreated).toBe(0);
    expect(report.counts.unmatchedTrack).toBe(1);
  });
});

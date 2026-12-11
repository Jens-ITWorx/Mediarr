import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { sql, nowIso } from "@mediarr/database";
import {
  MusicRepository, IdentityRepository, FileAssetRepository,
  RootFolderRepository, RepresentationProfileRepository,
} from "@mediarr/domain";
import { MusicBrainzProvider } from "@mediarr/metadata";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

const dir = mkdtempSync(path.join(tmpdir(), "mediarr-music-release-red-"));
const ctx = await createSqliteTestDb();
const db = ctx.handle.db;
const runtime = createRuntime(db, { dataDir: dir });
const app = await buildApp({
  config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
  dbHandle: ctx.handle,
  runtime,
  webDistDir: path.join(dir, "none"),
});
let cookie: string;
const releaseMbid = "a8b3f2a1-0000-4000-8000-000000000002";
const groupMbid = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
const release = {
  releaseMbid,
  releaseGroupMbid: groupMbid,
  title: "Fixture album",
  date: "2020",
  country: "GB",
  formats: ["CD"],
  discCount: 1,
  candidates: [],
  tracks: [{ disc: 1, track: 1, title: "New first", recordingId: null, durationSeconds: 60 }],
};
beforeAll(async () => {
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});
afterAll(async () => {
  vi.restoreAllMocks();
  await runtime.stop();
  await app.close();
  await ctx.cleanup();
  rmSync(dir, { recursive: true, force: true });
});
async function album() {
  const music = new MusicRepository(db);
  const artist = await music.createArtist({ name: "Fixture artist" });
  const result = await music.addAlbum(artist, {
    title: "Fixture album",
    tracks: [{ disc: 1, track: 1, title: "Original" }],
  });
  await new IdentityRepository(db).setExternalAlias(result.albumId, {
    provider: "musicbrainz",
    namespace: "album",
    value: groupMbid,
  });
  return result;
}
async function snapshot() {
  return {
    tracks: await db.selectFrom("tracks").selectAll().orderBy("id").execute(),
    editions: await db.selectFrom("album_editions").selectAll().orderBy("id").execute(),
    aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
    conflicts: await db.selectFrom("identity_conflicts").selectAll().orderBy("id").execute(),
    mappings: await db.selectFrom("track_file_mappings").selectAll().orderBy("track_id").execute(),
    assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
    representations: await db.selectFrom("music_representations").selectAll().orderBy("id").execute(),
    renditionFiles: await db.selectFrom("music_representation_files").selectAll().orderBy("representation_id").execute(),
    events: await db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "music.album.release.changed")
      .orderBy("id")
      .execute(),
  };
}
function choose(albumId: string) {
  return app.inject({
    method: "POST",
    url: `/api/v1/music/albums/${albumId}/release`,
    headers: { cookie },
    payload: { releaseMbid },
  });
}

async function prepareSlot(editionId: string) {
  const id = randomUUID();
  const root = await new RootFolderRepository(db).create({
    domain: "music", path: `/fixture/${id}`, label: "Prepared root",
  });
  const profile = await new RepresentationProfileRepository(db).create({
    name: `Prepared ${id}`, domain: "music",
    slots: [{ key: "flac", label: "FLAC", rootFolderId: root,
      qualityProfileId: null, clientTag: null, required: true }],
  });
  await db.insertInto("music_representations").values({
    id, edition_id: editionId, slot_key: "flac", profile_id: profile,
    root_folder_id: root, audio_target: JSON.stringify({ version: 1, tier: "lossless" }),
    configuration_revision: "a".repeat(64), status: "prepared", created_at: nowIso(),
  }).execute();
  return id;
}

it.each([false, true])("reports prepared edition ownership as locked even without live files: mapped=%s", async (mapped) => {
  const target = await album();
  const slot = await prepareSlot(target.editionId);
  if (mapped) {
    const file = await new FileAssetRepository(db).upsertByPath({
      path: `/fixture/${slot}.flac`, sizeBytes: 123,
    });
    await new FileAssetRepository(db).markMissing(file.id);
    await db.insertInto("music_representation_files").values({
      representation_id: slot, edition_id: target.editionId,
      track_id: target.trackIds[0]!, file_asset_id: file.id,
    }).execute();
  }
  const before = await snapshot();
  const list = vi.spyOn(runtime.musicBrainz, "releasesForGroup").mockResolvedValue([]);
  const tracks = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockResolvedValue(release);
  try {
    const response = await app.inject({ method: "GET", url: `/api/v1/music/albums/${target.albumId}/releases`, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().locked).toBe(true);
    expect((await choose(target.albumId)).statusCode).toBe(409);
    expect(tracks).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  } finally { list.mockRestore(); tracks.mockRestore(); }
});

it("refreshes prepared ownership committed during release-list provider I/O", async () => {
  const target = await album();
  const list = vi.spyOn(runtime.musicBrainz, "releasesForGroup").mockImplementation(async () => {
    await prepareSlot(target.editionId);
    return [];
  });
  try {
    const response = await app.inject({ method: "GET", url: `/api/v1/music/albums/${target.albumId}/releases`, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().locked).toBe(true);
  } finally { list.mockRestore(); }
});

it("keeps another edition's prepared slot from locking the selected edition", async () => {
  const target = await album();
  const sibling = randomUUID();
  await db.insertInto("album_editions").values({
    id: sibling, album_group_identity_id: target.albumId, name: "Other edition",
    is_default: 0, disc_count: 1, external_release_id: null,
  }).execute();
  await prepareSlot(sibling);
  const list = vi.spyOn(runtime.musicBrainz, "releasesForGroup").mockResolvedValue([]);
  try {
    const response = await app.inject({ method: "GET", url: `/api/v1/music/albums/${target.albumId}/releases`, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().locked).toBe(false);
  } finally { list.mockRestore(); }
});

it("preserves a prepared slot committed during replacement-track provider I/O", async () => {
  const target = await album();
  let changed: Awaited<ReturnType<typeof snapshot>> | undefined;
  const tracks = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockImplementation(async () => {
    await prepareSlot(target.editionId);
    changed = await snapshot();
    return release;
  });
  try {
    expect((await choose(target.albumId)).statusCode).toBe(409);
    expect(tracks).toHaveBeenCalledOnce();
    expect(await snapshot()).toEqual(changed);
  } finally { tracks.mockRestore(); }
});

it("refuses release-group drift during listing rather than attaching the old provider results", async () => {
  const target = await album();
  const list = vi.spyOn(runtime.musicBrainz, "releasesForGroup").mockImplementation(async () => {
    await db.updateTable("external_aliases")
      .set({ value: "f5093c06-23e3-404f-aeaa-40f72885ee3a" })
      .where("identity_id", "=", target.albumId).where("namespace", "=", "album").execute();
    return [];
  });
  try {
    const response = await app.inject({ method: "GET", url: `/api/v1/music/albums/${target.albumId}/releases`, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(409);
  } finally { list.mockRestore(); }
});

it("retains the missing release-group listing 404 without provider contact", async () => {
  const target = await album();
  await db.deleteFrom("external_aliases").where("identity_id", "=", target.albumId).execute();
  const list = vi.spyOn(runtime.musicBrainz, "releasesForGroup");
  try {
    const response = await app.inject({ method: "GET", url: `/api/v1/music/albums/${target.albumId}/releases`, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(404);
    expect(list).not.toHaveBeenCalled();
  } finally { list.mockRestore(); }
});

it("rechecks current administrator authority after replacement-track provider I/O", async () => {
  const target = await album();
  const before = await snapshot();
  const tracks = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockImplementation(async () => {
    await db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
    return release;
  });
  try {
    expect((await choose(target.albumId)).statusCode).toBe(403);
    expect(await snapshot()).toEqual(before);
  } finally {
    tracks.mockRestore();
    await db.updateTable("users").set({ role: "admin" }).where("username", "=", "admin").execute();
  }
});

it.each([1, 2])("rolls back if administrator access is revoked at mutation grant %s", async (stage) => {
  const target = await album();
  const before = await snapshot();
  const tracks = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockResolvedValue(release);
  const authorize = runtime.authorizeDatabaseMutation.bind(runtime);
  let calls = 0;
  const gate = vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, operation) => {
    const grant = await authorize(trx, operation);
    if (operation === "music.album.release" && ++calls === stage)
      await trx.updateTable("users").set({ disabled_at: nowIso() })
        .where("username", "=", "admin").execute();
    return grant;
  });
  try {
    expect((await choose(target.albumId)).statusCode).toBe(403);
    expect(await snapshot()).toEqual(before);
    expect((await db.selectFrom("users").select("disabled_at").where("username", "=", "admin").executeTakeFirstOrThrow()).disabled_at).toBeNull();
  } finally { tracks.mockRestore(); gate.mockRestore(); }
});

it("rolls back metadata and the audit if current administrator authority changes during audit", async () => {
  const target = await album();
  const before = await snapshot();
  const tracks = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockResolvedValue(release);
  await sql`create trigger revoke_release_actor before insert on events when new.type = 'music.album.release.changed'
    begin update users set role = 'user' where username = 'admin'; end`.execute(db);
  try {
    expect((await choose(target.albumId)).statusCode).toBe(403);
    expect(await snapshot()).toEqual(before);
    expect((await db.selectFrom("users").select("role").where("username", "=", "admin").executeTakeFirstOrThrow()).role).toBe("admin");
  } finally {
    tracks.mockRestore();
    await sql`drop trigger revoke_release_actor`.execute(db);
  }
});

it("rolls back metadata and the audit when Observe is enabled during audit", async () => {
  const target = await album();
  const before = await snapshot();
  const tracks = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockResolvedValue(release);
  await sql`create trigger observe_release_audit before insert on events when new.type = 'music.album.release.changed'
    begin insert into app_settings (key, value, updated_at) values ('runtime.denyAllSideEffects', '1', '2026-10-12T00:00:00Z')
    on conflict (key) do update set value = '1'; end`.execute(db);
  try {
    expect((await choose(target.albumId)).statusCode).toBe(503);
    expect(await snapshot()).toEqual(before);
  } finally {
    tracks.mockRestore();
    await sql`drop trigger observe_release_audit`.execute(db);
    await db.deleteFrom("app_settings").where("key", "=", "runtime.denyAllSideEffects").execute();
  }
});

it("rolls back track replacement when recording the release alias fails", async () => {
  const target = await album();
  const before = await snapshot();
  const stub = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockResolvedValue(release);
  await sql`create trigger fail_release_alias before insert on external_aliases when new.namespace = 'release'
    begin select raise(abort, 'fixture alias failure'); end`.execute(db);
  try {
    expect((await choose(target.albumId)).statusCode).toBeGreaterThanOrEqual(400);
    expect(await snapshot()).toEqual(before);
  } finally {
    stub.mockRestore();
    await sql`drop trigger fail_release_alias`.execute(db);
  }
});

it("rechecks denied mutation authority after the provider request", async () => {
  const target = await album();
  const before = await snapshot();
  const stub = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockImplementation(async () => {
    await db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
      .execute();
    return release;
  });
  try {
    expect((await choose(target.albumId)).statusCode).toBe(503);
    expect(await snapshot()).toEqual(before);
  } finally {
    stub.mockRestore();
    await db.deleteFrom("app_settings").where("key", "=", "runtime.denyAllSideEffects").execute();
  }
});

it.each([null, "f5093c06-23e3-404f-aeaa-40f72885ee3a"])(
  "refuses an unproven or different release group: %s",
  async (releaseGroupMbid) => {
    const target = await album();
    const before = await snapshot();
    const stub = vi
      .spyOn(runtime.musicBrainz, "releaseTracks")
      .mockResolvedValue({ ...release, releaseGroupMbid });
    try {
      expect((await choose(target.albumId)).statusCode).toBe(409);
      expect(await snapshot()).toEqual(before);
    } finally {
      stub.mockRestore();
    }
  }
);

it("preserves newer edition state committed during the provider request", async () => {
  const target = await album();
  let changed: Awaited<ReturnType<typeof snapshot>> | undefined;
  const stub = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockImplementation(async () => {
    await db
      .updateTable("tracks")
      .set({ title: "Newer operator track" })
      .where("album_edition_id", "=", target.editionId)
      .execute();
    changed = await snapshot();
    return release;
  });
  try {
    expect((await choose(target.albumId)).statusCode).toBe(409);
    expect(await snapshot()).toEqual(changed);
  } finally {
    stub.mockRestore();
  }
});

it("commits edition, tracks, alias and one audit before best-effort publication", async () => {
  const target = await album();
  const editionCredits = {
    version: 1 as const,
    releaseMbid,
    releaseGroupMbid: groupMbid,
    release: [{ name: "Various Artists", joinphrase: "", artistMbid: null }],
    tracks: [
      {
        disc: 1,
        track: 1,
        title: "New first",
        recordingId: null,
        credits: [{ name: "Singer One", joinphrase: "", artistMbid: null }],
      },
    ],
  };
  const stub = vi
    .spyOn(runtime.musicBrainz, "releaseTracks")
    .mockResolvedValue({ ...release, editionCredits });
  let publishedState: { durableEvent: boolean; title: string | undefined } | undefined;
  const publish = vi.spyOn(runtime.events, "publishCommitted").mockImplementation(async (event) => {
    publishedState = {
      durableEvent: Boolean(
        await db.selectFrom("events").select("id").where("id", "=", event.id).executeTakeFirst()
      ),
      title: (await new MusicRepository(db).getAlbum(target.albumId))?.editions[0]?.tracks[0]
        ?.title,
    };
    throw new Error("fixture notification failure");
  });
  try {
    expect((await choose(target.albumId)).json()).toMatchObject({
      ok: true,
      releaseMbid,
      tracks: 1,
    });
    expect(publish).toHaveBeenCalledOnce();
    expect(publishedState).toEqual({ durableEvent: true, title: "New first" });
    expect(
      JSON.parse(
        (
          await db
            .selectFrom("album_editions")
            .select("artist_credits")
            .where("id", "=", target.editionId)
            .executeTakeFirstOrThrow()
        ).artist_credits!
      )
    ).toEqual(editionCredits);
    expect(
      await db
        .selectFrom("events")
        .select("id")
        .where("type", "=", "music.album.release.changed")
        .where("resource_ref", "=", `album:${target.albumId}`)
        .execute()
    ).toHaveLength(1);
    expect(
      await db
        .selectFrom("external_aliases")
        .select("value")
        .where("identity_id", "=", target.albumId)
        .where("namespace", "=", "release")
        .executeTakeFirst()
    ).toEqual({ value: releaseMbid });
  } finally {
    stub.mockRestore();
    publish.mockRestore();
  }
});

it("rolls back the release alias and track graph if its audit cannot commit", async () => {
  const target = await album();
  const before = await snapshot();
  const stub = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockResolvedValue(release);
  await sql`create trigger fail_music_audit before insert on events when new.type = 'music.album.release.changed'
    begin select raise(abort, 'fixture music audit failure'); end`.execute(db);
  try {
    expect((await choose(target.albumId)).statusCode).toBe(500);
    expect(await snapshot()).toEqual(before);
  } finally {
    stub.mockRestore();
    await sql`drop trigger fail_music_audit`.execute(db);
  }
});

it("preserves mapped tracks and missing FileAsset evidence on refused replacement", async () => {
  const target = await album();
  const assets = new FileAssetRepository(db);
  const asset = await assets.upsertByPath({
    path: path.join(dir, "synthetic-missing.flac"),
    sizeBytes: 123,
  });
  await assets.markMissing(asset.id);
  await new MusicRepository(db).mapFileToTracks(asset.id, target.trackIds);
  const before = await snapshot();
  const stub = vi.spyOn(runtime.musicBrainz, "releaseTracks").mockResolvedValue(release);
  try {
    expect((await choose(target.albumId)).statusCode).toBe(409);
    expect(await snapshot()).toEqual(before);
  } finally {
    stub.mockRestore();
  }
});

it.each([{ tracks: [] }, { tracks: [release.tracks[0]!, release.tracks[0]!] }])(
  "refuses empty or ambiguous provider tracks",
  async ({ tracks }) => {
    const target = await album();
    const before = await snapshot();
    const stub = vi
      .spyOn(runtime.musicBrainz, "releaseTracks")
      .mockResolvedValue({ ...release, tracks });
    try {
      expect((await choose(target.albumId)).statusCode).toBe(409);
      expect(await snapshot()).toEqual(before);
    } finally {
      stub.mockRestore();
    }
  }
);

it("denies non-admin selection before contacting the provider", async () => {
  const target = await album();
  const before = await snapshot();
  const stub = vi.spyOn(runtime.musicBrainz, "releaseTracks");
  await db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
  try {
    expect((await choose(target.albumId)).statusCode).toBe(403);
    expect(stub).not.toHaveBeenCalled();
    expect(await snapshot()).toEqual(before);
  } finally {
    stub.mockRestore();
    await db.updateTable("users").set({ role: "admin" }).where("username", "=", "admin").execute();
  }
});

it("does not let automatic resolution overwrite a populated edition's chosen release", async () => {
  const target = await album();
  await new IdentityRepository(db).setExternalAlias(target.albumId, {
    provider: "musicbrainz",
    namespace: "release",
    value: releaseMbid,
  });
  await db
    .updateTable("album_editions")
    .set({ external_release_id: releaseMbid })
    .where("id", "=", target.editionId)
    .execute();
  const before = await snapshot();
  const stub = vi
    .spyOn(runtime.musicBrainz, "tracksForReleaseGroup")
    .mockResolvedValue({ ...release, releaseMbid: "a8b3f2a1-0000-4000-8000-000000000001" });
  try {
    const jobId = await runtime.engine.enqueue(
      "music.resolve-tracks",
      { albumId: target.albumId, releaseGroupMbid: groupMbid },
      { maxAttempts: 1 }
    );
    await runtime.engine.start();
    await vi.waitFor(
      async () => expect((await runtime.engine.get(jobId))?.status).toBe("succeeded"),
      { timeout: 10000 }
    );
    expect(await snapshot()).toEqual(before);
  } finally {
    await runtime.engine.stop();
    stub.mockRestore();
  }
});

it.each(["partial", "wrong-group", "complete"] as const)(
  "automatic resolution uses complete provider evidence before any canonical writes: %s",
  async (mode) => {
    const target = await album();
    await db.deleteFrom("tracks").where("album_edition_id", "=", target.editionId).execute();
    const before = await snapshot();
    const provider = new MusicBrainzProvider({
      request: async (url) => {
        const body = new URL(String(url)).pathname.endsWith("/release")
          ? { releases: [{ id: releaseMbid, title: "Fixture album", date: "2020" }] }
          : {
              id: releaseMbid,
              title: "Fixture album",
              date: "2020-05",
              "artist-credit": [{ name: "Various Artists" }],
              "release-group": { id: mode === "wrong-group" ? releaseMbid : groupMbid },
              media: [
                {
                  position: 1,
                  "track-count": 2,
                  tracks:
                    mode === "partial"
                      ? [{ position: 1, title: "Only half" }]
                      : [
                          {
                            position: 1,
                            title: "First",
                            length: 180_000,
                            "artist-credit": [{ name: "Singer One" }],
                          },
                          { position: 2, title: "Second", length: 200_000 },
                        ],
                },
              ],
            };
        return {
          statusCode: 200,
          headers: {},
          body: Buffer.from(JSON.stringify(body)),
          url: String(url),
          text: () => JSON.stringify(body),
          json: () => body,
        };
      },
    });
    const stub = vi
      .spyOn(runtime.musicBrainz, "tracksForReleaseGroup")
      .mockImplementation((group, signal, governor) =>
        provider.tracksForReleaseGroup(group, signal, governor)
      );
    const scheduled = vi.spyOn(runtime.metadataGovernor, "schedule");
    try {
      const jobId = await runtime.engine.enqueue(
        "music.resolve-tracks",
        { albumId: target.albumId, releaseGroupMbid: groupMbid },
        { maxAttempts: 1 }
      );
      await runtime.engine.start();
      await vi.waitFor(
        async () =>
          expect((await runtime.engine.get(jobId))?.status).toBe(
            mode === "complete" ? "succeeded" : "failed"
          ),
        { timeout: 15000 }
      );
      if (mode !== "complete") expect(await snapshot()).toEqual(before);
      else {
        expect(
          await db
            .selectFrom("tracks")
            .select(["track_number", "title", "duration_seconds"])
            .where("album_edition_id", "=", target.editionId)
            .orderBy("track_number")
            .execute()
        ).toEqual([
          { track_number: 1, title: "First", duration_seconds: 180 },
          { track_number: 2, title: "Second", duration_seconds: 200 },
        ]);
        expect(
          await db
            .selectFrom("album_editions")
            .select("external_release_id")
            .where("id", "=", target.editionId)
            .executeTakeFirstOrThrow()
        ).toEqual({ external_release_id: releaseMbid });
        const storedCredits = JSON.parse(
          (
            await db
              .selectFrom("album_editions")
              .select("artist_credits")
              .where("id", "=", target.editionId)
              .executeTakeFirstOrThrow()
          ).artist_credits!
        );
        expect(storedCredits.release).toEqual([
          { name: "Various Artists", joinphrase: "", artistMbid: null },
        ]);
        expect(storedCredits.tracks[0].credits).toEqual([
          { name: "Singer One", joinphrase: "", artistMbid: null },
        ]);
        expect(storedCredits.tracks[1].credits).toBeNull();
        expect((await snapshot()).assets).toEqual(before.assets);
        expect((await snapshot()).mappings).toEqual(before.mappings);
      }
      expect(stub).toHaveBeenCalledWith(
        groupMbid,
        expect.any(AbortSignal),
        runtime.metadataGovernor
      );
      expect(scheduled.mock.calls.filter(([provider]) => provider === "musicbrainz")).toHaveLength(
        2
      );
    } finally {
      await runtime.engine.stop();
      stub.mockRestore();
      scheduled.mockRestore();
    }
  }
);

it("rolls back automatic track fill when its release alias fails", async () => {
  const target = await album();
  await db.deleteFrom("tracks").where("album_edition_id", "=", target.editionId).execute();
  const before = await snapshot();
  const stub = vi.spyOn(runtime.musicBrainz, "tracksForReleaseGroup").mockResolvedValue(release);
  await sql`create trigger fail_automatic_release_alias before insert on external_aliases when new.namespace = 'release'
    begin select raise(abort, 'fixture automatic alias failure'); end`.execute(db);
  try {
    const jobId = await runtime.engine.enqueue(
      "music.resolve-tracks",
      { albumId: target.albumId, releaseGroupMbid: groupMbid },
      { maxAttempts: 1 }
    );
    await runtime.engine.start();
    await vi.waitFor(async () => expect((await runtime.engine.get(jobId))?.status).toBe("failed"), {
      timeout: 10000,
    });
    expect(await snapshot()).toEqual(before);
  } finally {
    await runtime.engine.stop();
    stub.mockRestore();
    await sql`drop trigger fail_automatic_release_alias`.execute(db);
  }
});

it.each(["mode", "group", "empty"])(
  "automatic track resolution rechecks %s after provider retrieval",
  async (change) => {
    const target = await album();
    await db.deleteFrom("tracks").where("album_edition_id", "=", target.editionId).execute();
    let observed: Awaited<ReturnType<typeof snapshot>> | undefined;
    const stub = vi
      .spyOn(runtime.musicBrainz, "tracksForReleaseGroup")
      .mockImplementation(async () => {
        if (change === "mode")
          await db
            .insertInto("app_settings")
            .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
            .execute();
        if (change === "group")
          await new IdentityRepository(db).setExternalAlias(target.albumId, {
            provider: "musicbrainz",
            namespace: "album",
            value: "f5093c06-23e3-404f-aeaa-40f72885ee3a",
          });
        observed = await snapshot();
        return change === "empty" ? { ...release, tracks: [] } : release;
      });
    try {
      const jobId = await runtime.engine.enqueue(
        "music.resolve-tracks",
        { albumId: target.albumId, releaseGroupMbid: groupMbid },
        { maxAttempts: 1 }
      );
      await runtime.engine.start();
      await vi.waitFor(
        async () =>
          expect((await runtime.engine.get(jobId))?.status).toBe(
            change === "empty" ? "succeeded" : "failed"
          ),
        { timeout: 10000 }
      );
      expect(await snapshot()).toEqual(observed);
    } finally {
      await runtime.engine.stop();
      stub.mockRestore();
      await db.deleteFrom("app_settings").where("key", "=", "runtime.denyAllSideEffects").execute();
    }
  }
);

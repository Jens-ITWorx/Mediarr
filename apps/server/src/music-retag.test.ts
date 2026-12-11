import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { FileAssetRepository, MusicRepository, IdentityRepository } from "@mediarr/domain";
import {
  musicRetagPreviewSchema,
  musicTaggingProfileViewSchema,
  type MusicTaggingProfile,
} from "@mediarr/contracts";
import {
  captureTargetContainment,
  assertFlacTagsPreserved,
  flacReviewedTagEntries,
  ImportExecutor,
  partialPathFor,
  planImport,
  readFlacPreservation,
  sourceContentSnapshot,
  StagedDerivationJournal,
  statIdentity,
} from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { musicTitleCopyBindingsSchema, readMusicTitleCopyCandidate } from "./services/musicTitleCopy.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import {
  defaultMusicTaggingProfile,
  planMusicRetag,
  type MusicRetagSources,
} from "./services/musicRetagPlan.js";
import * as musicTagPages from "./services/musicTagComparisonPage.js";
import { mp3Fixture } from "../../../packages/storage/src/mp3-preservation.fixture.js";

// Ledger 277: profile-driven retag through the existing reviewed tag-copy path.
const RELEASE = "11111111-2222-4333-8444-555555555555";
const RECORDING = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const integer = (value: number) => {
  const data = Buffer.alloc(4);
  data.writeUInt32LE(value);
  return data;
};
const block = (kind: number, data: Buffer) => {
  const header = Buffer.alloc(4);
  header[0] = kind;
  header.writeUIntBE(data.length, 1, 3);
  return Buffer.concat([header, data]);
};
/** Synthetic FLAC framing (not native codec evidence) with a trailing padding block. */
function flacFixture(entries: string[]) {
  const info = Buffer.alloc(34);
  info.writeBigUInt64BE((44100n << 44n) | (1n << 41n) | (23n << 36n) | 3307500n, 10);
  const vendor = Buffer.from("synthetic retag fixture");
  const comments = Buffer.concat([
    integer(vendor.length),
    vendor,
    integer(entries.length),
    ...entries.flatMap((entry) => [integer(Buffer.byteLength(entry)), Buffer.from(entry)]),
  ]);
  return Buffer.concat([
    Buffer.from("fLaC"),
    block(0, info),
    block(4, comments),
    block(129, Buffer.alloc(4096)),
    Buffer.from("framing fixture audio payload, not native codec acceptance"),
  ]);
}
const profile: MusicTaggingProfile = {
  version: 1,
  fields: [
    "title",
    "album",
    "discNumber",
    "trackNumber",
    "albumArtist",
    "musicBrainzReleaseId",
    "musicBrainzRecordingId",
  ],
  policy: "overwrite-managed",
  artwork: "preserve",
  replayGain: "preserve",
};

describe("profile-driven Music retag planning", () => {
  const provenance = { source: "catalog" as const, provider: null, reference: null, locked: false, fetchedAt: null };
  const sources: MusicRetagSources = {
    title: { value: "Canonical", provenance, missing: "x" },
    album: { value: "Album", provenance, missing: "x" },
    discNumber: { value: 1, provenance, missing: "x" },
    trackNumber: { value: 2, provenance, missing: "x" },
    artist: { value: "Performer", provenance, missing: "x" },
    albumArtist: { value: "Album artist", provenance, missing: "x" },
    date: { value: "2001", provenance, missing: "x" },
    musicBrainzReleaseId: { value: null, provenance: null, missing: "This edition has no MusicBrainz release" },
    musicBrainzRecordingId: { value: RECORDING, provenance, missing: "x" },
  };
  const current = {
    title: "Old",
    album: "Album",
    discNumber: "1",
    trackNumber: null,
    artist: "Someone",
    albumArtist: null,
    date: "1999",
  };
  it("reproduces the bounded catalog correction with the default profile", () => {
    const plan = planMusicRetag({ profile: defaultMusicTaggingProfile, sources, current, codec: "flac" });
    expect(plan.writerTags).toEqual({ title: "Canonical", album: "Album", discNumber: 1, trackNumber: 2 });
    expect(plan.writes).toEqual(["title", "trackNumber"]);
    expect(plan.fields.find((row) => row.field === "artist")).toMatchObject({ action: "unmanaged" });
  });
  it("fills only missing tags, explains every skip and never guesses unobserved tags", () => {
    const plan = planMusicRetag({
      profile: { ...profile, fields: [...profile.fields, "artist", "date"], policy: "fill-missing" },
      sources,
      current,
      codec: "flac",
    });
    const by = Object.fromEntries(plan.fields.map((row) => [row.field, row]));
    expect(by.title).toMatchObject({ action: "keep", reason: expect.stringMatching(/fills missing/) });
    expect(by.trackNumber).toMatchObject({ action: "write", proposed: "2" });
    expect(by.albumArtist).toMatchObject({ action: "write", proposed: "Album artist", provenance });
    expect(by.artist).toMatchObject({ action: "keep" });
    expect(by.musicBrainzReleaseId).toMatchObject({ action: "skip", reason: "This edition has no MusicBrainz release" });
    expect(by.musicBrainzRecordingId).toMatchObject({ action: "skip", reason: expect.stringMatching(/Analyze/) });
    // Kept and unmanaged tags never enter the writer review, so their raw comments stay untouched.
    expect(plan.writerTags).toEqual({ trackNumber: 2, albumArtist: "Album artist" });
  });
  it("extends MP3 only to explicitly managed album artist while unsupported fields remain skipped", () => {
    const plan = planMusicRetag({ profile, sources, current, codec: "mp3" });
    expect(plan.fields.find((row) => row.field === "albumArtist")).toMatchObject({
      action: "write",
      proposed:"Album artist",
    });
    expect(Object.keys(plan.writerTags!)).toEqual(["title", "album", "discNumber", "trackNumber", "albumArtist"]);
  });
  it("writes only the managed extra on FLAC and holds MP3, whose writer re-sets all four", () => {
    const only = { ...profile, fields: ["albumArtist" as const] };
    expect(planMusicRetag({ profile: only, sources, current, codec: "flac" }).writerTags).toEqual({
      albumArtist: "Album artist",
    });
    const mp3 = planMusicRetag({
      profile: { ...profile, fields: ["title" as const] },
      sources,
      current,
      codec: "mp3",
    });
    expect(mp3.writerTags).toBeNull();
    expect(mp3.reason).toMatch(/MP3 writer re-sets/);
  });
  it("seals no review when the catalog lacks a managed core tag, unless extras are managed", () => {
    const missing = { ...sources, album: { value: null, provenance: null, missing: "No album" } };
    const bounded = planMusicRetag({ profile: defaultMusicTaggingProfile, sources: missing, current, codec: "flac" });
    expect(bounded).toMatchObject({ writerTags: null, reason: "No album" });
    const extended = planMusicRetag({ profile, sources: missing, current, codec: "flac" });
    expect(extended.fields.find((row) => row.field === "album")).toMatchObject({ action: "skip", reason: "No album" });
    expect(extended.writerTags).not.toHaveProperty("album");
    expect(extended.writerTags).toMatchObject({ title: "Canonical", albumArtist: "Album artist" });
  });
});

describe("Music album retag routes", () => {
  let ctx: TestDbContext, app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let dir: string, root: string, source: string;
  let albumId: string, editionId: string, trackId: string, fileId: string;
  let headers: { cookie: string };
  let original: Buffer;
  const platform = process.platform;
  // Admission requires Linux for the descriptor-owned writer; no job is executed in these tests.
  const asLinux = async <T>(work: () => Promise<T>) => {
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    try {
      return await work();
    } finally {
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    }
  };
  const probe = vi.fn(async () =>
    JSON.stringify({
      format: {
        format_name: "flac",
        duration: "75",
        bit_rate: "700000",
        tags: { TITLE: "Embedded title", ALBUM: "Embedded album", TRACK: "1", DISC: "1" },
      },
      streams: [
        { codec_type: "audio", codec_name: "flac", channels: 2, sample_rate: "44100", bits_per_raw_sample: "24" },
      ],
    })
  );
  const files = () => `/api/v1/music/albums/${albumId}/editions/${editionId}/tracks/${trackId}/files`;
  const retag = () => `/api/v1/music/albums/${albumId}/retag`;
  const preview = () => app.inject({ url: retag(), headers });
  const apply = (payload: object) => app.inject({ method: "POST", url: retag(), headers, payload });
  const saveProfile = async (next: MusicTaggingProfile) => {
    const current = musicTaggingProfileViewSchema.parse(
      (await app.inject({ url: "/api/v1/music/tagging-profile", headers })).json()
    );
    return app.inject({
      method: "PUT",
      url: "/api/v1/music/tagging-profile",
      headers,
      payload: { expectedRevision: current.revision, profile: next },
    });
  };
  const analyze = async () => {
    const revision = (await app.inject({ url: files(), headers })).json().files[0].revision;
    const queued = await app.inject({
      method: "POST",
      url: `${files()}/${fileId}/analyze`,
      headers,
      payload: { expectedRevision: revision },
    });
    expect(queued.statusCode, queued.body).toBe(202);
    await runtime.engine.start();
    await vi.waitFor(
      async () => expect((await runtime.engine.get(queued.json().jobId))?.status).toBe("succeeded"),
      { timeout: 15000, interval: 20 }
    );
    await runtime.engine.stop();
  };
  const readyItem = async () => {
    const dto = musicRetagPreviewSchema.parse((await asLinux(preview)).json());
    const track = dto.tracks[0]!;
    expect(track, JSON.stringify(track)).toMatchObject({ status: "ready" });
    return {
      dto,
      body: {
        profileRevision: dto.profileRevision,
        items: [
          {
            editionId: track.editionId,
            trackId: track.trackId,
            fileId: track.fileId,
            expectedRevision: track.expectedRevision!,
            token: track.token!,
            fieldsDigest: track.fieldsDigest!,
          },
        ],
      },
    };
  };
  const snapshot = async () => {
    const db = ctx.handle.db;
    return {
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      jobs: await db.selectFrom("jobs").select(["id", "type", "status"]).orderBy("id").execute(),
      derivations: await db.selectFrom("staged_derivations").selectAll().execute(),
      receipts: await db.selectFrom("events").select("id").where("type", "=", "music.retag.queued").execute(),
      settings: await db.selectFrom("app_settings").select(["key", "value"]).orderBy("key").execute(),
    };
  };

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-retag-"));
    root = path.join(dir, "music");
    await mkdir(path.join(root, "album"), { recursive: true });
    source = path.join(root, "album", "track.flac");
    original = flacFixture([
      "TITLE=Embedded title",
      "ALBUM=Embedded album",
      `MUSICBRAINZ_TRACKID=${RECORDING}`,
      "REPLAYGAIN_TRACK_GAIN=-6.5 dB",
    ]);
    await writeFile(source, original);
    const loaded = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
    runtime = createRuntime(ctx.handle.db, { dataDir: dir, appConfig: config, pollMs: 20, ffprobeRunner: probe });
    app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-web") });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "retag-fixture-password" },
    });
    headers = { cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}` };
    await runtime.mode.setObserve(false);
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Catalog artist" });
    ({ albumId } = await music.addAlbum(artist, { title: "Catalog album", releaseYear: 2001, tracks: [] }));
    editionId = randomUUID();
    await ctx.handle.db
      .insertInto("album_editions")
      .values({
        id: editionId,
        album_group_identity_id: albumId,
        name: "Reviewed release",
        is_default: 0,
        disc_count: 1,
        external_release_id: RELEASE,
      })
      .execute();
    const group = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    await new IdentityRepository(ctx.handle.db).setExternalAlias(albumId, { provider: "musicbrainz", namespace: "album", value: group });
    await music.addTracks(editionId, [{ disc: 1, track: 1, title: "Catalog track", durationSeconds: 75, recordingId: RECORDING }], {
      externalReleaseId: RELEASE,
      artistCredits: { version: 1, releaseMbid: RELEASE, releaseGroupMbid: group,
        release: [{ name: "Various Artists", joinphrase: "", artistMbid: null }],
        tracks: [{ disc: 1, track: 1, title: "Catalog track", recordingId: RECORDING, credits: [{ name: "Catalog artist", joinphrase: "", artistMbid: null }] }],
      },
    });
    trackId = (
      await ctx.handle.db.selectFrom("tracks").select("id").where("album_edition_id", "=", editionId).executeTakeFirstOrThrow()
    ).id;
    await ctx.handle.db.updateTable("tracks").set({ recording_external_id: RECORDING }).where("id", "=", trackId).execute();
    fileId = (await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: source, ...(await statIdentity(source)) })).id;
    await music.mapFileToTracks(fileId, [trackId]);
    await runtime.ownership.ingestLibraryFile(fileId, source);
    expect((await saveProfile(profile)).statusCode).toBe(200);
    await analyze();
  });
  afterEach(async () => {
    Object.defineProperty(process, "platform", { value: platform, configurable: true });
    await app?.close();
    await runtime?.stop();
    await ctx?.cleanup();
    if (dir && path.dirname(dir) === path.resolve(tmpdir()) && path.basename(dir).startsWith("mediarr-retag-"))
      await rm(dir, { recursive: true, force: true });
  });

  it("stores a revisioned profile with admin-only, Observe-gated saves", async () => {
    const view = musicTaggingProfileViewSchema.parse((await app.inject({ url: "/api/v1/music/tagging-profile", headers })).json());
    expect(view).toMatchObject({ isDefault: false, profile, writerFields: { mp3: ["title", "album", "discNumber", "trackNumber", "albumArtist"] } });
    const stale = await app.inject({
      method: "PUT",
      url: "/api/v1/music/tagging-profile",
      headers,
      payload: { expectedRevision: "0".repeat(64), profile },
    });
    expect(stale.statusCode).toBe(409);
    const invalid = await app.inject({
      method: "PUT",
      url: "/api/v1/music/tagging-profile",
      headers,
      payload: { expectedRevision: view.revision, profile: { ...profile, artwork: "embed" } },
    });
    expect(invalid.statusCode).toBe(400);
    await runtime.mode.setObserve(true);
    expect((await saveProfile(profile)).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
    expect((await saveProfile(profile)).statusCode).toBe(403);
  });

  it("previews current versus proposed tags with provenance without touching files or state", async () => {
    const before = await snapshot();
    const bytes = await sourceContentSnapshot(source);
    const response = await asLinux(preview);
    expect(response.statusCode, response.body).toBe(200);
    const dto = musicRetagPreviewSchema.parse(response.json());
    expect(response.body).not.toContain(dir);
    const track = dto.tracks[0]!;
    expect(track).toMatchObject({ status: "ready", mode: "tags", fileName: "track.flac", operation: null });
    const by = Object.fromEntries(track.fields.map((row) => [row.field, row]));
    expect(by.title).toMatchObject({ action: "write", current: "Embedded title", proposed: "Catalog track" });
    expect(by.album).toMatchObject({ action: "write", proposed: "Catalog album" });
    expect(by.albumArtist).toMatchObject({ action: "write", current: null, proposed: "Various Artists", provenance: { source: "musicbrainz", reference: `release:${RELEASE}` } });
    expect(by.musicBrainzReleaseId).toMatchObject({
      action: "write",
      proposed: RELEASE,
      provenance: { source: "musicbrainz", reference: `release:${RELEASE}` },
    });
    expect(by.musicBrainzRecordingId).toMatchObject({ action: "keep", current: RECORDING, reason: "Already matches" });
    expect(by.date).toMatchObject({ action: "unmanaged" });
    // Off Linux the same preview is held: the descriptor-owned writer is never admitted there.
    if (platform !== "linux")
      expect(musicRetagPreviewSchema.parse((await preview()).json()).tracks[0]).toMatchObject({
        status: "held",
        reason: expect.stringMatching(/Linux/),
      });
    expect(await snapshot()).toEqual(before);
    expect(await sourceContentSnapshot(source)).toEqual(bytes);
  });

  it("OM015 exposes exact recording differences in one bounded track page and withholds stale or drifted facts", async () => {
    const url = `/api/v1/music/albums/${albumId}/editions/${editionId}/tag-comparisons?offset=0&limit=50`;
    await runtime.mode.setObserve(true);
    const before = await snapshot(), beforeBytes = await readFile(source);
    const response = await app.inject({ url, headers }); expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ tracks: [{ trackId, status: "different", differentFields: ["albumArtist", "title"], filesInspected: 1, filesTotal: 1, incomplete: false }], inspectionBudget: { maxFiles: 100, inspectedFiles: 1, incomplete: false } });
    const detail = await app.inject({ url: files(), headers }); expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().files[0].musicBrainzTags).toMatchObject({ status: "recorded", releaseMbid: RELEASE, recordingMbid: RECORDING, fields: [
      { field: "title", current: "Embedded title", expected: "Catalog track", status: "different", writable: true },
      { field: "trackNumber", current: "1", expected: "1", status: "match", writable: true },
      { field: "albumArtist", current: null, expected: "Various Artists", status: "different", writable: true },
    ] });
    expect(detail.body).not.toContain(dir); expect(response.body).not.toContain(dir);
    expect(await snapshot()).toEqual(before); expect(await readFile(source)).toEqual(beforeBytes);
    await runtime.mode.setObserve(false);
    const overflow: string[] = [];
    for (let index = 0; index < 100; index++) {
      const asset = await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: path.join(root, `unobserved-${index}.flac`), sizeBytes: 0 });
      await new MusicRepository(ctx.handle.db).mapFileToTracks(asset.id, [trackId]); overflow.push(asset.id);
    }
    const bounded = await app.inject({ url, headers });
    expect(bounded.json()).toMatchObject({ tracks: [{ status: "unknown", differentFields: [], filesTotal: 101, filesInspected: 100, incomplete: true }], inspectionBudget: { maxFiles: 100, inspectedFiles: 100, incomplete: true } });
    await ctx.handle.db.deleteFrom("track_file_mappings").where("file_asset_id", "in", overflow).execute();
    await ctx.handle.db.deleteFrom("file_assets").where("id", "in", overflow).execute();
    await writeFile(source, Buffer.concat([beforeBytes, Buffer.from("external drift")]));
    const stale = await app.inject({ url: files(), headers }); expect(stale.json().files[0].musicBrainzTags.status).toBe("stale");
    expect((await app.inject({ url, headers })).json().tracks[0].status).toBe("unknown");
    await ctx.handle.db.updateTable("tracks").set({ recording_external_id: randomUUID() }).where("id", "=", trackId).execute();
    expect((await app.inject({ url: files(), headers })).json().files[0].musicBrainzTags).toMatchObject({ status: "invalid", reason: "musicbrainz-evidence-invalid" });
    expect((await app.inject({ url, headers })).json()).toMatchObject({ tracks: [{ status: "unknown", differentFields: [], filesInspected: 0 }], inspectionBudget: { inspectedFiles: 0 } });
    const driftedPreview = musicRetagPreviewSchema.parse((await asLinux(preview)).json());
    expect(driftedPreview.tracks[0]!.fields.find(field => field.field === "albumArtist")).toMatchObject({ action: "skip", proposed: null, provenance: null });
    const originalPage = musicTagPages.getMusicTagComparisonPage;
    const revoked = vi.spyOn(musicTagPages, "getMusicTagComparisonPage").mockImplementationOnce(async (...args) => {
      const result = await originalPage(...args);
      await ctx.handle.db.updateTable("users").set({ disabled_at: new Date().toISOString() }).execute();
      return result;
    });
    try { expect((await app.inject({ url, headers })).statusCode).toBe(403); }
    finally { revoked.mockRestore(); }
  });

  it("OM015 seals and admits MP3 album artist only as explicit v4 with native field scope",async()=>{
    source=source.replace(/\.flac$/,".mp3");const bytes=await mp3Fixture();await writeFile(source,bytes,{flag:"wx"});
    await ctx.handle.db.updateTable("file_assets").set({path:source}).where("id","=",fileId).execute();
    await new FileAssetRepository(ctx.handle.db).upsertByPath({path:source,...await statIdentity(source)});await runtime.ownership.ingestLibraryFile(fileId,source);
    probe.mockResolvedValueOnce(JSON.stringify({format:{format_name:"mp3",duration:"75",tags:{title:"Old title",album:"Old album",album_artist:"Album artist",artist:"First / Second",track:"3/12",disc:"1/2"}},streams:[{codec_type:"audio",codec_name:"mp3",channels:2,sample_rate:"44100"}]}));
    await analyze();
    const info=JSON.parse((await ctx.handle.db.selectFrom("file_assets").select("media_info").where("id","=",fileId).executeTakeFirstOrThrow()).media_info!);
    expect(info.musicMp3TagCopyReview).toMatchObject({version:4,codec:"mp3",tags:{albumArtist:"Various Artists"}});
    const {dto,body}=await readyItem();expect(dto.tracks[0]!.fields.find(field=>field.field==="albumArtist")).toMatchObject({action:"write",current:"Album artist",proposed:"Various Artists"});
    const direct=await asLinux(()=>app.inject({url:`${files()}/${fileId}/title-copy?expectedRevision=${body.items[0]!.expectedRevision}&mode=mp3-tags`,headers}));
    expect(direct.json().tags).toMatchObject({current:{albumArtist:"Album artist"},proposed:{albumArtist:"Various Artists"}});
    expect((await asLinux(()=>apply(body))).json().results[0].status).toBe("queued");
    expect(await readFile(source)).toEqual(bytes);
  });

  it("applies exactly the previewed fields through the reviewed tag copy, records a receipt and is idempotent", async () => {
    const { body } = await readyItem();
    const response = await asLinux(() => apply(body));
    expect(response.statusCode, response.body).toBe(202);
    expect(response.json().results).toEqual([
      expect.objectContaining({ status: "queued", reason: null, derivationId: `flac-title-${body.items[0]!.token}` }),
    ]);
    const db = ctx.handle.db;
    const jobs = await db.selectFrom("jobs").select(["type", "payload"]).where("type", "=", "music.title-copy").execute();
    expect(jobs).toHaveLength(1);
    expect(JSON.parse(jobs[0]!.payload)).toMatchObject({ mode: "tags", fileId, token: body.items[0]!.token });
    // The sealed writer review carries exactly the previewed tags; the writer derives entries from it.
    const info = JSON.parse(
      (await db.selectFrom("file_assets").select("media_info").where("id", "=", fileId).executeTakeFirstOrThrow()).media_info!
    );
    expect(info.musicFlacTagCopyReview.tags).toEqual({
      title: "Catalog track",
      album: "Catalog album",
      discNumber: 1,
      trackNumber: 1,
      albumArtist: "Various Artists",
      musicBrainzReleaseId: RELEASE,
    });
    expect(flacReviewedTagEntries(info.musicFlacTagCopyReview.tags, await readFlacPreservation(source))).toEqual([
      "TITLE=Catalog track",
      "ALBUM=Catalog album",
      "DISCNUMBER=1",
      "TRACKNUMBER=1",
      "ALBUMARTIST=Various Artists",
      `MUSICBRAINZ_ALBUMID=${RELEASE}`,
    ]);
    const receipts = await db.selectFrom("events").select(["payload", "resource_ref"]).where("type", "=", "music.retag.queued").execute();
    expect(receipts).toHaveLength(1);
    const receipt = JSON.parse(receipts[0]!.payload);
    expect(receipts[0]!.resource_ref).toBe(`album:${albumId}`);
    expect(receipt).toMatchObject({ fileId, fieldsDigest: body.items[0]!.fieldsDigest, originalRetained: true, profile });
    expect(receipt.fields.filter((row: { action: string }) => row.action === "write").map((row: { field: string }) => row.field)).toEqual([
      "title",
      "album",
      "albumArtist",
      "musicBrainzReleaseId",
    ]);
    expect(receipt.fields.find((row: { field: string }) => row.field === "musicBrainzReleaseId").provenance).toMatchObject({
      source: "musicbrainz",
    });
    // A retried review reuses the queued job and never duplicates the receipt.
    const retry = await asLinux(() => apply(body));
    expect(retry.statusCode, retry.body).toBe(202);
    expect(retry.json().results[0]).toMatchObject({ status: "reused", jobId: response.json().results[0].jobId });
    expect(await db.selectFrom("jobs").select("id").where("type", "=", "music.title-copy").execute()).toHaveLength(1);
    expect(await db.selectFrom("events").select("id").where("type", "=", "music.retag.queued").execute()).toHaveLength(1);
    expect(await readFile(source)).toEqual(original);
  });

  it("refuses drift in the file revision, the previewed fields or the profile", async () => {
    const { body } = await readyItem();
    const tampered = { ...body, items: [{ ...body.items[0]!, fieldsDigest: "f".repeat(64) }] };
    const digestDrift = await asLinux(() => apply(tampered));
    expect(digestDrift.json().results[0]).toMatchObject({ status: "refused", reason: expect.stringMatching(/fields changed/) });
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ mtime: new Date(Date.now() - 86_400_000).toISOString() })
      .where("id", "=", fileId)
      .execute();
    const fileDrift = await asLinux(() => apply(body));
    expect(fileDrift.statusCode, fileDrift.body).toBe(202);
    expect(fileDrift.json().results[0]).toMatchObject({ status: "refused" });
    expect((await saveProfile({ ...profile, policy: "fill-missing" })).statusCode).toBe(200);
    expect((await asLinux(() => apply(body))).statusCode).toBe(409);
    expect(await ctx.handle.db.selectFrom("jobs").select("id").where("type", "=", "music.title-copy").execute()).toEqual([]);
    expect(await ctx.handle.db.selectFrom("events").select("id").where("type", "=", "music.retag.queued").execute()).toEqual([]);
    expect(await readFile(source)).toEqual(original);
  });

  it("refuses shared ownership as review work", async () => {
    const { body } = await readyItem();
    const second = randomUUID();
    await ctx.handle.db
      .insertInto("tracks")
      .values({
        id: second,
        album_edition_id: editionId,
        disc_number: 1,
        track_number: 2,
        title: "Second",
        recording_external_id: null,
        duration_seconds: 5,
        monitored: 1,
      })
      .execute();
    await ctx.handle.db.insertInto("track_file_mappings").values({ track_id: second, file_asset_id: fileId }).execute();
    const dto = musicRetagPreviewSchema.parse((await asLinux(preview)).json());
    expect(dto.tracks.every((track) => track.status === "held")).toBe(true);
    expect(dto.tracks[0]!.reason).toMatch(/Shared track mappings/);
    const result = await asLinux(() => apply(body));
    expect(result.json().results[0]).toMatchObject({ status: "refused" });
    expect(await ctx.handle.db.selectFrom("jobs").select("id").where("type", "=", "music.title-copy").execute()).toEqual([]);
  });

  it("blocks apply under deny-all and for non-admins while preview stays read-only", async () => {
    const { body } = await readyItem();
    await runtime.mode.setObserve(true);
    const denied = await asLinux(() => apply(body));
    expect(denied.statusCode).toBe(503);
    const held = musicRetagPreviewSchema.parse((await asLinux(preview)).json());
    expect(held.tracks[0]).toMatchObject({ status: "held", reason: expect.stringMatching(/Observe/) });
    await runtime.mode.setObserve(false);
    await ctx.handle.db.updateTable("users").set({ role: "user" }).execute();
    expect((await asLinux(() => apply(body))).statusCode).toBe(403);
    expect(await ctx.handle.db.selectFrom("jobs").select("id").where("type", "=", "music.title-copy").execute()).toEqual([]);
    expect(await readFile(source)).toEqual(original);
  });

  it("surfaces an interrupted tagged copy for recovery instead of queueing another", async () => {
    const { body } = await readyItem();
    const item = body.items[0]!;
    const queued = await asLinux(() => apply(body));
    expect(queued.json().results[0].status).toBe("queued");
    const db = ctx.handle.db;
    const actorUserId = (await db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
    // Interruption: the run materialized its owned stage, then stopped before sealing.
    await db.updateTable("jobs").set({ status: "failed" }).where("type", "=", "music.title-copy").execute();
    const derivationId = `flac-title-${item.token}`;
    const snapshotBytes = await sourceContentSnapshot(source);
    const stagePath = path.join(root, "album", `.mediarr-${derivationId}.flac`);
    const targetPath = path.join(root, "album", "track [tagged].flac");
    const bindings = musicTitleCopyBindingsSchema.parse({
      version: 1,
      request: {
        version: 1,
        mode: "tags",
        albumId,
        editionId,
        trackId,
        fileId,
        actorUserId,
        expectedRevision: item.expectedRevision,
        token: item.token,
      },
      containment: await Promise.all(
        [source, stagePath, partialPathFor(stagePath), targetPath].map((file) =>
          captureTargetContainment(root, file)
        )
      ),
    });
    const plan = await planImport({
      probeCapabilities: false,
      files: [{ sourcePath: source, targetPath: stagePath, sourceContentSha256: snapshotBytes.sha256 }],
      preserveSource: true,
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
    });
    plan.captureTargetIdentity = true;
    const journal = new StagedDerivationJournal(db, { guardWrite: async () => undefined });
    await new ImportExecutor(db, { dialect: "sqlite", authorizeWrite: testWriteAuthorizer() }).createPlan(
      plan,
      (trx) =>
        journal.materialize(trx, {
          id: derivationId,
          kind: "flac_tags",
          resourceRef: `album:${albumId}`,
          requestKey: derivationId,
          sourceFileAssetId: fileId,
          copyPlanId: plan.id,
          copyPlan: plan,
          stagePath,
          targetPath,
          intent: {
            version: 2,
            tags: { title: "Catalog track", album: "Catalog album", discNumber: 1, trackNumber: 1 },
            source: {
              sha256: snapshotBytes.sha256,
              mtimeNs: snapshotBytes.mtimeNs,
              ctimeNs: snapshotBytes.ctimeNs,
              identity: snapshotBytes.identity,
            },
          },
          bindings,
        })
    );
    await db.updateTable("staged_derivations").set({ phase: "needs_review" }).where("id", "=", derivationId).execute();
    const dto = musicRetagPreviewSchema.parse((await asLinux(preview)).json());
    expect(dto.tracks[0]).toMatchObject({
      status: "held",
      reason: expect.stringMatching(/tagged-copy operation is active/),
      operation: { derivationId, phase: "needs_review" },
    });
    // A retried apply reports the interrupted review; recovery stays the explicit reviewed path.
    const before = await snapshot();
    const retry = await asLinux(() => apply(body));
    expect(retry.json().results[0]).toMatchObject({
      status: "refused",
      derivationId,
      reason: expect.stringMatching(/needs_review; recover or retire/),
    });
    expect(await snapshot()).toEqual(before);
    expect(await readFile(source)).toEqual(original);
  });

  it("retags only the managed artist and leaves every other raw comment byte-identical", async () => {
    await writeFile(
      source,
      flacFixture([
        "TITLE=Embedded title",
        "title=Duplicate title",
        "ALBUM=Embedded album",
        "DISCNUMBER=01",
        "TRACKNUMBER=03/12",
        "REPLAYGAIN_TRACK_GAIN=-6.5 dB",
      ])
    );
    await new FileAssetRepository(ctx.handle.db).upsertByPath({ path: source, ...(await statIdentity(source)) });
    expect((await saveProfile({ ...profile, fields: ["artist"] })).statusCode).toBe(200);
    await analyze();
    const info = JSON.parse(
      (await ctx.handle.db.selectFrom("file_assets").select("media_info").where("id", "=", fileId).executeTakeFirstOrThrow())
        .media_info!
    );
    expect(info.musicFlacTagCopyReview.tags).toEqual({ artist: "Catalog artist" });
    const evidence = await readFlacPreservation(source);
    const entries = flacReviewedTagEntries(info.musicFlacTagCopyReview.tags, evidence);
    expect(entries).toEqual(["ARTIST=Catalog artist"]);
    const retained = evidence.comments!.entries;
    expect(retained).toEqual(
      expect.arrayContaining(["TITLE=Embedded title", "title=Duplicate title", "DISCNUMBER=01", "TRACKNUMBER=03/12"])
    );
    // The derived copy the writer must produce: every source comment verbatim, plus ARTIST.
    await writeFile(path.join(dir, "derived.flac"), flacFixture([...retained, ...entries]));
    const derived = await readFlacPreservation(path.join(dir, "derived.flac"));
    expect(() => assertFlacTagsPreserved(evidence, derived, info.musicFlacTagCopyReview.tags)).not.toThrow();
    // Re-rendering an untouched comment (03/12 -> 3/12) is refused by the preservation proof.
    const rerendered = await readFlacPreservation(
      await (async () => {
        const target = path.join(dir, "rerendered.flac");
        await writeFile(
          target,
          flacFixture([...retained.map((entry) => (entry === "TRACKNUMBER=03/12" ? "TRACKNUMBER=3/12" : entry)), ...entries])
        );
        return target;
      })()
    );
    expect(() => assertFlacTagsPreserved(evidence, rerendered, info.musicFlacTagCopyReview.tags)).toThrow();
    const dto = musicRetagPreviewSchema.parse((await asLinux(preview)).json());
    const by = Object.fromEntries(dto.tracks[0]!.fields.map((row) => [row.field, row]));
    expect(by.title).toMatchObject({ action: "unmanaged" });
    expect(by.artist).toMatchObject({ action: "write", proposed: "Catalog artist" });
    expect(dto.tracks[0]).toMatchObject({ status: "ready" });
  });

  it("binds admitted copies to their sealed review across profile and metadata changes", async () => {
    const { body } = await readyItem();
    const item = body.items[0]!;
    expect((await asLinux(() => apply(body))).json().results[0].status).toBe("queued");
    // The profile cannot change under a queued copy.
    expect((await saveProfile({ ...profile, policy: "fill-missing" })).statusCode).toBe(409);
    // Even if it does (job interrupted, then saved) and provider metadata moves, the sealed
    // re-review used by execution, metadata registration and recovery stays bound to its token.
    await ctx.handle.db.updateTable("jobs").set({ status: "failed" }).where("type", "=", "music.title-copy").execute();
    expect((await saveProfile({ ...profile, fields: ["title", "album", "discNumber", "trackNumber"] })).statusCode).toBe(200);
    await ctx.handle.db.updateTable("tracks").set({ recording_external_id: null }).where("id", "=", trackId).execute();
    const actorUserId = (await ctx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
    const target = { albumId, editionId, trackId, fileId, actorUserId, mode: "tags" as const };
    const derivationId = `flac-title-${item.token}`;
    const live = await asLinux(() => readMusicTitleCopyCandidate(ctx.handle.db, runtime, target, derivationId));
    expect(live.dto).toMatchObject({ status: "held", reason: expect.stringMatching(/stale/) });
    const sealed = await asLinux(() =>
      readMusicTitleCopyCandidate(ctx.handle.db, runtime, target, derivationId, { sealed: true })
    );
    expect(sealed.dto.status, sealed.dto.reason ?? "").toBe("ready");
    expect(sealed.token).toBe(item.token);
    expect(sealed.data.revision).toBe(item.expectedRevision);
    expect(sealed.review).toMatchObject({ tags: { albumArtist: "Various Artists", musicBrainzReleaseId: RELEASE } });
  });
});

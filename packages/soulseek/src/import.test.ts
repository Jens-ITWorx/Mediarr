import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository, PolicyRepository } from "@mediarr/domain";
import { RemotePathMapper, type FfprobeRunner } from "@mediarr/storage";
import { SoulseekMusicImport, type SoulseekImportPolicy } from "./import.js";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";

/**
 * Post-download music import acceptance (Media Truth → track verification → JOURNALED import).
 * A fake ffprobe runner returns the ACTUAL media info per file (independent of the filename) so we
 * can prove truth-first behavior: filename claims are not trusted; only verified files are placed
 * through the File Operation Journal + Music domain repositories.
 */
let ctx: TestDbContext;
let tmp: string;
let music: MusicRepository;

/** ffprobe fake: scripts codec/duration per file basename via a registry. */
type ScriptedMedia = {
  codec: string;
  container: string;
  duration: number;
  additionalCodecs?: string[];
};
const scripted = new Map<string, ScriptedMedia | "corrupt">();
const ffprobe: FfprobeRunner = async (filePath) => {
  const key = path.basename(filePath);
  const s = scripted.get(key);
  if (!s || s === "corrupt") throw new Error("ffprobe: invalid data / no streams");
  return JSON.stringify({ format: { format_name: s.container, duration: String(s.duration) }, streams: [s.codec, ...(s.additionalCodecs ?? [])].map((codec) => ({ codec_type: "audio", codec_name: codec, channels: 2 })) });
};

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  music = new MusicRepository(ctx.handle.db);
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-sl-import-"));
  scripted.clear();
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedAlbum(tracks: { disc: number; track: number; title: string; durationSeconds: number }[], discCount = 1) {
  const artistId = await music.createArtist({ name: "Pink Floyd" });
  const { albumId, trackIds } = await music.addAlbum(artistId, { title: "The Dark Side of the Moon", releaseYear: 1973, discCount, tracks });
  return { albumId, trackIds };
}

async function writeFakeFile(dir: string, name: string, media: ScriptedMedia | "corrupt"): Promise<string> {
  await mkdir(dir, { recursive: true });
  const p = path.join(dir, name);
  await writeFile(p, Buffer.from("audio-bytes"));
  scripted.set(name, media);
  return p;
}

const service = () =>
  new SoulseekMusicImport(ctx.handle.db, {
    authorizeWrite: testWriteAuthorizer(),
    authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.music-import"),
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    musicLibraryRoot: path.join(tmp, "library", "music"),
    ffprobeRunner: ffprobe,
    pathMapper: new RemotePathMapper([
      { remotePrefix: path.join(tmp, "downloads"), localPrefix: path.join(tmp, "downloads") },
    ]),
  });

const LOSSLESS: SoulseekImportPolicy = { requireLossless: true };
const flac = (d: number) => ({ codec: "flac", container: "flac", duration: d });
const completed = (dir: string): string => path.relative(path.join(tmp, "downloads"), dir);

describe("complete album acquisition (truth-verified, journaled)", () => {
  it.each([
    { extension: "mp3", codec: "mp3", container: "mp3", track: 3 },
    { extension: "m4a", codec: "aac", container: "mov,mp4,m4a", track: 4 },
  ])("never imports an unrelated $extension file from a container digit alone", async (media) => {
    const { albumId } = await seedAlbum([{ disc: 1, track: media.track, title: "Wanted Canonical Song", durationSeconds: 180 }]);
    await new PolicyRepository(ctx.handle.db).setFields({ scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy" });
    const dl = path.join(tmp, "downloads", "wrong-identity");
    const source = await writeFakeFile(dl, `Unrelated Bonus.${media.extension}`, { ...media, duration: 180 });
    const result = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId,
      completedPath: completed(dl), policy: { requireLossless: false, preserveSource: true } });
    expect(result.fulfilled).toEqual([]);
    expect(await readFile(source)).toEqual(Buffer.from("audio-bytes"));
    expect(await ctx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("imports all tracks, links them, and places files through the journal", async () => {
    const { albumId } = await seedAlbum([
      { disc: 1, track: 1, title: "Speak to Me", durationSeconds: 90 },
      { disc: 1, track: 2, title: "Breathe", durationSeconds: 163 },
      { disc: 1, track: 3, title: "On the Run", durationSeconds: 216 },
    ]);
    const dl = path.join(tmp, "downloads", "DSotM");
    await writeFakeFile(dl, "01 Speak to Me.flac", flac(90));
    await writeFakeFile(dl, "02 Breathe.flac", flac(163));
    await writeFakeFile(dl, "03 On the Run.flac", flac(216));

    const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: LOSSLESS });
    expect(res.status).toBe("imported");
    expect(res.fulfilled).toHaveLength(3);
    // every fulfilled file physically exists at its journaled target
    for (const f of res.fulfilled) expect(existsSync(f.file)).toBe(true);
    // the album now has 3 files linked
    const album = await music.getAlbum(albumId);
    expect(album!.editions[0]!.tracks.every((t) => t.files.length === 1)).toBe(true);
  });
});

describe("actual quality differs from filename claims (Media Truth wins)", () => {
  it.each([
    { codec: "flac", additionalCodecs: [] },
    { codec: "aac", additionalCodecs: [] },
    { codec: "mp3", additionalCodecs: ["flac"] },
  ])("refuses actual $codec streams that disagree with an exact MP3 target before journal work", async (media) => {
    const { albumId } = await seedAlbum([{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }]);
    await new PolicyRepository(ctx.handle.db).setFields({ scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy", renditionTarget: { version: 1, tier: "lossy", codec: "mp3" } });
    const dl = path.join(tmp, "downloads", "exact-target");
    const source = await writeFakeFile(dl, "01 Breathe.mp3", { ...media, container: "mp3", duration: 163 });
    const result = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: { requireLossless: false, preserveSource: true } });
    expect(result.status).toBe("failed");
    expect(result.rejected[0]?.reason).toMatch(/rendition target/);
    expect(await readFile(source)).toEqual(Buffer.from("audio-bytes"));
    for (const table of ["file_assets", "track_file_mappings", "import_plans", "file_operations", "music_import_fulfillments"] as const) expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
  });
  it.each([
    { codec: "mp3", container: "mp3", extension: "mp3" },
    { codec: "aac", container: "mov,mp4,m4a", extension: "m4a" },
    { codec: "opus", container: "ogg", extension: "opus" },
    { codec: "vorbis", container: "ogg", extension: "ogg" },
    { codec: "pcm_alaw", container: "wav", extension: "wav" },
    { codec: "pcm_mulaw", container: "wav", extension: "wav" },
    { codec: "flac", container: "flac", extension: "flac", additionalCodecs: ["mp3"] },
  ])("imports classified $codec under an explicit lossy policy", async (media) => {
    const { albumId } = await seedAlbum([
      { disc: 1, track: 1, title: "Breathe", durationSeconds: 163 },
    ]);
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy" }
    );
    const dl = path.join(tmp, "downloads", "known-lossy");
    const source = await writeFakeFile(dl, `01 Breathe.${media.extension}`, { ...media, duration: 163 });
    const result = await service().importAlbumTransfer({
      resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl),
      policy: { requireLossless: false, preserveSource: true },
    });
    expect(result.status).toBe("imported");
    expect(result.fulfilled).toHaveLength(1);
    expect(existsSync(result.fulfilled[0]!.file)).toBe(true);
    expect(await readFile(source)).toEqual(Buffer.from("audio-bytes"));
    expect((await music.getAlbum(albumId))!.editions[0]!.tracks[0]!.files).toHaveLength(1);
    expect(await ctx.handle.db.selectFrom("music_import_fulfillments").selectAll().execute()).toHaveLength(1);
  });

  it.each([
    { codec: "unknown", container: "flac", extension: "flac" },
    { codec: "wav", container: "wav", extension: "wav" },
    { codec: "wavpack", container: "wv", extension: "wv" },
    { codec: "flac", container: "flac", extension: "flac", additionalCodecs: ["unknown"] },
  ])("refuses unclassified $codec even under an explicit lossy policy", async (media) => {
    const { albumId } = await seedAlbum([
      { disc: 1, track: 1, title: "Breathe", durationSeconds: 163 },
    ]);
    await new PolicyRepository(ctx.handle.db).setFields(
      { scopeType: "domain", scopeId: "music" }, { minFormatTier: "lossy" }
    );
    const dl = path.join(tmp, "downloads", "unknown-quality");
    const source = await writeFakeFile(dl, `01 Breathe.${media.extension}`, { ...media, duration: 163 });
    const result = await service().importAlbumTransfer({
      resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl),
      policy: { requireLossless: false, preserveSource: true },
    });
    expect(result.status).toBe("failed");
    expect(result.fulfilled).toEqual([]);
    expect(result.rejected[0]?.reason).toMatch(/unclassified audio/i);
    expect(await readFile(source)).toEqual(Buffer.from("audio-bytes"));
    for (const table of ["file_assets", "track_file_mappings", "import_plans", "file_operations",
      "music_import_fulfillments"] as const)
      expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
  });

  it.each([
    { codec: "mp3", container: "wav", extension: "wav" },
    { codec: "aac", container: "aiff", extension: "aiff" },
    { codec: "unknown", container: "flac", extension: "flac" },
    { codec: "wav", container: "wav", extension: "wav" },
    { codec: "pcm_mulaw", container: "wav", extension: "wav" },
    { codec: "pcm_alaw", container: "wav", extension: "wav" },
    { codec: "wavpack", container: "wv", extension: "wv" },
    { codec: "flac", container: "flac", extension: "flac", additionalCodecs: ["mp3"] },
  ])("refuses unproven lossless $codec/$container before any import", async (media) => {
    const { albumId } = await seedAlbum([
      { disc: 1, track: 1, title: "Breathe", durationSeconds: 163 },
    ]);
    const dl = path.join(tmp, "downloads", "unproven");
    const source = await writeFakeFile(dl, `01 Breathe.${media.extension}`, {
      ...media,
      duration: 163,
    });
    const res = await service().importAlbumTransfer({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      completedPath: completed(dl),
      policy: LOSSLESS,
    });
    expect(res.status).toBe("failed");
    expect(res.fulfilled).toEqual([]);
    expect(existsSync(source)).toBe(true);
    expect(await readFile(source)).toEqual(Buffer.from("audio-bytes"));
    for (const table of [
      "file_assets",
      "track_file_mappings",
      "import_plans",
      "file_operations",
      "music_import_fulfillments",
    ] as const)
      expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
    expect((await music.getAlbum(albumId))!.editions[0]!.tracks[0]!.files).toHaveLength(0);
  });

  it.each([
    { codec: "pcm_s16le", container: "wav", extension: "wav" },
    { codec: "pcm_s24be", container: "aiff", extension: "aiff" },
    { codec: "pcm_f32le", container: "wav", extension: "wav" },
    { codec: "alac", container: "mov,mp4,m4a,3gp,3g2,mj2", extension: "m4a" },
    { codec: "ape", container: "ape", extension: "ape" },
    { codec: "flac", container: "flac", extension: "flac" },
  ])("imports verified lossless $codec without guessing from its container", async (media) => {
    const { albumId } = await seedAlbum([
      { disc: 1, track: 1, title: "Breathe", durationSeconds: 163 },
    ]);
    const dl = path.join(tmp, "downloads", "verified");
    await writeFakeFile(dl, `01 Breathe.${media.extension}`, { ...media, duration: 163 });
    const res = await service().importAlbumTransfer({
      resourceRef: `album:${albumId}`,
      albumIdentityId: albumId,
      completedPath: completed(dl),
      policy: LOSSLESS,
    });
    expect(res.status).toBe("imported");
    expect(res.fulfilled).toHaveLength(1);
    expect(res.fulfilled[0]?.codec).toBe(media.codec);
    expect((await music.getAlbum(albumId))!.editions[0]!.tracks[0]!.files).toHaveLength(1);
  });

  it("rejects a file NAMED .flac that is actually mp3 when lossless is required", async () => {
    const { albumId } = await seedAlbum([{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }]);
    const dl = path.join(tmp, "downloads", "fake");
    await writeFakeFile(dl, "01 Breathe.flac", { codec: "mp3", container: "mp3", duration: 163 }); // lies in the name
    const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: LOSSLESS });
    expect(res.status).toBe("failed");
    expect(res.rejected[0]?.reason).toMatch(/not proven lossless - below required lossless/);
    expect((await music.getAlbum(albumId))!.editions[0]!.tracks[0]!.files).toHaveLength(0);
  });
});

describe("corrupt / unreadable audio", () => {
  it("rejects an unreadable file and imports nothing", async () => {
    const { albumId } = await seedAlbum([{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }]);
    const dl = path.join(tmp, "downloads", "corrupt");
    await writeFakeFile(dl, "01 Breathe.flac", "corrupt");
    const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: LOSSLESS });
    expect(res.status).toBe("failed");
    expect(res.rejected[0]?.reason).toMatch(/unreadable\/corrupt/);
  });
});

describe("completed-path mismatch", () => {
  it("fails with an actionable reason when the completed path has no audio", async () => {
    const { albumId } = await seedAlbum([{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }]);
    const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: "does-not-exist", policy: LOSSLESS });
    expect(res.status).toBe("failed");
    expect(res.reason).toMatch(/not contained by a configured slskd path mapping/);
  });

  it("rejects absolute and traversal destinations before reading host files", async () => {
    const { albumId } = await seedAlbum([{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }]);
    const outside = path.join(tmp, "outside");
    const source = await writeFakeFile(outside, "01 Breathe.flac", flac(163));
    for (const completedPath of [outside, "../outside", "C:\\outside"]) {
      const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath, policy: LOSSLESS });
      expect(res.status).toBe("failed");
      expect(res.reason).toMatch(/not contained by a configured slskd path mapping/);
    }
    expect(existsSync(source)).toBe(true);
    expect((await music.getAlbum(albumId))!.editions[0]!.tracks[0]!.files).toHaveLength(0);
  });

  it("does not follow a symlinked directory inside a controlled batch", async () => {
    const { albumId } = await seedAlbum([{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }]);
    const outside = path.join(tmp, "outside-link-target");
    const source = await writeFakeFile(outside, "01 Breathe.flac", flac(163));
    const batch = path.join(tmp, "downloads", "mediarr", "batch-link");
    await mkdir(batch, { recursive: true });
    await symlink(outside, path.join(batch, "peer-link"), process.platform === "win32" ? "junction" : "dir");
    const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: "mediarr/batch-link", policy: LOSSLESS });
    expect(res.status).toBe("failed");
    expect(existsSync(source)).toBe(true);
    expect((await music.getAlbum(albumId))!.editions[0]!.tracks[0]!.files).toHaveLength(0);
  });
});

describe("one missing-track acquisition without touching existing tracks", () => {
  it("imports only the missing track and leaves the rest of the album untouched", async () => {
    const { albumId, trackIds } = await seedAlbum([
      { disc: 1, track: 1, title: "Speak to Me", durationSeconds: 90 },
      { disc: 1, track: 2, title: "Breathe", durationSeconds: 163 },
    ]);
    // track 1 already has a file (existing)
    const existingId = "existing-file";
    const now = new Date().toISOString();
    await ctx.handle.db.insertInto("file_assets").values({ id: existingId, path: path.join(tmp, "library", "music", "Pink Floyd", "existing.flac"), size_bytes: 1, mtime: now, media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: "d", inode: null, link_count: 1, quick_hash: "h", import_quality: null, post_processing_until: null }).execute();
    await music.mapFileToTracks(existingId, [trackIds[0]!]);

    // download only the MISSING track 2
    const dl = path.join(tmp, "downloads", "missing");
    await writeFakeFile(dl, "02 Breathe.flac", flac(163));
    const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: LOSSLESS });
    expect(res.status).toBe("imported");
    expect(res.fulfilled).toHaveLength(1);
    expect(res.fulfilled[0]?.trackNumber).toBe(2);
    // track 1's existing file is UNCHANGED
    const album = await music.getAlbum(albumId);
    expect(album!.editions[0]!.tracks[0]!.files[0]?.id).toBe(existingId);
  });

  it("skips a duplicate track (already present) unless upgrades are allowed", async () => {
    const { albumId, trackIds } = await seedAlbum([{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }]);
    const now = new Date().toISOString();
    await ctx.handle.db.insertInto("file_assets").values({ id: "have", path: path.join(tmp, "have.flac"), size_bytes: 1, mtime: now, media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: "d", inode: null, link_count: 1, quick_hash: "h", import_quality: null, post_processing_until: null }).execute();
    await music.mapFileToTracks("have", [trackIds[0]!]);
    const dl = path.join(tmp, "downloads", "dup");
    await writeFakeFile(dl, "01 Breathe.flac", flac(163));
    const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: LOSSLESS });
    expect(res.status).toBe("failed");
    expect(res.rejected[0]?.reason).toMatch(/already present \(duplicate/);
  });
});

describe("multi-disc album", () => {
  it.each([
    { folder: "CD1", name: "01 Reprise.flac" },
    { folder: "batch", name: "Disc 1 - 01 Reprise.flac" },
    { folder: "CD1", name: "CD2 - 01 Reprise.flac" },
  ])("refuses contradictory disc claims in $folder/$name before journal admission", async ({ folder, name }) => {
    const { albumId } = await seedAlbum([
      { disc: 1, track: 1, title: "Intro", durationSeconds: 60 },
      { disc: 2, track: 1, title: "Reprise", durationSeconds: 120 },
    ], 2);
    const dl = path.join(tmp, "downloads", "disc-proof");
    const source = await writeFakeFile(path.join(dl, folder), name, flac(120));
    const bytes = await readFile(source);
    const result = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId,
      completedPath: completed(dl), policy: { requireLossless: true, preserveSource: true } });
    expect(result.status).toBe("failed");
    expect(result.fulfilled).toEqual([]);
    expect(result.rejected).toEqual([expect.objectContaining({ file: source, reason: "no matching wanted track (number/title/duration)" })]);
    expect(await readFile(source)).toEqual(bytes);
    for (const table of ["file_assets", "track_file_mappings", "import_plans", "file_operations", "music_import_fulfillments"] as const)
      expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
  });

  it("does not interpret a filename disc prefix as a track number", async () => {
    const { albumId } = await seedAlbum([{ disc: 2, track: 2, title: "Second track", durationSeconds: 120 }], 2);
    const dl = path.join(tmp, "downloads", "disc-token");
    const source = await writeFakeFile(dl, "CD2 - 01 Unknown.flac", flac(120));
    const result = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId,
      completedPath: completed(dl), policy: { requireLossless: true, preserveSource: true } });
    expect(result.status).toBe("failed");
    expect(result.fulfilled).toEqual([]);
    expect(await readFile(source)).toEqual(Buffer.from("audio-bytes"));
    expect(await ctx.handle.db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual([]);
  });

  it("uses independent disc claims to disambiguate identical titles and durations", async () => {
    const { albumId, trackIds } = await seedAlbum([
      { disc: 1, track: 1, title: "Opening", durationSeconds: 60 },
      { disc: 2, track: 1, title: "Opening", durationSeconds: 60 },
    ], 2);
    const dl = path.join(tmp, "downloads", "disc-positive");
    const sources = await Promise.all([1, 2].map((disc) => writeFakeFile(path.join(dl, `CD${disc}`), "01 Opening.flac", flac(60))));
    for (const [index, source] of sources.entries()) await writeFile(source, Buffer.from(`disc-${index + 1}-original-bytes`));
    const result = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId,
      completedPath: completed(dl), policy: { requireLossless: true, preserveSource: true } });
    expect(result.status).toBe("imported");
    expect(result.fulfilled.map((track) => track.discNumber).sort()).toEqual([1, 2]);
    expect(new Set(result.fulfilled.map((track) => track.file)).size).toBe(2);
    expect(result.fulfilled.map((track) => track.trackId).sort()).toEqual([...trackIds].sort());
    for (const [index, source] of sources.entries()) expect(await readFile(source)).toEqual(Buffer.from(`disc-${index + 1}-original-bytes`));
    for (const fulfilled of result.fulfilled) expect(await readFile(fulfilled.file)).toEqual(Buffer.from(`disc-${fulfilled.discNumber}-original-bytes`));
    expect((await ctx.handle.db.selectFrom("music_import_fulfillments").selectAll().execute()).every((intent) => intent.status === "completed")).toBe(true);
  });

  it("does not derive disc identity from a configured completed-root folder name", async () => {
    const { albumId } = await seedAlbum([{ disc: 1, track: 1, title: "Opening", durationSeconds: 60 }]);
    const dl = path.join(tmp, "downloads", "CD2");
    await writeFakeFile(dl, "01 Opening.flac", flac(60));
    const result = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId,
      completedPath: completed(dl), policy: { requireLossless: true, preserveSource: true } });
    expect(result.status).toBe("imported");
    expect(result.fulfilled[0]?.discNumber).toBe(1);
  });

  it("imports tracks across discs and organizes by disc", async () => {
    const { albumId } = await seedAlbum(
      [
        { disc: 1, track: 1, title: "Intro", durationSeconds: 60 },
        { disc: 2, track: 1, title: "Reprise", durationSeconds: 120 },
      ],
      2
    );
    const dl = path.join(tmp, "downloads", "multi");
    await writeFakeFile(dl, "1-01 Intro.flac", flac(60));
    await writeFakeFile(dl, "2-01 Reprise.flac", flac(120));
    const res = await service().importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: LOSSLESS });
    expect(res.status).toBe("imported");
    expect(res.fulfilled.map((f) => f.discNumber).sort()).toEqual([1, 2]);
  });
});

describe("restart during import is idempotent (journal-safe)", () => {
  it("re-running the import does not double-import or corrupt state", async () => {
    const { albumId } = await seedAlbum([{ disc: 1, track: 1, title: "Breathe", durationSeconds: 163 }]);
    const dl = path.join(tmp, "downloads", "restart");
    await writeFakeFile(dl, "01 Breathe.flac", flac(163));
    const svc = service();
    const first = await svc.importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: LOSSLESS });
    expect(first.status).toBe("imported");
    // simulate a restart: run again. The track is already fulfilled -> treated as duplicate (no
    // double file, no crash).
    const again = await svc.importAlbumTransfer({ resourceRef: `album:${albumId}`, albumIdentityId: albumId, completedPath: completed(dl), policy: LOSSLESS });
    expect(again.status).toBe("imported"); // durable intent is replayed without another placement
    const album = await music.getAlbum(albumId);
    expect(album!.editions[0]!.tracks[0]!.files).toHaveLength(1); // still exactly one file
  });
});

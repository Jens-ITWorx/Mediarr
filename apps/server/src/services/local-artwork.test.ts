import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository, BookRepository, IdentityRepository } from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { ComicRepository } from "@mediarr/comics";
import { statIdentity } from "@mediarr/storage";
import type { RegisteredRoot } from "@mediarr/workbench";
import { forgetNoLocalArtwork, localArtworkPresence, rememberNoLocalArtwork, resolveLocalArtwork } from "./local-artwork.js";
import { buildApp } from "../app.js";
import { createRuntime } from "./runtime.js";
import { loadConfig } from "@mediarr/config";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jp1sAAAAASUVORK5CYII=",
  "base64"
);
let dir: string;
let ctx: TestDbContext;
let roots: RegisteredRoot[];
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-local-artwork-"));
  ctx = await createSqliteTestDb();
  roots = ["music", "book", "audiobook", "comic"].map((domain) => ({
    id: `library:${domain}`,
    domain,
    kind: "library",
    path: path.join(dir, domain),
    writable: false,
  }));
  for (const root of roots) await mkdir(root.path);
});
afterEach(async () => {
  await ctx.cleanup();
  await rm(dir, { recursive: true, force: true });
});
async function asset(file: string) {
  const s = await statIdentity(file),
    id = randomUUID(),
    now = new Date().toISOString();
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: file,
      size_bytes: s.sizeBytes,
      mtime: s.mtime,
      device_id: s.deviceId,
      inode: s.inode,
      link_count: s.linkCount,
      media_info: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
      verified_at: null,
      missing_since: null,
      discovered_at: now,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return id;
}
async function music(file = path.join(dir, "music", "song.flac")) {
  await writeFile(file, "audio fixture");
  const repo = new MusicRepository(ctx.handle.db);
  const artist = await repo.createArtist({ name: "Artist" });
  const album = await repo.addAlbum(artist, {
    title: "Album",
    tracks: [{ disc: 1, track: 1, title: "Song" }],
  });
  await repo.mapFileToTracks(await asset(file), album.trackIds);
  return { artist, album: album.albumId, file };
}
it("offers registered local covers through authenticated library and image HTTP routes in Observe", async () => {
  const ids = await music();
  await writeFile(path.join(dir, "music", "cover.png"), png);
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: dir,
    MEDIARR_LOG_LEVEL: "error",
  });
  const runtime = createRuntime(ctx.handle.db, {
    dataDir: dir,
    appConfig: { ...config, mediaRoots: { ...config.mediaRoots, music: path.join(dir, "music") } },
  });
  const app = await buildApp({ config, dbHandle: ctx.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const list = await app.inject({
      method: "GET",
      url: "/api/v1/music/artists",
      headers: { cookie },
    });
    const url = list
      .json()
      .artists.find((item: { identityId: string }) => item.identityId === ids.artist).posterUrl;
    expect(url).toBe(`/api/v1/artwork/poster/${ids.artist}`);
    const image = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(image.statusCode).toBe(200);
    expect(image.headers["content-type"]).toBe("image/png");
    expect(image.rawPayload).toEqual(png);
    const changed = Buffer.from([255, 216, 255, 224, 0, 16, 74, 70, 73, 70]);
    await writeFile(path.join(dir, "music", "cover.png"), changed);
    const refreshed = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.headers["content-type"]).toBe("image/jpeg");
    expect(refreshed.rawPayload).toEqual(changed);
    await rm(path.join(dir, "music", "cover.png"));
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(404);
    await writeFile(path.join(dir, "music", "cover.png"), png);
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).rawPayload).toEqual(png);
    await writeFile(ids.file, "audio fixture changed");
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(404);
    const current = await statIdentity(ids.file);
    await ctx.handle.db
      .updateTable("file_assets")
      .set({
        size_bytes: current.sizeBytes,
        mtime: current.mtime,
        device_id: current.deviceId,
        inode: current.inode,
        link_count: current.linkCount,
      })
      .where("path", "=", ids.file)
      .execute();
    expect((await app.inject({ method: "GET", url, headers: { cookie } })).rawPayload).toEqual(png);
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    expect(await readFile(ids.file, "utf8")).toBe("audio fixture changed");
  } finally {
    await app.close();
  }
});
it("resolves attached music for artist and album, with bounded eligibility and no source changes", async () => {
  const ids = await music();
  const run = vi.fn(async () => png);
  const requested = [
    ids.artist,
    ...Array.from({ length: 128 }, () => randomUUID()),
    ids.album,
    ids.artist,
  ];
  expect(await localArtworkPresence(ctx.handle.db, requested)).toEqual(
    new Set([ids.artist, ids.album])
  );
  expect(
    await localArtworkPresence(
      ctx.handle.db,
      requested.filter((id) => id !== ids.artist)
    )
  ).toEqual(new Set([ids.album]));
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ missing_since: new Date().toISOString() })
    .execute();
  expect(await localArtworkPresence(ctx.handle.db, requested)).toEqual(new Set());
  await ctx.handle.db.updateTable("file_assets").set({ missing_since: null }).execute();
  expect(await localArtworkPresence(ctx.handle.db, [ids.artist, ids.album, randomUUID()])).toEqual(
    new Set([ids.artist, ids.album])
  );
  // AU-B1: an identity whose folder held no image when looked at is not offered as a poster again
  rememberNoLocalArtwork(ids.artist);
  expect(await localArtworkPresence(ctx.handle.db, [ids.artist, ids.album])).toEqual(new Set([ids.album]));
  forgetNoLocalArtwork(ids.artist);
  for (const id of [ids.artist, ids.album])
    expect(await resolveLocalArtwork(ctx.handle.db, id, roots, { audioCoverRunner: run })).toEqual({
      bytes: png,
      mediaType: "image/png",
      source: "embedded-audio",
    });
  expect(run).toHaveBeenCalledTimes(2);
  expect(await readFile(ids.file, "utf8")).toBe("audio fixture");
  await writeFile(path.join(dir, "music", "cover.jpg"), png);
  expect(
    await resolveLocalArtwork(ctx.handle.db, ids.album, roots, { audioCoverRunner: run })
  ).toMatchObject({ mediaType: "image/png", source: "sidecar" });
  expect(run).toHaveBeenCalledTimes(2);
});
it("still reads a registered cover after the mount got a new device number", async () => {
  const ids = await music();
  const run = vi.fn(async () => png);
  // A container or host restart renumbers the mount; the file itself is untouched.
  await ctx.handle.db.updateTable("file_assets").set({ device_id: "999999" }).execute();
  expect(
    await resolveLocalArtwork(ctx.handle.db, ids.album, roots, { audioCoverRunner: run })
  ).toEqual({ bytes: png, mediaType: "image/png", source: "embedded-audio" });
  // A different inode is a different file and stays refused.
  await ctx.handle.db.updateTable("file_assets").set({ inode: "1" }).execute();
  expect(
    await resolveLocalArtwork(ctx.handle.db, ids.album, roots, { audioCoverRunner: run })
  ).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
});
it("refuses paths outside the domain root and files that change during extraction", async () => {
  const outside = await music(path.join(dir, "outside.flac"));
  const run = vi.fn(async () => png);
  expect(
    await resolveLocalArtwork(ctx.handle.db, outside.album, roots, { audioCoverRunner: run })
  ).toBeNull();
  expect(run).not.toHaveBeenCalled();
  const inside = await music();
  expect(
    await resolveLocalArtwork(ctx.handle.db, inside.album, roots, {
      audioCoverRunner: async (file) => {
        await writeFile(file, "changed source bytes");
        return png;
      },
    })
  ).toBeNull();
});
it("rejects oversized or non-raster artwork without reading arbitrary neighbouring files", async () => {
  const ids = await music();
  const oversized = Buffer.alloc(4 * 1024 ** 2 + 1);
  png.copy(oversized);
  await writeFile(path.join(dir, "music", "cover.jpg"), oversized);
  expect(
    await resolveLocalArtwork(ctx.handle.db, ids.album, roots, {
      audioCoverRunner: async () => Buffer.from("<svg></svg>"),
    })
  ).toBeNull();
  expect(
    await resolveLocalArtwork(ctx.handle.db, ids.album, roots, {
      audioCoverRunner: async () => oversized,
    })
  ).toBeNull();
});
it("rejects a linked sidecar directory escape", async () => {
  const outside = path.join(dir, "outside");
  await mkdir(outside);
  await writeFile(path.join(outside, "cover.jpg"), png);
  const linked = path.join(dir, "music", "linked");
  await symlink(outside, linked, process.platform === "win32" ? "junction" : "dir");
  const ids = await music(path.join(linked, "song.flac"));
  const run = vi.fn(async () => png);
  expect(
    await resolveLocalArtwork(ctx.handle.db, ids.album, roots, { audioCoverRunner: run })
  ).toBeNull();
  expect(run).not.toHaveBeenCalled();
});
it("uses a declared EPUB cover and refuses to promote an undeclared image", async () => {
  const file = path.join(dir, "book", "novel.epub");
  const zip = new AdmZip();
  zip.addFile("mimetype", Buffer.from("application/epub+zip"));
  zip.addFile(
    "META-INF/container.xml",
    Buffer.from('<container><rootfiles><rootfile full-path="content.opf"/></rootfiles></container>')
  );
  zip.addFile(
    "content.opf",
    Buffer.from(
      '<package><metadata/><manifest><item id="cover" href="cover.png" media-type="image/png" properties="cover-image"/></manifest></package>'
    )
  );
  zip.addFile("cover.png", png);
  zip.writeZip(file);
  const repo = new BookRepository(ctx.handle.db);
  const author = await repo.createAuthor({ name: "Author" });
  const work = await repo.addWork(author, { title: "Novel" });
  const edition = await repo.addEdition(work, { kind: "ebook" });
  const fileId = await asset(file);
  await repo.attachFormatAsset(edition, fileId, "epub");
  expect(await resolveLocalArtwork(ctx.handle.db, work, roots)).toEqual({
    bytes: png,
    mediaType: "image/png",
    source: "embedded-epub",
  });
  const original = await readFile(file);
  expect(await readFile(file)).toEqual(original);
  zip.updateFile(
    "content.opf",
    Buffer.from(
      '<package><metadata/><manifest><item id="picture" href="cover.png" media-type="image/png"/></manifest></package>'
    )
  );
  zip.writeZip(file);
  const st = await statIdentity(file);
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ size_bytes: st.sizeBytes, mtime: st.mtime })
    .where("id", "=", fileId)
    .execute();
  expect(await resolveLocalArtwork(ctx.handle.db, work, roots)).toBeNull();
});
it("resolves audiobook sidecars and comic first pages through registered identities", async () => {
  const file = path.join(dir, "audiobook", "novel.m4b");
  await writeFile(file, "audio");
  await writeFile(path.join(dir, "audiobook", "cover.jpg"), png);
  const repo = new AudiobookRepository(ctx.handle.db);
  const author = await repo.findOrCreateAuthor({ name: "Author" });
  const work = await repo.findOrCreateWork(author, { title: "Novel" });
  const edition = await repo.createEdition({ workIdentityId: work });
  const representation = await repo.createRepresentation({
    editionIdentityId: edition,
    kind: "single-file",
    source: "acquired",
  });
  await repo.addPart({
    representationId: representation,
    part: 1,
    status: "present",
    fileAssetId: await asset(file),
  });
  expect(await resolveLocalArtwork(ctx.handle.db, edition, roots)).toMatchObject({
    bytes: png,
    source: "sidecar",
  });
  expect(await localArtworkPresence(ctx.handle.db, [work, edition])).toEqual(
    new Set([work, edition])
  );
  expect(await resolveLocalArtwork(ctx.handle.db, work, roots)).toMatchObject({
    bytes: png,
    source: "sidecar",
  });
  // An ebook with no extractable picture must not hide the same work's audiobook cover.
  const books = new BookRepository(ctx.handle.db);
  const ebook = await books.addEdition(work, { kind: "ebook" });
  const pdf = path.join(dir, "book", "novel.pdf");
  await writeFile(pdf, "%PDF-1.7\nfixture without a cover");
  await books.attachFormatAsset(ebook, await asset(pdf), "pdf");
  await writeFile(path.join(dir, "book", "cover.jpg"), Buffer.from("unrelated author image"));
  expect(await resolveLocalArtwork(ctx.handle.db, work, roots)).toMatchObject({
    bytes: png,
    source: "sidecar",
  });
  const cbz = path.join(dir, "comic", "Series 001.cbz");
  const zip = new AdmZip();
  zip.addFile("10.png", Buffer.from("not the first page"));
  zip.addFile("2.png", png);
  zip.writeZip(cbz);
  const comics = new ComicRepository(ctx.handle.db);
  const series = await comics.createSeries({ title: "Series" });
  const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
  await comics.linkIssueFile(issue, await asset(cbz));
  for (const id of [series, issue])
    expect(await resolveLocalArtwork(ctx.handle.db, id, roots)).toEqual({
      bytes: png,
      mediaType: "image/png",
      source: "comic-first-page",
    });
});

async function gameArtworkFixture(directory: string | null, fileAssetId: string | null = null) {
  const db = ctx.handle.db;
  const id = await new IdentityRepository(db).create("game");
  const platform = randomUUID();
  await db
    .insertInto("game_platforms")
    .values({ id: platform, name: platform, maker: null })
    .execute();
  await db
    .insertInto("games")
    .values({ identity_id: id, platform_id: platform, title: "Owned game", monitored: 0 })
    .execute();
  await db
    .insertInto("game_editions")
    .values({
      id: randomUUID(),
      game_identity_id: id,
      region: null,
      revision: null,
      disc_number: null,
      file_asset_id: fileAssetId,
      directory_path: directory,
      directory_size_bytes: null,
    })
    .execute();
  return id;
}

it("shows the first page of a .cbr by its content, and scales a page that is too large for a cover", async () => {
  const comics = new ComicRepository(ctx.handle.db);
  const series = await comics.createSeries({ title: "Packed" });
  const issueWith = async (name: string, bytes: Buffer) => {
    const file = path.join(dir, "comic", name);
    await writeFile(file, bytes);
    const issue = await comics.upsertIssue(series, { issueIdentifier: name });
    await comics.linkIssueFile(issue, await asset(file));
    return issue;
  };
  const zip = new AdmZip();
  zip.addFile("2.png", png);
  // A ZIP that is named .cbr opens as a ZIP, without the RAR reader.
  const renamed = await issueWith("Packed 001.cbr", zip.toBuffer());
  const refuse = async () => {
    throw new Error("the RAR reader must not be used for a ZIP");
  };
  expect(
    await resolveLocalArtwork(ctx.handle.db, renamed, roots, { comicEntryReader: refuse })
  ).toMatchObject({ bytes: png, source: "comic-first-page" });

  const rar = await issueWith("Packed 002.cbr", Buffer.from("Rar!\x1a\x07\x01\x00", "latin1"));
  const pages = ["__MACOSX/0.png", "info.txt", "10.png", "2.png"];
  const reader = async (_file: string, choose: (paths: string[]) => string | undefined) =>
    choose(pages) === "2.png" ? png : null;
  expect(
    await resolveLocalArtwork(ctx.handle.db, rar, roots, { comicEntryReader: reader })
  ).toMatchObject({ bytes: png, source: "comic-first-page" });
  expect(
    await resolveLocalArtwork(ctx.handle.db, rar, roots, { comicEntryReader: async () => null })
  ).toBeNull();

  const scan = Buffer.concat([png, Buffer.alloc(5 * 1024 ** 2)]);
  expect(
    await resolveLocalArtwork(ctx.handle.db, rar, roots, {
      comicEntryReader: async () => scan,
      pageScaler: async (page) => (page === scan ? png : page),
    })
  ).toMatchObject({ bytes: png });
});
it("reads only registered game directory sidecars inside the configured game root", async () => {
  const root = {
    id: "library:rom",
    domain: "rom",
    kind: "library" as const,
    path: path.join(dir, "games"),
    writable: false,
  };
  const folder = path.join(root.path, "Owned Game");
  await mkdir(folder, { recursive: true });
  const id = await gameArtworkFixture(folder);
  expect(await localArtworkPresence(ctx.handle.db, [id, "unregistered"])).toEqual(new Set([id]));
  expect(await resolveLocalArtwork(ctx.handle.db, id, [root])).toBeNull();
  await writeFile(path.join(folder, "cover.png"), png);
  expect((await resolveLocalArtwork(ctx.handle.db, id, [root]))?.bytes).toEqual(png);
  expect(await resolveLocalArtwork(ctx.handle.db, id, roots)).toBeNull();
  expect(await localArtworkPresence(ctx.handle.db, ["unregistered"])).toEqual(new Set());
  const outside = await gameArtworkFixture(path.join(dir, "music"));
  await writeFile(path.join(dir, "music", "cover.png"), png);
  expect(await resolveLocalArtwork(ctx.handle.db, outside, [root])).toBeNull();
});

it("reads sidecars for a registered ROM file and refuses linked game directories", async () => {
  const root = {
    id: "library:rom",
    domain: "rom",
    kind: "library" as const,
    path: path.join(dir, "games"),
    writable: false,
  };
  await mkdir(root.path);
  const file = path.join(root.path, "owned.gba");
  await writeFile(file, "inert game fixture");
  const id = await gameArtworkFixture(null, await asset(file));
  await writeFile(path.join(root.path, "folder.png"), png);
  expect((await resolveLocalArtwork(ctx.handle.db, id, [root]))?.source).toBe("sidecar");
  const link = path.join(root.path, "linked");
  await symlink(path.join(dir, "music"), link, process.platform === "win32" ? "junction" : "dir");
  await writeFile(path.join(dir, "music", "cover.png"), png);
  const linkedId = await gameArtworkFixture(link);
  expect(await resolveLocalArtwork(ctx.handle.db, linkedId, [root])).toBeNull();
});

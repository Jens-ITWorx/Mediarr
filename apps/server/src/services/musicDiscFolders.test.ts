import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { inspectExistingMusic, registerExistingMusic, type MusicEvidence } from "./existing-music.js";
import { mergeDiscFolderEditions, parseDiscFolder, reportHeldDiscFolders, withMediaFormat } from "./musicDiscFolders.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const probe = (tags: Record<string, string>) => async () =>
  JSON.stringify({
    streams: [{ codec_type: "audio", codec_name: "flac" }],
    format: { format_name: "flac", duration: "150", tags },
  });

async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), "music-discs-"));
  const ctx = await createSqliteTestDb();
  cleanups.push(async () => {
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, db: ctx.handle.db };
}

async function asset(db: Db, id: string, file: string) {
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id, path: file, size_bytes: 15, mtime: now, device_id: null, inode: null, link_count: 1,
      media_info: null, quick_hash: null, import_quality: null, post_processing_until: null,
      verified_at: now, missing_since: null, discovered_at: now, created_at: now, updated_at: now,
    })
    .execute();
}

async function track(db: Db, dir: string, relative: string, tags: Record<string, string>) {
  const file = path.join(dir, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "synthetic audio");
  const evidence = await inspectExistingMusic(file, probe(tags));
  expect(evidence).not.toBeNull();
  return { file, evidence: evidence! };
}

describe("music disc folders", () => {
  it("recognises disc folders and the medium they name", () => {
    expect(parseDiscFolder("CD 01")).toEqual({ medium: "CD", disc: 1 });
    expect(parseDiscFolder("Digital Media 02")).toEqual({ medium: "Digital Media", disc: 2 });
    expect(parseDiscFolder("Vinyl 3")).toEqual({ medium: "Vinyl", disc: 3 });
    expect(parseDiscFolder("Disc 2")).toEqual({ medium: "", disc: 2 });
    expect(parseDiscFolder("CD2")).toEqual({ medium: "CD", disc: 2 });
    for (const name of ["California (2016)", "CD", "CD 00", "Best of CD 1 Hits", "Season 01"])
      expect(parseDiscFolder(name)).toBeNull();
    expect(withMediaFormat(null, 2, "CD")).toBe(JSON.stringify([null, "CD"]));
    expect(withMediaFormat(JSON.stringify([null, "Vinyl"]), 2, "CD")).toBe(JSON.stringify([null, "Vinyl"]));
  });

  it("files every disc folder of an album into one edition with the disc count and media", async () => {
    const { dir, db } = await setup();
    const one = await track(db, dir, "Artist/California (2016)/CD 01/01.flac", { artist: "Artist", album: "California", title: "One", track: "1" });
    const two = await track(db, dir, "Artist/California (2016)/CD 02/01.flac", { artist: "Artist", album: "California", title: "Two", track: "1" });
    expect(two.evidence).toMatchObject({ disc: 2, medium: "CD", albumDirectory: path.join(dir, "Artist/California (2016)") });
    await asset(db, "f1", one.file);
    await asset(db, "f2", two.file);
    await registerExistingMusic(db, one.evidence, "f1");
    await registerExistingMusic(db, two.evidence, "f2");
    const editions = await db.selectFrom("album_editions").selectAll().execute();
    expect(editions).toHaveLength(1);
    expect(editions[0]).toMatchObject({
      name: `Existing files: ${path.join(dir, "Artist/California (2016)")}`,
      disc_count: 2,
      media_formats: JSON.stringify(["CD", "CD"]),
    });
    expect((await db.selectFrom("tracks").select(["disc_number", "track_number"]).orderBy("disc_number").execute()))
      .toEqual([{ disc_number: 1, track_number: 1 }, { disc_number: 2, track_number: 1 }]);
  });

  it("joins the disc editions an earlier scan split off, keeps file mappings and is safe to repeat", async () => {
    const { dir, db } = await setup();
    const files = [
      await track(db, dir, "A/Album (2010)/CD 01/01.flac", { artist: "A", album: "Album", title: "One", track: "1", disc: "1" }),
      await track(db, dir, "A/Album (2010)/CD 01/02.flac", { artist: "A", album: "Album", title: "Two", track: "2", disc: "1" }),
      await track(db, dir, "A/Album (2010)/Digital Media 02/01.flac", { artist: "A", album: "Album", title: "Three", track: "1", disc: "2" }),
    ];
    // What the scan did before: the disc folder itself was the album folder.
    for (const [index, { file, evidence }] of files.entries()) {
      await asset(db, `f${index}`, file);
      const old: MusicEvidence = { ...evidence, albumDirectory: path.dirname(file), medium: "" };
      await registerExistingMusic(db, old, `f${index}`);
    }
    expect(await db.selectFrom("album_editions").selectAll().execute()).toHaveLength(2);

    expect(await mergeDiscFolderEditions(db)).toEqual({ merged: 1, editionsRemoved: 1, tracksMoved: 1, looseSplit: 0, held: 0, remaining: 0, heldAlbums: [] });
    const editions = await db.selectFrom("album_editions").selectAll().execute();
    expect(editions).toHaveLength(1);
    expect(editions[0]).toMatchObject({
      name: `Existing files: ${path.join(dir, "A/Album (2010)")}`,
      disc_count: 2,
      is_default: 1,
      media_formats: JSON.stringify(["CD", "Digital Media"]),
    });
    const mapped = await db
      .selectFrom("track_file_mappings as m")
      .innerJoin("tracks as t", "t.id", "m.track_id")
      .select(["m.file_asset_id as file", "t.album_edition_id as edition"])
      .orderBy("m.file_asset_id")
      .execute();
    expect(mapped).toEqual(["f0", "f1", "f2"].map((file) => ({ file, edition: editions[0]!.id })));
    expect(await mergeDiscFolderEditions(db)).toEqual({ merged: 0, editionsRemoved: 0, tracksMoved: 0, looseSplit: 0, held: 0, remaining: 0, heldAlbums: [] });
  });

  it("leaves an album alone when two discs claim the same track", async () => {
    const { dir, db } = await setup();
    // Untagged discs: both folders' files read as disc 1, track 1 in the old scan.
    for (const [index, folder] of ["CD 01", "CD 02"].entries()) {
      const { file, evidence } = await track(db, dir, `B/Album/${folder}/01.flac`, { artist: "B", album: "Album", title: `T${index}`, track: "1", disc: "1" });
      await asset(db, `g${index}`, file);
      await registerExistingMusic(db, { ...evidence, albumDirectory: path.dirname(file), medium: "" }, `g${index}`);
    }
    const report = await mergeDiscFolderEditions(db);
    expect(report).toMatchObject({ merged: 0, held: 1, heldAlbums: [{ reason: "duplicate-track" }] });
    expect(await db.selectFrom("album_editions").selectAll().execute()).toHaveLength(2);
    // The held album is named once in Attention; a clean run clears it.
    const raised: { title: string; detail?: string }[] = [];
    const recovered: string[] = [];
    const attention = {
      raise: async (input: { title: string; detail?: string | null }) => {
        raised.push({ title: input.title, ...(input.detail ? { detail: input.detail } : {}) });
        return "incident";
      },
      recover: async (fingerprint: string) => void recovered.push(fingerprint),
    };
    await reportHeldDiscFolders(attention, report);
    expect(raised).toHaveLength(1);
    expect(raised[0]!.title).toBe("1 album with disc folders still shows each disc separately");
    expect(raised[0]!.detail).toContain("B/Album");
    expect(raised[0]!.detail).toContain("Check the disc and track tags");
    expect(raised[0]!.detail).not.toMatch(/remove|delete|move them/i);
    const partial = await mergeDiscFolderEditions(db, { limit: 0 });
    expect(partial).toMatchObject({ remaining: 1, held: 0 });
    await reportHeldDiscFolders(attention, partial);
    expect(recovered).toEqual([]);
    expect(raised).toHaveLength(1);
    await reportHeldDiscFolders(attention, { merged: 0, editionsRemoved: 0, tracksMoved: 0, looseSplit: 0, held: 0, remaining: 0, heldAlbums: [] });
    expect(recovered).toEqual(["music:disc-folders-held"]);
  });

  it("keeps loose tracks that clash with a disc as an edition of their own and joins the discs", async () => {
    const { dir, db } = await setup();
    const tags = (title: string, trackNumber: string, disc: string) => ({ artist: "Q", album: "Innuendo", title, track: trackNumber, disc });
    // An old scan: the single's two tracks loose in the album folder, each disc folder on its own.
    const files = [
      await track(db, dir, "Q/Innuendo (1991)/Q - Innuendo - 01 - Innuendo.flac", tags("Innuendo", "1", "1")),
      await track(db, dir, "Q/Innuendo (1991)/Q - Innuendo - 02 - Bijou.flac", tags("Bijou", "2", "1")),
      await track(db, dir, "Q/Innuendo (1991)/CD 01/01.flac", tags("Innuendo", "1", "1")),
      await track(db, dir, "Q/Innuendo (1991)/CD 01/02.flac", tags("I'm Going Slightly Mad", "2", "1")),
      await track(db, dir, "Q/Innuendo (1991)/CD 02/01.flac", tags("Bonus", "1", "2")),
    ];
    for (const [index, { file, evidence }] of files.entries()) {
      await asset(db, `l${index}`, file);
      await registerExistingMusic(db, { ...evidence, albumDirectory: path.dirname(file), medium: "", besideDiscFolders: false }, `l${index}`);
    }
    expect(await mergeDiscFolderEditions(db)).toEqual({ merged: 1, editionsRemoved: 1, tracksMoved: 1, looseSplit: 1, held: 0, remaining: 0, heldAlbums: [] });
    const album = path.join(dir, "Q/Innuendo (1991)");
    const editions = await db.selectFrom("album_editions").select(["id", "name", "disc_count", "is_default"]).orderBy("name").execute();
    expect(editions.map((edition) => [edition.name, edition.disc_count])).toEqual([
      [`Existing files: ${album}`, 2],
      [`Existing files: ${album} (loose tracks)`, 1],
    ]);
    const perEdition = async (id: string) =>
      (await db.selectFrom("tracks").select(["disc_number", "track_number", "title"]).where("album_edition_id", "=", id).orderBy("disc_number").orderBy("track_number").execute()).map((t) => `${t.disc_number}.${t.track_number} ${t.title}`);
    expect(await perEdition(editions[0]!.id)).toEqual(["1.1 Innuendo", "1.2 I'm Going Slightly Mad", "2.1 Bonus"]);
    expect(await perEdition(editions[1]!.id)).toEqual(["1.1 Innuendo", "1.2 Bijou"]);
    expect(editions[0]!.is_default).toBe(1);
    expect(editions[1]!.is_default).toBe(0);
    expect((await mergeDiscFolderEditions(db)).merged).toBe(0);

    // The scan files a new loose track beside disc folders in that same loose edition.
    const extra = await track(db, dir, "Q/Innuendo (1991)/Q - Innuendo - 03 - Extra.flac", tags("Extra", "3", "1"));
    expect(extra.evidence.besideDiscFolders).toBe(true);
    await asset(db, "l9", extra.file);
    await registerExistingMusic(db, extra.evidence, "l9");
    expect(await perEdition(editions[1]!.id)).toEqual(["1.1 Innuendo", "1.2 Bijou", "1.3 Extra"]);
    const plain = await track(db, dir, "P/Plain (2000)/01.flac", { artist: "P", album: "Plain", title: "One", track: "1" });
    expect(plain.evidence.besideDiscFolders).toBeUndefined();
  });
});

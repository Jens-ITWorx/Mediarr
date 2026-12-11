import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { inspectExistingMusic, registerExistingMusic } from "./existing-music.js";

const probe = (tags: Record<string, string>) => async () =>
  JSON.stringify({
    streams: [{ codec_type: "audio", codec_name: "flac" }],
    format: { format_name: "flac", duration: "150", tags },
  });
it.each(["-1", "NaN", "Infinity"])(
  "refuses explicitly invalid duration %s rather than registering unknown-duration Music",
  async (duration) => {
    const tags = { artist: "Artist", album: "Album", title: "Track", track: "1", disc: "1" };
    const directory = await mkdtemp(path.join(tmpdir(), "existing-music-duration-"));
    const file = path.join(directory, "fixture.flac");
    try {
      await writeFile(file, "disposable synthetic audio");
      expect(await inspectExistingMusic(file, probe(tags))).not.toBeNull();
      let probes = 0;
      for (const streamDuration of [undefined, "60"]) {
        expect(
          await inspectExistingMusic(file, async () => {
            probes++;
            return JSON.stringify({
              streams: [{ codec_type: "audio", codec_name: "flac", duration: streamDuration }],
              format: { format_name: "flac", duration, tags },
            });
          })
        ).toBeNull();
      }
      expect(probes).toBe(2);
      expect(await readFile(file, "utf8")).toBe("disposable synthetic audio");
    } finally {
      expect(path.dirname(directory)).toBe(path.resolve(tmpdir()));
      expect(path.basename(directory).startsWith("existing-music-duration-")).toBe(true);
      await rm(directory, { recursive: true, force: true });
    }
  }
);
it("registers tagged tracks in place, preserves curated state and refuses conflicting track titles", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "existing-music-"));
  const ctx = await createSqliteTestDb();
  try {
    const db = ctx.handle.db;
    const file = path.join(dir, "01.flac");
    await writeFile(file, "synthetic audio");
    const tags = { artist: "Artist", album: "Album", title: "Track", track: "1/10", disc: "1" };
    const evidence = await inspectExistingMusic(file, probe(tags));
    expect(evidence).toMatchObject({
      artist: "Artist",
      album: "Album",
      title: "Track",
      track: 1,
      disc: 1,
    });
    const now = nowIso();
    await db
      .insertInto("file_assets")
      .values({
        id: "music-file",
        path: file,
        size_bytes: 15,
        mtime: now,
        device_id: null,
        inode: null,
        link_count: 1,
        media_info: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
        verified_at: now,
        missing_since: null,
        discovered_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute();
    const albumId = await registerExistingMusic(db, evidence!, "music-file");
    expect(
      (await db.selectFrom("album_groups").selectAll().executeTakeFirstOrThrow()).monitored
    ).toBe(0);
    expect((await db.selectFrom("tracks").selectAll().executeTakeFirstOrThrow()).monitored).toBe(0);
    await db
      .updateTable("album_groups")
      .set({ monitored: 1, title: "Curated" })
      .where("identity_id", "=", albumId)
      .execute();
    expect(await registerExistingMusic(db, evidence!, "music-file")).toBe(albumId);
    expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toHaveLength(1);
    expect(await db.selectFrom("album_groups").selectAll().executeTakeFirstOrThrow()).toMatchObject(
      { monitored: 1, title: "Curated" }
    );
    expect(await readFile(file, "utf8")).toBe("synthetic audio");
    await db
      .updateTable("album_groups")
      .set({ title: "Album" })
      .where("identity_id", "=", albumId)
      .execute();
    const otherFile = path.join(dir, "02.flac");
    await writeFile(otherFile, "synthetic audio");
    const existingAsset = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", "music-file")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("file_assets")
      .values({ ...existingAsset, id: "unattached-file", path: otherFile })
      .execute();
    await expect(
      registerExistingMusic(
        db,
        { ...evidence!, path: otherFile, title: "Other song" },
        "unattached-file"
      )
    ).rejects.toThrow("review required");
    expect(await inspectExistingMusic(file, probe({ ...tags, track: "" }))).toBeNull();
    expect(await inspectExistingMusic(file, probe({ ...tags, album: "" }))).toBeNull();
    expect(await inspectExistingMusic(file, probe({ ...tags, track: "1.5" }))).toBeNull();
    expect(
      await inspectExistingMusic(file, async () => JSON.stringify({ streams: [], format: {} }))
    ).toBeNull();
  } finally {
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

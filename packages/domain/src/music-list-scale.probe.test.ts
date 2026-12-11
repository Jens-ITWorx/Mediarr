import { describe, expect, it } from "vitest";
import { sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository } from "./files.js";
import { MusicRepository, musicDiskSizeSql } from "./music.js";

/**
 * AU perf probe (not a gate): a library at live scale — 274 artists, ~38 albums each, 4 tracks per
 * album, one file per track — and the time the artist list with disk sizes takes.
 */
const ARTISTS = Number(process.env.PROBE_ARTISTS ?? 274);
const ALBUMS = Number(process.env.PROBE_ALBUMS ?? 38);

describe.skipIf(!process.env.MEDIARR_PROBE).each((await testDialects()).filter((d) => d.name === "sqlite"))("music list at scale [$name]", ({ create }) => {
  it("lists artists with disk sizes", { timeout: 600_000 }, async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const files = new FileAssetRepository(db);
      const t0 = performance.now();
      for (let a = 0; a < ARTISTS; a++) {
        const artist = await music.createArtist({ name: `Artist ${a}` });
        for (let b = 0; b < ALBUMS; b++) {
          const album = await music.addAlbum(artist, {
            title: `Album ${a}-${b}`,
            tracks: [1, 2, 3, 4].map((n) => ({ disc: 1, track: n, title: `T${n}` })),
          });
          for (const [i, trackId] of album.trackIds.entries()) {
            const f = await files.upsertByPath({ path: `/m/${a}/${b}/${i}.flac`, sizeBytes: 30_000_000 });
            await music.mapFileToTracks(f.id, [trackId]);
          }
        }
      }
      const seeded = performance.now() - t0;
      const t1 = performance.now();
      const artists = await music.listArtists();
      const listed = performance.now() - t1;
      const t2 = performance.now();
      const ids = artists.map((x) => x.identityId);
      const rows = await db
        .selectFrom("media_identities")
        .select(["id", musicDiskSizeSql("media_identities.id", "artist").as("bytes")])
        .where("id", "in", ids)
        .execute();
      const sized = performance.now() - t2;
      const plan = await sql<{ detail: string }>`explain query plan select ${musicDiskSizeSql("media_identities.id", "artist")} from media_identities where id = ${ids[0]}`.execute(db);
      console.log(JSON.stringify({ artists: artists.length, seededMs: Math.round(seeded), listMs: Math.round(listed), sizesMs: Math.round(sized), plan: plan.rows.map((r) => r.detail) }, null, 1));
      expect(rows).toHaveLength(ARTISTS);
    } finally {
      await ctx.cleanup();
    }
  });
});

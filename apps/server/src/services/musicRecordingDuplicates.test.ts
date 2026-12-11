import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { listRecordingDuplicates } from "./musicRecordingDuplicates.js";

const REC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

for (const dialect of await testDialects()) {
  describe(`recording-level duplicates [${dialect.name}]`, () => {
    it("groups a recording held on a single and its album; ignores unheld and single-release copies", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const music = new MusicRepository(db);
        const files = new FileAssetRepository(db);
        const artist = await music.createArtist({ name: "Fixture Band" });
        const album = await music.addAlbum(artist, {
          title: "First Light",
          releaseYear: 2004,
          albumType: "album",
          tracks: [
            { disc: 1, track: 3, title: "Hit", recordingId: REC },
            { disc: 1, track: 4, title: "Deep cut", recordingId: OTHER },
          ],
        });
        const single = await music.addAlbum(artist, {
          title: "Hit",
          releaseYear: 2003,
          albumType: "single",
          tracks: [{ disc: 1, track: 1, title: "Hit", recordingId: REC }],
        });
        // OTHER also appears on a compilation, but that copy has no file: not a held duplicate
        await music.addAlbum(artist, {
          title: "Best Of",
          albumType: "compilation",
          tracks: [{ disc: 1, track: 1, title: "Deep cut", recordingId: OTHER }],
        });
        let n = 0;
        const hold = async (trackId: string, missing = false) => {
          const file = await files.upsertByPath({
            path: `/music/fixture-${n++}.flac`,
            sizeBytes: 10,
            mtime: nowIso(),
          });
          if (missing)
            await db
              .updateTable("file_assets")
              .set({ missing_since: nowIso() })
              .where("id", "=", file.id)
              .execute();
          await music.mapFileToTracks(file.id, [trackId]);
        };
        await hold(album.trackIds[0]!);
        await hold(album.trackIds[1]!);
        await hold(single.trackIds[0]!);

        const result = await listRecordingDuplicates(db);
        expect(result.truncated).toBe(false);
        expect(result.groups).toHaveLength(1);
        expect(result.groups[0]).toMatchObject({
          recordingId: REC,
          title: "Hit",
          artistName: "Fixture Band",
          kind: "single-on-album",
          releases: [
            { albumId: album.albumId, albumType: "album", track: 3, files: 1 },
            { albumId: single.albumId, albumType: "single", track: 1, files: 1 },
          ],
        });

        // a missing file is not held
        const later = await music.addAlbum(artist, {
          title: "Live",
          albumType: "live",
          tracks: [{ disc: 1, track: 1, title: "Deep cut", recordingId: OTHER }],
        });
        await hold(later.trackIds[0]!, true);
        expect(
          (await listRecordingDuplicates(db)).groups.map((group) => group.recordingId)
        ).toEqual([REC]);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

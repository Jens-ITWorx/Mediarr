import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MusicRepository, IdentityRepository } from "@mediarr/domain";
import type { MusicEditionCredits } from "@mediarr/contracts";
import { captureMusicImportBinding } from "@mediarr/soulseek";
import { readMusicTrackArtistCredits } from "./services/musicArtistCredits.js";

const release = "22222222-2222-4222-8222-222222222222";
const group = "11111111-1111-4111-8111-111111111111";
const credit = (name: string) => [{ name, joinphrase: "", artistMbid: null }];
function evidence(): MusicEditionCredits {
  return {
    version: 1,
    releaseMbid: release,
    releaseGroupMbid: group,
    release: credit("Various Artists"),
    tracks: [
      { disc: 1, track: 1, title: "First", recordingId: null, credits: credit("Singer One") },
      { disc: 1, track: 2, title: "Second", recordingId: null, credits: null },
    ],
  };
}
describe.each(await testDialects())("Music edition artist credits [$name]", ({ create }) => {
  it("persists credits atomically with exact tracks, does not backfill/reparent, and invalidates stale evidence", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db,
        music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Library owner" });
      const { albumId, editionId } = await music.addAlbum(artist, {
        title: "Compilation",
        tracks: [],
      });
      await new IdentityRepository(db).setExternalAlias(albumId, {
        provider: "musicbrainz",
        namespace: "album",
        value: group,
      });
      const aliases = await db.selectFrom("external_aliases").selectAll().execute();
      const artists = await db.selectFrom("artists").selectAll().execute();
      const tracks = evidence().tracks.map((track) => ({ ...track, durationSeconds: 60 }));
      await expect(
        music.addTracks(editionId, tracks, {
          externalReleaseId: release,
          artistCredits: { ...evidence(), releaseMbid: group },
        })
      ).rejects.toThrow(/exact release/);
      await expect(music.addTracks(editionId, tracks, { externalReleaseId: release,
        artistCredits: { ...evidence(), releaseGroupMbid: release } })).rejects.toThrow(/current release group/);
      expect(await db.selectFrom("tracks").selectAll().execute()).toEqual([]);
      expect(
        (
          await db
            .selectFrom("album_editions")
            .select("artist_credits")
            .where("id", "=", editionId)
            .executeTakeFirstOrThrow()
        ).artist_credits
      ).toBeNull();
      await music.addTracks(editionId, tracks, {
        externalReleaseId: release,
        artistCredits: evidence(),
      });
      const stored = await db
        .selectFrom("album_editions")
        .selectAll()
        .where("id", "=", editionId)
        .executeTakeFirstOrThrow();
      const binding = await captureMusicImportBinding(db, albumId);
      expect(JSON.parse(stored.artist_credits!)).toEqual(evidence());
      const rows = await db.selectFrom("tracks").selectAll().orderBy("track_number").execute();
      const scope = { albumId, editionId, trackId: rows[0]!.id };
      expect(await readMusicTrackArtistCredits(db, scope)).toEqual({
        status: "recorded",
        release: credit("Various Artists"),
        track: credit("Singer One"),
      });
      expect(
        (await readMusicTrackArtistCredits(db, { ...scope, trackId: rows[1]!.id })).track
      ).toBeNull();
      await music.addTracks(editionId, tracks, { externalReleaseId: group, artistCredits: null });
      expect(
        await db
          .selectFrom("album_editions")
          .selectAll()
          .where("id", "=", editionId)
          .executeTakeFirstOrThrow()
      ).toEqual(stored);
      for (const corrupt of [
        "not JSON",
        "x".repeat(1_000_001),
        JSON.stringify({ ...evidence(), releaseMbid: group }),
        JSON.stringify({ ...evidence(), releaseGroupMbid: release }),
        JSON.stringify({ ...evidence(), tracks: evidence().tracks.slice(0, 1) }),
        JSON.stringify({
          ...evidence(),
          tracks: evidence().tracks.map((t) => ({ ...t, title: "Wrong" })),
        }),
        JSON.stringify({
          ...evidence(),
          tracks: evidence().tracks.map((t) => ({ ...t, recordingId: release })),
        }),
      ]) {
        await db
          .updateTable("album_editions")
          .set({ artist_credits: corrupt })
          .where("id", "=", editionId)
          .execute();
        expect(await readMusicTrackArtistCredits(db, scope)).toEqual({
          status: "invalid",
          release: null,
          track: null,
        });
        expect(await captureMusicImportBinding(db, albumId)).toEqual(binding);
      }
      await db
        .updateTable("album_editions")
        .set({ artist_credits: stored.artist_credits })
        .where("id", "=", editionId)
        .execute();
      await db
        .updateTable("tracks")
        .set({ title: "Other track changed" })
        .where("id", "=", rows[1]!.id)
        .execute();
      expect((await readMusicTrackArtistCredits(db, scope)).status).toBe("invalid");
      await music.replaceEditionTracks(editionId, [{ disc: 1, track: 1, title: "Replacement" }], {
        externalReleaseId: group,
      });
      const replacement = await db.selectFrom("tracks").select("id").executeTakeFirstOrThrow();
      expect(await readMusicTrackArtistCredits(db, { ...scope, trackId: replacement.id })).toEqual({
        status: "unknown",
        release: null,
        track: null,
      });
      expect(await db.selectFrom("artists").selectAll().execute()).toEqual(artists);
      expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual(aliases);
      expect(
        (
          await db
            .selectFrom("album_groups")
            .select("artist_identity_id")
            .where("identity_id", "=", albumId)
            .executeTakeFirstOrThrow()
        ).artist_identity_id
      ).toBe(artist);
    } finally {
      await ctx.cleanup();
    }
  });
});

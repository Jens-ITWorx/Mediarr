import { randomUUID } from "node:crypto";
import { describe, it, expect } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MusicRepository, IdentityRepository } from "@mediarr/domain";
import type { MusicBrainzReleaseGroupPage } from "@mediarr/metadata";
import { createMusicCatalogService } from "./services/musicCatalog.js";
import {
  MUSIC_FOLLOW_TYPES_KEY,
  adoptFollowedReleases,
  allowedByFollowTypes,
  setArtistFollowed,
  sweepFollowedArtists,
} from "./services/musicFollow.js";

const dialects = await testDialects();
type Group = MusicBrainzReleaseGroupPage["releaseGroups"][number];
const group = (n: number, overrides: Partial<Group> = {}): Group => ({
  mbid: `33333333-3333-4333-8333-${String(n).padStart(12, "0")}`,
  title: `Record ${n}`,
  primaryType: "Album",
  secondaryTypes: [],
  firstReleaseDate: "2026-11-01",
  year: 2026,
  albumType: "album",
  ...overrides,
});
const pageOf = (groups: Group[]): MusicBrainzReleaseGroupPage => ({
  offset: 0,
  total: groups.length,
  nextOffset: null,
  skipped: 0,
  releaseGroups: groups,
});

it("allows a group only when its primary type and every secondary type are allowed", () => {
  const types = { primary: ["Album", "Single"] as const, secondary: [] as const };
  const policy = { primary: [...types.primary], secondary: [...types.secondary] };
  expect(allowedByFollowTypes(policy, { primaryType: "Album", secondaryTypes: [] })).toBe(true);
  expect(allowedByFollowTypes(policy, { primaryType: "Album", secondaryTypes: ["Live"] })).toBe(false);
  expect(allowedByFollowTypes(policy, { primaryType: "EP", secondaryTypes: [] })).toBe(false);
  expect(allowedByFollowTypes(policy, { primaryType: null, secondaryTypes: [] })).toBe(false);
});

for (const dialect of dialects)
  describe(`followed artists [${dialect.name}]`, () => {
    async function fixture() {
      const ctx = await dialect.create(),
        db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: "Followed artist", monitored: true });
      await new IdentityRepository(db).setExternalAlias(artistId, {
        provider: "musicbrainz",
        namespace: "artist",
        value: randomUUID(),
      });
      let groups: Group[] = [];
      const service = createMusicCatalogService(db, async (_, offset) => ({
        ...pageOf(groups),
        offset,
        releaseGroups: groups.slice(offset, offset + 100),
        nextOffset: offset + 100 < groups.length ? offset + 100 : null,
      }));
      const scan = async (next: Group[]) => {
        groups = next;
        const { generationId } = await service.start(artistId);
        for (let offset = 0; offset < Math.max(groups.length, 1); offset += 100)
          await service.processPage({ generationId, offset });
      };
      const queued = async () => {
        const job = await db.selectFrom("jobs").select("payload").where("type", "=", "music.follow-adopt").executeTakeFirstOrThrow();
        return JSON.parse(job.payload);
      };
      return { ...ctx, db, music, artistId, scan, service, queued };
    }

    it("adds only new, allowed release groups after a baseline scan taken while followed", async () => {
      const f = await fixture();
      try {
        // A scan from before the follow is never a baseline.
        await f.scan([group(1)]);
        // Timestamps have millisecond resolution: a follow stored in the same millisecond as
        // the scan's completion would count that scan as taken while followed.
        await new Promise((resolve) => setTimeout(resolve, 5));
        await setArtistFollowed(f.db, f.artistId, true);
        await f.scan([group(1), group(2)]);
        expect(await f.db.selectFrom("jobs").select("type").where("type", "=", "music.follow-adopt").execute()).toHaveLength(0);

        // Back catalogue from the baseline stays out; new groups pass the type policy.
        await f.scan([
          group(1),
          group(2),
          group(3),
          group(4, { primaryType: "Album", secondaryTypes: ["Live"], albumType: "live" }),
          group(5, { primaryType: "Single", albumType: "single" }),
        ]);
        const jobs = await f.db.selectFrom("jobs").select(["type", "payload"]).where("type", "=", "music.follow-adopt").execute();
        expect(jobs).toHaveLength(1);
        const payload = JSON.parse(jobs[0]!.payload as unknown as string);
        expect(payload.releaseGroups.map((g: Group) => g.title)).toEqual(["Record 3"]);

        const result = await adoptFollowedReleases(f.db, payload, "test");
        expect(result).toEqual({ added: 1 });
        const albums = await f.db.selectFrom("album_groups").select(["title", "monitored"]).execute();
        expect(albums).toEqual([{ title: "Record 3", monitored: 1 }]);

        // Adopting again is a no-op; an unfollowed artist gets nothing.
        expect(await adoptFollowedReleases(f.db, payload, "test")).toEqual({ added: 0 });
        await setArtistFollowed(f.db, f.artistId, false);
        expect(await adoptFollowedReleases(f.db, payload, "test")).toMatchObject({ added: 0 });
      } finally {
        await f.cleanup();
      }
    });

    it("finds eligible albums beyond 500 excluded releases and keeps a bounded single job", async () => {
      const f = await fixture();
      try {
        await setArtistFollowed(f.db, f.artistId, true);
        await f.scan([group(1)]);
        const singles = Array.from({ length: 501 }, (_, i) =>
          group(i + 2, { primaryType: "Single", albumType: "single" }));
        const albums = Array.from({ length: 30 }, (_, i) => group(i + 503));
        await f.scan([group(1), ...singles, ...albums]);
        const payload = await f.queued();
        expect(payload.releaseGroups.map((g: Group) => g.mbid)).toEqual(albums.slice(0, 25).map(g => g.mbid));
        expect(await adoptFollowedReleases(f.db, payload, "large")).toEqual({ added: 25 });
        expect(await f.db.selectFrom("jobs").select("id").where("type", "=", "music.follow-adopt").execute()).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    });

    it("honours a stored type policy and skips titles already in the library", async () => {
      const f = await fixture();
      try {
        await f.db
          .insertInto("app_settings")
          .values({ key: MUSIC_FOLLOW_TYPES_KEY, value: JSON.stringify({ primary: ["Album", "Single"], secondary: [] }), updated_at: new Date().toISOString() })
          .execute();
        await setArtistFollowed(f.db, f.artistId, true);
        await f.scan([group(1)]);
        await f.music.addAlbum(f.artistId, { title: "record 7", albumType: "album", tracks: [] });
        await f.scan([group(1), group(6, { primaryType: "Single", albumType: "single" }), group(7)]);
        const jobs = await f.db.selectFrom("jobs").select("payload").where("type", "=", "music.follow-adopt").execute();
        expect(JSON.parse(jobs[0]!.payload as unknown as string).releaseGroups.map((g: Group) => g.title)).toEqual(["Record 6"]);
      } finally {
        await f.cleanup();
      }
    });

    it("checks the current release policy, local titles and release identities again when a job runs", async () => {
      const f = await fixture();
      try {
        await setArtistFollowed(f.db, f.artistId, true);
        await f.scan([group(1)]);
        await f.scan([group(1), group(2), group(3), group(4), group(5, { primaryType: "EP", albumType: "ep" })]);
        const payload = await f.queued();
        expect(payload.releaseGroups).toHaveLength(4);
        await f.db.insertInto("app_settings").values({
          key: MUSIC_FOLLOW_TYPES_KEY,
          value: JSON.stringify({ primary: ["Album"], secondary: [] }),
          updated_at: new Date().toISOString(),
        }).execute();
        await f.music.addAlbum(f.artistId, { title: "record 2", tracks: [] });
        const { albumId } = await f.music.addAlbum(f.artistId, { title: "Local title", tracks: [] });
        await new IdentityRepository(f.db).setExternalAlias(albumId, {
          provider: "musicbrainz", namespace: "album", value: group(3).mbid,
        });
        expect(await adoptFollowedReleases(f.db, payload, "test")).toEqual({ added: 1 });
        const titles = await f.db.selectFrom("album_groups").select("title").execute();
        expect(titles.map((row) => row.title).sort()).toEqual(["Local title", "Record 4", "record 2"]);
        expect(await f.db.selectFrom("jobs").select("id").where("type", "=", "music.resolve-tracks").execute()).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    });

    it("does not adopt old work after an artist is linked to another MusicBrainz identity", async () => {
      const f = await fixture();
      try {
        await setArtistFollowed(f.db, f.artistId, true);
        await f.scan([group(1)]);
        await f.scan([group(1), group(2)]);
        const payload = await f.queued();
        await f.db.updateTable("external_aliases").set({ value: randomUUID() }).where("identity_id", "=", f.artistId).execute();
        expect(await adoptFollowedReleases(f.db, payload, "test")).toMatchObject({ added: 0 });
        expect(await f.db.selectFrom("album_groups").select("title").execute()).toHaveLength(0);
        // A refresh of the new artist establishes a baseline, not a set of new releases.
        await f.scan([group(10), group(11)]);
        expect(await f.db.selectFrom("jobs").select("id").where("type", "=", "music.follow-adopt").execute()).toHaveLength(1);
      } finally {
        await f.cleanup();
      }
    });

    it("skips legacy jobs and jobs from before unfollowing and following again", async () => {
      const f = await fixture();
      try {
        await setArtistFollowed(f.db, f.artistId, true);
        await f.db.updateTable("music_artist_follows").set({ created_at: "2020-01-01T00:00:00.000Z" }).execute();
        await f.scan([group(1)]);
        await f.scan([group(1), group(2)]);
        const payload = await f.queued();
        const legacy = { artistId: f.artistId, releaseGroups: payload.releaseGroups };
        expect(await adoptFollowedReleases(f.db, legacy, "test")).toMatchObject({ added: 0 });
        await setArtistFollowed(f.db, f.artistId, false);
        await setArtistFollowed(f.db, f.artistId, true);
        expect(await adoptFollowedReleases(f.db, payload, "test")).toMatchObject({ added: 0 });
        expect(await f.db.selectFrom("album_groups").select("title").execute()).toHaveLength(0);
      } finally {
        await f.cleanup();
      }
    });

    it("resumes daily discovery after a failed page job without duplicating live scans", async () => {
      const f = await fixture();
      try {
        await setArtistFollowed(f.db, f.artistId, true);
        const scan = await f.service.start(f.artistId);
        const old = "2000-01-01T00:00:00.000Z";
        await f.db.updateTable("music_artist_follows").set({ updated_at: old }).execute();
        await f.db.updateTable("music_catalog_generations").set({ updated_at: old }).where("id", "=", scan.generationId).execute();
        expect(await sweepFollowedArtists(f.db, f.service.start)).toEqual({ started: 0, failed: 0 });
        await f.db.updateTable("jobs").set({ status: "failed" }).where("id", "=", scan.jobId).execute();
        expect(await sweepFollowedArtists(f.db, f.service.start)).toEqual({ started: 1, failed: 0 });
        const status = await f.service.status(f.artistId);
        expect(status.activeGenerationId).toBeTruthy();
        expect(status.activeGenerationId).not.toBe(scan.generationId);
        expect(await sweepFollowedArtists(f.db, f.service.start)).toEqual({ started: 0, failed: 0 });
      } finally {
        await f.cleanup();
      }
    });

    it("sweeps each followed artist at most once a day, even when a scan cannot start", async () => {
      const f = await fixture();
      try {
        await setArtistFollowed(f.db, f.artistId, true);
        await f.db.updateTable("music_artist_follows").set({ updated_at: "1970-01-01T00:00:00.000Z" }).execute();
        const started: string[] = [];
        expect(await sweepFollowedArtists(f.db, async (id) => { started.push(id); throw new Error("no identity"); })).toEqual({ started: 0, failed: 1 });
        expect(await sweepFollowedArtists(f.db, async (id) => { started.push(id); })).toEqual({ started: 0, failed: 0 });
        expect(started).toEqual([f.artistId]);
      } finally {
        await f.cleanup();
      }
    });
  });

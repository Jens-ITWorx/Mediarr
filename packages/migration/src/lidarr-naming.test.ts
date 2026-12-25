import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { NamingEngine } from "@mediarr/naming";
import { planFromArr } from "./plan.js";
import { applyPlan } from "./apply.js";
import { mapMusicNamingFormat } from "./mapping.js";
import type { ArrSnapshot } from "./arr.js";

// The live Lidarr's naming, 2026-12-10.
const LIDARR = {
  renameTracks: true,
  artistFolderFormat: "{Artist Name}",
  standardTrackFormat:
    "{Album Title} ({Release Year})/{Artist Name} - {Album Title} - {track:00} - {Track Title}",
  multiDiscTrackFormat:
    "{Album Title} ({Release Year})/{Medium Format} {medium:00}/{Artist Name} - {Album Title} - {track:00} - {Track Title}",
  colonReplacementFormat: 4,
};

const snapshot = (namingConfig: Record<string, unknown>): ArrSnapshot => ({
  source: { app: "lidarr", version: null, location: "https://fixture.invalid" },
  movies: [],
  series: [],
  episodesBySeriesId: new Map(),
  artists: [],
  albumsByArtistId: new Map(),
  tracksByAlbumId: new Map(),
  authors: [],
  qualityProfiles: [],
  customFormats: [],
  namingConfig,
  delayProfiles: [],
  tags: [],
  rootFolders: [],
  indexers: [],
  downloadClients: [],
  languageProfiles: [],
});

describe("Lidarr naming migration", () => {
  it("maps Lidarr tokens, keeping padding, and rejects any unknown token", () => {
    expect(mapMusicNamingFormat("{Artist Name} - {Album Title} - {track:00} - {Track Title}").template).toBe(
      "{Artist} - {Album} - {Track:00} - {Title}"
    );
    expect(mapMusicNamingFormat("{medium:0}-{track}").template).toBe("{Disc:0}-{Track}");
    const unknown = mapMusicNamingFormat("{Artist Name} {Quality Full}");
    expect(unknown.template).toBeNull();
    expect(unknown.unsupported).toEqual(["{Quality Full}"]);
  });

  it("splits the track format into album folder and track file, and leaves TV colons alone", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const plan = await planFromArr(ctx.handle.db, snapshot(LIDARR));
      const settings = Object.fromEntries(
        plan.items
          .filter((item) => item.kind === "naming")
          .map((item) => [item.name, (item.payload as { settings: Record<string, string> }).settings[item.name]])
      );
      expect(settings).toEqual({
        "naming.artistFolder": "{Artist}",
        "naming.albumFolder": "{Album} ({Year})",
        "naming.trackFile": "{Artist} - {Album} - {Track:00} - {Title}",
        "naming.multiDiscTrackFile": "{Medium} {Disc:00}/{Artist} - {Album} - {Track:00} - {Title}",
      });
      expect(plan.unsupported.map((note) => note.name).sort()).toEqual(["colonReplacementFormat"]);

      await applyPlan(ctx.handle.db, plan);
      const rows = await ctx.handle.db
        .selectFrom("app_settings")
        .select(["key", "value"])
        .where("key", "like", "naming.%")
        .orderBy("key")
        .execute();
      expect(rows).toEqual([
        { key: "naming.albumFolder", value: "{Album} ({Year})" },
        { key: "naming.artistFolder", value: "{Artist}" },
        { key: "naming.multiDiscTrackFile", value: "{Medium} {Disc:00}/{Artist} - {Album} - {Track:00} - {Title}" },
        { key: "naming.trackFile", value: "{Artist} - {Album} - {Track:00} - {Title}" },
      ]);
      // The adopted templates reproduce the donor's existing paths.
      const named = new NamingEngine({
        templates: { artistFolder: "{Artist}", albumFolder: "{Album} ({Year})", trackFile: "{Artist} - {Album} - {Track:00} - {Title}" },
      }).track({ artist: "Nirvana", album: "Blew", year: 1989, disc: 1, track: 4, title: "Stain", extension: ".flac" });
      expect(named.fullPath("/media").replaceAll("\\", "/")).toBe("/media/Nirvana/Blew (1989)/Nirvana - Blew - 04 - Stain.flac");
      // Albums with several discs get Lidarr's disc folder; MusicBrainz's '12" Vinyl' reads "Vinyl".
      const multi = new NamingEngine({
        templates: {
          artistFolder: "{Artist}",
          albumFolder: "{Album} ({Year})",
          trackFile: "{Artist} - {Album} - {Track:00} - {Title}",
          multiDiscTrackFile: "{Medium} {Disc:00}/{Artist} - {Album} - {Track:00} - {Title}",
        },
      });
      const disc = { artist: "Blink-182", album: "California", year: 2016, disc: 2, track: 1, title: "Parking Lot", extension: ".flac" };
      expect(multi.track({ ...disc, discCount: 2, medium: "CD" }).fullPath("/media").replaceAll("\\", "/")).toBe(
        "/media/Blink-182/California (2016)/CD 02/Blink-182 - California - 01 - Parking Lot.flac"
      );
      expect(multi.track({ ...disc, discCount: 2, medium: '12" Vinyl' }).fullPath("/media").replaceAll("\\", "/")).toBe(
        "/media/Blink-182/California (2016)/Vinyl 02/Blink-182 - California - 01 - Parking Lot.flac"
      );
      expect(multi.track({ ...disc, discCount: 2 }).fullPath("/media").replaceAll("\\", "/")).toBe(
        "/media/Blink-182/California (2016)/Disc 02/Blink-182 - California - 01 - Parking Lot.flac"
      );
      // One disc: the multi-disc template does not apply.
      expect(multi.track({ ...disc, disc: 1, discCount: 1 }).fullPath("/media").replaceAll("\\", "/")).toBe(
        "/media/Blink-182/California (2016)/Blink-182 - California - 01 - Parking Lot.flac"
      );

      const again = await planFromArr(ctx.handle.db, snapshot(LIDARR));
      expect(again.items.filter((item) => item.kind === "naming").every((item) => item.action === "skip-exists")).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps Mediarr defaults for shapes it cannot express", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const flat = await planFromArr(ctx.handle.db, snapshot({ standardTrackFormat: "{Artist Name} - {Track Title}" }));
      expect(flat.items.some((item) => item.kind === "naming")).toBe(false);
      expect(flat.unsupported[0]).toMatchObject({ name: "standardTrackFormat" });
      const noNumber = await planFromArr(ctx.handle.db, snapshot({ standardTrackFormat: "{Album Title}/{Track Title}" }));
      expect(noNumber.items.some((item) => item.kind === "naming")).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });

  it("refuses a forged music template that would hold every import", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const plan = await planFromArr(ctx.handle.db, snapshot({ artistFolderFormat: "{Artist Name}" }));
      const item = plan.items.find((entry) => entry.name === "naming.artistFolder")!;
      item.payload = { settings: { "naming.artistFolder": "{Nope}" } };
      await expect(applyPlan(ctx.handle.db, plan)).rejects.toThrow(/naming/);
    } finally {
      await ctx.cleanup();
    }
  });
});

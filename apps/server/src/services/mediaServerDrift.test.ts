import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import type { MediaServerMovieItem } from "@mediarr/integrations";
import {
  mediaServerDrift,
  mediaServerPlayed,
  recordMediaServerPlayStates,
  toMediarrPath,
  toServerPath,
} from "./mediaServerDrift.js";

/** Master TODO 339 — read-only media-server drift and metadata conflicts for Movies. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function seedMovie(title: string, path: string, tmdb?: string) {
  const db = ctx.handle.db;
  const movies = new MovieRepository(db);
  const id = await movies.create({ title, year: 2020 });
  const movie = await movies.get(id);
  const file = await new FileAssetRepository(db).upsertByPath({
    path,
    sizeBytes: 1,
    mtime: nowIso(),
  });
  await movies.attachFile(movie!.editions[0]!.id, file.id);
  if (tmdb)
    await db
      .insertInto("external_aliases")
      .values({
        id: randomUUID(),
        identity_id: id,
        provider: "tmdb",
        namespace: "movie",
        value: tmdb,
        confidence: 1,
        verified_at: nowIso(),
        created_at: nowIso(),
      })
      .execute();
  return id;
}

const item = (over: Partial<MediaServerMovieItem>): MediaServerMovieItem => ({
  id: randomUUID(),
  title: "x",
  year: null,
  paths: [],
  tmdb: null,
  imdb: null,
  played: null,
  lastPlayedAt: null,
  ...over,
});
const pages =
  (...all: MediaServerMovieItem[][]) =>
  async (cursor: string | null) => {
    const index = Number(cursor ?? "0");
    return { items: all[index] ?? [], next: index + 1 < all.length ? String(index + 1) : null };
  };

it("reports files missing on the server, unknown server items and TMDB mismatches", async () => {
  const db = ctx.handle.db;
  await db
    .insertInto("root_folders")
    .values({
      id: randomUUID(),
      domain: "movie",
      path: "/media/Films",
      label: "Films",
      created_at: nowIso(),
    })
    .execute();
  const matched = await seedMovie("Alpha", "/media/Films/Alpha/alpha.mkv", "100");
  const conflicted = await seedMovie("Beta", "/media/Films/Beta/beta.mkv", "200");
  const missing = await seedMovie("Gamma", "/media/Films/Gamma/gamma.mkv");

  const report = await mediaServerDrift(
    db,
    "movie",
    pages(
      [
        item({ title: "Alpha", paths: ["/data/movies/Alpha/alpha.mkv"], tmdb: "100" }),
        item({ title: "Not Beta", paths: ["/data/movies/Beta/beta.mkv"], tmdb: "999" }),
      ],
      [
        item({ title: "Stray", paths: ["/data/movies/Stray/stray.mkv"] }),
        // outside every Mediarr movie root: not Mediarr's business
        item({ title: "Elsewhere", paths: ["/other/x.mkv"] }),
      ]
    ),
    [{ mediarrPath: "/media/Films", serverPath: "/data/movies" }]
  );
  expect(report).toMatchObject({
    serverItems: 4,
    mediarrFiles: 3,
    truncated: false,
    unmapped: false,
    missingOnServer: { count: 1, sample: [{ resourceRef: `movie:${missing}`, title: "Gamma" }] },
    unknownToMediarr: {
      count: 1,
      sample: [{ title: "Stray", path: "/media/Films/Stray/stray.mkv" }],
    },
    metadataConflicts: {
      count: 1,
      sample: [
        {
          resourceRef: `movie:${conflicted}`,
          field: "tmdb",
          mediarr: "200",
          server: "999",
          serverTitle: "Not Beta",
        },
      ],
    },
  });
  expect(JSON.stringify(report)).not.toContain(matched);
});

it("says the paths are unmapped instead of calling every file missing", async () => {
  const db = ctx.handle.db;
  await db
    .insertInto("root_folders")
    .values({
      id: randomUUID(),
      domain: "movie",
      path: "/media/Films",
      label: "Films",
      created_at: nowIso(),
    })
    .execute();
  await seedMovie("Alpha", "/media/Films/Alpha/alpha.mkv");
  const report = await mediaServerDrift(
    db,
    "movie",
    pages([item({ title: "Alpha", paths: ["/data/movies/Alpha/alpha.mkv"] })])
  );
  expect(report).toMatchObject({ unmapped: true, missingOnServer: { count: 0 } });
});

it("maps through the longest server prefix and normalizes Windows separators", () => {
  const mappings = [
    { mediarrPath: "/media", serverPath: "D:\\" },
    { mediarrPath: "/media/Films", serverPath: "D:\\Movies" },
  ];
  expect(toMediarrPath("D:\\Movies\\A\\a.mkv", mappings)).toBe("/media/Films/A/a.mkv");
  expect(toMediarrPath("/unmapped/a.mkv", mappings)).toBe("/unmapped/a.mkv");
});

it("maps outbound files once through the longest boundary and refuses unknown or ambiguous mappings", () => {
  const mappings = [
    { mediarrPath: "/media", serverPath: "/server" },
    { mediarrPath: "/media/Films", serverPath: "D:\\Movies" },
    { mediarrPath: "D:\\Movies", serverPath: "/never-double-map" },
  ];
  expect(toServerPath("/media/Films/Film/file.mkv", mappings)).toBe("D:/Movies/Film/file.mkv");
  expect(toServerPath("/media/Shows/file.mkv", mappings)).toBe("/server/Shows/file.mkv");
  expect(toServerPath("/shared/Film/file.mkv", [])).toBe("/shared/Film/file.mkv");
  expect(() => toServerPath("/media/Films-Other/file.mkv", [mappings[1]!])).toThrow(
    /No media-server path mapping/
  );
  expect(() => toServerPath("/media/Films/../Other/file.mkv", mappings)).toThrow(
    /without traversal/
  );
  expect(() =>
    toServerPath("/media/Films/file.mkv", [
      mappings[1]!,
      { mediarrPath: "/media/Films", serverPath: "/elsewhere" },
    ])
  ).toThrow(/ambiguous/);
});

it("compares Series episode files by path, without title-id conflicts", async () => {
  const db = ctx.handle.db;
  await db
    .insertInto("root_folders")
    .values({
      id: randomUUID(),
      domain: "series",
      path: "/media/TV",
      label: "TV",
      created_at: nowIso(),
    })
    .execute();
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Show" });
  await series.addSeason(seriesId, 1);
  const files = new FileAssetRepository(db);
  for (const episodeNumber of [1, 2]) {
    const episode = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber });
    const file = await files.upsertByPath({
      path: `/media/TV/Show/S01E0${episodeNumber}.mkv`,
      sizeBytes: 1,
      mtime: nowIso(),
    });
    await series.mapFileToEpisodes(file.id, [episode]);
  }
  const report = await mediaServerDrift(
    db,
    "episode",
    pages([item({ title: "Pilot", paths: ["/media/TV/Show/S01E01.mkv"], tmdb: "1" })])
  );
  expect(report).toMatchObject({
    mediarrFiles: 2,
    missingOnServer: {
      count: 1,
      sample: [{ resourceRef: `series:${seriesId}`, title: "Show S01E02" }],
    },
    unknownToMediarr: { count: 0 },
    metadataConflicts: { count: 0 },
  });
});

it("never calls files under a root the server does not index missing", async () => {
  const db = ctx.handle.db;
  for (const [path, label] of [
    ["/media/Films", "Films"],
    ["/media/Films4K", "Films 4K"],
  ] as const)
    await db
      .insertInto("root_folders")
      .values({ id: randomUUID(), domain: "movie", path, label, created_at: nowIso() })
      .execute();
  await seedMovie("Alpha", "/media/Films/Alpha/alpha.mkv");
  await seedMovie("Beta", "/media/Films/Beta/beta.mkv");
  await seedMovie("Gamma", "/media/Films4K/Gamma/gamma.mkv");
  const report = await mediaServerDrift(
    db,
    "movie",
    pages([item({ title: "Alpha", paths: ["/media/Films/Alpha/alpha.mkv"] })])
  );
  expect(report).toMatchObject({
    unmapped: false,
    unindexedRoots: ["/media/Films4K"],
    missingOnServer: { count: 1, sample: [{ title: "Beta" }] },
  });
});

/** Master TODO 334 — watched state per Mediarr file, as evidence only. */
it("records watched state per file, never stores unknown as unwatched, and follows the server", async () => {
  const db = ctx.handle.db;
  const integrationId = randomUUID();
  await db
    .insertInto("integrations")
    .values({
      id: integrationId,
      kind: "jellyfin",
      name: "Jellyfin",
      settings: "{}",
      enabled: 1,
      last_health: null,
      last_health_at: null,
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  await seedMovie("Seen", "/media/Films/Seen/seen.mkv");
  await seedMovie("Unseen", "/media/Films/Unseen/unseen.mkv");
  await seedMovie("Unknown", "/media/Films/Unknown/unknown.mkv");
  const fileId = async (path: string) =>
    (
      await db
        .selectFrom("file_assets")
        .select("id")
        .where("path", "=", path)
        .executeTakeFirstOrThrow()
    ).id;
  const seen = await fileId("/media/Films/Seen/seen.mkv");
  const unseen = await fileId("/media/Films/Unseen/unseen.mkv");
  const unknown = await fileId("/media/Films/Unknown/unknown.mkv");
  const mappings = [{ mediarrPath: "/media/Films", serverPath: "/data/movies" }];

  const report = await recordMediaServerPlayStates(
    db,
    integrationId,
    "movie",
    pages([
      item({
        paths: ["/data/movies/Seen/seen.mkv"],
        played: true,
        lastPlayedAt: "2026-10-01T20:00:00.000Z",
      }),
      item({ paths: ["/data/movies/Unseen/unseen.mkv"], played: false }),
      // no user data (Jellyfin without a configured user): not evidence either way
      item({ paths: ["/data/movies/Unknown/unknown.mkv"], played: null }),
      item({ paths: ["/data/movies/Stray/stray.mkv"], played: true }),
    ]),
    mappings
  );
  expect(report).toMatchObject({ serverItems: 4, recorded: 2, played: 1, withoutUserData: 1 });
  expect(await mediaServerPlayed(db, seen)).toBe(true);
  expect(await mediaServerPlayed(db, unseen)).toBe(false);
  expect(await mediaServerPlayed(db, unknown)).toBe(false);
  expect(
    await db
      .selectFrom("media_server_play_states")
      .select("file_asset_id")
      .where("file_asset_id", "=", unknown)
      .execute()
  ).toEqual([]);

  // the server marks it unwatched again: the next read replaces the evidence
  await recordMediaServerPlayStates(
    db,
    integrationId,
    "movie",
    pages([item({ paths: ["/data/movies/Seen/seen.mkv"], played: false })]),
    mappings
  );
  expect(await mediaServerPlayed(db, seen)).toBe(false);

  // a complete read that no longer reports a file drops its earlier evidence
  await recordMediaServerPlayStates(
    db,
    integrationId,
    "movie",
    pages([item({ paths: ["/data/movies/Unseen/unseen.mkv"], played: true })]),
    mappings
  );
  await recordMediaServerPlayStates(db, integrationId, "movie", pages([]), mappings);
  expect(await db.selectFrom("media_server_play_states").select("file_asset_id").execute()).toEqual(
    []
  );

  // a disabled server's evidence does not count
  await recordMediaServerPlayStates(
    db,
    integrationId,
    "movie",
    pages([item({ paths: ["/data/movies/Unseen/unseen.mkv"], played: true })]),
    mappings
  );
  expect(await mediaServerPlayed(db, unseen)).toBe(true);
  await db
    .updateTable("integrations")
    .set({ enabled: 0 })
    .where("id", "=", integrationId)
    .execute();
  expect(await mediaServerPlayed(db, unseen)).toBe(false);
});

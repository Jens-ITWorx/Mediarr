import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import SqliteDatabase from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readDonorDatabase } from "@mediarr/donor-migration";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { applyPlan, planFromDonor } from "./index.js";

/** AoNarr one-way migration proven against the synthetic public compatibility schema. */
const donorSchemaPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../fixtures/aonarr-test-schema.sql"
);

let tmp: string;
let donorDbPath: string;
let dbCtx: TestDbContext;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-donor-mig-"));
  donorDbPath = path.join(tmp, "aonarr.db");
  const donor = new SqliteDatabase(donorDbPath);
  donor.exec(readFileSync(donorSchemaPath, "utf8"));
  donor
    .prepare(
      `INSERT INTO media_items (id, type, title, sort_title, year, external_ids, monitored, has_file, quality, status)
     VALUES (1, 'movie', 'The Matrix', 'matrix', 1999, '{"tmdb":"603","imdb":"tt0133093"}', 1, 1, 'Bluray-1080p', 'released')`
    )
    .run();
  donor
    .prepare(
      `INSERT INTO media_items (id, type, title, sort_title, year, external_ids, monitored, has_file)
     VALUES (2, 'series', 'The Office', 'office', 2005, '{"tvdb":"73244"}', 1, 0)`
    )
    .run();
  donor
    .prepare(
      `INSERT INTO media_items (id, type, title, sort_title, external_ids, monitored, has_file)
     VALUES (3, 'artist', 'Radiohead', 'radiohead', '{"musicbrainz":"mb-radiohead"}', 1, 0)`
    )
    .run();
  donor
    .prepare(
      `INSERT INTO media_items (id, type, title, sort_title, external_ids, monitored, has_file)
     VALUES (4, 'rom', 'Chrono Trigger', 'chrono', '{}', 1, 0)`
    )
    .run();
  donor
    .prepare(
      `INSERT INTO episodes (id, media_item_id, season_number, episode_number, title, monitored, has_file)
     VALUES (10, 2, 5, 12, 'The Duel', 1, 1)`
    )
    .run();
  donor
    .prepare(
      `INSERT INTO quality_profiles (id, name, allowed_qualities, cutoff)
     VALUES (1, 'Donor HD', '["WEBDL-1080p","Bluray-1080p","MadeUpQuality"]', 'Bluray-1080p')`
    )
    .run();
  donor
    .prepare(
      `INSERT INTO custom_formats (id, name, patterns)
     VALUES (1, 'x265', '[{"patterns":["x265","h265"],"negate":false},{"patterns":["remux"],"negate":true}]')`
    )
    .run();
  donor
    .prepare(
      `INSERT INTO indexers (id, name, protocol, url, api_key, categories, enabled)
     VALUES (1, 'DonorNab', 'torznab', 'https://nab.example/api', 'donor-secret', '[5000]', 1)`
    )
    .run();
  donor
    .prepare(
      `INSERT INTO download_clients (id, name, type, host, port, username, password, enabled)
     VALUES (1, 'donor-qbt', 'qbittorrent', 'localhost', 8080, 'admin', 'donor-pass', 1)`
    )
    .run();
  donor.prepare(`INSERT INTO tags (id, name) VALUES (1, 'donor-tag')`).run();
  donor
    .prepare(`INSERT INTO root_folders (id, path, media_type) VALUES (1, '/data/movies', 'movie')`)
    .run();
  donor.close();
  dbCtx = await createSqliteTestDb();
});

afterAll(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("AoNarr donor migration", () => {
  it("plans, applies and reports unmigrated domains honestly", async () => {
    const db = dbCtx.handle.db;
    const snapshot = readDonorDatabase(donorDbPath);
    const plan = await planFromDonor(db, snapshot, donorDbPath);

    expect(
      plan.unsupported.some(
        (u) => u.area === "quality-profile" && u.reason.includes("MadeUpQuality")
      )
    ).toBe(true);
    expect(plan.unsupported.some((u) => u.area === "library" && u.name === "rom")).toBe(true);
    expect(plan.conflicts.some((c) => c.area === "root-folder")).toBe(true);

    const result = await applyPlan(db, plan);
    expect(result.failed).toEqual([]);

    const movie = await db
      .selectFrom("movies")
      .selectAll()
      .where("title", "=", "The Matrix")
      .executeTakeFirst();
    expect(movie).toBeTruthy();
    // donor-migrated movies keep the pre-0131 rule (owner decision 2026-10-28)
    expect(movie!.minimum_availability).toBe("legacy_status");
    const series = await db
      .selectFrom("series")
      .selectAll()
      .where("title", "=", "The Office")
      .executeTakeFirstOrThrow();
    const episodes = await db
      .selectFrom("episodes")
      .selectAll()
      .where("series_identity_id", "=", series.identity_id)
      .execute();
    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.season_number).toBe(5);

    const artist = await db
      .selectFrom("artists")
      .selectAll()
      .where("name", "=", "Radiohead")
      .executeTakeFirst();
    expect(artist).toBeTruthy();

    // donor CF group semantics map 1:1 (OR within group, AND across, per-group negate)
    const format = await db
      .selectFrom("custom_formats")
      .selectAll()
      .where("name", "=", "x265")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(format.spec)).toMatchObject({version:2,conditions:[],expression:{op:"all",nodes:[
      {op:"condition",condition:{type:"title",patterns:["x265","h265"]}},
      {op:"not",node:{op:"condition",condition:{type:"title",patterns:["remux"]}}},
    ]}});

    const indexer = await db
      .selectFrom("indexers")
      .selectAll()
      .where("name", "=", "DonorNab")
      .executeTakeFirstOrThrow();
    expect(indexer.api_key).toBe("donor-secret");

    // idempotent re-run
    const secondPlan = await planFromDonor(db, snapshot, donorDbPath);
    const secondResult = await applyPlan(db, secondPlan);
    expect(secondResult.created).toBe(0);
  });
});

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import SqliteDatabase from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readDonorDatabase, redactSnapshot } from "./reader.js";

/**
 * Builds a donor-format fixture database from the public synthetic compatibility contract, then
 * inserts representative rows. Canonical donor integrity is verified separately in the private tree.
 */
const donorSchemaPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../fixtures/aonarr-test-schema.sql"
);

let tmp: string;
let dbPath: string;

beforeAll(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-donor-"));
  dbPath = path.join(tmp, "aonarr.db");
  const db = new SqliteDatabase(dbPath);
  db.exec(readFileSync(donorSchemaPath, "utf8"));

  db.prepare(
    `INSERT INTO media_items (id, type, title, sort_title, year, external_ids, monitored, has_file, quality, status)
     VALUES (1, 'movie', 'The Matrix', 'matrix', 1999, '{"tmdb":"603","imdb":"tt0133093"}', 1, 1, 'Bluray-1080p', 'released')`
  ).run();
  db.prepare(
    `INSERT INTO media_items (id, type, title, sort_title, year, external_ids, monitored, has_file)
     VALUES (2, 'series', 'The Office', 'office', 2005, '{"tvdb":"73244"}', 1, 0)`
  ).run();
  db.prepare(
    `INSERT INTO media_items (id, type, title, sort_title, year, external_ids, monitored, has_file)
     VALUES (3, 'artist', 'Radiohead', 'radiohead', NULL, 'not-json!!', 1, 0)`
  ).run();
  db.prepare(
    `INSERT INTO episodes (id, media_item_id, season_number, episode_number, title, monitored, has_file, file_path)
     VALUES (10, 2, 5, 12, 'The Duel', 1, 1, '/tv/office/s05e12.mkv')`
  ).run();
  db.prepare(
    `INSERT INTO sub_items (id, media_item_id, title, external_provider, external_id, monitored, has_file)
     VALUES (20, 3, 'OK Computer', 'musicbrainz', 'mbid-123', 1, 0)`
  ).run();
  db.prepare(
    `INSERT INTO root_folders (id, path, media_type) VALUES (1, '/data/movies', 'movie')`
  ).run();
  db.prepare(
    `INSERT INTO quality_profiles (id, name, allowed_qualities, cutoff) VALUES (1, 'HD', '["WEBDL-1080p","Bluray-1080p"]', 'Bluray-1080p')`
  ).run();
  db.prepare(
    `INSERT INTO indexers (id, name, protocol, url, api_key, enabled) VALUES (1, 'MyIndexer', 'torznab', 'https://idx.example/api', 'sekrit-key', 1)`
  ).run();
  db.prepare(
    `INSERT INTO download_clients (id, name, type, host, port, password, enabled) VALUES (1, 'qbit', 'qbittorrent', 'localhost', 8080, 'pw123', 1)`
  ).run();
  db.prepare(`INSERT INTO settings (key, value) VALUES ('apiKey', 'master-secret')`).run();
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('namingMovieTemplate', '{title} ({year})')`
  ).run();
  db.close();
});

afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("donor DTO reader", () => {
  it("reads media items with parsed external IDs and tolerates malformed JSON", () => {
    const snapshot = readDonorDatabase(dbPath);
    expect(snapshot.dtoVersion).toBe(1);
    expect(snapshot.mediaItems).toHaveLength(3);

    const matrix = snapshot.mediaItems.find((m) => m.id === 1)!;
    expect(matrix.externalIds).toEqual({ tmdb: "603", imdb: "tt0133093" });
    expect(matrix.monitored).toBe(true);
    expect(matrix.quality).toBe("Bluray-1080p");

    const radiohead = snapshot.mediaItems.find((m) => m.id === 3)!;
    expect(radiohead.externalIds).toEqual({}); // malformed JSON degrades safely
  });

  it("reads episodes, sub-items and configuration tables", () => {
    const snapshot = readDonorDatabase(dbPath);
    expect(snapshot.episodes[0]).toMatchObject({
      mediaItemId: 2,
      seasonNumber: 5,
      episodeNumber: 12,
      filePath: "/tv/office/s05e12.mkv",
    });
    expect(snapshot.subItems[0]).toMatchObject({
      externalProvider: "musicbrainz",
      externalId: "mbid-123",
    });
    expect(snapshot.qualityProfiles[0]!.allowedQualities).toEqual(["WEBDL-1080p", "Bluray-1080p"]);
    expect(snapshot.rootFolders[0]!.path).toBe("/data/movies");
    expect(snapshot.indexers[0]!.protocol).toBe("torznab");
    expect(snapshot.settings).toHaveLength(2);
  });

  it("redacts credentials for reports while preserving structure", () => {
    const redacted = redactSnapshot(readDonorDatabase(dbPath));
    expect(redacted.indexers[0]!.apiKey).toBe("[REDACTED]");
    expect(redacted.downloadClients[0]!.password).toBe("[REDACTED]");
    expect(redacted.settings.find((s) => s.key === "apiKey")!.value).toBe("[REDACTED]");
    expect(redacted.settings.find((s) => s.key === "namingMovieTemplate")!.value).toBe(
      "{title} ({year})"
    );
  });

  it("fails clearly on a missing database file", () => {
    expect(() => readDonorDatabase(path.join(tmp, "nope.db"))).toThrow();
  });
});

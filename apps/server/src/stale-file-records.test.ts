import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { ComicRepository } from "@mediarr/comics";
import {
  BOOKKEEPING_FILE_ASSET_COLUMNS,
  FILE_ASSET_REFERENCES,
  HISTORICAL_FILE_ASSET_COLUMNS,
  STALE_GRACE_MS,
  findStaleFileRecords,
} from "./services/staleFileRecords.js";

for (const dialect of await testDialects())
  describe(`stale file records [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    afterEach(async () => ctx?.cleanup());

    const asset = async (path: string, missing = false) => {
      const id = randomUUID();
      const now = nowIso();
      await ctx.handle.db
        .insertInto("file_assets")
        .values({
          id,
          path,
          size_bytes: 1,
          mtime: null,
          media_info: null,
          discovered_at: now,
          verified_at: null,
          missing_since: missing ? now : null,
          created_at: now,
          updated_at: now,
          device_id: null,
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      return id;
    };

    it("lists every table column that references a file asset", async () => {
      ctx = await dialect.create();
      const tables = await ctx.handle.db.introspection.getTables();
      const actual = tables
        .flatMap((table) =>
          table.columns
            .filter(
              (column) => column.name.endsWith("file_asset_id") && table.name !== "file_assets"
            )
            .map((column) => `${table.name}.${column.name}`)
        )
        .sort();
      // Every column is either a usage reference or explicitly declared bookkeeping.
      expect(actual).toEqual(
        [
          ...FILE_ASSET_REFERENCES,
          ...BOOKKEEPING_FILE_ASSET_COLUMNS,
          ...HISTORICAL_FILE_ASSET_COLUMNS,
        ]
          .map(([t, c]) => `${t}.${c}`)
          .sort()
      );
    });

    it("bookkeeping rows never make a file 'used' and cascade with the file record", async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      const id = await asset(path.join("/library", "unreadable.mkv"));
      await db
        .updateTable("file_assets")
        .set({ created_at: new Date(Date.now() - STALE_GRACE_MS - 60_000).toISOString() })
        .where("id", "=", id)
        .execute();
      await db
        .insertInto("media_analysis_failures")
        .values({
          file_asset_id: id,
          attempts: 1,
          failed_at: nowIso(),
          next_attempt_at: nowIso(),
          last_error: "ffprobe failed",
        })
        .execute();
      expect((await findStaleFileRecords(db)).sample.map((row) => row.id)).toEqual([id]);
      await db.deleteFrom("file_assets").where("id", "=", id).execute();
      expect(await db.selectFrom("media_analysis_failures").selectAll().execute()).toEqual([]);
    });

    it("source-bound diagnostic mappings and cached observations do not retain an orphan asset", async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      const id = await asset("/library/orphan.cbz");
      const now = nowIso();
      const readerId = randomUUID();
      const musicId = randomUUID();
      await db
        .insertInto("integrations")
        .values([
          {
            id: readerId,
            kind: "komga",
            name: "Reader",
            settings: "{}",
            enabled: 1,
            last_health: null,
            last_health_at: null,
            created_at: now,
            updated_at: now,
          },
          {
            id: musicId,
            kind: "navidrome",
            name: "Music",
            settings: "{}",
            enabled: 1,
            last_health: null,
            last_health_at: null,
            created_at: now,
            updated_at: now,
          },
        ])
        .execute();
      const mapping = {
        file_asset_id: id,
        remote_item_id: "recorded-item",
        account_id: "account",
        config_revision: "config",
        source_revision: "previous-source",
        created_at: now,
        updated_at: now,
      };
      await db
        .insertInto("reader_item_bindings")
        .values({ integration_id: readerId, ...mapping })
        .execute();
      await db
        .insertInto("music_play_count_bindings")
        .values({ integration_id: musicId, ...mapping })
        .execute();
      await db
        .insertInto("music_play_count_observations")
        .values({
          integration_id: musicId,
          file_asset_id: id,
          binding_revision: "previous-binding",
          source_db_revision: "previous-source",
          play_count: 1,
          count_evidence: "reported",
          last_played_at: null,
          observed_at: now,
        })
        .execute();
      const comics = new ComicRepository(db);
      const series = await comics.createSeries({ title: "Cached credits", monitored: false });
      const issue = await comics.upsertIssue(series, { issueIdentifier: "1", monitored: false });
      // The cached witness can outlive the canonical attachment; it never becomes ownership.
      await db
        .insertInto("comic_issue_creator_observations")
        .values({
          issue_identity_id: issue,
          source_kind: "comicinfo",
          file_asset_id: id,
          source_revision: "previous-source",
          source_binding: "{}",
          state: "known",
          observed_at: now,
        })
        .execute();
      await db
        .insertInto("comic_issue_creator_labels")
        .values({
          issue_identity_id: issue,
          source_kind: "comicinfo",
          role: "writer",
          label_key: "recorded-label",
          label: "Writer",
        })
        .execute();
      await db
        .insertInto("video_file_release_claims")
        .values({
          file_asset_id: id,
          grab_id: randomUUID(),
          import_plan_id: randomUUID(),
          source_digest: "previous-source",
          release_digest: "release",
          resource_ref: `movie:${randomUUID()}`,
          claimed_language: "nl",
          claim_reason: "single-language",
          source_identity: "{}",
          recorded_at: now,
        })
        .execute();
      const later = Date.now() + STALE_GRACE_MS + 60_000;
      expect((await findStaleFileRecords(db, 100, later)).sample.map((row) => row.id)).toEqual([
        id,
      ]);
      await db.deleteFrom("file_assets").where("id", "=", id).execute();
      for (const table of [
        "reader_item_bindings",
        "music_play_count_bindings",
        "music_play_count_observations",
        "comic_issue_creator_observations",
        "comic_issue_creator_labels",
        "video_file_release_claims",
      ] as const)
        expect(await db.selectFrom(table).selectAll().execute()).toEqual([]);
      expect(
        await db
          .selectFrom("comic_issues")
          .select("identity_id")
          .where("identity_id", "=", issue)
          .executeTakeFirst()
      ).toBeDefined();
      expect(await db.selectFrom("integrations").select("id").execute()).toHaveLength(2);
    });

    it("periodical archive completion evidence neither retains nor cascades with an orphan asset", async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      const id = await asset("/library/previous-periodical.pdf");
      const receipt = {
        plan_id: randomUUID(),
        issue_identity_id: randomUUID(),
        file_asset_id: id,
        target_root_folder_id: randomUUID(),
        target_root_path: "/archive",
        target_path: "/archive/issue.pdf",
        device_id: "1",
        inode: "2",
        size_bytes: 1,
        mtime: nowIso(),
        sha256: "a".repeat(64),
        completed_at: nowIso(),
      };
      await db.insertInto("periodical_archives").values(receipt).execute();
      const storedReceipt = await db.selectFrom("periodical_archives").selectAll().execute();
      const later = Date.now() + STALE_GRACE_MS + 60_000;
      expect((await findStaleFileRecords(db, 100, later)).sample.map((row) => row.id)).toEqual([
        id,
      ]);
      await db.deleteFrom("file_assets").where("id", "=", id).execute();
      expect(await db.selectFrom("periodical_archives").selectAll().execute()).toEqual(
        storedReceipt
      );
    });

    it("reports present files no table references, never linked or missing ones", async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      const movies = new MovieRepository(db);
      const movieId = await movies.create({ title: "Linked" });
      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      const linked = await asset("/library/linked.mkv");
      await movies.attachFile(edition.id, linked);
      await asset("/library/missing.mkv", true);
      const stale = await asset("/library/stale.mkv");
      const claimed = await asset("/library/claimed.mkv");
      const physicalId = randomUUID();
      await db
        .insertInto("physical_files")
        .values({
          id: physicalId,
          device_id: "1",
          inode: "2",
          size_bytes: 1,
          link_count: 1,
          sample_hash: null,
          first_seen_at: nowIso(),
          last_seen_at: nowIso(),
        })
        .execute();
      await db
        .insertInto("ownership_claims")
        .values({
          id: randomUUID(),
          physical_file_id: physicalId,
          owner_kind: "library",
          owner_ref: claimed,
          path: "/library/claimed.mkv",
          active: 1,
          created_at: nowIso(),
          removed_at: null,
        })
        .execute();
      // A just-created record may still be linked by an import in flight: never reported yet.
      expect(await findStaleFileRecords(db)).toEqual({ count: 0, sample: [] });
      const later = Date.now() + STALE_GRACE_MS + 60_000;
      const result = await findStaleFileRecords(db, 100, later);
      expect(result).toEqual({ count: 1, sample: [{ id: stale, path: "/library/stale.mkv" }] });
    });

    it("neither counts nor samples records under an excluded (private) root", async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      const privateRoot = path.resolve("/library/private_root");
      const kept = await asset(path.resolve("/library/stale.mkv"));
      // a sibling sharing the prefix (and LIKE wildcards in its name) stays reported
      const sibling = await asset(path.resolve("/library/private_rootX/file.mkv"));
      await asset(path.join(privateRoot, "Studio", "hidden.mkv"));
      const later = Date.now() + STALE_GRACE_MS + 60_000;
      expect((await findStaleFileRecords(db, 100, later)).count).toBe(3);
      const result = await findStaleFileRecords(db, 100, later, { excludeRoots: [privateRoot] });
      expect(result.count).toBe(2);
      expect(result.sample.map((row) => row.id).sort()).toEqual([kept, sibling].sort());
    });
  });

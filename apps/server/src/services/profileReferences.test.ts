import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { BookMonitoringService } from "@mediarr/books";
import {
  MovieRepository,
  SeriesRepository,
  MovieRepresentationRepository,
  EpisodeRepresentationRepository,
} from "@mediarr/domain";
import { ListSyncEngine } from "@mediarr/metadata";
import { readProfileReferences } from "./profileReferences.js";

for (const dialect of await testDialects()) {
  describe(`${dialect.name}: bounded profile reference inventory`, () => {
    let ctx: TestDbContext;
    let db: Db;
    let id: string;
    let other: string;
    const earliest = "2026-01-01T00:00:00.000Z";
    const profile = async (createdAt = earliest) => {
      const key = randomUUID();
      await db
        .insertInto("quality_profiles")
        .values({
          id: key,
          name: key,
          items: "[]",
          cutoff: "WEBDL-1080p",
          quality_groups: null,
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          created_at: createdAt,
          updated_at: createdAt,
        })
        .execute();
      return key;
    };
    const slots = async (value: string) => {
      const key = randomUUID();
      await db
        .insertInto("representation_profiles")
        .values({
          id: key,
          name: key,
          domain: "movie",
          slots: value,
          is_default: 0,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      return key;
    };
    const legacy = async (table: "movies" | "series", value: string | null) => {
      const key =
        table === "movies"
          ? await new MovieRepository(db).create({ title: "Reference fixture" })
          : await new SeriesRepository(db).create({ title: "Reference fixture" });
      await db
        .updateTable(table)
        .set({ monitor_policy: value })
        .where("identity_id", "=", key)
        .execute();
      return key;
    };

    beforeEach(async () => {
      ctx = await dialect.create();
      db = ctx.handle.db;
      id = await profile();
      other = await profile("2026-01-02T00:00:00.000Z");
    });
    afterEach(async () => {
      await ctx?.cleanup();
    });

    it("retains the existing keys and refuses deletion even with zero known references", async () => {
      const settings = await db.selectFrom("app_settings").selectAll().orderBy("key").execute();
      const result = await readProfileReferences(db, id);
      expect(result.counts).toEqual({
        movie_representations: 0,
        episode_representations: 0,
        audiobook_editions: 0,
        comic_series: 0,
        audiobook_desired_assignments: 0,
        book_format_targets: 0,
        list_sources: 0,
        decision_history: 0,
        acquisition_delays: 0,
        release_restrictions: 0,
        compat_numeric_ids: 0,
        representation_slots: 0,
        movies_monitor_policy: 0,
        series_monitor_policy: 0,
        migration_previews: 0,
        migration_history: 0,
        import_list_metadata: 0,
        import_list_candidates: 0,
        reconstruction_history: 0,
      });
      expect(result.deletionAvailable).toBe(false);
      expect(result.reason).toMatch(/Partial.*Queued jobs.*opaque JSON/);
      expect(await db.selectFrom("events").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(
        settings
      );
    });

    it("protects every earliest-created tie and returns a generic 404 for an absent profile", async () => {
      const tied = await profile();
      expect((await readProfileReferences(db, id)).isDefault).toBe(true);
      expect((await readProfileReferences(db, tied)).isDefault).toBe(true);
      expect((await readProfileReferences(db, other)).isDefault).toBe(false);
      await expect(readProfileReferences(db, randomUUID())).rejects.toMatchObject({
        statusCode: 404,
      });
    });

    it("counts the five direct categories including unmonitored and disabled rows", async () => {
      const movie = await new MovieRepository(db).create({ title: "Movie", monitored: false });
      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movie)
        .executeTakeFirstOrThrow();
      await new MovieRepresentationRepository(db).ensureSlot({
        editionId: edition.id,
        slotKey: "default",
        qualityProfileId: id,
        monitored: false,
      });
      const series = await new SeriesRepository(db).create({ title: "Series", monitored: false });
      const episode = await new SeriesRepository(db).addEpisode(series, {
        seasonNumber: 1,
        episodeNumber: 1,
      });
      await new EpisodeRepresentationRepository(db).ensureSlot({
        episodeIdentityId: episode,
        slotKey: "default",
        qualityProfileId: id,
        monitored: false,
      });
      const books = new AudiobookRepository(db);
      const author = await books.findOrCreateAuthor({ name: "Author" });
      const work = await books.findOrCreateWork(author, { title: "Work" });
      const audio = await books.createEdition({ workIdentityId: work, qualityProfileId: id });
      await db
        .updateTable("audiobook_editions")
        .set({ monitored: 0 })
        .where("identity_id", "=", audio)
        .execute();
      await new BookMonitoringService(db).setTargets(work, [
        { format: "epub", qualityProfileId: id, monitored: false },
      ]);
      await new ListSyncEngine(db).createSource({
        name: "List",
        kind: "url",
        domain: "movie",
        qualityProfileId: id,
        enabled: false,
      });
      const counts = (await readProfileReferences(db, id)).counts;
      for (const key of [
        "movie_representations",
        "episode_representations",
        "audiobook_editions",
        "book_format_targets",
        "list_sources",
      ])
        expect(counts[key], key).toBe(1);
      expect((await readProfileReferences(db, other)).counts.movie_representations).toBe(0);
    });

    it("counts history, every delay status, disabled profile rules and exact compat mappings", async () => {
      await db
        .insertInto("decision_snapshots")
        .values({
          id: randomUUID(),
          resource_ref: null,
          search_attempt_id: null,
          profile_id: id,
          config_fingerprint: "fixture",
          candidates: "[]",
          winner_title: null,
          decided_at: nowIso(),
          correlation_id: randomUUID(),
        })
        .execute();
      for (const state of ["pending", "running", "completed", "cancelled", "exhausted"] as const)
        await db
          .insertInto("acquisition_delays")
          .values({
            id: randomUUID(),
            resource_ref: "movie:fixture",
            book_target_id: null,
            slot_id: null,
            slot_key: null,
            representation_tag: null,
            profile_id: id,
            policy_fingerprint: "fixture",
            state,
            next_at: nowIso(),
            lease_until: null,
            generation: 0,
            attempts: 0,
            reason: "fixture",
            correlation_id: randomUUID(),
            created_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
      for (const scope of ["profile", "entity"])
        await db
          .insertInto("release_restrictions")
          .values({
            id: randomUUID(),
            name: "Rule",
            enabled: 0,
            mode: "required",
            scope_type: scope,
            scope_id: id,
            alternatives: "[]",
            preference_score: 0,
            version: 1,
            provenance: null,
            created_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
      for (const [index, ref] of [
        `quality-profile:${id}`,
        `quality-profile:${id}:suffix`,
        `representation-profile:${id}`,
      ].entries())
        await db
          .insertInto("compat_numeric_ids")
          .values({ numeric_id: index + 1, resource_ref: ref, created_at: nowIso() })
          .execute();
      expect((await readProfileReferences(db, id)).counts).toMatchObject({
        decision_history: 1,
        acquisition_delays: 5,
        release_restrictions: 1,
        compat_numeric_ids: 1,
      });
    });

    it("counts slot references, not documents or unrelated ID-shaped fields", async () => {
      await slots(
        JSON.stringify([
          { qualityProfileId: id },
          { qualityProfileId: id },
          { qualityProfileId: other },
          { qualityProfileId: null },
          { profileId: id },
          {},
        ])
      );
      expect((await readProfileReferences(db, id)).counts.representation_slots).toBe(2);
    });

    it.each([
      "{broken",
      "null",
      "{}",
      "[null]",
      "[[]]",
      '[{"qualityProfileId":3}]',
      '[{"qualityProfileId":" "}]',
    ])("keeps malformed slot evidence unknown: %s", async (value) => {
      await slots(JSON.stringify([{ qualityProfileId: id }]));
      await slots(value);
      expect((await readProfileReferences(db, id)).counts.representation_slots).toBeNull();
    });

    it("withholds oversized UTF-8 JSON in SQL, including text after an embedded NUL", async () => {
      const seen: unknown[] = [];
      const observed = db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          seen.push(...result.rows);
          return result;
        },
      });
      for (const text of [
        JSON.stringify([{ label: "\u00e9".repeat(150_000), qualityProfileId: id }]),
        `[]\0${"x".repeat(262_145)}`,
      ]) {
        await db.deleteFrom("representation_profiles").execute();
        // PostgreSQL text cannot contain NUL; the UTF-8 case covers its byte-size guard.
        if (dialect.name !== "sqlite" && text.includes("\0")) continue;
        await slots(text);
        expect((await readProfileReferences(observed, id)).counts.representation_slots).toBeNull();
      }
      expect(seen).toContainEqual({ value: null, knownProfile: 0 });
      expect(JSON.stringify(seen)).not.toContain("x".repeat(100));
      expect(JSON.stringify(seen)).not.toContain("\u00e9".repeat(100));
    });

    it("keeps aggregate JSON and slot budgets unknown instead of returning a partial count", async () => {
      for (let index = 0; index < 9; index++)
        await slots(JSON.stringify([{ qualityProfileId: id, label: "x".repeat(240_000) }]));
      expect((await readProfileReferences(db, id)).counts.representation_slots).toBeNull();
      await db.deleteFrom("representation_profiles").execute();
      await slots(JSON.stringify(Array.from({ length: 10_001 }, () => ({}))));
      expect((await readProfileReferences(db, id)).counts.representation_slots).toBeNull();
    });

    it("allows the row boundary but never reports zero after overflowing it", async () => {
      for (let start = 0; start < 2000; start += 100)
        await db
          .insertInto("representation_profiles")
          .values(
            Array.from({ length: 100 }, () => {
              const key = randomUUID();
              return {
                id: key,
                name: key,
                domain: "movie",
                slots: "[]",
                is_default: 0,
                created_at: nowIso(),
                updated_at: nowIso(),
              };
            })
          )
          .execute();
      expect((await readProfileReferences(db, id)).counts.representation_slots).toBe(0);
      await slots("[]");
      expect((await readProfileReferences(db, id)).counts.representation_slots).toBeNull();
    });

    it("distinguishes legacy profile IDs from valid native and historical Series options", async () => {
      for (const table of ["movies", "series"] as const) {
        await legacy(table, id);
        await legacy(table, other);
        await legacy(table, null);
      }
      for (const options of [
        { seriesType: "anime", monitorMode: "future" },
        { monitorMode: "missing" },
        {},
      ])
        await legacy("series", JSON.stringify(options));
      expect((await readProfileReferences(db, id)).counts).toMatchObject({
        movies_monitor_policy: 1,
        series_monitor_policy: 1,
      });
    });

    it.each([
      "{broken",
      "[]",
      '"profile"',
      '{"seriesType":"unknown"}',
      '{"monitorMode":"invalid"}',
      '{"profileId":"opaque"}',
      "unresolved-profile",
    ])("preserves unknown legacy policy evidence: %s", async (value) => {
      await legacy("series", value);
      const result = await readProfileReferences(db, id);
      expect(result.counts.series_monitor_policy).toBeNull();
      expect(result.counts.movies_monitor_policy).toBe(0);
      expect(JSON.stringify(result)).not.toContain(value);
    });

    it("does not interpret Movie JSON or oversized legacy policies as zero references", async () => {
      await legacy("movies", JSON.stringify({ seriesType: "standard" }));
      await legacy("series", "private-path/".repeat(30_000));
      const result = await readProfileReferences(db, id);
      expect(result.counts.movies_monitor_policy).toBeNull();
      expect(result.counts.series_monitor_policy).toBeNull();
      expect(JSON.stringify(result)).not.toContain("private-path");
    });
  });
}

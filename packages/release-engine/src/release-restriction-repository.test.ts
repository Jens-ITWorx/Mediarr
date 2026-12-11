import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { ReleaseRestrictionScope, ReleaseRestrictionSpec } from "@mediarr/contracts";
import { ReleaseRestrictionRepository } from "./release-restriction-repository.js";
import { evaluateReleaseRestrictions } from "./release-restrictions.js";

const spec = (
  name: string,
  scope: ReleaseRestrictionScope = { type: "global", id: null }
): ReleaseRestrictionSpec => ({
  name,
  enabled: true,
  mode: "require",
  scope,
  alternatives: [{ type: "phrase", value: name }],
  preferenceScore: 0,
});

for (const dialect of await testDialects())
  describe(`release restriction repository [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let repo: ReleaseRestrictionRepository;
    const seriesId = randomUUID(),
      episodeId = randomUUID(),
      profileId = randomUUID();
    beforeEach(async () => {
      ctx = await dialect.create();
      repo = new ReleaseRestrictionRepository(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    async function seriesFixture(seriesType = "standard") {
      const db = ctx.handle.db;
      for (const [id, kind] of [
        [seriesId, "series"],
        [episodeId, "episode"],
      ] as const) {
        await db
          .insertInto("media_identities")
          .values({ id, kind, created_at: nowIso(), updated_at: nowIso() })
          .execute();
      }
      await db
        .insertInto("series")
        .values({
          identity_id: seriesId,
          title: "Example",
          sort_title: "example",
          year: 2025,
          status: "continuing",
          monitored: 1,
          monitor_policy: JSON.stringify({ seriesType }),
          representation_profile_id: null,
          added_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      await db
        .insertInto("episodes")
        .values({
          identity_id: episodeId,
          series_identity_id: seriesId,
          season_number: 1,
          episode_number: 2,
          absolute_number: null,
          title: "Episode",
          air_date: null,
          monitored: 1,
          updated_at: nowIso(),
        })
        .execute();
      await db
        .insertInto("quality_profiles")
        .values({
          id: profileId,
          name: "HD",
          items: '["WEBDL-1080p"]',
          cutoff: "WEBDL-1080p",
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
    }
    const episodeTarget = () => ({
      resourceRef: `episode:${episodeId}`,
      domain: "series" as const,
      title: "Example",
    });

    it("creates an empty portable table and persists a versioned rule", async () => {
      const tables = await ctx.handle.db.introspection.getTables();
      expect(tables.some((table) => table.name === "release_restrictions")).toBe(true);
      expect(await repo.list()).toEqual([]);
      const created = await repo.create(spec("Dutch"));
      expect(created).toMatchObject({ version: 1, spec: spec("Dutch") });
      expect(await repo.get(created.id)).toEqual(created);
    });

    it("fences stale edits and deletes without losing the current rule", async () => {
      const first = await repo.create(spec("Dutch"));
      const updated = await repo.update(first.id, 1, spec("English"));
      expect(updated?.version).toBe(2);
      expect(await repo.update(first.id, 1, spec("French"))).toBeNull();
      expect(await repo.remove(first.id, 1)).toBe(false);
      expect((await repo.get(first.id))?.spec?.name).toBe("English");
      expect(await repo.remove(first.id, 2)).toBe(true);
      expect(await repo.get(first.id)).toBeNull();
    });

    it("rolls back an edit made through a transaction", async () => {
      const first = await repo.create(spec("Dutch"));
      await expect(
        ctx.handle.db.transaction().execute(async (trx) => {
          expect(
            (await new ReleaseRestrictionRepository(trx).update(first.id, 1, spec("English")))
              ?.version
          ).toBe(2);
          throw new Error("rollback fixture");
        })
      ).rejects.toThrow("rollback fixture");
      expect(await repo.get(first.id)).toMatchObject({ version: 1, spec: spec("Dutch") });
    });

    it("adds global/profile/domain/two tags/entity rules rather than overriding a tag", async () => {
      await seriesFixture();
      for (const id of [101, 102]) {
        await ctx.handle.db
          .insertInto("compat_tags")
          .values({ id, label: `Tag ${id}`, created_at: nowIso() })
          .execute();
      }
      await ctx.handle.db
        .insertInto("resource_tags")
        .values([
          { resource_ref: `series:${seriesId}`, tag_id: 101, created_at: nowIso() },
          { resource_ref: `episode:${episodeId}`, tag_id: 102, created_at: nowIso() },
        ])
        .execute();
      const rules = await Promise.all([
        repo.create(spec("global")),
        repo.create(spec("profile", { type: "profile", id: profileId })),
        repo.create(spec("series", { type: "domain", id: "series" })),
        repo.create(spec("tag-one", { type: "tag", id: "101" })),
        repo.create(spec("tag-two", { type: "tag", id: "102" })),
        repo.create(spec("parent", { type: "entity", id: `series:${seriesId}` })),
      ]);
      await repo.create(spec("irrelevant", { type: "domain", id: "comic" }));
      const effective = await repo.effective(episodeTarget(), profileId);
      expect(effective.rules.map((rule) => rule.id).sort()).toEqual(
        rules.map((rule) => rule.id).sort()
      );
      const evaluation = evaluateReleaseRestrictions(
        "global profile series parent tag-one",
        effective.rules
      );
      expect(evaluation.rejections).toEqual([
        'Release restriction "tag-two": required text is missing',
      ]);
      expect(effective.context.tagIds).toEqual([101, 102]);
    });

    it("re-reads current parent tags instead of caching a previous scope", async () => {
      await seriesFixture();
      await ctx.handle.db
        .insertInto("compat_tags")
        .values({ id: 101, label: "Tag", created_at: nowIso() })
        .execute();
      const restriction = await repo.create(spec("Dutch", { type: "tag", id: "101" }));
      expect((await repo.effective(episodeTarget(), profileId)).rules).toEqual([]);
      await ctx.handle.db
        .insertInto("resource_tags")
        .values({ resource_ref: `series:${seriesId}`, tag_id: 101, created_at: nowIso() })
        .execute();
      expect((await repo.effective(episodeTarget(), profileId)).rules.map((r) => r.id)).toEqual([
        restriction.id,
      ]);
    });

    it("distinguishes anime from ordinary Series using current Series classification", async () => {
      await seriesFixture();
      const anime = await repo.create(spec("anime", { type: "domain", id: "anime" }));
      const series = await repo.create(spec("series", { type: "domain", id: "series" }));
      expect((await repo.effective(episodeTarget(), profileId)).rules.map((r) => r.id)).toEqual([
        series.id,
      ]);
      await ctx.handle.db
        .updateTable("series")
        .set({ monitor_policy: '{"seriesType":"anime"}' })
        .where("identity_id", "=", seriesId)
        .execute();
      expect(
        (await repo.effective(episodeTarget(), profileId)).rules.map((r) => r.id).sort()
      ).toEqual([anime.id, series.id].sort());
      await ctx.handle.db
        .updateTable("series")
        .set({ monitor_policy: "broken JSON" })
        .where("identity_id", "=", seriesId)
        .execute();
      const broken = await repo.effective(episodeTarget(), profileId);
      expect(
        evaluateReleaseRestrictions("series anime", broken.rules).evidence.some(
          (r) => r.status === "invalid"
        )
      ).toBe(true);
    });

    it("fences malformed non-null classification instead of coercing anime arrays or missing fields", async () => {
      await seriesFixture();
      await repo.create(spec("anime", { type: "domain", id: "anime" }));
      for (const monitor_policy of ['{"seriesType":["anime"]}', "{}", '{"seriesType":null}']) {
        await ctx.handle.db
          .updateTable("series")
          .set({ monitor_policy })
          .where("identity_id", "=", seriesId)
          .execute();
        const effective = await repo.effective(episodeTarget(), profileId);
        expect(evaluateReleaseRestrictions("Film", effective.rules).rejections.join(" ")).toContain(
          "classification is unavailable"
        );
      }
    });

    it("does not expose malformed raw scope or mode through effective decision policy", async () => {
      const rule = await repo.create(spec("Malformed"));
      await ctx.handle.db
        .updateTable("release_restrictions")
        .set({
          scope_type: "unknown",
          scope_id: "private-scope-marker",
          mode: "private-mode-marker",
        })
        .where("id", "=", rule.id)
        .execute();
      const effective = await repo.effective(
        { resourceRef: "movie:fixture", domain: "movie" },
        profileId
      );
      expect(JSON.stringify(effective)).not.toContain("private-scope-marker");
      expect(JSON.stringify(effective)).not.toContain("private-mode-marker");
      expect(evaluateReleaseRestrictions("Film", effective.rules).evidence[0]?.status).toBe(
        "invalid"
      );
    });

    it.runIf(dialect.name === "postgres")(
      "fences an ambient read-committed transaction before mixing current scope reads",
      async () => {
        await repo.create(spec("safe"));
        const effective = await ctx.handle.db
          .transaction()
          .execute((trx) =>
            new ReleaseRestrictionRepository(trx).effective(
              { resourceRef: "movie:fixture", domain: "movie" },
              profileId
            )
          );
        expect(evaluateReleaseRestrictions("safe", effective.rules).rejections.join(" ")).toContain(
          "repeatable-read"
        );
        const consistent = await ctx.handle.db
          .transaction()
          .setIsolationLevel("repeatable read")
          .execute((trx) =>
            new ReleaseRestrictionRepository(trx).effective(
              { resourceRef: "movie:fixture", domain: "movie" },
              profileId
            )
          );
        expect(evaluateReleaseRestrictions("safe", consistent.rules).rejections).toEqual([]);
      }
    );

    it("fails closed when contextual rules need a missing current parent", async () => {
      await repo.create(spec("Dutch", { type: "tag", id: "101" }));
      const effective = await repo.effective(episodeTarget(), profileId);
      expect(evaluateReleaseRestrictions("Dutch", effective.rules).rejections[0]).toContain(
        "current target context is unavailable"
      );
    });

    it("retains malformed enabled rules as evidence and ignores disabled malformed rows", async () => {
      const active = await repo.create(spec("invalid scope"));
      const disabled = await repo.create({ ...spec("disabled"), enabled: false });
      await ctx.handle.db
        .updateTable("release_restrictions")
        .set({ scope_type: "unknown", alternatives: "broken JSON" })
        .where("id", "in", [active.id, disabled.id])
        .execute();
      const effective = await repo.effective(
        { resourceRef: "movie:fixture", domain: "movie" },
        profileId
      );
      expect(effective.rules.map((r) => r.id)).toEqual([active.id]);
      const evidence = evaluateReleaseRestrictions("Film", effective.rules).evidence[0];
      expect(evidence).toMatchObject({ ruleName: "invalid scope", status: "invalid" });
      expect(JSON.stringify(evidence)).not.toContain("broken JSON");
      expect((await repo.get(active.id))?.invalidReason).toBeTruthy();
    });

    it("resolves season, Book edition and Comic issue scopes from their current parents", async () => {
      await seriesFixture();
      const db = ctx.handle.db;
      await db
        .insertInto("seasons")
        .values({ id: randomUUID(), series_identity_id: seriesId, season_number: 1, monitored: 1 })
        .execute();
      const seasonRule = await repo.create(
        spec("season-parent", { type: "entity", id: `series:${seriesId}` })
      );
      expect(
        (
          await repo.effective({ resourceRef: `season:${seriesId}:1`, domain: "series" }, profileId)
        ).rules.map((r) => r.id)
      ).toEqual([seasonRule.id]);
      const authorId = randomUUID(),
        workId = randomUUID(),
        editionId = randomUUID();
      const comicId = randomUUID(),
        issueId = randomUUID();
      for (const [id, kind] of [
        [authorId, "author"],
        [workId, "work"],
        [comicId, "comic-series"],
        [issueId, "comic-issue"],
      ] as const) {
        await db
          .insertInto("media_identities")
          .values({ id, kind, created_at: nowIso(), updated_at: nowIso() })
          .execute();
      }
      await db
        .insertInto("authors")
        .values({
          identity_id: authorId,
          name: "Author",
          sort_name: "author",
          monitored: 1,
          added_at: nowIso(),
        })
        .execute();
      await db
        .insertInto("works")
        .values({
          identity_id: workId,
          author_identity_id: authorId,
          title: "Book",
          series_name: null,
          series_position: null,
          first_published_year: 2025,
          monitored: 1,
        })
        .execute();
      await db
        .insertInto("book_editions")
        .values({
          id: editionId,
          work_identity_id: workId,
          isbn: null,
          language: null,
          edition_name: null,
          kind: "ebook",
          narrator: null,
          monitored: 1,
        })
        .execute();
      await db
        .insertInto("comic_series")
        .values({
          identity_id: comicId,
          title: "Comic",
          sort_title: "comic",
          publisher: null,
          start_year: 2025,
          description: null,
          cover_url: null,
          status: "unknown",
          monitored: 1,
          monitor_new_issues: 1,
          root_folder: null,
          total_issues: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      await db
        .insertInto("comic_issues")
        .values({
          identity_id: issueId,
          series_identity_id: comicId,
          issue_identifier: "1",
          issue_sort_key: "1",
          issue_number: 1,
          issue_kind: "numbered",
          edition_type: "single",
          title: null,
          cover_date: null,
          store_date: null,
          description: null,
          cover_url: null,
          monitored: 1,
          wanted: 1,
          file_asset_id: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      const bookRule = await repo.create(
        spec("book-parent", { type: "entity", id: `book-work:${workId}` })
      );
      const comicRule = await repo.create(
        spec("comic-parent", { type: "entity", id: `comic-volume:${comicId}` })
      );
      const comicSeriesRule = await repo.create(
        spec("comic-series-parent", { type: "entity", id: `comic-series:${comicId}` })
      );
      expect(
        (
          await repo.effective(
            { resourceRef: `book-edition:${editionId}`, domain: "book" },
            profileId
          )
        ).rules.map((r) => r.id)
      ).toEqual([bookRule.id]);
      expect(
        (
          await repo.effective(
            { resourceRef: `comic-issue:${issueId}`, domain: "comic" },
            profileId
          )
        ).rules
          .map((r) => r.id)
          .sort()
      ).toEqual([comicRule.id, comicSeriesRule.id].sort());
      expect(
        (
          await repo.effective(
            { resourceRef: `comic-volume:${comicId}`, domain: "comic" },
            profileId
          )
        ).rules
          .map((r) => r.id)
          .sort()
      ).toEqual([comicRule.id, comicSeriesRule.id].sort());
    });

    it("checks configuration scope bindings against current records", async () => {
      await seriesFixture();
      expect(await repo.scopeBindingExists({ type: "profile", id: profileId })).toBe(true);
      expect(await repo.scopeBindingExists({ type: "profile", id: randomUUID() })).toBe(false);
      expect(await repo.scopeBindingExists({ type: "tag", id: "101" })).toBe(false);
      expect(await repo.scopeBindingExists({ type: "entity", id: `episode:${episodeId}` })).toBe(
        true
      );
      expect(await repo.scopeBindingExists({ type: "entity", id: `episode:${randomUUID()}` })).toBe(
        false
      );
      expect(await repo.scopeBindingExists({ type: "entity", id: "artist:unknown" })).toBe(false);
    });

    it("treats a legacy null Series policy as standard without applying anime rules", async () => {
      await seriesFixture();
      await ctx.handle.db
        .updateTable("series")
        .set({ monitor_policy: null })
        .where("identity_id", "=", seriesId)
        .execute();
      await repo.create(spec("anime", { type: "domain", id: "anime" }));
      expect((await repo.effective(episodeTarget(), profileId)).rules).toEqual([]);
    });

    it("scopes Music (Soulseek) rules to the music domain and album/artist, never global or shared tags", async () => {
      const db = ctx.handle.db;
      const artistId = randomUUID(),
        albumId = randomUUID(),
        otherAlbumId = randomUUID();
      for (const [id, kind] of [
        [artistId, "artist"],
        [albumId, "album"],
        [otherAlbumId, "album"],
      ] as const)
        await db
          .insertInto("media_identities")
          .values({ id, kind, created_at: nowIso(), updated_at: nowIso() })
          .execute();
      await db
        .insertInto("artists")
        .values({
          identity_id: artistId,
          name: "Artist",
          sort_name: "artist",
          monitored: 1,
          added_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      for (const id of [albumId, otherAlbumId])
        await db
          .insertInto("album_groups")
          .values({
            identity_id: id,
            artist_identity_id: artistId,
            title: "Album",
            release_year: null,
            first_release_date: null,
            album_type: "album",
            monitored: 1,
          })
          .execute();
      await db
        .insertInto("compat_tags")
        .values({ id: 201, label: "Lossless only", created_at: nowIso() })
        .execute();
      await db
        .insertInto("resource_tags")
        .values({ resource_ref: `artist:${artistId}`, tag_id: 201, created_at: nowIso() })
        .execute();
      const applicable = await Promise.all([
        repo.create(spec("music", { type: "domain", id: "music" })),
        repo.create(spec("album", { type: "entity", id: `album:${albumId}` })),
        repo.create(spec("artist", { type: "entity", id: `artist:${artistId}` })),
      ]);
      // A shared tag on the artist was written for indexed decisions and must not apply here.
      await repo.create(spec("artist-tag", { type: "tag", id: "201" }));
      await db
        .insertInto("release_restrictions")
        .values({
          ...(await db
            .selectFrom("release_restrictions")
            .selectAll()
            .where("id", "=", applicable[0]!.id)
            .executeTakeFirstOrThrow()),
          id: randomUUID(),
          scope_type: "unknown-scope",
          scope_id: "x",
        } as never)
        .execute();
      await repo.create(spec("global"));
      await repo.create(spec("movies", { type: "domain", id: "movie" }));
      await repo.create(spec("other-album", { type: "entity", id: `album:${otherAlbumId}` }));
      const effective = await repo.effective(
        { resourceRef: `album:${albumId}`, domain: "music" },
        ""
      );
      expect(effective.rules.map((rule) => rule.id).sort()).toEqual(
        applicable.map((rule) => rule.id).sort()
      );
      expect(effective.context.resourceRefs).toEqual(
        [`album:${albumId}`, `artist:${artistId}`].sort()
      );
      expect(effective.context.domains).toEqual(["music"]);
      expect(await repo.scopeBindingExists({ type: "entity", id: `album:${albumId}` })).toBe(true);
      expect(await repo.scopeBindingExists({ type: "entity", id: `album:${randomUUID()}` })).toBe(
        false
      );
      const missing = await repo.effective(
        { resourceRef: `album:${randomUUID()}`, domain: "music" },
        ""
      );
      expect(missing.rules.some((rule) => rule.id === "restriction-context")).toBe(true);
    });

    it("applies a representation-slot rule only to decisions for that slot", async () => {
      await seriesFixture();
      const uhd = await repo.create(spec("uhd-only", { type: "representation", id: "2160p" }));
      const slot = (key: string | null) => ({
        ...episodeTarget(),
        ...(key
          ? { explanationContext: { representationId: null, representationSlotKey: key } }
          : {}),
      });
      expect((await repo.effective(slot("2160p"), profileId)).rules.map((r) => r.id)).toEqual([
        uhd.id,
      ]);
      expect((await repo.effective(slot("1080p"), profileId)).rules).toEqual([]);
      // Slot keys compare case-insensitively (book formats are stored lowercase).
      expect((await repo.effective(slot("2160P"), profileId)).rules).toHaveLength(1);
      expect((await repo.effective(slot(null), profileId)).rules).toEqual([]);
      expect((await repo.effective(slot("2160p"), profileId)).context.representationSlot).toBe(
        "2160p"
      );
      expect(await repo.scopeBindingExists({ type: "representation", id: "2160p" })).toBe(true);
    });

    it("rejects overflow instead of dropping a final hard rule", async () => {
      const first = await repo.create(spec("seed"));
      const row = await ctx.handle.db
        .selectFrom("release_restrictions")
        .selectAll()
        .where("id", "=", first.id)
        .executeTakeFirstOrThrow();
      await ctx.handle.db
        .insertInto("release_restrictions")
        .values(
          Array.from({ length: 256 }, (_, n) => ({ ...row, id: randomUUID(), name: `Rule ${n}` }))
        )
        .execute();
      const effective = await repo.effective(
        { resourceRef: "movie:fixture", domain: "movie" },
        profileId
      );
      expect(evaluateReleaseRestrictions("seed", effective.rules).rejections[0]).toContain(
        "too many enabled rules"
      );
    });
  });

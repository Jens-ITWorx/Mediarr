import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository } from "@mediarr/domain";
import { ComicRepository } from "./repository.js";

/**
 * Comics repository on BOTH dialects. Proves the canonical model composes with the identity graph:
 * series/issues are identities, provider ids are aliases (evidence), issues order naturally, and
 * wanted/missing is a first-class query the Hunt engine consumes.
 */
for (const dialect of await testDialects()) {
  describe(`ComicRepository [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let repo: ComicRepository;
    beforeEach(async () => {
      ctx = await dialect.create();
      repo = new ComicRepository(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("creates a series as a comic-series identity", async () => {
      const id = await repo.createSeries({
        title: "The Sandman",
        publisher: "DC Comics",
        startYear: 1989,
      });
      const kind = await ctx.handle.db
        .selectFrom("media_identities")
        .select("kind")
        .where("id", "=", id)
        .executeTakeFirst();
      expect(kind?.kind).toBe("comic-series");
      const series = await repo.getSeries(id);
      expect(series?.title).toBe("The Sandman");
      expect(series?.sort_title).toBe("sandman"); // leading "The" dropped for sorting
    });

    it("records a ComicVine id as an alias (evidence), never the primary identity", async () => {
      const id = await repo.createSeries({ title: "Saga" });
      await repo.addSeriesAlias(id, "comicvine", "comic", "4050-18216");
      const aliases = await new IdentityRepository(ctx.handle.db).listAliases(id);
      expect(aliases.some((a) => a.provider === "comicvine" && a.value === "4050-18216")).toBe(
        true
      );
      // the primary identity is unchanged
      expect((await repo.getSeries(id))?.identity_id).toBe(id);
    });

    it("upserts issues (idempotent) and orders them naturally incl. decimals/negatives/annuals", async () => {
      const s = await repo.createSeries({ title: "X" });
      for (const raw of ["2", "Annual 1", "1", "-1", "1.5", "0", "10", "One-Shot"]) {
        await repo.upsertIssue(s, { issueIdentifier: raw });
      }
      // upserting "1" again must not duplicate
      await repo.upsertIssue(s, { issueIdentifier: "1", title: "First" });
      const issues = await repo.listIssues(s);
      expect(issues.map((i) => i.issueIdentifier)).toEqual([
        "-1",
        "0",
        "1",
        "1.5",
        "2",
        "10",
        "Annual 1",
        "One-Shot",
      ]);
      expect(issues.find((i) => i.issueIdentifier === "1")?.title).toBe("First");
      expect(issues.find((i) => i.issueIdentifier === "Annual 1")?.issueKind).toBe("annual");
      expect(issues.find((i) => i.issueIdentifier === "1.5")?.issueNumber).toBe(1.5);
    });

    it("classifies collected editions (TPB) with edition_type", async () => {
      const s = await repo.createSeries({ title: "Y" });
      const id = await repo.upsertIssue(s, { issueIdentifier: "TPB 1" });
      expect((await repo.getIssue(id))?.editionType).toBe("tpb");
    });

    it("computes wanted = monitored issues with no file; clears once a file is linked", async () => {
      const s = await repo.createSeries({ title: "Z" });
      const i1 = await repo.upsertIssue(s, { issueIdentifier: "1" });
      const i2 = await repo.upsertIssue(s, { issueIdentifier: "2" });
      await repo.upsertIssue(s, { issueIdentifier: "3", monitored: false });

      let wanted = await repo.recomputeWanted(s);
      expect(wanted.map((w) => w.issueIdentifier)).toEqual(["1", "2"]); // #3 unmonitored -> not wanted

      // import a file for #1
      const fileId = await seedFileAsset(ctx.handle.db, "/library/Z/Z 001.cbz");
      await repo.linkIssueFile(i1, fileId);
      wanted = await repo.recomputeWanted(s);
      expect(wanted.map((w) => w.issueIdentifier)).toEqual(["2"]);
      expect((await repo.getIssue(i1))?.wanted).toBe(false);
      expect((await repo.getIssue(i2))?.wanted).toBe(true);
    });

    it("scoped recompute leaves an unmonitored sibling's retained flag and timestamps intact", async () => {
      const selected = await repo.createSeries({ title: "Selected series" });
      const sibling = await repo.createSeries({ title: "Sibling series" });
      await repo.upsertIssue(selected, { issueIdentifier: "1" });
      const siblingIssue = await repo.upsertIssue(sibling, {
        issueIdentifier: "1",
        monitored: false,
      });
      await ctx.handle.db
        .updateTable("comic_issues")
        .set({ wanted: 1 })
        .where("identity_id", "=", siblingIssue)
        .execute();
      const before = await ctx.handle.db
        .selectFrom("comic_issues")
        .selectAll()
        .where("identity_id", "=", siblingIssue)
        .executeTakeFirstOrThrow();
      await repo.recomputeWanted(selected);
      expect(
        await ctx.handle.db
          .selectFrom("comic_issues")
          .selectAll()
          .where("identity_id", "=", siblingIssue)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
    });

    it("projects ordinary and reviewed-missing Wanted without persisting flags or timestamps", async () => {
      const series = await repo.createSeries({ title: "Read-only series" });
      const paused = await repo.createSeries({ title: "Paused parent", monitored: false });
      const ordinary = await repo.upsertIssue(series, { issueIdentifier: "1" });
      const present = await repo.upsertIssue(series, { issueIdentifier: "2" });
      const unreviewed = await repo.upsertIssue(series, { issueIdentifier: "3" });
      const reviewed = await repo.upsertIssue(series, { issueIdentifier: "4" });
      const disabled = await repo.upsertIssue(series, { issueIdentifier: "5", monitored: false });
      await repo.upsertIssue(paused, { issueIdentifier: "1" });
      const presentAsset = await seedFileAsset(ctx.handle.db, "/library/read-only-present.cbz");
      const missingAsset = await seedFileAsset(ctx.handle.db, "/library/read-only-missing.cbz");
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ missing_since: "2026-10-14T00:00:00.000Z" })
        .where("id", "=", missingAsset)
        .execute();
      await repo.linkIssueFile(present, presentAsset);
      await repo.linkIssueFile(unreviewed, missingAsset);
      await repo.linkIssueFile(reviewed, missingAsset);
      await ctx.handle.db
        .updateTable("comic_issues")
        .set({ wanted: 1 })
        .where("identity_id", "in", [present, reviewed, disabled])
        .execute();
      const snapshot = async () => ({
        issues: await ctx.handle.db
          .selectFrom("comic_issues")
          .selectAll()
          .orderBy("identity_id")
          .execute(),
        series: await ctx.handle.db
          .selectFrom("comic_series")
          .selectAll()
          .orderBy("identity_id")
          .execute(),
        assets: await ctx.handle.db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      });
      const before = await snapshot();
      const wanted = await repo.listWanted(series);
      expect(wanted.map((issue) => issue.identityId)).toEqual([ordinary, reviewed]);
      expect(wanted.every((issue) => issue.wanted)).toBe(true);
      expect((await repo.getIssue(ordinary))!.wanted).toBe(false);
      expect(await repo.listWanted(paused)).toEqual([]);
      expect((await repo.listWanted()).map((issue) => issue.identityId)).toEqual([
        ordinary,
        reviewed,
      ]);
      expect(await snapshot()).toEqual(before);
    });

    it("never interprets an empty series scope as a global write", async () => {
      const series = await repo.createSeries({ title: "Retained empty-scope control" });
      const issue = await repo.upsertIssue(series, { issueIdentifier: "1", monitored: false });
      await ctx.handle.db
        .updateTable("comic_issues")
        .set({ wanted: 1 })
        .where("identity_id", "=", issue)
        .execute();
      const before = await ctx.handle.db.selectFrom("comic_issues").selectAll().execute();
      expect(await repo.recomputeWanted("")).toEqual([]);
      expect(await repo.listWanted("")).toEqual([]);
      expect(await ctx.handle.db.selectFrom("comic_issues").selectAll().execute()).toEqual(before);
    });
  });
}

async function seedFileAsset(db: TestDbContext["handle"]["db"], filePath: string): Promise<string> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: 1024,
      mtime: now,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: "d",
      inode: null,
      link_count: 1,
      quick_hash: "h",
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type CampaignsTable } from "@mediarr/database";
import { BookMonitoringService, bookResourceRef } from "@mediarr/books";
import { ComicRepository } from "@mediarr/comics";
import { BookRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { ensureDefaultPolicies } from "./services/policy.js";
import { listHuntTargets } from "./services/huntTargets.js";

for (const dialect of await testDialects()) {
  let ctx: TestDbContext;
  let books: BookRepository;
  let monitoring: BookMonitoringService;

  beforeEach(async () => {
    ctx = await dialect.create();
    const db = ctx.handle.db;
    books = new BookRepository(db);
    monitoring = new BookMonitoringService(db);
    await ensureDefaultPolicies(db);
  });

  afterEach(async () => {
    await ctx.cleanup();
  });

  function campaign(
    type: CampaignsTable["type"] = "missing",
    domain: string | null = "book"
  ): CampaignsTable {
    const now = nowIso();
    return {
      id: randomUUID(),
      name: "Synthetic book Hunt",
      type,
      domain,
      state: "active",
      batch_size: 20,
      cooldown_hours: 24,
      max_queue_depth: 20,
      cursor: null,
      last_serviced_at: null,
      items_searched: 0,
      items_found: 0,
      created_at: now,
      updated_at: now,
    };
  }

  async function createBookWork(
    title: string,
    options: { authorMonitored?: boolean; workMonitored?: boolean } = {}
  ) {
    const authorId = await books.createAuthor({
      name: `${title} Author`,
      ...(options.authorMonitored !== undefined ? { monitored: options.authorMonitored } : {}),
    });
    const workId = await books.addWork(authorId, { title });
    if (options.workMonitored === false)
      await ctx.handle.db
        .updateTable("works")
        .set({ monitored: 0 })
        .where("identity_id", "=", workId)
        .execute();
    return { authorId, workId };
  }

  async function insertBookFile(
    editionId: string,
    format: string,
    missingSince: string | null
  ): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    await ctx.handle.db
      .insertInto("file_assets")
      .values({
        id,
        path: `/synthetic/${id}.${format}`,
        size_bytes: 12,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: missingSince,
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
    await ctx.handle.db
      .insertInto("edition_format_assets")
      .values({ edition_id: editionId, file_asset_id: id, format, part_number: null })
      .execute();
    return id;
  }

  describe("book targets in Hunt", () => {
    it("lists every missing format with pinned and unpinned refs and stable lowercase cursors", async () => {
      const { workId } = await createBookWork("Synthetic Work");
      const epubEditionId = await books.addEdition(workId, {
        kind: "ebook",
        isbn: "9780441013593",
      });
      const mobiEditionId = await books.addEdition(workId, {
        kind: "ebook",
        isbn: "9780593099322",
      });
      const targets = await monitoring.setTargets(workId, [
        { format: "epub", editionId: epubEditionId },
        { format: "pdf", editionId: null },
        { format: "mobi", editionId: mobiEditionId },
      ]);

      const actual = await listHuntTargets(ctx.handle.db, campaign(), null, 20);

      const expected = targets
        .map((target) => ({
          resourceRef: bookResourceRef(workId, target.editionId),
          cursorKey: `b:${target.id}`,
          representationSlot: target.format.toLowerCase(),
        }))
        .sort((a, b) => a.cursorKey.localeCompare(b.cursorKey));
      expect(actual).toEqual(expected);
    });

    it("keeps a missing format wanted when a sibling format already has a current file", async () => {
      const { workId } = await createBookWork("Independent Formats");
      const epubEditionId = await books.addEdition(workId, { kind: "ebook" });
      const pdfEditionId = await books.addEdition(workId, { kind: "ebook" });
      await insertBookFile(epubEditionId, "epub", null);
      const targets = await monitoring.setTargets(workId, [
        { format: "epub", editionId: epubEditionId },
        { format: "pdf", editionId: pdfEditionId },
      ]);

      expect(targets.find((target) => target.format === "epub")?.state).toBe("fulfilled");
      expect(targets.find((target) => target.format === "pdf")?.state).toBe("wanted");
      const wantedPdf = targets.find((target) => target.format === "pdf")!;
      expect(await listHuntTargets(ctx.handle.db, campaign(), null, 20)).toEqual([
        {
          resourceRef: bookResourceRef(workId, pdfEditionId),
          cursorKey: `b:${wantedPdf.id}`,
          representationSlot: "pdf",
        },
      ]);
    });

    it("excludes unsafe identity bindings, non-ebook Editions and unmonitored parents or targets", async () => {
      const valid = await createBookWork("Valid Book Target");
      const validEdition = await books.addEdition(valid.workId, { kind: "ebook" });
      const validTarget = (
        await monitoring.setTargets(valid.workId, [{ format: "epub", editionId: validEdition }])
      )[0]!;

      const wrongAuthorKind = await createBookWork("Wrong Author Kind");
      const wrongAuthorEdition = await books.addEdition(wrongAuthorKind.workId, { kind: "ebook" });
      const wrongAuthorTarget = (
        await monitoring.setTargets(wrongAuthorKind.workId, [
          { format: "epub", editionId: wrongAuthorEdition },
        ])
      )[0]!;
      await ctx.handle.db
        .updateTable("media_identities")
        .set({ kind: "work" })
        .where("id", "=", wrongAuthorKind.authorId)
        .execute();

      const wrongWorkKind = await createBookWork("Wrong Work Kind");
      const wrongWorkEdition = await books.addEdition(wrongWorkKind.workId, { kind: "ebook" });
      const wrongWorkTarget = (
        await monitoring.setTargets(wrongWorkKind.workId, [
          { format: "epub", editionId: wrongWorkEdition },
        ])
      )[0]!;
      await ctx.handle.db
        .updateTable("media_identities")
        .set({ kind: "author" })
        .where("id", "=", wrongWorkKind.workId)
        .execute();

      const audioWork = await createBookWork("Audio Edition Target");
      const audioEdition = await books.addEdition(audioWork.workId, { kind: "audiobook" });
      const audioTarget = (
        await monitoring.setTargets(audioWork.workId, [{ format: "epub", editionId: audioEdition }])
      )[0]!;

      const unmonitoredAuthor = await createBookWork("Unmonitored Author", {
        authorMonitored: false,
      });
      const unmonitoredAuthorEdition = await books.addEdition(unmonitoredAuthor.workId, {
        kind: "ebook",
      });
      const unmonitoredAuthorTarget = (
        await monitoring.setTargets(unmonitoredAuthor.workId, [
          { format: "epub", editionId: unmonitoredAuthorEdition },
        ])
      )[0]!;

      const unmonitoredWork = await createBookWork("Unmonitored Work", { workMonitored: false });
      const unmonitoredWorkEdition = await books.addEdition(unmonitoredWork.workId, {
        kind: "ebook",
      });
      const unmonitoredWorkTarget = (
        await monitoring.setTargets(unmonitoredWork.workId, [
          { format: "epub", editionId: unmonitoredWorkEdition },
        ])
      )[0]!;

      const unmonitoredTarget = await createBookWork("Unmonitored Target");
      const unmonitoredTargetEdition = await books.addEdition(unmonitoredTarget.workId, {
        kind: "ebook",
      });
      const unmonitoredTargetRow = (
        await monitoring.setTargets(unmonitoredTarget.workId, [
          { format: "epub", editionId: unmonitoredTargetEdition, monitored: false },
        ])
      )[0]!;

      const actual = await listHuntTargets(ctx.handle.db, campaign(), null, 50);

      expect(actual).toEqual([
        {
          resourceRef: bookResourceRef(valid.workId, validEdition),
          cursorKey: `b:${validTarget.id}`,
          representationSlot: "epub",
        },
      ]);
      expect(actual.map((target) => target.cursorKey)).not.toContain(`b:${wrongAuthorTarget.id}`);
      expect(actual.map((target) => target.cursorKey)).not.toContain(`b:${wrongWorkTarget.id}`);
      expect(actual.map((target) => target.cursorKey)).not.toContain(`b:${audioTarget.id}`);
      expect(actual.map((target) => target.cursorKey)).not.toContain(
        `b:${unmonitoredAuthorTarget.id}`
      );
      expect(actual.map((target) => target.cursorKey)).not.toContain(
        `b:${unmonitoredWorkTarget.id}`
      );
      expect(actual.map((target) => target.cursorKey)).not.toContain(
        `b:${unmonitoredTargetRow.id}`
      );
    });

    it("excludes cross-Work Edition pins", async () => {
      const targetWork = await createBookWork("Target Work");
      const foreignWork = await createBookWork("Foreign Edition Work");
      const foreignEditionId = await books.addEdition(foreignWork.workId, { kind: "ebook" });
      const targetId = randomUUID();
      const now = nowIso();
      await ctx.handle.db
        .insertInto("book_format_targets")
        .values({
          id: targetId,
          work_identity_id: targetWork.workId,
          edition_id: foreignEditionId,
          format: "epub",
          requirement: "required",
          monitored: 1,
          state: "wanted",
          fulfilled_asset_id: null,
          last_evaluated_at: null,
          created_at: now,
          updated_at: now,
        })
        .execute();

      const actual = await listHuntTargets(ctx.handle.db, campaign(), null, 20);

      expect(actual).toEqual([]);
    });

    it("uses actual nonmissing same-format assets instead of stale wanted state", async () => {
      const stale = await createBookWork("Stale Wanted Row");
      const staleEdition = await books.addEdition(stale.workId, { kind: "ebook" });
      await monitoring.setTargets(stale.workId, [{ format: "epub", editionId: staleEdition }]);
      const staleAsset = await insertBookFile(staleEdition, "epub", null);
      expect(
        await ctx.handle.db
          .selectFrom("book_format_targets")
          .select("state")
          .where("work_identity_id", "=", stale.workId)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ state: "wanted" });
      expect(staleAsset).toBeTruthy();

      const missing = await createBookWork("Missing Asset Row");
      const missingEdition = await books.addEdition(missing.workId, { kind: "ebook" });
      await monitoring.setTargets(missing.workId, [{ format: "epub", editionId: missingEdition }]);
      const missingAsset = await insertBookFile(missingEdition, "epub", nowIso());
      expect(
        await ctx.handle.db
          .selectFrom("book_format_targets")
          .select("state")
          .where("work_identity_id", "=", missing.workId)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ state: "wanted" });
      expect(missingAsset).toBeTruthy();

      const [missingTarget] = await ctx.handle.db
        .selectFrom("book_format_targets")
        .selectAll()
        .where("work_identity_id", "=", missing.workId)
        .execute();
      expect(await listHuntTargets(ctx.handle.db, campaign(), null, 20)).toEqual([
        {
          resourceRef: bookResourceRef(missing.workId, missingEdition),
          cursorKey: `b:${missingTarget!.id}`,
          representationSlot: "epub",
        },
      ]);
    });

    it.each(["cutoff", "upgrade"] as const)(
      "does not add a Books-only target to a %s campaign",
      async (type) => {
        const { workId } = await createBookWork(`No ${type} Book Hunt`);
        const editionId = await books.addEdition(workId, { kind: "ebook" });
        await monitoring.setTargets(workId, [{ format: "epub", editionId }]);

        expect(await listHuntTargets(ctx.handle.db, campaign(type), null, 20)).toEqual([]);
      }
    );

    it("pages mixed Book, Comic, Series and Movie targets without starving later domains", async () => {
      const { workId } = await createBookWork("Paged Book");
      const editionId = await books.addEdition(workId, { kind: "ebook" });
      const [bookTarget] = await monitoring.setTargets(workId, [{ format: "epub", editionId }]);

      const comics = new ComicRepository(ctx.handle.db);
      const comicSeries = await comics.createSeries({ title: "Paged Comic" });
      const issueId = await comics.upsertIssue(comicSeries, { issueIdentifier: "1" });

      const series = new SeriesRepository(ctx.handle.db);
      const seriesId = await series.create({ title: "Paged Series" });
      await series.addSeason(seriesId, 1);
      const episodeId = await series.addEpisode(seriesId, {
        seasonNumber: 1,
        episodeNumber: 1,
        title: "Pilot",
        airDate: "2020-01-01",
      });
      const movie = new MovieRepository(ctx.handle.db);
      const movieId = await movie.create({ title: "Paged Movie", status: "released" });

      const expected = [
        {
          resourceRef: bookResourceRef(workId, editionId),
          cursorKey: `b:${bookTarget!.id}`,
          representationSlot: "epub",
        },
        { resourceRef: `comic-issue:${issueId}`, cursorKey: `c:${issueId}` },
        { resourceRef: `episode:${episodeId}`, cursorKey: `e:${episodeId}` },
        { resourceRef: `movie:${movieId}`, cursorKey: `m:${movieId}` },
      ];
      const page: typeof expected = [];
      let after: string | null = null;
      for (let index = 0; index < expected.length; index += 1) {
        const next = await listHuntTargets(ctx.handle.db, campaign("missing", null), after, 1);
        expect(next).toHaveLength(1);
        page.push(next[0] as (typeof expected)[number]);
        after = next[0]!.cursorKey;
      }

      expect(page).toEqual(expected);
    });

    it("refills a limit after more than 500 blocked leading Book targets", async () => {
      const db = ctx.handle.db;
      const now = nowIso();
      const totalBlocked = 505;
      const expectedWork = await createBookWork("Last Eligible After Exclusions");
      const all: { workId: string; targetId: string; blocked: boolean }[] = [];
      all.push({
        workId: expectedWork.workId,
        targetId: "00000000-0000-4000-8000-000000000506",
        blocked: false,
      });

      for (let index = 1; index <= totalBlocked; index += 1) {
        const { workId } = await createBookWork(`Blocked ${index.toString().padStart(3, "0")}`);
        all.push({
          workId,
          targetId: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
          blocked: true,
        });
      }
      const targetRows = all.map((row) => ({
        id: row.targetId,
        work_identity_id: row.workId,
        edition_id: null,
        format: "epub",
        requirement: "required" as const,
        monitored: 1,
        state: "wanted" as const,
        fulfilled_asset_id: null,
        last_evaluated_at: now,
        created_at: now,
        updated_at: now,
      }));
      for (let index = 0; index < targetRows.length; index += 50)
        await db
          .insertInto("book_format_targets")
          .values(targetRows.slice(index, index + 50))
          .execute();

      const exclusions = all
        .filter((row) => row.blocked)
        .map((row, index) => ({
          id: randomUUID(),
          scope_type: "item" as const,
          domain: "book",
          resource_ref: bookResourceRef(row.workId, null),
          title: `Synthetic exclusion ${index}`,
          reason: "synthetic paging fixture",
          detail: null,
          created_at: now,
          created_by: null,
          cleared_at: null,
          cleared_by: null,
        }));
      for (let index = 0; index < exclusions.length; index += 50)
        await db
          .insertInto("acquisition_exclusions")
          .values(exclusions.slice(index, index + 50))
          .execute();

      const [expectedTarget] = targetRows.filter(
        (row) => row.work_identity_id === expectedWork.workId
      );
      expect(await listHuntTargets(db, campaign(), null, 1)).toEqual([
        {
          resourceRef: bookResourceRef(expectedWork.workId, null),
          cursorKey: `b:${expectedTarget!.id}`,
          representationSlot: "epub",
        },
      ]);
    });
  });
}

import { afterEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService } from "./monitoring.js";

describe.each(await testDialects())("Book format policy intent [$name]", ({ create }) => {
  let ctx: TestDbContext | undefined;
  afterEach(async () => {
    await ctx?.cleanup();
    ctx = undefined;
  });

  async function addProfile(id: string) {
    await ctx!.handle.db
      .insertInto("quality_profiles")
      .values({
        id,
        name: `Book policy ${id}`,
        items: JSON.stringify(["WEBDL-1080p"]),
        quality_groups: null,
        cutoff: "WEBDL-1080p",
        upgrades_allowed: 1,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        created_at: "2026-10-04T00:00:00.000Z",
        updated_at: "2026-10-04T00:00:00.000Z",
      })
      .execute();
  }

  async function addWork() {
    const books = new BookRepository(ctx!.handle.db);
    const authorId = await books.createAuthor({ name: "Policy Author" });
    const workId = await books.addWork(authorId, { title: "Policy Book" });
    return { authorId, workId, books };
  }

  it("persists and returns the explicit quality profile selected for a format target", async () => {
    ctx = await create();
    const db = ctx.handle.db;
    await addProfile("book-epub-quality");
    const { workId } = await addWork();

    const requested = {
      format: "epub" as const,
      qualityProfileId: "book-epub-quality",
    };
    const saved = await new BookMonitoringService(db).setTargets(workId, [
      requested as Parameters<BookMonitoringService["setTargets"]>[1][number],
    ]);

    expect(
      (saved[0] as (typeof saved)[number] & { qualityProfileId?: string | null })?.qualityProfileId
    ).toBe("book-epub-quality");
  });

  it("preserves an explicit assignment when an Edition pin changes", async () => {
    ctx = await create();
    await addProfile("book-epub-quality");
    const { workId, books } = await addWork();
    const [target] = await new BookMonitoringService(ctx.handle.db).setTargets(workId, [
      {
        format: "epub",
        qualityProfileId: "book-epub-quality",
      } as Parameters<BookMonitoringService["setTargets"]>[1][number],
    ]);
    const editionId = await books.addEdition(workId, { kind: "ebook", isbn: "9780306406157" });

    const afterPin = await new BookMonitoringService(ctx.handle.db).setEdition(workId, "epub", {
      targetId: target!.id,
      expectedEditionId: null,
      editionId,
    });

    expect(
      (afterPin[0] as (typeof afterPin)[number] & { qualityProfileId?: string | null })
        ?.qualityProfileId
    ).toBe("book-epub-quality");
  });

  it("includes a profile-only change in the full-target compare-and-swap", async () => {
    ctx = await create();
    await addProfile("book-quality-a");
    await addProfile("book-quality-b");
    const { workId } = await addWork();
    const monitoring = new BookMonitoringService(ctx.handle.db);
    const [saved] = await monitoring.setTargets(workId, [
      {
        format: "epub",
        qualityProfileId: "book-quality-a",
      } as Parameters<BookMonitoringService["setTargets"]>[1][number],
    ]);
    const expected = await monitoring.targetsFor(workId);
    await ctx.handle.db
      .updateTable("book_format_targets")
      .set({ quality_profile_id: "book-quality-b" } as never)
      .where("id", "=", saved!.id)
      .execute();
    const before = await ctx.handle.db
      .selectFrom("book_format_targets")
      .selectAll()
      .where("work_identity_id", "=", workId)
      .execute();

    await expect(
      monitoring.setTargets(
        workId,
        [
          {
            format: "epub",
            qualityProfileId: "book-quality-a",
          } as Parameters<BookMonitoringService["setTargets"]>[1][number],
        ],
        expected
      )
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(
      await ctx.handle.db
        .selectFrom("book_format_targets")
        .selectAll()
        .where("work_identity_id", "=", workId)
        .execute()
    ).toEqual(before);
  });

  it("refuses a missing explicitly assigned profile without replacing targets", async () => {
    ctx = await create();
    const { workId } = await addWork();
    const monitoring = new BookMonitoringService(ctx.handle.db);
    await monitoring.setTargets(workId, [{ format: "epub" }]);
    const before = await ctx.handle.db
      .selectFrom("book_format_targets")
      .selectAll()
      .where("work_identity_id", "=", workId)
      .execute();

    await expect(
      monitoring.setTargets(workId, [
        {
          format: "pdf",
          qualityProfileId: "missing-book-quality-profile",
        } as Parameters<BookMonitoringService["setTargets"]>[1][number],
      ])
    ).rejects.toThrow();
    expect(
      await ctx.handle.db
        .selectFrom("book_format_targets")
        .selectAll()
        .where("work_identity_id", "=", workId)
        .execute()
    ).toEqual(before);
  });
});

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { BookMonitoringService } from "./monitoring.js";
for (const dialect of await testDialects()) describe(`canonical Book target reconciliation [${dialect.name}]`, () => {
  let context: TestDbContext, work: string, first: string, second: string;
  beforeEach(async () => {
    context = await dialect.create(); const books = new BookRepository(context.handle.db);
    const author = await books.createAuthor({ name: "Reconcile author" }); work = await books.addWork(author, { title: "Reconcile work" });
    first = await books.addEdition(work, { kind: "ebook" }); second = await books.addEdition(work, { kind: "ebook" });
  });
  afterEach(async () => { await context?.cleanup(); });
  const monitor = () => new BookMonitoringService(context.handle.db);
  const rows = () => context.handle.db.selectFrom("book_format_targets").selectAll().where("work_identity_id", "=", work).orderBy("id").execute();
  it("preserves every byte of unchanged target rows, including two legitimate EPUB edition pins", async () => {
    const desired = [{ format: "epub" as const, editionId: first }, { format: "epub" as const, editionId: second }];
    await monitor().setTargets(work, desired); const before = await rows();
    await monitor().setTargets(work, desired, await monitor().targetsFor(work));
    expect(await rows()).toEqual(before);
  });
  it("updates changed intent in place and does not recreate untouched format identities", async () => {
    await monitor().setTargets(work, [{ format: "epub", editionId: first, requirement: "optional", monitored: false }, { format: "pdf" }]);
    const before = await rows(), epub = before.find(row => row.format === "epub")!, pdf = before.find(row => row.format === "pdf")!;
    await monitor().setTargets(work, [{ format: "epub", editionId: first }, { format: "pdf" }], await monitor().targetsFor(work));
    const after = await rows(); expect(after.find(row => row.format === "epub")).toMatchObject({ id: epub.id, edition_id: first, quality_profile_id: epub.quality_profile_id, created_at: epub.created_at, monitored: 1, requirement: "required" });
    expect(after.find(row => row.id === pdf.id)).toEqual(pdf);
  });
  it("rechecks current canonical asset truth for identical intent when the recorded file becomes missing", async () => {
    const db = context.handle.db, file = await new FileAssetRepository(db).upsertByPath({ path: `/fixture/${randomUUID()}.epub`, sizeBytes: 42 });
    await new BookRepository(db).attachFormatAsset(first, file.id, "epub");
    await monitor().setTargets(work, [{ format: "epub", editionId: first }]); const before = (await rows())[0]!;
    expect(before.state).toBe("fulfilled");
    await db.updateTable("file_assets").set({ missing_since: "2026-11-07T00:00:00.000Z" }).where("id", "=", file.id).execute();
    await monitor().setTargets(work, [{ format: "epub", editionId: first }], await monitor().targetsFor(work));
    expect((await rows())[0]).toMatchObject({ id: before.id, state: "wanted", fulfilled_asset_id: null });
    expect((await db.selectFrom("file_assets").selectAll().where("id", "=", file.id).executeTakeFirst())?.missing_since).toBe("2026-11-07T00:00:00.000Z");
  });
  it("recognizes a newly valid fulfilment on identical intent without replacing the target", async () => {
    await monitor().setTargets(work, [{ format: "epub", editionId: first }]); const before = (await rows())[0]!;
    const db = context.handle.db, file = await new FileAssetRepository(db).upsertByPath({ path: `/fixture/${randomUUID()}.epub`, sizeBytes: 84 });
    await new BookRepository(db).attachFormatAsset(first, file.id, "epub");
    await monitor().setTargets(work, [{ format: "epub", editionId: first }], await monitor().targetsFor(work));
    expect((await rows())[0]).toMatchObject({ id: before.id, state: "fulfilled", fulfilled_asset_id: file.id });
  });
  it("does not switch an existing still-valid fulfilled asset when another matching file arrives", async () => {
    const db = context.handle.db, files = new FileAssetRepository(db), books = new BookRepository(db);
    const file = await files.upsertByPath({ path: `/fixture/${randomUUID()}.epub`, sizeBytes: 42 }); await books.attachFormatAsset(first, file.id, "epub");
    await monitor().setTargets(work, [{ format: "epub" }]); const before = await rows();
    const extra = await files.upsertByPath({ path: `/fixture/${randomUUID()}.epub`, sizeBytes: 99 }); await books.attachFormatAsset(second, extra.id, "epub");
    await monitor().setTargets(work, [{ format: "epub" }], await monitor().targetsFor(work)); expect(await rows()).toEqual(before);
  });
  it("blocks actual duplicate NULL canonical keys and rolls back a failed final guard", async () => {
    await monitor().setTargets(work, [{ format: "epub" }]); const before = await rows(); let calls = 0;
    await expect(monitor().setTargets(work, [{ format: "pdf" }], await monitor().targetsFor(work), async () => { if (++calls === 3) throw new Error("final authority denied"); })).rejects.toThrow("final authority denied");
    expect(await rows()).toEqual(before);
    await context.handle.db.insertInto("book_format_targets").values({ ...before[0]!, id: randomUUID() }).execute(); const duplicate = await rows();
    await expect(monitor().setTargets(work, [{ format: "epub" }])).rejects.toThrow(/ambiguous/); expect(await rows()).toEqual(duplicate);
  });
});

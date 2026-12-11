import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql } from "@mediarr/database";
import { BookRepository, FileAssetRepository } from "@mediarr/domain";
import { BookMonitoringService } from "@mediarr/books";
import { applyBookAuthorFormats, planAuthorWorkFormats, reviewBookAuthorFormats } from "./bookAuthorFormats.js";
import { ensureDefaultPolicies } from "./policy.js";

const scope = "a".repeat(64);
describe("author format plan preserves explicit edition intent", () => {
  const target = (id: string, editionId: string | null) => ({ id, format: "epub" as const, editionId, qualityProfileId: "kept-profile", requirement: "required" as const, monitored: true });
  it("keeps every legitimate edition pin and adds only one missing-format goal", () => {
    const before = [target("first", "first-edition"), target("second", "second-edition")];
    const plan = planAuthorWorkFormats(before, ["epub", "pdf"]);
    expect(plan.after.slice(0, 2)).toEqual(before);
    expect(plan.after[2]).toMatchObject({ id: null, format: "pdf", editionId: null, qualityProfileId: null });
    expect(plan.counts).toEqual({ addedTargets: 1, updatedTargets: 0, removedTargets: 0, unchangedTargets: 2 });
  });
  it("rejects actual duplicate any-edition keys rather than choosing a target arbitrarily", () => {
    expect(() => planAuthorWorkFormats([target("first", null), target("second", null)], ["epub"])).toThrow(/Duplicate/);
  });
});
for (const dialect of await testDialects()) describe(`atomic current author formats [${dialect.name}]`, () => {
  let context: TestDbContext, author: string, firstWork: string, lastWork: string, firstEdition: string, secondEdition: string, profile: string;
  const db = () => context.handle.db;
  const snapshot = async () => ({ targets: await db().selectFrom("book_format_targets").selectAll().orderBy("id").execute(), files: await db().selectFrom("file_assets").selectAll().orderBy("id").execute(), attachments: await db().selectFrom("edition_format_assets").selectAll().orderBy("edition_id").orderBy("file_asset_id").execute(), jobs: await db().selectFrom("jobs").selectAll().orderBy("id").execute(), works: await db().selectFrom("works").selectAll().orderBy("identity_id").execute(), roots: await db().selectFrom("root_folders").selectAll().orderBy("id").execute() });
  beforeEach(async () => {
    context = await dialect.create(); await ensureDefaultPolicies(db());
    profile = (await db().selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow()).id;
    const books = new BookRepository(db()); author = await books.createAuthor({ name: "Bulk author" });
    firstWork = await books.addWork(author, { title: "Pinned work" }); lastWork = await books.addWork(author, { title: "Paused work" });
    firstEdition = await books.addEdition(firstWork, { kind: "ebook" }); secondEdition = await books.addEdition(firstWork, { kind: "ebook" });
    const file = await new FileAssetRepository(db()).upsertByPath({ path: `/fixture/${randomUUID()}.epub`, sizeBytes: 42 });
    await books.attachFormatAsset(firstEdition, file.id, "epub");
    const monitoring = new BookMonitoringService(db());
    await monitoring.setTargets(firstWork, [{ format: "epub", editionId: firstEdition, qualityProfileId: profile }, { format: "epub", editionId: secondEdition, qualityProfileId: profile, requirement: "optional", monitored: false }, { format: "pdf" }]);
    await monitoring.setTargets(lastWork, [{ format: "epub" }]);
    await db().updateTable("works").set({ monitored: 0 }).where("identity_id", "=", lastWork).execute();
  });
  afterEach(async () => { vi.restoreAllMocks(); await context?.cleanup(); });
  const review = (formats: ("epub" | "pdf" | "azw3" | "mobi")[] = ["epub", "mobi"]) => reviewBookAuthorFormats(db(), author, formats, scope);
  it("reviews exact work/target counts, then atomically preserves IDs/pins/profiles/files/roots/jobs", async () => {
    const plan = await review(), before = await snapshot();
    expect(plan.counts).toEqual({ works: 2, changedWorks: 2, addedTargets: 2, updatedTargets: 1, removedTargets: 1, unchangedTargets: 2 });
    const authorize = vi.fn(async () => undefined);
    const ack = await applyBookAuthorFormats(db(), author, { formats: plan.formats, expectedRevision: plan.revision }, scope, authorize);
    expect(ack.counts).toEqual(plan.counts); expect(authorize).toHaveBeenCalledTimes(2);
    const after = await snapshot(); expect(after.files).toEqual(before.files); expect(after.attachments).toEqual(before.attachments); expect(after.jobs).toEqual(before.jobs); expect(after.roots).toEqual(before.roots); expect(after.works).toEqual(before.works);
    for (const row of before.targets.filter(target => target.format === "epub")) expect(after.targets.find(target => target.id === row.id)).toMatchObject({ edition_id: row.edition_id, quality_profile_id: row.quality_profile_id, requirement: "required", monitored: 1, created_at: row.created_at });
    expect(after.targets.filter(target => target.format === "pdf")).toEqual([]);
    expect((await review()).counts.changedWorks).toBe(0);
    await expect(applyBookAuthorFormats(db(), author, { formats: plan.formats, expectedRevision: plan.revision }, scope, authorize)).rejects.toThrow(/changed/);
  });
  it.each(["add", "remove", "move", "last-target"])("rejects stale %s membership/intent before any partial work apply", async change => {
    const plan = await review(), books = new BookRepository(db());
    if (change === "add") await books.addWork(author, { title: "New registered work" });
    if (change === "remove") await db().deleteFrom("works").where("identity_id", "=", lastWork).execute();
    if (change === "move") { const other = await books.createAuthor({ name: "Other author" }); await db().updateTable("works").set({ author_identity_id: other }).where("identity_id", "=", lastWork).execute(); }
    if (change === "last-target") await db().updateTable("book_format_targets").set({ monitored: 0 }).where("work_identity_id", "=", lastWork).execute();
    const before = await snapshot(); await expect(applyBookAuthorFormats(db(), author, { formats: plan.formats, expectedRevision: plan.revision }, scope, async () => undefined)).rejects.toThrow(/changed/); expect(await snapshot()).toEqual(before);
  });
  it("rolls back every work when final authority is revoked, and when the work budget expires after updates", async () => {
    const plan = await review(), before = await snapshot(); let calls = 0;
    await expect(applyBookAuthorFormats(db(), author, { formats: plan.formats, expectedRevision: plan.revision }, scope, async () => { if (++calls === 2) throw new Error("current authority revoked"); })).rejects.toThrow(/revoked/);
    expect(await snapshot()).toEqual(before);
    let expired = false; calls = 0;
    await expect(applyBookAuthorFormats(db(), author, { formats: plan.formats, expectedRevision: plan.revision }, scope, async () => { if (++calls === 2) expired = true; }, { clock: () => expired ? 20_001 : 0 })).rejects.toThrow(/budget/); expect(await snapshot()).toEqual(before);
  });
  it("reads/apply all 101 registered works through internal chunks and 50-row review pages without truncating counts", async () => {
    const at = nowIso(), identities = Array.from({ length: 99 }, () => randomUUID());
    await db().insertInto("media_identities").values(identities.map(id => ({ id, kind: "work" as const, created_at: at, updated_at: at }))).execute();
    await db().insertInto("works").values(identities.map(identity_id => ({ identity_id, author_identity_id: author, title: "Large author work", series_name: null, series_position: null, first_published_year: null, monitored: 1 }))).execute();
    const first = await reviewBookAuthorFormats(db(), author, ["epub"], scope, { clock: () => 0 }); expect(first.counts.works).toBe(101); expect(first.works).toHaveLength(50); expect(first.nextAfter).not.toBeNull();
    const next = await reviewBookAuthorFormats(db(), author, ["epub"], scope, { after: first.nextAfter!, expectedRevision: first.revision, clock: () => 0 }); expect(next.revision).toBe(first.revision); expect(next.works).toHaveLength(50); expect(first.works.some(work => next.works.some(row => row.id === work.id))).toBe(false);
    const ack = await applyBookAuthorFormats(db(), author, { formats: ["epub"], expectedRevision: first.revision }, scope, async () => undefined, { clock: () => 0 }); expect(ack.counts.works).toBe(101);
    expect((await db().selectFrom("book_format_targets").innerJoin("works", "works.identity_id", "book_format_targets.work_identity_id").select("book_format_targets.id").where("works.author_identity_id", "=", author).where("format", "=", "epub").execute()).length).toBe(102);
  });
  it("can explicitly remove all goals while preserving author/work monitoring and every owned file", async () => {
    const plan = await review([]), before = await snapshot();
    expect(plan.counts.removedTargets).toBe(4);
    await applyBookAuthorFormats(db(), author, { formats: [], expectedRevision: plan.revision }, scope, async () => undefined);
    const after = await snapshot(); expect(after.targets).toEqual([]); expect(after.files).toEqual(before.files); expect(after.attachments).toEqual(before.attachments); expect(after.works).toEqual(before.works); expect(after.jobs).toEqual(before.jobs);
  });
  it("does not normalize invalid stored booleans or actual duplicate null-edition goals", async () => {
    const before = await snapshot(); await db().updateTable("book_format_targets").set({ monitored: 2 }).where("id", "=", before.targets[0]!.id).execute();
    await expect(review()).rejects.toThrow(/invalid/);
  });
  if (dialect.name === "postgres") {
    it("holds FOR UPDATE on the actual author FK target so raw concurrent Work inserts cannot join the active scope", async () => {
      const plan = await review(), original = BookMonitoringService.prototype.setTargets;
      let entered!: () => void, release!: () => void;
      const arrived = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
      vi.spyOn(BookMonitoringService.prototype, "setTargets").mockImplementationOnce(async function (this: BookMonitoringService, ...args: Parameters<BookMonitoringService["setTargets"]>) { entered(); await gate; return original.apply(this, args); });
      const applying = applyBookAuthorFormats(db(), author, { formats: plan.formats, expectedRevision: plan.revision }, scope, async () => undefined);
      try {
        await arrived;
        await expect(db().transaction().execute(async trx => { await sql`select set_config('lock_timeout', '200ms', true)`.execute(trx); return new BookRepository(trx).addWork(author, { title: "Concurrent phantom" }); })).rejects.toBeDefined();
      } finally { release(); await applying; }
      expect((await db().selectFrom("works").select("identity_id").where("author_identity_id", "=", author).execute()).length).toBe(2);
    });
    it("enforces a local lock timeout and rolls back instead of waiting the global SQL timeout", async () => {
      const plan = await review(); let locked!: () => void, release!: () => void;
      const arrived = new Promise<void>(resolve => { locked = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
      const holder = db().transaction().execute(async trx => { await trx.selectFrom("authors").select("identity_id").where("identity_id", "=", author).forUpdate().execute(); locked(); await gate; });
      try { await arrived; const before = await snapshot(); await expect(applyBookAuthorFormats(db(), author, { formats: plan.formats, expectedRevision: plan.revision }, scope, async () => undefined)).rejects.toThrow(/budget|lock/); expect(await snapshot()).toEqual(before); }
      finally { release(); await holder; }
    });
  }
});

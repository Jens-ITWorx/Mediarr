import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { BookRepository, FileAssetRepository, IdentityRepository } from "@mediarr/domain";
import { MetadataOrchestrator } from "@mediarr/metadata";
import { OwnershipGraph, statIdentity } from "@mediarr/storage";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { CalendarService, renderIcs } from "./services/calendar.js";

let ctx: TestDbContext, directory: string, author: string, previous: string, announced: string, assetId: string;
const now = new Date(), date = new Date(now.getTime() + 100 * 86400_000).toISOString().slice(0, 10);
const start = now.toISOString().slice(0, 10), end = date;
beforeEach(async () => {
  ctx = await createSqliteTestDb(); directory = mkdtempSync(path.join(tmpdir(), "mediarr-book-calendar-"));
  const db = ctx.handle.db, repo = new BookRepository(db);
  author = await repo.createAuthor({ name: "Calendar Author" });
  previous = await repo.addWork(author, { title: "Previous", seriesName: "\u00a0Recorded Series\u00a0", seriesPosition: 1, firstPublishedYear: 2000 });
  announced = await repo.addWork(author, { title: "Announced", seriesName: "Recorded Series", seriesPosition: 2, firstPublishedYear: Number(date.slice(0, 4)) });
  const edition = await repo.addEdition(previous, { kind: "ebook" });
  const file = path.join(directory, "previous.epub"); writeFileSync(file, "disposable calendar bytes");
  const stat = await statIdentity(file);
  const asset = await new FileAssetRepository(db).upsertByPath({ path: file, sizeBytes: stat.sizeBytes, mtime: stat.mtime, deviceId: stat.deviceId, inode: stat.inode, linkCount: stat.linkCount });
  assetId = asset.id;
  await db.insertInto("edition_format_assets").values({ edition_id: edition, file_asset_id: assetId, format: "epub" }).execute();
  await new OwnershipGraph(db).ingestLibraryFile(assetId, file, stat);
  // Actual metadata orchestration persists the provider date + external identity alias; the
  // projection consumes that provenance, rather than a parallel announcement fixture table.
  const metadata = new MetadataOrchestrator(db);
  metadata.register({ key: "googlebooks", domains: ["book"], fetch: async () => ({ fields: { publishDate: date }, aliases: [{ namespace: "google-books", value: randomUUID() }], confidence: 0.8 }) });
  await metadata.refresh(announced, "book", { title: "Announced" }, { providerPriority: ["googlebooks"] });
});
afterEach(async () => { await ctx.cleanup(); rmSync(directory, { recursive: true, force: true }); });
const read = () => new CalendarService(ctx.handle.db).entries({ start, end, domains: ["book"] }, new Date(Date.now() + 1000));

it("projects provider-dated canonical next parts of an owned series into the same calendar and ICS with the existing reviewed-follow handoff", async () => {
  const result = await read();
  expect(result.entries).toMatchObject([{ id: announced, domain: "book", date, releaseType: "published", parentId: announced, route: `/books/${announced}`,
    hasFile: false, bookSeriesAnnouncement: { authorId: author, seriesName: "Recorded Series", seriesPosition: 2, previousWorkId: previous,
      dateSource: "googlebooks", followPath: `/books/works/${announced}/series-follow` } }]);
  expect(result.counts.byDomain.book).toBe(1); expect(result.bookAnnouncementsIncomplete).toBe(false);
  expect(renderIcs(result.entries)).toContain(`DTSTART;VALUE=DATE:${date.replaceAll("-", "")}`);
  expect(await ctx.handle.db.selectFrom("jobs").select("id").execute()).toHaveLength(0);
  expect(await ctx.handle.db.selectFrom("book_format_targets").select("id").execute()).toHaveLength(0);
});

it("never fabricates a day from a year/month, stale/ambiguous provider evidence or a later-edition publication date", async () => {
  const db = ctx.handle.db;
  for (const value of [date.slice(0, 4), date.slice(0, 7), "2027-02-30"]) {
    await db.updateTable("metadata_fields").set({ value: JSON.stringify(value) }).where("identity_id", "=", announced).where("field", "=", "publishDate").execute();
    expect((await read()).entries).toHaveLength(0);
  }
  await db.updateTable("metadata_fields").set({ value: JSON.stringify(date), stale: 1 }).where("identity_id", "=", announced).execute();
  expect((await read()).entries).toHaveLength(0);
  await db.updateTable("metadata_fields").set({ stale: 0 }).where("identity_id", "=", announced).execute();
  await db.updateTable("works").set({ first_published_year: 2000 }).where("identity_id", "=", announced).execute();
  expect((await read()).entries).toHaveLength(0);
  await db.updateTable("works").set({ first_published_year: Number(date.slice(0, 4)) }).where("identity_id", "=", announced).execute();
  await db.updateTable("external_aliases").set({ confidence: 0.55 }).where("identity_id", "=", announced).execute();
  expect((await read()).entries).toHaveLength(0);
  await db.updateTable("external_aliases").set({ confidence: 0.8 }).where("identity_id", "=", announced).execute();
  await db.insertInto("identity_conflicts").values({ id: randomUUID(), provider: "googlebooks", namespace: "google-books", value: "conflicting-volume",
    identity_a: previous, identity_b: announced, status: "open", resolution: null, detected_at: now.toISOString(), resolved_at: null }).execute();
  expect((await read()).entries).toHaveLength(0);
});

it("keeps equal series names of other authors separate and refuses missing ownership, duplicate positions or an already-owned next part", async () => {
  const db = ctx.handle.db, repo = new BookRepository(db);
  const foreign = await repo.createAuthor({ name: "Different Author" });
  await db.updateTable("works").set({ author_identity_id: foreign }).where("identity_id", "=", announced).execute();
  expect((await read()).entries).toHaveLength(0);
  await db.updateTable("works").set({ author_identity_id: author }).where("identity_id", "=", announced).execute();
  await db.updateTable("ownership_claims").set({ active: 0 }).where("owner_ref", "=", assetId).execute();
  expect((await read()).entries).toHaveLength(0);
  await db.updateTable("ownership_claims").set({ active: 1 }).where("owner_ref", "=", assetId).execute();
  const duplicate = await repo.addWork(author, { title: "Another part two", seriesName: " Recorded Series ", seriesPosition: 2 });
  expect((await read()).entries).toHaveLength(0);
  await db.updateTable("works").set({ series_position: null }).where("identity_id", "=", duplicate).execute();
  const edition = await repo.addEdition(announced, { kind: "ebook" });
  await db.insertInto("edition_format_assets").values({ edition_id: edition, file_asset_id: assetId, format: "epub" }).execute();
  expect((await read()).entries).toHaveLength(0);
  // Dates belong to the provider's canonical alias, never an unbound guessed source.
  expect(await new IdentityRepository(db).listAliases(announced)).not.toHaveLength(0);
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { BookMonitoringService } from "@mediarr/books";
import { BookRepository } from "@mediarr/domain";
import type { Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { HuntEngine } from "@mediarr/release-engine";
import {
  AUDIOBOOKS_HUNT_MARKER,
  BOOKS_HUNT_MARKER,
  ensureLibraryHuntCampaigns,
} from "./libraryHuntCampaigns.js";

// Audit 2026-12-24, finding 5: comics got a built-in "Missing comics" Hunt campaign, books and
// audiobooks none, so a migrated Readarr Wanted list was never searched on a schedule.

let ctx: TestDbContext;
let db: Db;
let hunt: HuntEngine;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  hunt = new HuntEngine(db, { listTargets: async () => [], search: async () => ({ found: false }) } as never);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
});

const campaigns = () =>
  db.selectFrom("campaigns").select(["name", "type", "domain", "state", "batch_size"]).orderBy("name").execute();

async function followedAudiobook(monitored: boolean) {
  const books = new BookRepository(db);
  const author = await books.createAuthor({ name: "Author" });
  const work = await books.addWork(author, { title: "Book" });
  const edition = await new AudiobookRepository(db).createEdition({ workIdentityId: work });
  const flag = monitored ? 1 : 0;
  await db.updateTable("authors").set({ monitored: flag }).where("identity_id", "=", author).execute();
  await db.updateTable("works").set({ monitored: flag }).where("identity_id", "=", work).execute();
  await db.updateTable("audiobook_editions").set({ monitored: flag }).where("identity_id", "=", edition).execute();
  return { author, work, edition };
}

describe("built-in book and audiobook Hunt campaigns", () => {
  it("adds nothing while nothing of the kind is wanted", async () => {
    await followedAudiobook(false);
    expect(await ensureLibraryHuntCampaigns(db, hunt)).toEqual({ books: false, audiobooks: false });
    expect(await campaigns()).toEqual([]);
    expect(await db.selectFrom("app_settings").select("key")
      .where("key", "in", [BOOKS_HUNT_MARKER, AUDIOBOOKS_HUNT_MARKER]).execute()).toEqual([]);
  });

  it("adds each campaign once when its kind is wanted, and not again after the owner deletes it", async () => {
    vi.spyOn(BookMonitoringService.prototype, "wantedPage").mockResolvedValue([{ targetId: "t1" }] as never);
    await followedAudiobook(true);
    expect(await ensureLibraryHuntCampaigns(db, hunt)).toEqual({ books: true, audiobooks: true });
    expect(await campaigns()).toEqual([
      { name: "Missing audiobooks", type: "missing", domain: "audiobook", state: "active", batch_size: 5 },
      { name: "Missing books", type: "missing", domain: "book", state: "active", batch_size: 5 },
    ]);
    // idempotent
    expect(await ensureLibraryHuntCampaigns(db, hunt)).toEqual({ books: false, audiobooks: false });
    expect(await campaigns()).toHaveLength(2);
    // the owner's deletion stands
    await db.deleteFrom("campaigns").execute();
    expect(await ensureLibraryHuntCampaigns(db, hunt)).toEqual({ books: false, audiobooks: false });
    expect(await campaigns()).toEqual([]);
  });

  it("respects an existing missing campaign for the domain or a global one", async () => {
    vi.spyOn(BookMonitoringService.prototype, "wantedPage").mockResolvedValue([{ targetId: "t1" }] as never);
    await followedAudiobook(true);
    await hunt.createCampaign({ name: "Everything missing", type: "missing" });
    expect(await ensureLibraryHuntCampaigns(db, hunt)).toEqual({ books: false, audiobooks: false });
    expect((await campaigns()).map((row) => row.name)).toEqual(["Everything missing"]);
    expect(await db.selectFrom("app_settings").select("key")
      .where("key", "in", [BOOKS_HUNT_MARKER, AUDIOBOOKS_HUNT_MARKER]).orderBy("key").execute())
      .toEqual([{ key: AUDIOBOOKS_HUNT_MARKER }, { key: BOOKS_HUNT_MARKER }]);
  });
});

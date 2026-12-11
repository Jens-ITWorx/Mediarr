import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ComicRepository } from "./repository.js";
import { ComicCollectionRepository } from "./collections.js";
import { parseCbl } from "./cbl.js";

describe("parseCbl", () => {
  it("parses a ComicBookLover list, keeping issue Number as a string", () => {
    const xml = `<?xml version="1.0"?><ReadingList><Name>Batman: Court of Owls</Name><Books>
      <Book Series="Batman" Number="1" Volume="2011" Year="2011"/>
      <Book Series="Batman" Number="1.5" Volume="2011"/>
      <Book Series="Nightwing" Number="Annual 1" Volume="2011"/>
    </Books></ReadingList>`;
    const list = parseCbl(xml);
    expect(list.name).toBe("Batman: Court of Owls");
    expect(list.books).toHaveLength(3);
    expect(list.books[1]).toEqual({ series: "Batman", issueIdentifier: "1.5", volume: "2011", year: null });
    expect(list.books[2]?.issueIdentifier).toBe("Annual 1");
  });
});

describe("ComicCollectionRepository", () => {
  let ctx: TestDbContext;
  let collections: ComicCollectionRepository;
  let comics: ComicRepository;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    collections = new ComicCollectionRepository(ctx.handle.db);
    comics = new ComicRepository(ctx.handle.db);
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("stores story arc members in order, resolved or by descriptor", async () => {
    const arc = await collections.createArc({ name: "The Kindly Ones" });
    await collections.setArcMembers(arc, [
      { seriesTitle: "The Sandman", issueIdentifier: "57" },
      { seriesTitle: "The Sandman", issueIdentifier: "58" },
    ]);
    const members = await collections.listArcMembers(arc);
    expect(members.map((m) => m.issueIdentifier)).toEqual(["57", "58"]);
    expect(members[0]?.issueIdentityId).toBeNull(); // unresolved descriptor is fine
  });

  it("imports a .cbl and resolves items to existing issue identities as they appear", async () => {
    // one issue already exists in the library
    const seriesId = await comics.createSeries({ title: "Batman" });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });

    const xml = `<ReadingList><Name>Court of Owls</Name><Books>
      <Book Series="Batman" Number="1"/>
      <Book Series="Batman" Number="2"/>
    </Books></ReadingList>`;
    const { listId, count } = await collections.importCbl(xml);
    expect(count).toBe(2);
    const items = await collections.listReadingListItems(listId);
    // #1 exists -> resolved to its identity; #2 not yet -> descriptor only
    expect(items.find((i) => i.issueIdentifier === "1")?.issueIdentityId).toBe(issueId);
    expect(items.find((i) => i.issueIdentifier === "2")?.issueIdentityId).toBeNull();

    // once #2 is added, a re-resolve links it
    await comics.upsertIssue(seriesId, { issueIdentifier: "2" });
    const resolved = await collections.resolveReadingListItems(listId);
    expect(resolved).toBe(1);
    const after = await collections.listReadingListItems(listId);
    expect(after.find((i) => i.issueIdentifier === "2")?.issueIdentityId).not.toBeNull();
  });
});

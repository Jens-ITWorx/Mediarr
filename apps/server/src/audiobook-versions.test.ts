import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { audiobookVersions } from "./services/audiobookVersions.js";

/** OM051: editions of one work side by side. */
describe("audiobook versions", () => {
  let ctx: TestDbContext;
  beforeAll(async () => {
    ctx = await createSqliteTestDb();
  });
  afterAll(async () => {
    await ctx?.cleanup();
  });
  it("lists every edition with narrators, length, abridgement and year; empty for one edition", async () => {
    const repo = new AudiobookRepository(ctx.handle.db);
    const author = await repo.findOrCreateAuthor({ name: "Versions Author" });
    const single = await repo.findOrCreateWork(author, { title: "Single" });
    await repo.createEdition({ workIdentityId: single });
    expect(await audiobookVersions(ctx.handle.db, single)).toEqual([]);
    const work = await repo.findOrCreateWork(author, { title: "Twice told" });
    const first = await repo.createEdition({
      workIdentityId: work,
      narrators: ["Narrator A", "Narrator B"],
      totalDurationSeconds: 36000,
      abridged: false,
      publicationDate: "2019-04-02",
    });
    const second = await repo.createEdition({ workIdentityId: work, narrators: ["Narrator C"], abridged: true });
    const versions = new Map((await audiobookVersions(ctx.handle.db, work)).map((version) => [version.identityId, version]));
    expect(versions.get(first)).toMatchObject({
      narrators: ["Narrator A", "Narrator B"],
      durationSeconds: 36000,
      abridged: false,
      year: 2019,
    });
    expect(versions.get(second)).toMatchObject({ narrators: ["Narrator C"], abridged: true, year: null, durationSeconds: null });
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { readConflictReviews, reviewKey, writeConflictReviews } from "./migrationConflictReviews.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const note = { area: "naming", name: "naming templates", reason: "naming settings already present in Mediarr" };

describe("ST119 migration conflict review marks", () => {
  it("binds a mark to the instance and the exact note, and undo removes it", async () => {
    const db = ctx.handle.db;
    await writeConflictReviews(db, "http://radarr:7878", [note], "handled", "admin");
    const marks = await readConflictReviews(db, "http://radarr:7878");
    expect(marks.get(reviewKey(note.area, note.name, note.reason))).toBe("handled");
    // a changed note text is a different note: still open
    expect(marks.get(reviewKey(note.area, note.name, `${note.reason} (changed)`))).toBeUndefined();
    // another instance has its own marks
    expect((await readConflictReviews(db, "http://radarr-4k:7878")).size).toBe(0);
    await writeConflictReviews(db, "http://radarr:7878", [note], "later", "admin");
    expect((await readConflictReviews(db, "http://radarr:7878")).get(reviewKey(note.area, note.name, note.reason))).toBe("later");
    await writeConflictReviews(db, "http://radarr:7878", [note], null, "admin");
    expect((await readConflictReviews(db, "http://radarr:7878")).size).toBe(0);
  });
});

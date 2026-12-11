import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  DISABLEABLE_EXTENSIONS,
  disabledExtensions,
  isExtensionEnabled,
  setExtensionEnabled,
} from "./extensionToggles.js";

/** Master TODO 319 — only extensions the runtime honours can be switched off. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

it("switches a disableable extension off and on, and refuses core seams", async () => {
  const db = ctx.handle.db;
  expect(await isExtensionEnabled(db, "mediarr.notifications")).toBe(true);
  await setExtensionEnabled(db, "mediarr.notifications", false);
  await setExtensionEnabled(db, "mediarr.subtitles", false);
  expect([...(await disabledExtensions(db))]).toEqual([
    "mediarr.notifications",
    "mediarr.subtitles",
  ]);
  expect(await isExtensionEnabled(db, "mediarr.notifications")).toBe(false);
  await setExtensionEnabled(db, "mediarr.notifications", true);
  expect(await isExtensionEnabled(db, "mediarr.notifications")).toBe(true);
  await expect(setExtensionEnabled(db, "mediarr.indexers", false)).rejects.toThrow(
    /cannot be disabled/
  );
  expect("mediarr.indexers" in DISABLEABLE_EXTENSIONS).toBe(false);
  // a hand-edited setting naming a core seam is ignored
  await db
    .updateTable("app_settings")
    .set({ value: '["mediarr.indexers","mediarr.subtitles"]' })
    .where("key", "=", "extensions.disabled")
    .execute();
  expect([...(await disabledExtensions(db))]).toEqual(["mediarr.subtitles"]);
});

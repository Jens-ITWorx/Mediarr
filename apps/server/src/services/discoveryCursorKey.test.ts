import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecretBox } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { discover, type RegisteredRoot } from "@mediarr/workbench";
import {
  DISCOVERY_CURSOR_SECRET_KEY,
  discoveryCursorKey,
  forgetDiscoveryCursorKey,
  registerDiscoveryCursorSecretBox,
} from "./discoveryCursorKey.js";

/** S9 follow-up: discovery cursors are signed with a persisted secret, so they survive a restart. */
let ctx: TestDbContext;
let tmp: string;
let roots: RegisteredRoot[];

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-cursor-key-"));
  mkdirSync(path.join(tmp, "lib"));
  for (let i = 0; i < 6; i++) writeFileSync(path.join(tmp, "lib", `F${i}.mkv`), "x");
  roots = [{ id: "library:movie", kind: "library", domain: "movie", path: path.join(tmp, "lib"), writable: true }];
});

afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("persisted discovery cursor key", () => {
  it("is created once, sealed, and survives a simulated restart", async () => {
    const box = new SecretBox("discovery-cursor-master-key-32-chars!!");
    registerDiscoveryCursorSecretBox(ctx.handle.db, box);
    const first = await discoveryCursorKey(ctx.handle.db);
    const row = await ctx.handle.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", DISCOVERY_CURSOR_SECRET_KEY)
      .executeTakeFirstOrThrow();
    expect(box.isEncrypted(row.value)).toBe(true);

    const page = await discover(path.join(tmp, "lib"), null, {
      roots,
      limit: 2,
      cursorKey: () => discoveryCursorKey(ctx.handle.db),
    });
    expect(page.cursor).not.toBeNull();

    // restart: the memo is gone and a fresh box instance opens the stored secret
    forgetDiscoveryCursorKey(ctx.handle.db);
    registerDiscoveryCursorSecretBox(
      ctx.handle.db,
      new SecretBox("discovery-cursor-master-key-32-chars!!")
    );
    expect((await discoveryCursorKey(ctx.handle.db)).equals(first)).toBe(true);
    const resumed = await discover(path.join(tmp, "lib"), page.cursor, {
      roots,
      limit: 2,
      cursorKey: () => discoveryCursorKey(ctx.handle.db),
    });
    expect(resumed.files.map((f) => f.relativePath)).toEqual(["F2.mkv", "F3.mkv"]);

    // a forged cursor is still refused, and so is the genuine one under the per-process key
    const [body] = page.cursor!.split(".");
    await expect(
      discover(path.join(tmp, "lib"), `${body}.AAAA`, {
        roots,
        cursorKey: () => discoveryCursorKey(ctx.handle.db),
      })
    ).rejects.toMatchObject({ code: "PATH_TRAVERSAL", detail: "CURSOR_INVALID" });
    await expect(discover(path.join(tmp, "lib"), page.cursor, { roots })).rejects.toMatchObject({
      detail: "CURSOR_INVALID",
    });
  });

  it("replaces a secret the current master key cannot open (cursors then expire)", async () => {
    registerDiscoveryCursorSecretBox(ctx.handle.db, new SecretBox("old-master-key-0123456789abcdefghij"));
    const before = await discoveryCursorKey(ctx.handle.db);
    forgetDiscoveryCursorKey(ctx.handle.db);
    registerDiscoveryCursorSecretBox(ctx.handle.db, new SecretBox("new-master-key-0123456789abcdefghij"));
    const after = await discoveryCursorKey(ctx.handle.db);
    expect(after.equals(before)).toBe(false);
    forgetDiscoveryCursorKey(ctx.handle.db);
    expect((await discoveryCursorKey(ctx.handle.db)).equals(after)).toBe(true);
  });
});

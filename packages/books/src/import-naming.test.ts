import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { DEFAULT_TEMPLATES } from "@mediarr/naming";
import {
  assertBookImportTemplates,
  BookImportNamingError,
  readBookImportTemplates,
} from "./import-naming.js";

const defaults = {
  authorFolder: DEFAULT_TEMPLATES.authorFolder,
  bookFile: DEFAULT_TEMPLATES.bookFile,
};

async function save(db: Db, key: string, value: string) {
  await db
    .insertInto("app_settings")
    .values({ key, value, updated_at: new Date().toISOString() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
    .execute();
}

describe.each(await testDialects())("stored Book import naming [$name]", ({ name, create }) => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await create();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("defaults absent Book keys and ignores unrelated settings", async () => {
    await save(ctx.handle.db, "naming.albumFolder", "{NotABookToken}");
    expect(await readBookImportTemplates(ctx.handle.db)).toEqual(defaults);
    await expect(assertBookImportTemplates(ctx.handle.db, defaults)).resolves.toBeUndefined();
  });

  it("reads both saved templates verbatim using the Book token registry", async () => {
    const expected = {
      authorFolder: "  Biblioth\u00e8que {Author}  ",
      bookFile:
        "{Series} {SeriesPosition:0} - {Title} - {Edition} - {Language} - {Narrator} - {Part:00}",
    };
    await save(ctx.handle.db, "naming.authorFolder", expected.authorFolder);
    await save(ctx.handle.db, "naming.bookFile", expected.bookFile);
    expect(await readBookImportTemplates(ctx.handle.db)).toEqual(expected);
    await expect(assertBookImportTemplates(ctx.handle.db, expected)).resolves.toBeUndefined();
  });

  it("defaults only the missing key", async () => {
    await save(ctx.handle.db, "naming.bookFile", "Managed {Title}");
    expect(await readBookImportTemplates(ctx.handle.db)).toEqual({
      ...defaults,
      bookFile: "Managed {Title}",
    });
  });

  it.each([
    ["unknown Book token", "{UnknownBookToken}"],
    ["Movie token", "{MovieTitle}"],
    ["Music token", "{Album}"],
    ["Episode token", "{EpisodeTitle}"],
    ["empty", ""],
    ["blank", " \u00a0 "],
    ["NUL", "{Title}\u0000"],
    ["newline", "{Title}\n"],
    ["DEL", "{Title}\u007f"],
    ["C1 control", "{Title}\u0085"],
    ["over 1000 characters", "x".repeat(1001)],
    ["over 4000 ASCII bytes", "x".repeat(4001)],
    ["over 4000 UTF-8 bytes", "\u6f22".repeat(1334)],
  ])("refuses a stored %s without falling back", async (_label, value) => {
    for (const key of ["authorFolder", "bookFile"] as const) {
      if (name === "postgres" && value.includes("\u0000")) {
        await save(ctx.handle.db, `naming.${key}`, defaults[key]);
        const before = await ctx.handle.db.selectFrom("app_settings").selectAll().execute();
        await expect(save(ctx.handle.db, `naming.${key}`, value)).rejects.toMatchObject({
          code: "22021",
        });
        expect(await ctx.handle.db.selectFrom("app_settings").selectAll().execute()).toEqual(
          before
        );
        expect(await readBookImportTemplates(ctx.handle.db)).toEqual(defaults);
        await expect(assertBookImportTemplates(ctx.handle.db, defaults)).resolves.toBeUndefined();
        await ctx.handle.db.deleteFrom("app_settings").where("key", "=", `naming.${key}`).execute();
        continue;
      }
      await save(ctx.handle.db, `naming.${key}`, value);
      await expect(readBookImportTemplates(ctx.handle.db)).rejects.toBeInstanceOf(
        BookImportNamingError
      );
      await expect(assertBookImportTemplates(ctx.handle.db, defaults)).rejects.toThrow(/review/i);
      await ctx.handle.db.deleteFrom("app_settings").where("key", "=", `naming.${key}`).execute();
    }
  });

  it("accepts exactly 1000 characters, including multibyte text", async () => {
    for (const value of ["x".repeat(1000), "\u6f22".repeat(1000)]) {
      await save(ctx.handle.db, "naming.bookFile", value);
      expect((await readBookImportTemplates(ctx.handle.db)).bookFile).toBe(value);
    }
  });

  it.each(["authorFolder", "bookFile"] as const)(
    "detects exact %s drift and removal without changing settings",
    async (key) => {
      const db = ctx.handle.db;
      await save(db, `naming.${key}`, "Saved {Title}");
      const expected = await readBookImportTemplates(db);
      await save(db, `naming.${key}`, " Saved {Title}");
      const before = await db.selectFrom("app_settings").selectAll().orderBy("key").execute();
      await expect(assertBookImportTemplates(db, expected)).rejects.toThrow(/changed/i);
      expect(await db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(
        before
      );
      await db.deleteFrom("app_settings").where("key", "=", `naming.${key}`).execute();
      await expect(assertBookImportTemplates(db, expected)).rejects.toThrow(/changed/i);
    }
  );

  it("uses one SELECT and the caller's transaction, including uncommitted templates", async () => {
    const rollback = new Error("roll back caller transaction");
    await expect(
      ctx.handle.db.transaction().execute(async (trx) => {
        await save(trx, "naming.authorFolder", "Local {Author}");
        await save(trx, "naming.bookFile", "Local {Title}");
        const statements: string[] = [];
        const traced = trx.withPlugin({
          transformQuery(args) {
            statements.push(args.node.kind);
            return args.node;
          },
          async transformResult(args) {
            return args.result;
          },
        });
        const expected = { authorFolder: "Local {Author}", bookFile: "Local {Title}" };
        expect(await readBookImportTemplates(traced)).toEqual(expected);
        expect(statements).toEqual(["SelectQueryNode"]);
        statements.length = 0;
        await assertBookImportTemplates(traced, expected);
        expect(statements).toEqual(["SelectQueryNode"]);
        throw rollback;
      })
    ).rejects.toBe(rollback);
    expect(await readBookImportTemplates(ctx.handle.db)).toEqual(defaults);
  });

  if (name === "sqlite") {
    it("refuses a non-string stored value instead of coercing it", async () => {
      await save(ctx.handle.db, "naming.bookFile", "{Title}");
      await sql`update app_settings set value = cast('{Title}' as blob) where key = 'naming.bookFile'`.execute(
        ctx.handle.db
      );
      await expect(readBookImportTemplates(ctx.handle.db)).rejects.toBeInstanceOf(
        BookImportNamingError
      );
    });
  }
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { BookRepository } from "@mediarr/domain";
import { BookMonitoringService } from "./monitoring.js";

describe.each(await testDialects())("Book ISBN intent readers [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let workId: string;
  let editionId: string;
  beforeEach(async () => {
    ctx = await create();
    const books = new BookRepository(ctx.handle.db);
    const author = await books.createAuthor({ name: "ISBN intent author" });
    workId = await books.addWork(author, { title: "ISBN intent Work" });
    editionId = await books.addEdition(workId, { kind: "ebook", isbn: "9780306406157" });
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  function traced(db: Db, writes: string[]) {
    return db.withPlugin({
      transformQuery(args) {
        const node = args.node as unknown as {
          kind: string;
          into?: { table?: { identifier?: { name?: string } } };
          table?: { table?: { identifier?: { name?: string } } };
        };
        const table = (
          node.kind === "InsertQueryNode"
            ? node.into
            : node.kind === "UpdateQueryNode"
              ? node.table
              : undefined
        )?.table?.identifier?.name;
        if (table) writes.push(table);
        return args.node;
      },
      async transformResult(args) {
        return args.result;
      },
    });
  }

  it.each(["replace", "pin"] as const)(
    "takes ISBN admission before any %s intent lock",
    async (operation) => {
      const db = ctx.handle.db;
      const [target] = await new BookMonitoringService(db).setTargets(workId, [{ format: "epub" }]);
      const writes: string[] = [];
      const service = new BookMonitoringService(traced(db, writes));
      if (operation === "replace")
        await service.setTargets(workId, [{ format: "epub", editionId }]);
      else
        await service.setEdition(workId, "epub", {
          targetId: target!.id,
          expectedEditionId: null,
          editionId,
        });
      expect(writes[0], JSON.stringify(writes)).toBe("book_isbn_write_guard");
      expect((await service.targetsFor(workId))[0]?.editionId).toBe(editionId);
    }
  );

  it.each(["replace", "pin"] as const)(
    "refuses %s intent without a guard and preserves all targets",
    async (operation) => {
      const db = ctx.handle.db;
      const service = new BookMonitoringService(db);
      const [target] = await service.setTargets(workId, [{ format: "epub" }]);
      const before = await db.selectFrom("book_format_targets").selectAll().execute();
      await db.deleteFrom("book_isbn_write_guard").execute();
      const result =
        operation === "replace"
          ? service.setTargets(workId, [{ format: "epub", editionId }])
          : service.setEdition(workId, "epub", {
              targetId: target!.id,
              expectedEditionId: null,
              editionId,
            });
      await expect(result).rejects.toThrow(/guard.*unavailable/i);
      expect(await db.selectFrom("book_format_targets").selectAll().execute()).toEqual(before);
    }
  );

  it("invalidates cached acquisition intent when only the exact Edition ISBN changes", async () => {
    const db = ctx.handle.db;
    const service = new BookMonitoringService(db);
    const [target] = await service.setTargets(workId, [{ format: "epub", editionId }]);
    const read = () =>
      service.acquisitionIntent(`book-edition:${editionId}`, "epub", target!.id, true);
    const before = await read();
    expect(before).not.toBeNull();
    await db
      .updateTable("book_editions")
      .set({ isbn: "9780765326355" })
      .where("id", "=", editionId)
      .execute();
    const after = await read();
    expect(after).not.toBeNull();
    expect(after!.snapshot).not.toBe(before!.snapshot);
    expect(await read()).toEqual(after);
  });
});

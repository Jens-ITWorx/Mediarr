import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { addProviderBook } from "./services/bookAdd.js";

describe.each(await testDialects())("Book Add ISBN reader coordination [$name]", ({ create }) => {
  it("takes the ISBN guard before provisioning parent identities or format intent", async () => {
    const ctx = await create();
    try {
      const writes: string[] = [];
      const db = ctx.handle.db.withPlugin({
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
      const input = {
        olid: "OL-ISBN-READER",
        title: "ISBN reader Work",
        author: "ISBN reader Author",
        formats: [{ format: "epub" as const, requirement: "required" as const }],
      };
      const added = await addProviderBook(db, input);
      expect(added.existed).toBe(false);
      expect(writes[0], JSON.stringify(writes)).toBe("book_isbn_write_guard");
      expect(await addProviderBook(db, input)).toEqual({ ...added, existed: true });
    } finally {
      await ctx.cleanup();
    }
  });
});

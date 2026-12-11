import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { ImportExecutor, planImport } from "./index.js";
import { testWriteAuthorizer } from "./testing.js";

for (const dialect of await testDialects()) {
  describe(`owning batch transaction materialization [${dialect.name}]`, () => {
    for (const fail of [false, true]) {
      it(`${fail ? "rolls back" : "commits"} all plans with the owning transaction`, async () => {
        const ctx = await dialect.create();
        const directory = await mkdtemp(path.join(tmpdir(), "mediarr-journal-batch-"));
        try {
          const sources = [path.join(directory, "one.flac"), path.join(directory, "two.flac")];
          for (const source of sources) await writeFile(source, "Original synthetic bytes");
          const plans = await Promise.all(
            sources.map((sourcePath) =>
              planImport({
                files: [
                  {
                    sourcePath,
                    targetPath: path.join(directory, "renamed", path.basename(sourcePath)),
                    role: "media",
                  },
                ],
                policy: { preferHardlink: false, allowReflink: false, allowMove: true },
                preserveSource: false,
              })
            )
          );
          const task = ctx.handle.db.transaction().execute(async (trx) => {
            for (const plan of plans) {
              await new ImportExecutor(trx, { authorizeWrite: testWriteAuthorizer() }).createPlan(
                plan,
                async (owned) => {
                  expect(owned).toBe(trx);
                  expect(
                    (
                      await owned
                        .selectFrom("file_operations")
                        .selectAll()
                        .where("plan_id", "=", plan.id)
                        .execute()
                    ).length
                  ).toBeGreaterThan(0);
                }
              );
            }
            if (fail) throw new Error("Synthetic last batch admission failure");
          });
          if (fail) await expect(task).rejects.toThrow("Synthetic last batch admission failure");
          else await task;
          expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toHaveLength(
            fail ? 0 : 2
          );
          if (fail)
            expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual(
              []
            );
          for (const source of sources)
            expect(await readFile(source, "utf8")).toBe("Original synthetic bytes");
        } finally {
          await ctx.cleanup();
          if (
            path.dirname(directory) !== tmpdir() ||
            !path.basename(directory).startsWith("mediarr-journal-batch-")
          )
            throw new Error("Unsafe fixture cleanup");
          await rm(directory, { recursive: true, force: true });
        }
      });
    }
  });
}

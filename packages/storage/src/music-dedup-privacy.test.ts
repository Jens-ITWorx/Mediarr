import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MusicDedupExecutor } from "./music-dedup.js";
import { testDestructiveAuthorizer } from "./testing.js";
import { observeFullContentReads } from "./fsops.js";

for (const dialect of await testDialects())
  describe(`deduplication final privacy admission [${dialect.name}]`, () => {
    it("rolls audit provenance and journal intent back together when persistence fails", async () => {
      const ctx = await dialect.create();
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "mediarr-dedup-audit-atomic-"));
      try {
        const canonical = path.join(root, "a"),
          duplicate = path.join(root, "b");
        await fs.writeFile(canonical, "owned fixture bytes");
        await fs.copyFile(canonical, duplicate);
        const service = new MusicDedupExecutor(ctx.handle.db, {
          authorizeWrite: testDestructiveAuthorizer(),
          onPersist: async (db, input) => {
            await db
              .insertInto("privacy_correlations")
              .values({
                correlation_id: input.id,
                scope: "adult",
                created_at: new Date().toISOString(),
              })
              .execute();
            throw new Error("fixture journal audit failure");
          },
        });
        await expect(
          service.createPlan({
            root,
            canonical: { assetId: "a", path: canonical },
            duplicate: { assetId: "b", path: duplicate },
            correlationId: "owned-atomic-audit",
          })
        ).rejects.toThrow("fixture journal audit failure");
        expect(
          await ctx.handle.db.selectFrom("privacy_correlations").selectAll().execute()
        ).toEqual([]);
        expect(await ctx.handle.db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
        expect(await ctx.handle.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
      } finally {
        await ctx.cleanup();
        await fs.rm(root, { recursive: true, force: true });
      }
    });
    it("rechecks revoked scope after an asynchronous final content read", async () => {
      const ctx = await dialect.create();
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "mediarr-dedup-hash-scope-"));
      const canonical = path.join(root, "a.mka"),
        duplicate = path.join(root, "b.mka");
      try {
        await fs.writeFile(canonical, "owned exact bytes");
        await fs.copyFile(canonical, duplicate);
        const grant = testDestructiveAuthorizer();
        let allowed = true,
          calls = 0,
          revokedDuringRead = false;
        const service = new MusicDedupExecutor(ctx.handle.db, {
          authorizeWrite: async () => {
            calls++;
            if (!allowed) throw new Error("fixture scope revoked during asynchronous hashing");
            return grant();
          },
        });
        const plan = await service.createPlan({
          root,
          canonical: { assetId: "a", path: canonical },
          duplicate: { assetId: "b", path: duplicate },
          correlationId: "owned-hash-scope",
        });
        observeFullContentReads(() => {
          if (calls === 3) {
            allowed = false;
            revokedDuringRead = true;
          }
        });
        expect((await service.execute(plan.id, plan.revision)).status).toBe("needs_review");
        expect(revokedDuringRead).toBe(true);
        expect(calls).toBe(4);
        expect((await fs.stat(duplicate, { bigint: true })).ino).not.toBe(
          (await fs.stat(canonical, { bigint: true })).ino
        );
        expect(await fs.readFile(duplicate, "utf8")).toBe("owned exact bytes");
      } finally {
        observeFullContentReads();
        await ctx.cleanup();
        await fs.rm(root, { recursive: true, force: true });
      }
    });
    it.each(["revoke", "replace", "same-inode-rewrite"] as const)(
      "rejects %s after asynchronous final byte proof without consuming source",
      async (scenario) => {
        const ctx = await dialect.create();
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "mediarr-dedup-final-scope-"));
        const canonical = path.join(root, "canonical.mka"),
          duplicate = path.join(root, "duplicate.mka");
        try {
          await fs.writeFile(canonical, "owned-byte-identical-content");
          await fs.copyFile(canonical, duplicate);
          const original = await fs.stat(duplicate, { bigint: true });
          const grant = testDestructiveAuthorizer();
          let calls = 0;
          const service = new MusicDedupExecutor(ctx.handle.db, {
            authorizeWrite: async () => {
              if (++calls === 4) {
                // The new final scope boundary follows all async hashes/ownership reads.
                if (scenario === "revoke")
                  throw Error("fixture actor scope revoked during hashing");
                if (scenario === "replace") {
                  await fs.unlink(duplicate);
                  await fs.writeFile(duplicate, "foreign same-path occupant");
                }
                if (scenario === "same-inode-rewrite") {
                  await fs.writeFile(duplicate, "changed-byte-identical-len!!");
                }
              }
              return grant();
            },
          });
          const plan = await service.createPlan({
            root,
            canonical: { assetId: "a", path: canonical },
            duplicate: { assetId: "b", path: duplicate },
            correlationId: "owned-final-privacy",
          });
          const report = await service.execute(plan.id, plan.revision);
          expect(report.status).toBe("needs_review");
          expect(calls).toBe(4);
          const current = await fs.stat(duplicate, { bigint: true }),
            primary = await fs.stat(canonical, { bigint: true });
          expect(current.ino).not.toBe(primary.ino);
          expect(await fs.readFile(duplicate, "utf8")).toBe(
            scenario === "replace"
              ? "foreign same-path occupant"
              : scenario === "same-inode-rewrite"
                ? "changed-byte-identical-len!!"
                : "owned-byte-identical-content"
          );
          if (scenario === "revoke") expect(current.ino).toBe(original.ino);
          expect(await fs.readFile(plan.backupPath, "utf8")).toBe(
            scenario === "same-inode-rewrite"
              ? "changed-byte-identical-len!!"
              : "owned-byte-identical-content"
          );
        } finally {
          await ctx.cleanup();
          await fs.rm(root, { recursive: true, force: true });
        }
      }
    );
  });

import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { IdentityRepository, MANUAL_PROVIDER, MetadataRepository } from "./index.js";

for (const dialect of await testDialects()) {
  describe(`metadata writer concurrency [${dialect.name}]`, () => {
    it("preserves a concurrent manual lock against provider refresh", async () => {
      const ctx = await dialect.create();
      try {
        const id = await new IdentityRepository(ctx.handle.db).create("work");
        const metadata = new MetadataRepository(ctx.handle.db);
        await metadata.setField(id, "title", "Original", { provider: "catalogue" });
        const [manual, provider] = await Promise.all([
          metadata.setField(id, "title", "Operator correction", { provider: MANUAL_PROVIDER }),
          metadata.setField(id, "title", "Refresh replacement", { provider: "catalogue" }),
        ]);
        expect(manual.applied).toBe(true);
        expect(await metadata.getField(id, "title")).toMatchObject({
          value: "Operator correction",
          locked: true,
          sourceProvider: MANUAL_PROVIDER,
        });
        if (!provider.applied) {
          expect(await metadata.getCandidates(id, "title")).toEqual([
            expect.objectContaining({ value: "Refresh replacement", sourceProvider: "catalogue" }),
          ]);
        }
      } finally {
        await ctx.cleanup();
      }
    });

    it("accepts concurrent first field writes without a duplicate-key failure", async () => {
      const ctx = await dialect.create();
      try {
        const id = await new IdentityRepository(ctx.handle.db).create("work");
        const metadata = new MetadataRepository(ctx.handle.db);
        const results = await Promise.all([
          metadata.setField(id, "title", "First catalogue", { provider: "catalogue" }),
          metadata.setField(id, "title", "Second catalogue", { provider: "catalogue" }),
        ]);
        expect(results).toEqual([{ applied: true }, { applied: true }]);
        const current = await metadata.getField<string>(id, "title");
        expect(["First catalogue", "Second catalogue"]).toContain(current?.value);
        expect(current).toMatchObject({ locked: false, sourceProvider: "catalogue" });
        expect(
          await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()
        ).toHaveLength(1);
      } finally {
        await ctx.cleanup();
      }
    });

    it("keeps a concurrent first manual null until explicit unlock permits refresh", async () => {
      const ctx = await dialect.create();
      try {
        const id = await new IdentityRepository(ctx.handle.db).create("work");
        const metadata = new MetadataRepository(ctx.handle.db);
        const [manual] = await Promise.all([
          metadata.setField(id, "title", null, { provider: MANUAL_PROVIDER }),
          metadata.setField(id, "title", "First provider title", {
            provider: "catalogue",
            sourceId: "provider-record",
          }),
        ]);
        expect(manual.applied).toBe(true);
        expect(await metadata.getField(id, "title")).toMatchObject({
          value: null,
          locked: true,
          sourceProvider: MANUAL_PROVIDER,
          sourceId: null,
          confidence: 1,
          stale: false,
        });
        const beforeUnlock = await ctx.handle.db
          .selectFrom("metadata_fields")
          .selectAll()
          .executeTakeFirstOrThrow();
        expect(beforeUnlock.locked_at).not.toBeNull();
        await metadata.unlockField(id, "title");
        expect(
          await ctx.handle.db.selectFrom("metadata_fields").selectAll().executeTakeFirstOrThrow()
        ).toEqual({ ...beforeUnlock, locked: 0, locked_at: null });
        expect(
          await metadata.setField(id, "title", "Refreshed after unlock", {
            provider: "catalogue",
            sourceId: "provider-record",
            confidence: 0.9,
          })
        ).toEqual({ applied: true });
        expect(await metadata.getField(id, "title")).toMatchObject({
          value: "Refreshed after unlock",
          locked: false,
          sourceProvider: "catalogue",
          sourceId: "provider-record",
          confidence: 0.9,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("coalesces concurrent blocked provider candidates and preserves their identity", async () => {
      const ctx = await dialect.create();
      try {
        const id = await new IdentityRepository(ctx.handle.db).create("work");
        const metadata = new MetadataRepository(ctx.handle.db);
        await metadata.setField(id, "title", "Locked operator value", {
          provider: MANUAL_PROVIDER,
        });
        const manualRow = await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute();
        expect(
          await Promise.all([
            metadata.setField(id, "title", "Candidate one", { provider: "catalogue" }),
            metadata.setField(id, "title", "Candidate two", { provider: "catalogue" }),
          ])
        ).toEqual([{ applied: false }, { applied: false }]);
        expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual(
          manualRow
        );
        const candidates = await ctx.handle.db
          .selectFrom("metadata_field_candidates")
          .selectAll()
          .execute();
        expect(candidates).toHaveLength(1);
        expect(["Candidate one", "Candidate two"]).toContain(JSON.parse(candidates[0]!.value));
        await metadata.recordCandidate(id, "title", "Latest candidate", "catalogue", 0.7);
        const updated = await ctx.handle.db
          .selectFrom("metadata_field_candidates")
          .selectAll()
          .execute();
        expect(updated).toHaveLength(1);
        expect(updated[0]).toMatchObject({
          id: candidates[0]!.id,
          value: JSON.stringify("Latest candidate"),
          confidence: 0.7,
        });
        expect(
          await Promise.all([
            metadata.setField(id, "title", "Catalogue latest", { provider: "catalogue" }),
            metadata.setField(id, "title", "Independent provider", { provider: "second-provider" }),
          ])
        ).toEqual([{ applied: false }, { applied: false }]);
        const independent = await ctx.handle.db
          .selectFrom("metadata_field_candidates")
          .selectAll()
          .execute();
        expect(independent).toHaveLength(2);
        expect(independent).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: candidates[0]!.id,
              source_provider: "catalogue",
              value: JSON.stringify("Catalogue latest"),
            }),
            expect.objectContaining({
              source_provider: "second-provider",
              value: JSON.stringify("Independent provider"),
            }),
          ])
        );
        expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual(
          manualRow
        );
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

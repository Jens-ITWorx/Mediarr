import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MANUAL_PROVIDER, MetadataRepository, MovieRepository, SeriesRepository } from "./index.js";

for (const dialect of await testDialects()) {
  describe(`library metadata projection [${dialect.name}]`, () => {
    for (const domain of ["movie", "series"] as const) {
      it(`projects accepted ${domain} title/year and retains manual values during refresh`, async () => {
        const ctx = await dialect.create();
        try {
          const repo =
            domain === "movie"
              ? new MovieRepository(ctx.handle.db)
              : new SeriesRepository(ctx.handle.db);
          const id = await repo.create({ title: "Original", year: 2021 });
          const metadata = new MetadataRepository(ctx.handle.db);
          await metadata.setField(id, "title", "Operator correction", {
            provider: MANUAL_PROVIDER,
          });
          await metadata.setField(id, "year", null, { provider: MANUAL_PROVIDER });
          expect(await repo.get(id)).toMatchObject({
            title: "Operator correction",
            sortTitle: "operator correction",
            year: null,
          });
          expect(
            await metadata.setField(id, "title", "Provider replacement", { provider: "catalogue" })
          ).toEqual({ applied: false });
          expect(await metadata.setField(id, "year", 2025, { provider: "catalogue" })).toEqual({
            applied: false,
          });
          expect(await repo.get(id)).toMatchObject({ title: "Operator correction", year: null });
          await metadata.unlockField(id, "title");
          await metadata.unlockField(id, "year");
          expect(await repo.get(id)).toMatchObject({ title: "Operator correction", year: null });
          await metadata.setField(id, "title", "New provider title", { provider: "catalogue" });
          await metadata.setField(id, "year", 2026, { provider: "catalogue" });
          expect(await repo.get(id)).toMatchObject({
            title: "New provider title",
            sortTitle: "new provider title",
            year: 2026,
          });
        } finally {
          await ctx.cleanup();
        }
      });
    }

    it("keeps canonical and provenance coherent under concurrent manual/provider writes", async () => {
      const ctx = await dialect.create();
      try {
        const movies = new MovieRepository(ctx.handle.db);
        const id = await movies.create({ title: "Original" });
        const metadata = new MetadataRepository(ctx.handle.db);
        await metadata.setField(id, "title", "Initial provider", { provider: "catalogue" });
        await Promise.all([
          metadata.setField(id, "title", "Manual winner", { provider: MANUAL_PROVIDER }),
          metadata.setField(id, "title", "Provider candidate", { provider: "catalogue" }),
        ]);
        expect(await movies.get(id)).toMatchObject({
          title: "Manual winner",
          sortTitle: "manual winner",
        });
        expect(await metadata.getField(id, "title")).toMatchObject({
          value: "Manual winner",
          locked: true,
          sourceProvider: MANUAL_PROVIDER,
        });
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

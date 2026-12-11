import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, sql } from "@mediarr/database";
import {
  LIBRARY_RESOURCE_DOMAINS,
  libraryResourceQuery,
  lookupLibraryResources,
  lookupLibraryResourcesPartial,
} from "./services/libraryResources.js";

/**
 * Regression for the live freeze of 2026-11-06: a palette search checked privacy for every item
 * in the library before matching titles, and SQLite (synchronous) held the event loop for minutes.
 */
describe("library resource lookup at scale", () => {
  it("matches titles first and never scans file assets or the whole catalogue", async () => {
    const ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    try {
      for (const domain of LIBRARY_RESOURCE_DOMAINS) {
        const query = libraryResourceQuery(domain, "%dune%", 12).compile(db);
        const plan = await sql
          .raw<{ detail: string }>(`explain query plan ${query.sql}`)
          .execute(db)
          .catch(async () => {
            // Parameters are bound; explain the compiled statement with them.
            return db.executeQuery<{ detail: string }>({
              ...query,
              sql: `explain query plan ${query.sql}`,
            });
          });
        const details = plan.rows.map((row) => row.detail).join("\n");
        expect(details, `${domain} plan`).toMatch(/hits/i);
        expect(details, `${domain} plan`).not.toMatch(
          /SCAN (public_file|file_assets|adult_file)\b/
        );
      }
    } finally {
      await ctx.cleanup();
    }
  });

  it("stays fast with many titles and files", async () => {
    const ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const now = nowIso();
    try {
      await db.transaction().execute(async (trx) => {
        for (let i = 0; i < 1500; i++) {
          const id = `m-${i}`;
          await trx
            .insertInto("media_identities")
            .values({ id, kind: "movie", created_at: now, updated_at: now })
            .execute();
          await sql`insert into movies (identity_id, title, sort_title, year, status, monitored, added_at, updated_at)
            values (${id}, ${`Movie ${i} ${i % 50 === 0 ? "dune" : "x"}`}, ${`movie ${i}`}, 2000, ${"released"}, 1, ${now}, ${now})`.execute(
            trx
          );
        }
        for (let i = 0; i < 20000; i++)
          await sql`insert into file_assets (id, path, size_bytes, discovered_at, created_at, updated_at)
            values (${`f-${i}`}, ${`/x/${i}.mkv`}, 1, ${now}, ${now}, ${now})`.execute(trx);
      });
      const started = performance.now();
      const items = await lookupLibraryResources(db, {
        q: "dune",
        limit: 12,
        domains: LIBRARY_RESOURCE_DOMAINS,
      });
      expect(items).toHaveLength(12);
      // Generous bound for a loaded CI machine; the frozen query took minutes.
      expect(performance.now() - started).toBeLessThan(2000);
    } finally {
      await ctx.cleanup();
    }
  }, 120_000);

  it("SN044: a domain that fails names itself and the other domains still answer", async () => {
    const ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const now = nowIso();
    try {
      await db.insertInto("media_identities").values({ id: "m-dune", kind: "movie", created_at: now, updated_at: now }).execute();
      await sql`insert into movies (identity_id, title, sort_title, year, status, monitored, added_at, updated_at)
        values (${"m-dune"}, ${"Dune"}, ${"dune"}, 2021, ${"released"}, 1, ${now}, ${now})`.execute(db);
      const failing: typeof libraryResourceQuery = (domain, pattern, limit) => {
        if (domain === "book") throw new Error("book catalogue unavailable");
        return libraryResourceQuery(domain, pattern, limit);
      };
      const result = await lookupLibraryResourcesPartial(db, { q: "dune", limit: 6, domains: ["movie", "book"] }, failing);
      expect(result.unavailable).toEqual(["book"]);
      expect(result.items.map((item) => item.id)).toEqual(["m-dune"]);
      const healthy = await lookupLibraryResourcesPartial(db, { q: "dune", limit: 6, domains: ["movie", "book"] });
      expect(healthy.unavailable).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });
});

import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { SeedContractStore } from "./seedContracts.js";

describe("adopted donor seed contract", () => {
  it("holds unknown donor obligations even if another path marks the contract satisfied", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const store = new SeedContractStore(ctx.handle.db);
      const id = await store.create(
        "adopted-grab",
        { minRatio: null, minSeedTimeSeconds: null, packMinSeedTimeSeconds: null },
        "migration-adoption"
      );
      await store.markSatisfied(id);
      expect(
        await store.isCleanupEligible(
          { id: "adopted-grab", status: "imported" },
          { ratio: 100, seedingTimeSeconds: 10_000_000 }
        )
      ).toEqual({
        eligible: false,
        reason:
          "donor seeding obligations are unknown — adopted source is held until explicit obligation review",
      });
    } finally {
      await ctx.cleanup();
    }
  });
});

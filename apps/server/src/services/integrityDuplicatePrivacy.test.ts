import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import { privateDuplicateEvidence, recordDuplicatePrivacy } from "./integrityDuplicatePrivacy.js";

describe.each(await testDialects())(
  "duplicate privacy correlation continuity [$name]",
  ({ create }) => {
    it("recognizes bounded actual request/job correlation field values without arbitrary string inference", async () => {
      const ctx = await create();
      const db = ctx.handle.db;
      try {
        await registerPrivacyCorrelation(db, "req-1", "adult");
        expect(await privateDuplicateEvidence(db, [], { correlationId: "req-1" })).toBe(true);
        expect(await privateDuplicateEvidence(db, [], { correlation_id: "req-1" })).toBe(true);
        expect(await privateDuplicateEvidence(db, [], { correlationId: "req-2" })).toBe(false);
        expect(await privateDuplicateEvidence(db, [], { reason: "req-1" })).toBe(false);
        expect(await privateDuplicateEvidence(db, [], { correlation: "req-1" })).toBe(false);
        expect(await privateDuplicateEvidence(db, [], { correlationId: "" })).toBe(false);
        expect(await privateDuplicateEvidence(db, [], { correlationId: "x".repeat(8193) })).toBe(
          true
        );
        const id = randomUUID();
        await recordDuplicatePrivacy(db, [], { id, correlationId: "req-1", plan: {} });
        expect(
          await db
            .selectFrom("privacy_correlations")
            .select("scope")
            .where("correlation_id", "=", id)
            .executeTakeFirst()
        ).toEqual({ scope: "adult" });
      } finally {
        await ctx.cleanup();
      }
    });
  }
);

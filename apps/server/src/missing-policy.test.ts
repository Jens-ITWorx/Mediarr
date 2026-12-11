import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./services/policy.js";

for (const dialect of await testDialects())
  describe(`duration/policy persistence [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
      await ensureDefaultPolicies(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("rejects a missing explicit assignment even when a usable default exists", async () => {
      const db = ctx.handle.db;
      expect((await loadDefaultPolicy(db)).allowedQualities.length).toBeGreaterThan(0);
      for (const id of [randomUUID(), ""]) {
        await expect(loadPolicyById(db, id)).rejects.toBeInstanceOf(AppError);
        await expect(loadPolicyById(db, id)).rejects.toMatchObject({
          code: ErrorCode.NOT_FOUND,
          statusCode: 404,
        });
      }
    });

    it("uses the default only for null or absent assignments and preserves an explicit profile", async () => {
      const db = ctx.handle.db;
      const defaultPolicy = await loadDefaultPolicy(db);
      await expect(loadPolicyById(db)).resolves.toEqual(defaultPolicy);
      await expect(loadPolicyById(db, null)).resolves.toEqual(defaultPolicy);
      const source = await db
        .selectFrom("quality_profiles")
        .selectAll()
        .where("id", "=", defaultPolicy.profileId)
        .executeTakeFirstOrThrow();
      const id = randomUUID();
      await db
        .insertInto("quality_profiles")
        .values({
          ...source,
          id,
          name: "Explicit restrictive profile",
          items: JSON.stringify(["DVD"]),
          cutoff: "DVD",
        })
        .execute();
      await expect(loadPolicyById(db, id)).resolves.toMatchObject({
        profileId: id,
        allowedQualities: ["DVD"],
      });
      // A later retry must not silently acquire under the permissive default after removal.
      await db.deleteFrom("quality_profiles").where("id", "=", id).execute();
      await expect(loadPolicyById(db, id)).rejects.toMatchObject({ code: ErrorCode.NOT_FOUND });
    });

    it("keeps malformed custom-format evidence for decision validation on valid and default profiles", async () => {
      const db = ctx.handle.db;
      const id = (await loadDefaultPolicy(db)).profileId;
      await db
        .insertInto("custom_formats")
        .values({
          id: randomUUID(),
          name: "Malformed retained rule",
          spec: "{broken",
          media_domains: null,
          trash_id: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      for (const assignment of [id, null]) {
        const policy = await loadPolicyById(db, assignment);
        expect(policy.formats).toHaveLength(1);
        expect(policy.formats[0]?.spec).toEqual({ invalidStoredJson: true });
      }
    });
  });

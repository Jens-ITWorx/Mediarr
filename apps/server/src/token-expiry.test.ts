import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import {
  DEFAULT_TOKEN_LIFETIME_DAYS,
  hashToken,
  issueToken,
  listTokens,
  validateToken,
} from "./services/tokens.js";

const dialects = await testDialects();

describe.each(dialects)("API token expiry [$name]", ({ create }) => {
  it("issues finite credentials and denies them at expiry without touching last-used", async () => {
    const { handle, cleanup } = await create();
    try {
      const userId = randomUUID();
      const createdAt = nowIso();
      await handle.db
        .insertInto("users")
        .values({
          id: userId,
          username: `token-admin-${randomUUID()}`,
          password_hash: "not-used",
          role: "admin",
          created_at: createdAt,
          updated_at: createdAt,
          disabled_at: null,
        })
        .execute();

      const issued = await issueToken(handle.db, {
        userId,
        name: "metrics",
        scopes: ["metrics"],
      });
      const lifetimeMs = new Date(issued.expiresAt).getTime() - new Date(createdAt).getTime();
      expect(lifetimeMs).toBeGreaterThanOrEqual(
        (DEFAULT_TOKEN_LIFETIME_DAYS * 24 * 60 * 60 - 2) * 1_000
      );
      expect(await validateToken(handle.db, issued.raw, "metrics")).not.toBeNull();

      await handle.db
        .updateTable("api_tokens")
        .set({ expires_at: new Date(Date.now() - 1_000).toISOString(), last_used_at: null })
        .where("token_hash", "=", hashToken(issued.raw))
        .execute();

      expect(await validateToken(handle.db, issued.raw, "metrics")).toBeNull();
      const row = await handle.db
        .selectFrom("api_tokens")
        .select("last_used_at")
        .where("token_hash", "=", hashToken(issued.raw))
        .executeTakeFirstOrThrow();
      expect(row.last_used_at).toBeNull();
      expect((await listTokens(handle.db))[0]).toMatchObject({ expired: true });
    } finally {
      await cleanup();
    }
  });

  it("fails closed for missing expiry evidence and rejects excessive lifetimes", async () => {
    const { handle, cleanup } = await create();
    try {
      const userId = randomUUID();
      const createdAt = nowIso();
      await handle.db
        .insertInto("users")
        .values({
          id: userId,
          username: `token-admin-${randomUUID()}`,
          password_hash: "not-used",
          role: "admin",
          created_at: createdAt,
          updated_at: createdAt,
          disabled_at: null,
        })
        .execute();
      await handle.db
        .insertInto("api_tokens")
        .values({
          id: randomUUID(),
          user_id: userId,
          name: "corrupt-legacy-token",
          token_hash: hashToken("legacy-secret"),
          scopes: JSON.stringify(["metrics"]),
          created_at: createdAt,
          expires_at: null,
          last_used_at: null,
          revoked_at: null,
        })
        .execute();

      expect(await validateToken(handle.db, "legacy-secret", "metrics")).toBeNull();
      await handle.db
        .updateTable("api_tokens")
        .set({ expires_at: "not-an-iso-timestamp", scopes: "not-json" })
        .where("token_hash", "=", hashToken("legacy-secret"))
        .execute();
      expect(await validateToken(handle.db, "legacy-secret", "metrics")).toBeNull();
      expect((await listTokens(handle.db))[0]).toMatchObject({ expired: true, scopes: [] });
      await expect(
        issueToken(handle.db, {
          userId,
          name: "too-long",
          scopes: ["metrics"],
          expiresInDays: 366,
        })
      ).rejects.toThrow(/1 through 365/);
    } finally {
      await cleanup();
    }
  });
});

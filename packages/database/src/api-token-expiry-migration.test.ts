import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { down, LEGACY_TOKEN_LIFETIME_DAYS, up } from "./migrations/0054_api_token_expiry.js";
import { testDialects } from "./testing.js";

const dialects = await testDialects();

describe.each(dialects)("API token expiry migration [$name]", ({ create }) => {
  it("backfills a finite lifetime for credentials issued before migration 0054", async () => {
    const { handle, cleanup } = await create();
    try {
      await down(handle.db);
      const userId = randomUUID();
      const tokenId = randomUUID();
      const createdAt = nowIso();
      await handle.db
        .insertInto("users")
        .values({
          id: userId,
          username: `legacy-token-${randomUUID()}`,
          password_hash: "not-used",
          role: "admin",
          created_at: createdAt,
          updated_at: createdAt,
          disabled_at: null,
        })
        .execute();
      await sql`
        insert into api_tokens
          (id, user_id, name, token_hash, scopes, created_at, last_used_at, revoked_at)
        values
          (${tokenId}, ${userId}, 'legacy', ${"f".repeat(64)}, '["metrics"]', ${createdAt}, null, null)
      `.execute(handle.db);

      await up(handle.db);

      const token = await handle.db
        .selectFrom("api_tokens")
        .select("expires_at")
        .where("id", "=", tokenId)
        .executeTakeFirstOrThrow();
      expect(token.expires_at).not.toBeNull();
      expect(new Date(token.expires_at!).getTime() - new Date(createdAt).getTime()).toBe(
        LEGACY_TOKEN_LIFETIME_DAYS * 24 * 60 * 60 * 1_000
      );
    } finally {
      await cleanup();
    }
  });
});

import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import {
  CALENDAR_TOKEN_LIFETIME_DAYS,
  up,
} from "./migrations/0057_calendar_feed_token_expiry_repair.js";
import { testDialects } from "./testing.js";

const dialects = await testDialects();

describe.each(dialects)("calendar token expiry repair [$name]", ({ create }) => {
  it("bounds missing expiry without extending corrupt creation evidence", async () => {
    const { handle, cleanup } = await create();
    try {
      const userId = randomUUID();
      const createdAt = "2026-01-01T00:00:00.000Z";
      const preservedExpiry = "2026-02-01T00:00:00.000Z";
      await handle.db
        .insertInto("users")
        .values({
          id: userId,
          username: `calendar-repair-${randomUUID()}`,
          password_hash: "not-used",
          role: "admin",
          created_at: nowIso(),
          updated_at: nowIso(),
          disabled_at: null,
        })
        .execute();
      await handle.db
        .insertInto("api_tokens")
        .values([
          {
            id: randomUUID(), user_id: userId, name: "valid-created-at",
            token_hash: "a".repeat(64), scopes: '["calendar-feed"]', created_at: createdAt,
            expires_at: null, last_used_at: null, revoked_at: null,
          },
          {
            id: randomUUID(), user_id: userId, name: "corrupt-created-at",
            token_hash: "b".repeat(64), scopes: '["calendar-feed"]', created_at: "not-a-date",
            expires_at: null, last_used_at: null, revoked_at: null,
          },
          {
            id: randomUUID(), user_id: userId, name: "already-finite",
            token_hash: "c".repeat(64), scopes: '["calendar-feed"]', created_at: createdAt,
            expires_at: preservedExpiry, last_used_at: null, revoked_at: null,
          },
        ])
        .execute();

      const before = Date.now();
      await up(handle.db);
      const after = Date.now();
      const rows = await handle.db
        .selectFrom("api_tokens")
        .select(["name", "expires_at"])
        .where("user_id", "=", userId)
        .execute();
      const byName = new Map(rows.map((row) => [row.name, row.expires_at]));
      expect(
        new Date(byName.get("valid-created-at")!).getTime() - new Date(createdAt).getTime()
      ).toBe(CALENDAR_TOKEN_LIFETIME_DAYS * 24 * 60 * 60 * 1_000);
      const corruptExpiry = new Date(byName.get("corrupt-created-at")!).getTime();
      expect(corruptExpiry).toBeGreaterThanOrEqual(before);
      expect(corruptExpiry).toBeLessThanOrEqual(after);
      expect(byName.get("already-finite")).toBe(preservedExpiry);
    } finally {
      await cleanup();
    }
  });
});

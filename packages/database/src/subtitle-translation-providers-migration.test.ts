import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { down as downSubtitleTranslationProviders } from "./migrations/0074_subtitle_translation_providers.js";
import { testDialects } from "./testing.js";

describe.each(await testDialects())(
  "subtitle translation provider migration [$name]",
  ({ create }) => {
    it("persists provider health state and rolls the dedicated table back cleanly", async () => {
      const { handle, cleanup } = await create();
      try {
        const now = nowIso();
        const id = randomUUID();
        await handle.db
          .insertInto("subtitle_translation_providers")
          .values({
            id,
            name: "Fixture LibreTranslate",
            kind: "libretranslate",
            config_revision: randomUUID(),
            settings: '{"baseUrl":"https://translate.example.test"}',
            enabled: 1,
            priority: 12,
            last_health: '{"ok":true}',
            last_health_at: now,
            last_success_at: now,
            last_failure_at: null,
            last_error: null,
            consecutive_failures: 0,
            created_at: now,
            updated_at: now,
          })
          .execute();
        const row = await handle.db
          .selectFrom("subtitle_translation_providers")
          .select(["enabled", "priority", "last_health"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        expect(row).toMatchObject({ enabled: 1, priority: 12, last_health: '{"ok":true}' });

        await downSubtitleTranslationProviders(handle.db);
        await expect(
          handle.db.selectFrom("subtitle_translation_providers").select("id").execute()
        ).rejects.toThrow();
      } finally {
        await cleanup();
      }
    });
  }
);

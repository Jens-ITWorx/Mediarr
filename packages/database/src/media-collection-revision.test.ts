import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso, sql } from "./index.js";
import { down as downMediaCollectionRevision } from "./migrations/0073_media_collection_revision.js";
import { testDialects } from "./testing.js";

describe.each(await testDialects())("media collection revision migration [$name]", ({ create }) => {
  it("initializes a durable revision and rolls the column back cleanly", async () => {
    const { handle, cleanup } = await create();
    try {
      const id = randomUUID();
      const now = nowIso();
      await handle.db
        .insertInto("media_identities")
        .values({ id, kind: "collection", created_at: now, updated_at: now })
        .execute();
      // Use SQL here so omitting the column proves the migration's physical default, not an
      // application-level value in Kysely's generated types.
      await sql`
        insert into media_collections (
          identity_id, domain, title, sort_title, description, provider, external_ref,
          monitored, monitor_mode, policy, created_at, updated_at, deleted_at, deleted_by,
          last_refresh_at, last_refresh_error
        ) values (
          ${id}, ${"movie"}, ${"Revision fixture"}, ${"revision fixture"}, ${null}, ${null}, ${null},
          ${0}, ${"all"}, ${"{}"}, ${now}, ${now}, ${null}, ${null}, ${null}, ${null}
        )
      `.execute(handle.db);
      const row = await handle.db
        .selectFrom("media_collections")
        .select("revision")
        .where("identity_id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row.revision).toBe(0);

      await downMediaCollectionRevision(handle.db);
      await expect(
        handle.db.selectFrom("media_collections").select("revision").execute()
      ).rejects.toThrow();
    } finally {
      await cleanup();
    }
  });
});

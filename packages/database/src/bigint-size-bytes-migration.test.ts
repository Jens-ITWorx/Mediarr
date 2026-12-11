import { describe, expect, it } from "vitest";
import { sql } from "kysely";
import { testDialects } from "./testing.js";

const dialects = await testDialects();

describe.each(dialects)("ownership byte columns hold real media sizes [$name]", ({ create }) => {
  it("stores a 5 GiB size_bytes without overflow in physical_files and torrent_content", async () => {
    const ctx = await create();
    try {
      const fiveGiB = 5 * 1024 ** 3; // 5_368_709_120 — far beyond a 4-byte integer
      const now = "2026-09-02T00:00:00.000Z";
      await ctx.handle.db
        .insertInto("physical_files")
        .values({
          id: "pf-large",
          device_id: "dev-1",
          inode: "inode-1",
          size_bytes: fiveGiB,
          link_count: 1,
          sample_hash: null,
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
      await ctx.handle.db
        .insertInto("owned_torrents")
        .values({
          id: "client:hash",
          client_id: "client",
          hash: "hash",
          name: "big-remux",
          save_path: "/dl",
          category: null,
          tags: null,
          state: "seeding",
          progress: 1,
          tracker: null,
          ratio: 1,
          seed_time_seconds: 0,
          seed_contract: null,
          mediarr_ref: null,
          missing: 0,
          last_seen_at: now,
        })
        .execute();
      await ctx.handle.db
        .insertInto("torrent_content")
        .values({
          id: "tc-large",
          torrent_id: "client:hash",
          rel_path: "big.mkv",
          abs_path: "/dl/big.mkv",
          size_bytes: fiveGiB,
          physical_file_id: "pf-large",
          missing: 0,
        })
        .execute();

      const rows = await sql<{ size_bytes: number | string | bigint }>`
        select size_bytes from physical_files where id = 'pf-large'
        union all
        select size_bytes from torrent_content where id = 'tc-large'
      `.execute(ctx.handle.db);
      expect(rows.rows).toHaveLength(2);
      for (const row of rows.rows) {
        expect(Number(row.size_bytes)).toBe(fiveGiB);
      }
    } finally {
      await ctx.cleanup();
    }
  });
});

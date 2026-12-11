import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository } from "@mediarr/domain";
import { listWanted } from "./services/wanted.js";
it("binds game release status to the current reviewed IGDB identity, keeping missing/stale provider evidence unknown", async () => {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  try {
    await db.insertInto("game_platforms").values({ id: "pc", name: "PC", maker: null }).execute();
    async function seed(title: string, releaseDate: string | null) {
      const id = await new IdentityRepository(db).create("game"), providerId = randomUUID(), at = nowIso();
      await db.insertInto("games").values({ identity_id: id, title, platform_id: "pc", monitored: 1 }).execute();
      await db.insertInto("external_aliases").values({ id: randomUUID(), identity_id: id, provider: "igdb", namespace: "game", value: providerId, confidence: 1, verified_at: at, created_at: at }).execute();
      await db.insertInto("metadata_fields").values({ identity_id: id, field: "igdbInfo", value: JSON.stringify({ summary: null, genres: [], developers: [], year: null, releaseDate }), source_provider: "igdb", source_id: providerId, fetched_at: at, confidence: 1, locked: 0, locked_at: null, stale: 0 }).execute();
      return id;
    }
    const upcoming = await seed("Upcoming", "2031-01-01T00:00:00Z"), released = await seed("Released", "2020-01-01T00:00:00Z"), unknown = await seed("Unknown", null);
    const read = () => listWanted(db, { state: "missing", domain: "game" }, new Date("2030-01-01T00:00:00Z"));
    const first = await read();
    expect(first.items.find(item => item.id === upcoming)).toMatchObject({ resourceRef: null, gameRelease: { status: "upcoming", date: "2031-01-01T00:00:00Z" } });
    expect(first.items.find(item => item.id === released)?.gameRelease?.status).toBe("released");
    expect(first.items.find(item => item.id === unknown)?.gameRelease).toEqual({ status: "unknown", date: null });
    await db.updateTable("metadata_fields").set({ source_id: "other-provider-item" }).where("identity_id", "=", upcoming).execute();
    await db.updateTable("metadata_fields").set({ stale: 1 }).where("identity_id", "=", released).execute();
    const changed = await read();
    expect(changed.items.every(item => item.gameRelease?.status === "unknown")).toBe(true);
    expect(changed.items.every(item => item.resourceRef === null)).toBe(true);
  } finally { await ctx.cleanup(); }
});

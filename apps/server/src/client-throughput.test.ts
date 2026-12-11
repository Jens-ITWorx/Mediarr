import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { ClientJob } from "@mediarr/download-clients";
import { recordThroughputSample, throughputSamples } from "./services/downloadObservation.js";

describe("VI011 client throughput samples", () => {
  let ctx: TestDbContext;
  afterEach(async () => ctx?.cleanup());

  it("records the summed reported speed per pass, null when unreported, and prunes after an hour", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await db
      .insertInto("download_clients")
      .values({
        id: "qb",
        name: "qb",
        kind: "qbittorrent",
        enabled: 1,
        priority: 0,
        host: "fixture.invalid",
        port: 1,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const job = (speed: number | undefined) => ({ downloadSpeedBytesPerSecond: speed }) as unknown as ClientJob;
    const base = Date.parse("2026-11-10T20:00:00.000Z");
    const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString();
    await recordThroughputSample(db, "qb", [job(1000), job(500)], at(0));
    await recordThroughputSample(db, "qb", [job(undefined)], at(2));
    await recordThroughputSample(db, "qb", [job(0)], at(70));
    const recent = await throughputSamples(db, ["qb"], 15 * 60_000, base + 72 * 60_000);
    expect(recent.get("qb")).toEqual([{ at: at(70), bps: 0 }]);
    // the first two samples fell outside the one-hour keep window and were pruned
    const all = await db.selectFrom("download_client_throughput_samples").selectAll().execute();
    expect(all).toHaveLength(1);
  });

  it("keeps a null sample when no job reports a speed", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await db
      .insertInto("download_clients")
      .values({
        id: "sab",
        name: "sab",
        kind: "sabnzbd",
        enabled: 1,
        priority: 0,
        host: "fixture.invalid",
        port: 1,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: "{}",
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const now = new Date().toISOString();
    await recordThroughputSample(db, "sab", [], now);
    expect((await throughputSamples(db, ["sab"])).get("sab")).toEqual([{ at: now, bps: null }]);
  });
});

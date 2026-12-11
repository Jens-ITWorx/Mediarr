import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { readMediaServerScans, timedScan } from "./services/mediaServerScans.js";

/** ST079: the last targeted (or full) media-server scan is recorded with time, duration and outcome. */
describe("media server scan record", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("keeps the latest scan per integration with its target", async () => {
    const db = ctx.handle.db;
    await timedScan(db, "plex-1", "targeted", async () => ({ target: "section Movies" }), (r) => r.target);
    await timedScan(db, "plex-1", "full", async () => undefined, () => null);
    await timedScan(db, "jf-1", "targeted", async () => ({ target: "/media/tv/Show" }), (r) => r.target);
    const scans = await readMediaServerScans(db);
    expect(scans.get("plex-1")).toMatchObject({ kind: "full", target: null, ok: true });
    expect(scans.get("jf-1")).toMatchObject({ kind: "targeted", target: "/media/tv/Show", ok: true });
    expect(scans.get("jf-1")!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("records a failed request and still throws it", async () => {
    const db = ctx.handle.db;
    await expect(
      timedScan(db, "plex-2", "targeted", async () => {
        throw new Error("no matching section");
      }, () => null)
    ).rejects.toThrow("no matching section");
    expect((await readMediaServerScans(db)).get("plex-2")).toMatchObject({ kind: "targeted", ok: false });
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ensureDefaultPolicies, loadPolicyById } from "./policy.js";
import { slotCutoffEvidence } from "./slotCutoff.js";

let ctx: TestDbContext;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  await ensureDefaultPolicies(ctx.handle.db);
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("slot cutoff evidence (FS067)", () => {
  it("reports the cutoff and whether the current quality meets it", async () => {
    const db = ctx.handle.db;
    const policy = await loadPolicyById(db, null);
    const met = await slotCutoffEvidence(db, null, policy.cutoff, "/m/Film.mkv");
    expect(met).toEqual({ quality: policy.cutoff, met: true, upgradesAllowed: policy.upgradesAllowed });
    const below = await slotCutoffEvidence(db, null, "SDTV", "/m/Film.mkv");
    expect(below).toMatchObject({ quality: policy.cutoff, met: false });
  });

  it("parses the filename when no import quality was recorded, and gives null when unknown", async () => {
    const db = ctx.handle.db;
    expect(await slotCutoffEvidence(db, null, null, "/m/Film.2020.480p.DVDRip.mkv")).toMatchObject({
      met: false,
    });
    expect(await slotCutoffEvidence(db, null, null, "/m/no-quality-here.bin")).toBeNull();
    expect(await slotCutoffEvidence(db, "missing-profile", "SDTV", "/m/Film.mkv")).toBeNull();
  });
});

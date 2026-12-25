import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { RommPlatform, RommScanOutcome } from "@mediarr/integrations";
import { handOverToRomm, readRommHandoffs, recordRommHandoff } from "./services/rommHandoff.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

const fakeRomm = (platforms: RommPlatform[], outcome: RommScanOutcome | Error) => {
  const scans: number[][] = [];
  return {
    scans,
    client: {
      platforms: async () => platforms,
      scanPlatforms: async (ids: number[]) => {
        scans.push(ids);
        if (outcome instanceof Error) throw outcome;
        return outcome;
      },
    },
  };
};

it("asks RomM to rescan only the platforms it knows by folder name, ignoring case", async () => {
  const romm = fakeRomm(
    [
      { id: 3, fsSlug: "ps1", name: "PlayStation" },
      { id: 7, fsSlug: "gba", name: "Game Boy Advance" },
      { id: 9, fsSlug: "snes", name: "Super Nintendo" },
    ],
    { state: "started", taskId: "job-1" }
  );
  const handoff = await handOverToRomm(romm.client, ["PS1", "GBA", "N64", "PS1"]);
  expect(romm.scans).toEqual([[7, 3]]);
  expect(handoff).toMatchObject({ state: "started", platforms: ["gba", "ps1"], unmatched: ["N64"], taskId: "job-1", detail: null });
});

it("does not ask for any scan when RomM knows none of the platforms", async () => {
  const romm = fakeRomm([{ id: 1, fsSlug: "nes", name: "NES" }], { state: "started", taskId: null });
  expect(await handOverToRomm(romm.client, ["PS2"])).toMatchObject({ state: "no-matching-platform", unmatched: ["PS2"] });
  expect(romm.scans).toEqual([]);
});

it("records RomM's answer, including a busy scanner, an old version and a failure", async () => {
  const known = [{ id: 1, fsSlug: "nes", name: "NES" }];
  expect((await handOverToRomm(fakeRomm(known, { state: "busy" }).client, ["NES"])).state).toBe("busy");
  expect((await handOverToRomm(fakeRomm(known, { state: "unsupported" }).client, ["NES"])).state).toBe("unsupported");
  const failed = await handOverToRomm(fakeRomm(known, new Error("HTTP 500 from http://romm.local/api/tasks/scan")).client, ["NES"]);
  expect(failed).toMatchObject({ state: "failed", platforms: [] });
  expect(failed.detail).toContain("HTTP 500");
  await recordRommHandoff(ctx.handle.db, "romm-1", failed);
  await recordRommHandoff(ctx.handle.db, "romm-1", { ...failed, state: "started" });
  expect((await readRommHandoffs(ctx.handle.db)).get("romm-1")).toMatchObject({ state: "started" });
});

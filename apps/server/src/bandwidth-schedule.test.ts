import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import type { DownloadClientAdapter, TransferLimits } from "@mediarr/download-clients";
import {
  activeTransferLimits,
  applyBandwidthSchedules,
  readAppliedLimits,
  sameLimits,
  saveBandwidthSchedule,
} from "./services/bandwidthSchedule.js";

const at = (hhmm: string) => {
  const date = new Date(2026, 9, 23, Number(hhmm.slice(0, 2)), Number(hhmm.slice(3)));
  return date;
};
const schedule = {
  version: 1 as const,
  windows: [
    { start: "08:00", end: "18:00", downloadKiBps: 1024, uploadKiBps: 256 },
    { start: "23:00", end: "02:00", downloadKiBps: null, uploadKiBps: 64 },
  ],
};

describe("bandwidth windows", () => {
  it("applies the first window containing the local time, unlimited outside", () => {
    expect(activeTransferLimits(schedule, at("09:30"))).toEqual({
      downloadBytesPerSecond: 1024 * 1024,
      uploadBytesPerSecond: 256 * 1024,
    });
    expect(activeTransferLimits(schedule, at("18:00"))).toEqual({
      downloadBytesPerSecond: null,
      uploadBytesPerSecond: null,
    });
  });

  it("handles windows crossing midnight", () => {
    expect(activeTransferLimits(schedule, at("01:15")).uploadBytesPerSecond).toBe(64 * 1024);
    expect(activeTransferLimits(schedule, at("23:00")).downloadBytesPerSecond).toBeNull();
    expect(activeTransferLimits(schedule, at("02:00")).uploadBytesPerSecond).toBeNull();
  });

  it("ST060: a window with weekdays only starts on those days; its overnight tail follows its start day", () => {
    // 2026-10-23 is a Friday (5)
    const week = {
      version: 1 as const,
      windows: [
        { start: "19:00", end: "23:00", downloadKiBps: 500, uploadKiBps: null, days: [1, 2, 3, 4, 5] },
        { start: "22:00", end: "02:00", downloadKiBps: 100, uploadKiBps: null, days: [4] },
      ],
    };
    expect(activeTransferLimits(week, at("20:00")).downloadBytesPerSecond).toBe(500 * 1024);
    const saturday = new Date(2026, 9, 24, 20, 0);
    expect(activeTransferLimits(week, saturday).downloadBytesPerSecond).toBeNull();
    // Thursday's overnight window still applies early on Friday, not on Saturday morning
    expect(activeTransferLimits(week, at("01:00")).downloadBytesPerSecond).toBe(100 * 1024);
    expect(activeTransferLimits(week, new Date(2026, 9, 24, 1, 0)).downloadBytesPerSecond).toBeNull();
  });

  it("only treats identical limits as already applied", () => {
    const limits = { downloadBytesPerSecond: 1, uploadBytesPerSecond: null };
    expect(sameLimits(null, limits)).toBe(false);
    expect(sameLimits({ ...limits }, limits)).toBe(true);
    expect(sameLimits({ downloadBytesPerSecond: 2, uploadBytesPerSecond: null }, limits)).toBe(
      false
    );
  });
});

describe("bandwidth pass", () => {
  let ctx: TestDbContext;
  afterEach(async () => ctx?.cleanup());

  const client = async (id: string, kind: string) =>
    ctx.handle.db
      .insertInto("download_clients")
      .values({
        id,
        name: id,
        kind,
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
  const adapter = (calls: { id: string; limits: TransferLimits }[], fail = false) =>
    ({
      capabilities: { supportsTransferLimits: true },
      setTransferLimits: async (_cap: unknown, config: { id: string }, limits: TransferLimits) => {
        if (fail) throw new Error("client unreachable");
        calls.push({ id: config.id, limits });
      },
    }) as unknown as DownloadClientAdapter;
  const always = async () => undefined;
  const noon = new Date(2026, 9, 23, 12, 0);

  it("never touches unscheduled clients, isolates failures, withholds when denied, lifts once when cleared", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await client("unscheduled", "fake");
    await client("broken", "broken");
    await client("good", "fake");
    await client("gone", "removed-kind");
    const window = { start: "08:00", end: "18:00", downloadKiBps: 100, uploadKiBps: null };
    await saveBandwidthSchedule(db, "broken", { version: 1, windows: [window] }, always);
    await saveBandwidthSchedule(db, "good", { version: 1, windows: [window] }, always);
    const calls: { id: string; limits: TransferLimits }[] = [];
    const deps = (authorized: boolean) => ({
      db,
      adapterFor: (kind: string) =>
        kind === "fake" ? adapter(calls) : kind === "broken" ? adapter(calls, true) : null,
      authorize: async () =>
        authorized ? await mintTestCapability("EXTERNAL_MUTATION", "test") : null,
      configFor: (row: { id: string }) => ({ id: row.id }) as never,
      now: noon,
    });

    const denied = await applyBandwidthSchedules(deps(false));
    expect(denied).toMatchObject({ applied: 0, skipped: expect.any(String) });
    expect(calls).toEqual([]);
    expect(await readAppliedLimits(db, "good")).toBeNull();

    const result = await applyBandwidthSchedules(deps(true));
    expect(result).toEqual({ applied: 1, failed: ["broken"] });
    expect(calls).toEqual([
      { id: "good", limits: { downloadBytesPerSecond: 100 * 1024, uploadBytesPerSecond: null } },
    ]);
    // Unchanged window: nothing is pushed again.
    expect((await applyBandwidthSchedules(deps(true))).applied).toBe(0);

    // Clearing the schedule lifts the limits exactly once.
    await saveBandwidthSchedule(db, "good", { version: 1, windows: [] }, always);
    expect((await applyBandwidthSchedules(deps(true))).applied).toBe(1);
    expect(calls.at(-1)?.limits).toEqual({
      downloadBytesPerSecond: null,
      uploadBytesPerSecond: null,
    });
    expect((await applyBandwidthSchedules(deps(true))).applied).toBe(0);
  });

  it("rejects limits beyond what the client can store", async () => {
    ctx = await createSqliteTestDb();
    await expect(
      saveBandwidthSchedule(
        ctx.handle.db,
        "x",
        {
          version: 1,
          windows: [{ start: "01:00", end: "02:00", downloadKiBps: 3_000_000, uploadKiBps: null }],
        },
        always
      )
    ).rejects.toThrow();
  });
});

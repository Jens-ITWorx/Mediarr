import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { ImportExecutor, planImport, type ImportPlan, type VolumeReservation } from "./index.js";
import { testWriteAuthorizer } from "./testing.js";

/**
 * V3-H11 — durable multi-filesystem reservations keyed on the FILESYSTEM (device_id), materialized as
 * an ATOMIC set. A plan touching several filesystems books one row per device in ONE transaction;
 * any device lacking capacity fails the WHOLE set (no partial), a crash mid-set rolls everything back,
 * and a resume whose stored set does not exactly equal the planned set fails closed
 * (RESERVATION_SET_INCOMPLETE). `freeBytesFn` is injected for deterministic capacity without real mounts.
 */
const FS = { a: "/vol/a", b: "/vol/b", c: "/vol/c" };
const DEV = { [FS.a]: "d1", [FS.b]: "d2", [FS.c]: "d3" } as Record<string, string>;

function planWith(reservations: VolumeReservation[]): ImportPlan {
  return {
    id: randomUUID(),
    correlationId: randomUUID(),
    files: [],
    collisions: [],
    requiredBytes: reservations.reduce((n, r) => n + r.bytes, 0),
    targetVolumeRoot: reservations[0]?.volumeRoot ?? FS.a,
    volumeReservations: reservations,
    minFreeBytes: 0,
    preserveSource: false,
    permissions: { mode: null },
    warnings: [],
  };
}

for (const dialect of await testDialects()) {
  describe(`multi-filesystem atomic reservation [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    const exec = (free: Record<string, number>, extra?: object) =>
      new ImportExecutor(ctx.handle.db, { authorizeWrite: testWriteAuthorizer(),  freeBytesFn: async (v) => free[v] ?? 1_000_000_000, dialect: dialect.name, ...extra });

    async function liveSumForDevice(deviceId: string): Promise<number> {
      const row = await ctx.handle.db.selectFrom("space_reservations").select((eb) => eb.fn.sum<number>("bytes").as("t")).where("device_id", "=", deviceId).where("released_at", "is", null).executeTakeFirstOrThrow();
      return Number(row.t ?? 0);
    }
    const bookInFlight = (planId: string, v: VolumeReservation) =>
      ctx.handle.db.insertInto("space_reservations").values({ id: randomUUID(), plan_id: planId, device_id: v.deviceId, volume_root: v.volumeRoot, bytes: v.bytes, created_at: new Date().toISOString(), released_at: null }).execute();

    it("books one reservation row per filesystem, keyed by device", async () => {
      const planD = planWith([{ deviceId: DEV[FS.a]!, volumeRoot: FS.a, bytes: 200 }, { deviceId: DEV[FS.b]!, volumeRoot: FS.b, bytes: 200 }]);
      const report = await (async () => { const e = exec({ [FS.a]: 1_000_000, [FS.b]: 1_000_000 }); await e.createPlan(planD); return e.execute(planD.id); })();
      expect(report.status).toBe("completed");
      const rows = await ctx.handle.db.selectFrom("space_reservations").selectAll().where("plan_id", "=", planD.id).execute();
      expect(new Set(rows.map((r) => r.device_id))).toEqual(new Set(["d1", "d2"]));
    });

    it("shared filesystem sums across plans; an overcommit on ONE device fails the whole plan (all-or-nothing)", async () => {
      const planA = planWith([{ deviceId: DEV[FS.b]!, volumeRoot: FS.b, bytes: 800 }]);
      await bookInFlight(planA.id, planA.volumeReservations[0]!); // A holds 800 on d2

      const planB = planWith([{ deviceId: DEV[FS.b]!, volumeRoot: FS.b, bytes: 300 }, { deviceId: DEV[FS.c]!, volumeRoot: FS.c, bytes: 100 }]);
      const e = exec({ [FS.b]: 1000, [FS.c]: 1_000_000 });
      await e.createPlan(planB);
      const report = await e.execute(planB.id);
      expect(report.status).toBe("failed"); // 800+300 overcommits d2's 1000
      expect(report.reason).toContain("insufficient");
      // B booked NOTHING (whole set rolled back) — A's 800 remains, d3 untouched
      expect(await liveSumForDevice("d2")).toBe(800);
      expect(await liveSumForDevice("d3")).toBe(0);
      expect(await ctx.handle.db.selectFrom("space_reservations").selectAll().where("plan_id", "=", planB.id).where("released_at", "is", null).execute()).toHaveLength(0);
    });

    it("an unrelated filesystem is not blocked by another device's pressure", async () => {
      await bookInFlight(randomUUID(), { deviceId: DEV[FS.b]!, volumeRoot: FS.b, bytes: 10_000 });
      const planC = planWith([{ deviceId: DEV[FS.c]!, volumeRoot: FS.c, bytes: 500 }]);
      const e = exec({ [FS.b]: 1, [FS.c]: 1_000_000 });
      await e.createPlan(planC);
      expect((await e.execute(planC.id)).status).toBe("completed");
    });

    it("V4-F13: a crash mid-set rolls back the ENTIRE reservation set (no partial survives)", async () => {
      const planX = planWith([{ deviceId: DEV[FS.a]!, volumeRoot: FS.a, bytes: 100 }, { deviceId: DEV[FS.b]!, volumeRoot: FS.b, bytes: 100 }, { deviceId: DEV[FS.c]!, volumeRoot: FS.c, bytes: 100 }]);
      // fail AFTER the first device row is inserted, inside the reservation transaction
      const e = exec({ [FS.a]: 1_000_000, [FS.b]: 1_000_000, [FS.c]: 1_000_000 }, { reservationFailpoint: { afterDeviceIndex: 0 } });
      await e.createPlan(planX);
      await expect(e.execute(planX.id)).rejects.toThrow(/reservation-failpoint/);
      // the transaction rolled back — ZERO reservation rows for the plan, not one
      const rows = await ctx.handle.db.selectFrom("space_reservations").selectAll().where("plan_id", "=", planX.id).execute();
      expect(rows).toHaveLength(0);
    });

    it("resume validation: a partial stored set (missing a device) fails closed as RESERVATION_SET_INCOMPLETE", async () => {
      const planY = planWith([{ deviceId: DEV[FS.a]!, volumeRoot: FS.a, bytes: 100 }, { deviceId: DEV[FS.b]!, volumeRoot: FS.b, bytes: 100 }]);
      // simulate a prior interrupted attempt that only booked ONE of the two devices
      await bookInFlight(planY.id, planY.volumeReservations[0]!);
      const e = exec({ [FS.a]: 1_000_000, [FS.b]: 1_000_000 });
      await e.createPlan(planY);
      const report = await e.execute(planY.id);
      expect(report.status).toBe("failed");
      expect(report.reason).toBe("RESERVATION_SET_INCOMPLETE");
      // the partial row was cleared (released) — never proceed on it
      expect(await ctx.handle.db.selectFrom("space_reservations").selectAll().where("plan_id", "=", planY.id).where("released_at", "is", null).execute()).toHaveLength(0);
    });

    it("V4-F14: two concurrent plans on the same device cannot BOTH be admitted past capacity", async () => {
      // Real ~3 MB copies so the WINNER holds its reservation while the loser runs its capacity check
      // (an instant no-op plan would release too fast to observe the race). Pre-book leaves room for
      // exactly ONE more 3 MB reservation; the advisory-locked check+insert must serialize them.
      const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-h11c-"));
      mkdirSync(path.join(tmp, "src"), { recursive: true });
      mkdirSync(path.join(tmp, "lib"), { recursive: true });
      const MB = 1024 * 1024;
      const mkPlan = async (n: number): Promise<ImportPlan> => {
        const src = path.join(tmp, "src", `f${n}.mkv`);
        writeFileSync(src, Buffer.alloc(3 * MB, 1));
        // force COPY (reserves bytes) via preserveSource + no hardlink/reflink/move
        return planImport({ files: [{ sourcePath: src, targetPath: path.join(tmp, "lib", `f${n}.mkv`), role: "media" }], policy: { preferHardlink: false, allowReflink: false, allowMove: false }, preserveSource: true });
      };
      const p1 = await mkPlan(1);
      const p2 = await mkPlan(2);
      const dev = p1.volumeReservations[0]!.deviceId;
      // pre-book so free (7 MB) admits only ONE more 3 MB reservation (2 in-flight would be 6+? no):
      // in-flight 2 MB + one 3 MB = 5 MB < 7 MB ok; + a second 3 MB = 8 MB > 7 MB → only one fits.
      await bookInFlight(randomUUID(), { deviceId: dev, volumeRoot: p1.volumeReservations[0]!.volumeRoot, bytes: 2 * MB });
      const free = { [p1.volumeReservations[0]!.volumeRoot]: 7 * MB };
      const e1 = exec(free);
      const e2 = exec(free);
      await e1.createPlan(p1);
      await e2.createPlan(p2);
      const [r1, r2] = await Promise.all([e1.execute(p1.id), e2.execute(p2.id)]);
      const completed = [r1, r2].filter((r) => r.status === "completed").length;
      const failed = [r1, r2].filter((r) => r.status === "failed").length;
      expect(completed).toBe(1); // exactly one admitted — never both
      expect(failed).toBe(1);
      expect([r1, r2].find((r) => r.status === "failed")!.reason).toContain("insufficient");
      rmSync(tmp, { recursive: true, force: true });
    }, 20000);

    it("completion releases every reservation row the plan booked", async () => {
      const planD = planWith([{ deviceId: DEV[FS.a]!, volumeRoot: FS.a, bytes: 200 }, { deviceId: DEV[FS.b]!, volumeRoot: FS.b, bytes: 200 }]);
      const e = exec({ [FS.a]: 1_000_000, [FS.b]: 1_000_000 });
      await e.createPlan(planD);
      expect((await e.execute(planD.id)).status).toBe("completed");
      expect(await liveSumForDevice("d1")).toBe(0);
      expect(await liveSumForDevice("d2")).toBe(0);
    });
  });
}

import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fsp, { link, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ImportExecutor, planImport } from "./index.js";
import {
  partialPathFor,
  placePartial,
  PlacementTargetOccupiedError,
  reflink,
  ReflinkUnsupportedError,
  verifiedCrossDeviceMove,
} from "./fsops.js";
import { testWriteAuthorizer } from "./testing.js";

// S1 (CODE_AUDIT_2026-10-29) — collision detection runs only at plan time. A file that appears at
// the target between planning and placement must become review work and stay byte-identical.
describe("S1 no-replace placement", () => {
  let db: TestDbContext;
  let tmp: string;

  beforeEach(async () => {
    db = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-no-replace-"));
  });

  afterEach(async () => {
    await db.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("partial-mode place refuses an occupant that appeared after planning", async () => {
    const source = path.join(tmp, "download", "Movie.mkv");
    const target = path.join(tmp, "library", "Movie (2020)", "Movie (2020).mkv");
    await mkdir(path.dirname(source), { recursive: true });
    writeFileSync(source, "synthetic-release-bytes");

    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
    });
    expect(plan.collisions).toEqual([]);
    expect(plan.files[0]!.strategy).toBe("copy");

    const executor = new ImportExecutor(db.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await executor.createPlan(plan);

    // The occupant appears after planning (operator copy, another tool, a media server ...).
    await mkdir(path.dirname(target), { recursive: true });
    writeFileSync(target, "operator-owned-occupant");
    const before = lstatSync(target, { bigint: true });

    const report = await executor.execute(plan.id);
    expect(report.status).toBe("needs_review");
    expect(readFileSync(target, "utf8")).toBe("operator-owned-occupant");
    const after = lstatSync(target, { bigint: true });
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
    expect(readFileSync(source, "utf8")).toBe("synthetic-release-bytes");
    const steps = await db.handle.db
      .selectFrom("file_operations")
      .select(["kind", "state"])
      .where("plan_id", "=", plan.id)
      .orderBy("step_index")
      .execute();
    expect(steps.find((s) => s.kind === "place")?.state).toBe("needs_review");
  });

  it("placePartial is atomic no-replace when the occupant races the placement itself", async () => {
    const target = path.join(tmp, "target.mkv");
    writeFileSync(partialPathFor(target), "verified-partial");
    writeFileSync(target, "racing-occupant");
    await expect(placePartial(target)).rejects.toBeInstanceOf(PlacementTargetOccupiedError);
    expect(readFileSync(target, "utf8")).toBe("racing-occupant");
    expect(readFileSync(partialPathFor(target), "utf8")).toBe("verified-partial");
  });

  it("placePartial places and removes the partial name when the target is free", async () => {
    const target = path.join(tmp, "target.mkv");
    writeFileSync(partialPathFor(target), "verified-partial");
    await placePartial(target);
    expect(readFileSync(target, "utf8")).toBe("verified-partial");
    expect(existsSync(partialPathFor(target))).toBe(false);
    expect(lstatSync(target).nlink).toBe(1);
  });

  it("cross-device move never replaces an occupant created after its occupancy check", async () => {
    const source = path.join(tmp, "source.bin");
    const target = path.join(tmp, "target.bin");
    writeFileSync(source, "reviewed-payload");
    await expect(
      verifiedCrossDeviceMove(source, target, {
        beforeReserve: async () => writeFileSync(target, "late-occupant"),
      })
    ).rejects.toBeInstanceOf(PlacementTargetOccupiedError);
    expect(readFileSync(target, "utf8")).toBe("late-occupant");
    expect(readFileSync(source, "utf8")).toBe("reviewed-payload");
    expect(existsSync(partialPathFor(target))).toBe(false);
  });

  it("nonexclusive reflink never replaces an occupied target", async () => {
    const source = path.join(tmp, "source.bin");
    const target = path.join(tmp, "target.bin");
    writeFileSync(source, "reviewed-payload");
    writeFileSync(target, "occupant");
    const error = await reflink(source, target).then(
      () => null,
      (e: unknown) => e
    );
    // EEXIST on clone-capable filesystems, unsupported elsewhere — never a silent replacement.
    expect(
      error instanceof PlacementTargetOccupiedError || error instanceof ReflinkUnsupportedError
    ).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("occupant");
  });

  it.skipIf(process.platform !== "linux" && process.platform !== "win32")(
    "falls back to the kernel no-replace rename when link(2) reports EXDEV",
    async () => {
      const exdev = Object.assign(new Error("cross-device link"), { code: "EXDEV" });
      const spy = vi.spyOn(fsp, "link").mockRejectedValue(exdev);
      try {
        const free = path.join(tmp, "free.mkv");
        writeFileSync(partialPathFor(free), "verified-partial");
        await placePartial(free);
        expect(readFileSync(free, "utf8")).toBe("verified-partial");
        expect(existsSync(partialPathFor(free))).toBe(false);

        const occupied = path.join(tmp, "occupied.mkv");
        writeFileSync(partialPathFor(occupied), "verified-partial");
        writeFileSync(occupied, "occupant");
        await expect(placePartial(occupied)).rejects.toBeInstanceOf(
          PlacementTargetOccupiedError
        );
        expect(readFileSync(occupied, "utf8")).toBe("occupant");
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    }
  );

  it("a resumed place step drops the partial name left by a crash between link and unlink", async () => {
    const source = path.join(tmp, "download", "Movie.mkv");
    const target = path.join(tmp, "library", "Movie (2020)", "Movie (2020).mkv");
    await mkdir(path.dirname(source), { recursive: true });
    writeFileSync(source, "synthetic-release-bytes");
    const plan = await planImport({
      files: [{ sourcePath: source, targetPath: target, role: "media" }],
      policy: { preferHardlink: false, allowReflink: false, allowMove: false },
      preserveSource: true,
    });
    const first = new ImportExecutor(db.handle.db, { authorizeWrite: testWriteAuthorizer() });
    await first.createPlan(plan);
    const steps = await db.handle.db
      .selectFrom("file_operations")
      .select(["kind", "step_index"])
      .where("plan_id", "=", plan.id)
      .execute();
    const place = steps.find((step) => step.kind === "place")!.step_index;
    const crashing = new ImportExecutor(db.handle.db, {
      authorizeWrite: testWriteAuthorizer(),
      failpoint: { stepIndex: place, when: "after-execute" },
    });
    await expect(crashing.execute(plan.id)).rejects.toThrow();
    // Re-create the exact leftover of a crash after link(2) and before unlink(partial).
    await link(target, partialPathFor(target));
    expect(lstatSync(target).nlink).toBe(2);

    const resumed = new ImportExecutor(db.handle.db, { authorizeWrite: testWriteAuthorizer() });
    expect((await resumed.execute(plan.id)).status).toBe("completed");
    expect(existsSync(partialPathFor(target))).toBe(false);
    expect(lstatSync(target).nlink).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("synthetic-release-bytes");
  });
});

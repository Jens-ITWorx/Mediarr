import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  CrossDeviceMoveKeptTargetError,
  NoReplaceRenameUnsupportedError,
  linkedMoveParkedPath,
  retireLinkedSource,
  setNoReplaceMoveTestHooks,
  verifiedCrossDeviceMove,
  type LinkedMoveIntent,
  type NoReplaceMoveTestHooks,
} from "./fsops.js";
import { clearTopologyCache } from "./topology.js";
import { SimulatedCrashError } from "./executor.js";
import { RecycleBin } from "./recycle.js";
import { testDestructiveAuthorizer } from "./testing.js";

/** Third-pass review of the S7 fallback: rollback proof, retire edge states, restore journal. */
let tmp: string;
let ctx: TestDbContext;

const shfs = (extra: NoReplaceMoveTestHooks = {}) =>
  setNoReplaceMoveTestHooks({
    nativeRename: async (_s, _t, mode) => {
      if (mode === "rename") throw new NoReplaceRenameUnsupportedError("EINVAL");
    },
    ...extra,
  });
const ino = (p: string) => String(statSync(p, { bigint: true }).ino);
const dev = (p: string) => String(statSync(p, { bigint: true }).dev);
const parkedNames = (dir: string) => readdirSync(dir).filter((n) => n.includes("mediarr-retire"));
const intentOf = (source: string, target: string): LinkedMoveIntent => ({
  sourcePath: source,
  targetPath: target,
  deviceId: dev(source),
  inode: ino(source),
});
const cap = async () => (await testDestructiveAuthorizer()())!;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-s7-third-"));
  for (const dir of ["src", "lib"]) mkdirSync(path.join(tmp, dir));
  clearTopologyCache();
  shfs();
});
afterEach(async () => {
  setNoReplaceMoveTestHooks(undefined);
  clearTopologyCache();
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("P2-1 / P3-7 cross-device rollback requires the reviewed source to still exist", () => {
  it("a source deleted externally mid-verify keeps the verified target (last copy)", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "only-copy-bytes");
    const error = await verifiedCrossDeviceMove(source, target, {
      afterPlace: async () => rmSync(source),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CrossDeviceMoveKeptTargetError);
    expect(readFileSync(target, "utf8")).toBe("only-copy-bytes");
  });

  it("an unlink that throws after removing the name keeps the target", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "only-copy-bytes");
    shfs({
      unlinkSource: async (p) => {
        await fsp.unlink(p);
        throw Object.assign(new Error("EIO after unlink"), { code: "EIO" });
      },
    });
    const error = await verifiedCrossDeviceMove(source, target).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CrossDeviceMoveKeptTargetError);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("only-copy-bytes");
  });

  it("a pre-unlink failure with the source intact still rolls the copy back", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    await expect(
      verifiedCrossDeviceMove(source, target, {
        afterPlace: async () => writeFileSync(target, "corrupted-byte"),
      })
    ).rejects.toThrow(/verification failed/);
    expect(readFileSync(source, "utf8")).toBe("reviewed-bytes");
  });
});

describe("P3-5 retire settles provable edge states", () => {
  it("interrupted after linking the parked name back (links + 2): the duplicate is retired", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    const intent = intentOf(source, target);
    linkSync(source, target);
    linkSync(source, linkedMoveParkedPath(intent)); // source + target + parked
    expect(await retireLinkedSource(intent, 1)).toBe("ok");
    expect(existsSync(source)).toBe(false);
    expect(parkedNames(path.join(tmp, "src"))).toEqual([]);
    expect(statSync(target).nlink).toBe(1);
  });

  it("our parked name with a vanished target gets its source name back", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    const intent = intentOf(source, target);
    linkSync(source, target);
    renameSync(source, linkedMoveParkedPath(intent));
    rmSync(target);
    const result = await retireLinkedSource(intent, 1);
    expect(typeof result === "object" && result.review).toMatch(/TARGET_CHANGED/);
    expect(readFileSync(source, "utf8")).toBe("reviewed-bytes");
    expect(parkedNames(path.join(tmp, "src"))).toEqual([]);
  });

  it("a foreign object parked earlier goes back to a free source name", async () => {
    const source = path.join(tmp, "src", "a.mkv");
    const target = path.join(tmp, "lib", "a.mkv");
    writeFileSync(source, "reviewed-bytes");
    const intent = intentOf(source, target);
    renameSync(source, target); // the reviewed object already lives at the target
    writeFileSync(linkedMoveParkedPath(intent), "FOREIGN");
    expect(await retireLinkedSource(intent, 0)).toBe("foreign");
    expect(readFileSync(source, "utf8")).toBe("FOREIGN");
    expect(parkedNames(path.join(tmp, "src"))).toEqual([]);
  });
});

describe("P3-3 / P3-6 restore journal", () => {
  const bin = () => new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"));
  const state = async () =>
    (await ctx.handle.db.selectFrom("recycle_intents").selectAll().executeTakeFirstOrThrow()).state;

  it("an interrupted restore is finished with the restore-time link count", async () => {
    const file = path.join(tmp, "src", "Film.mkv");
    writeFileSync(file, "film-bytes");
    const seeding = path.join(tmp, "src", "seeding.mkv");
    linkSync(file, seeding); // recycled with 2 names
    const item = await bin().recycleFile(await cap(), file, "test");
    rmSync(seeding); // the client dropped its hardlink while the file sat in the recycle bin
    shfs({
      afterLink: async () => {
        throw new SimulatedCrashError(0);
      },
    });
    await expect(bin().restore(item.id, await cap())).rejects.toBeInstanceOf(SimulatedCrashError);
    shfs();
    await bin().restore(item.id, await cap());
    expect(readFileSync(file, "utf8")).toBe("film-bytes");
    expect(existsSync(item.recycle_path)).toBe(false);
    expect(await state()).toBe("completed");
    const intent = await ctx.handle.db
      .selectFrom("recycle_intents")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(JSON.parse(intent.expected)).not.toHaveProperty("restoreLinkCount");
  });

  it("an occupied original at the link resets the intent cleanly to completed", async () => {
    const file = path.join(tmp, "src", "Film.mkv");
    writeFileSync(file, "film-bytes");
    const item = await bin().recycleFile(await cap(), file, "test");
    shfs({ beforeLink: async () => writeFileSync(file, "someone else's new file") });
    await expect(bin().restore(item.id, await cap())).rejects.toThrow(/occupied/);
    expect(await state()).toBe("completed");
    expect(readFileSync(file, "utf8")).toBe("someone else's new file");
    expect(readFileSync(item.recycle_path, "utf8")).toBe("film-bytes");
  });
});

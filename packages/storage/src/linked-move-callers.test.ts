import {
  existsSync,
  mkdirSync,
  renameSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { NoReplaceRenameUnsupportedError, setNoReplaceMoveTestHooks } from "./fsops.js";
import { clearTopologyCache } from "./topology.js";
import { RecycleBin } from "./recycle.js";
import { Quarantine } from "./quarantine.js";
import { scanPayload } from "./payload-guard.js";
import { testDestructiveAuthorizer } from "./testing.js";

/**
 * S7 — recycle, restore and quarantine on a filesystem without renameat2(RENAME_NOREPLACE)
 * (Unraid shfs: EINVAL, injected here). Each move goes through the journaled link + retire
 * fallback and each can be interrupted between link and retire and recovered from its own
 * write-ahead record.
 */
let ctx: TestDbContext;
let tmp: string;

class SimulatedCrash extends Error {}

function shfs(crashAfterLink = false): void {
  setNoReplaceMoveTestHooks({
    nativeRename: async (_source, _target, mode) => {
      if (mode === "rename") throw new NoReplaceRenameUnsupportedError("EINVAL");
    },
    ...(crashAfterLink
      ? {
          afterLink: async () => {
            throw new SimulatedCrash("crash between link and retire");
          },
        }
      : {}),
  });
}

const ino = (p: string) => String(statSync(p, { bigint: true }).ino);

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-s7-callers-"));
  mkdirSync(path.join(tmp, "media"));
  mkdirSync(path.join(tmp, "downloads"));
  mkdirSync(path.join(tmp, "quarantine"));
  clearTopologyCache();
  shfs();
});
afterEach(async () => {
  setNoReplaceMoveTestHooks(undefined);
  clearTopologyCache();
  await ctx.cleanup();
  const resolved = path.resolve(tmp);
  if (
    path.dirname(resolved) !== path.resolve(tmpdir()) ||
    !path.basename(resolved).startsWith("mediarr-s7-callers-")
  )
    throw new Error("Refuse cleanup outside owned linked-move fixture directory");
  rmSync(resolved, { recursive: true, force: true });
});

const cap = async () => (await testDestructiveAuthorizer()())!;
const bin = () => new RecycleBin(ctx.handle.db, path.join(tmp, "recycle"));
const media = (name = "Film.mkv", bytes = "synthetic-movie-bytes") => {
  const file = path.join(tmp, "media", name);
  writeFileSync(file, bytes);
  return file;
};
const intentState = async (id: string) =>
  (
    await ctx.handle.db
      .selectFrom("recycle_intents")
      .select("state")
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).state;

describe("S7 recycle bin on shfs (link + retire fallback)", () => {
  it("recycles and restores end to end", async () => {
    const file = media();
    const original = ino(file);
    const item = await bin().recycleFile(await cap(), file, "upgrade replaced this file");
    expect(existsSync(file)).toBe(false);
    expect(ino(item.recycle_path)).toBe(original);
    expect(statSync(item.recycle_path).nlink).toBe(1);

    await bin().restore(item.id);
    expect(readFileSync(file, "utf8")).toBe("synthetic-movie-bytes");
    expect(ino(file)).toBe(original);
    expect(existsSync(item.recycle_path)).toBe(false);
    expect(await intentState(item.id)).toBe("completed");
  });

  it("a recycle interrupted between link and retire is finished by recoverIntent", async () => {
    const file = media();
    const original = ino(file);
    const intentId = "s7-recycle-crash";
    shfs(true);
    await expect(
      bin().recycleFile(await cap(), file, "cleanup", {
        intentId,
        expectedSource: {
          deviceId: String(statSync(file, { bigint: true }).dev),
          inode: original,
          type: "file",
          sizeBytes: statSync(file).size,
          linkCount: 1,
        },
        sha256: (await import("./fsops.js").then((m) => m.sourceContentSnapshot(file))).sha256,
      })
    ).rejects.toBeInstanceOf(SimulatedCrash);
    const intent = await ctx.handle.db
      .selectFrom("recycle_intents")
      .selectAll()
      .where("id", "=", intentId)
      .executeTakeFirstOrThrow();
    expect(intent.state).toBe("planned");
    expect(ino(intent.recycle_path)).toBe(original);
    expect(statSync(file).nlink).toBe(2); // both names: the half-done link

    shfs();
    expect(await bin().recoverInterrupted(await cap())).toBe(1);
    expect(existsSync(file)).toBe(false);
    expect(statSync(intent.recycle_path).nlink).toBe(1);
    expect(await intentState(intentId)).toBe("completed");
  });

  it("rechecks authority after a new linked placement before retiring its source", async () => {
    const file = media();
    let revoked = false;
    setNoReplaceMoveTestHooks({
      nativeRename: async (_source, _target, mode) => {
        if (mode === "rename") throw new NoReplaceRenameUnsupportedError("EINVAL");
      },
      afterLink: async () => {
        revoked = true;
      },
    });
    await expect(
      bin().recycleFile(await cap(), file, "cleanup", undefined, async () => {
        if (revoked) throw new Error("authority revoked after link");
      })
    ).rejects.toThrow("authority revoked after link");
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).nlink).toBe(2);
    expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    expect(await bin().recoverInterrupted(await cap())).toBe(0);
  });

  it("does not downgrade a fenced planned intent before its first link", async () => {
    const file = media();
    const source = await import("./fsops.js").then((m) => m.sourceContentSnapshot(file));
    const reviewed = {
      intentId: "s7-before-link-fence",
      expectedSource: source.identity,
      sha256: source.sha256,
    };
    setNoReplaceMoveTestHooks({
      nativeRename: async (_source, _target, mode) => {
        if (mode === "rename") throw new NoReplaceRenameUnsupportedError("EINVAL");
      },
      beforeLink: async () => {
        throw new SimulatedCrash("before first link");
      },
    });
    await expect(
      bin().recycleFile(await cap(), file, "cleanup", reviewed, async () => undefined)
    ).rejects.toBeInstanceOf(SimulatedCrash);
    const intent = await ctx.handle.db
      .selectFrom("recycle_intents")
      .selectAll()
      .where("id", "=", reviewed.intentId)
      .executeTakeFirstOrThrow();
    expect(existsSync(intent.recycle_path)).toBe(false);
    expect(JSON.parse(intent.expected).requireActiveFence).toBe(true);
    shfs();
    await expect(bin().recycleFile(await cap(), file, "cleanup", reviewed)).rejects.toThrow(
      "requires a current source fence"
    );
    expect(readFileSync(file, "utf8")).toBe("synthetic-movie-bytes");
    expect(existsSync(intent.recycle_path)).toBe(false);
    expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
    await bin().recycleFile(await cap(), file, "cleanup", reviewed, async () => undefined);
    expect(existsSync(file)).toBe(false);
  });

  it.each(["job cancelled", "administrator revoked"])(
    "rechecks %s at interrupted source retirement",
    async (reason) => {
      const file = media();
      const source = await import("./fsops.js").then((m) => m.sourceContentSnapshot(file));
      const reviewed = {
        intentId: "s7-fenced-recovery",
        expectedSource: source.identity,
        sha256: source.sha256,
      };
      shfs(true);
      await expect(
        bin().recycleFile(await cap(), file, "cleanup", reviewed, async () => undefined)
      ).rejects.toBeInstanceOf(SimulatedCrash);
      const intent = await ctx.handle.db
        .selectFrom("recycle_intents")
        .selectAll()
        .where("id", "=", reviewed.intentId)
        .executeTakeFirstOrThrow();
      shfs();
      let checks = 0;
      await expect(
        bin().recycleFile(await cap(), file, "cleanup", reviewed, async () => {
          if (++checks > 1) throw new Error(reason);
        })
      ).rejects.toThrow(reason);
      expect(checks).toBeGreaterThan(1);
      expect(readFileSync(file, "utf8")).toBe("synthetic-movie-bytes");
      expect(ino(intent.recycle_path)).toBe(ino(file));
      expect(statSync(file).nlink).toBe(2);
      expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
      // An unfenced startup may not finish a source-consuming intent created with a live fence.
      expect(await bin().recoverInterrupted(await cap())).toBe(0);
      expect(existsSync(file)).toBe(true);
      await bin().recycleFile(await cap(), file, "cleanup", reviewed, async () => undefined);
      expect(existsSync(file)).toBe(false);
      expect(await intentState(reviewed.intentId)).toBe("completed");
    }
  );

  it("startup recovery without a destructive capability (Observe) leaves both names untouched", async () => {
    const file = media();
    shfs(true);
    await expect(bin().recycleFile(await cap(), file, "cleanup")).rejects.toBeInstanceOf(
      SimulatedCrash
    );
    shfs();
    expect(await bin().recoverInterrupted()).toBe(0);
    expect(statSync(file).nlink).toBe(2);
    const intent = await ctx.handle.db
      .selectFrom("recycle_intents")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(intent.state).toBe("planned");
    expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
  });

  it("recovery never deletes a different object that took the original name", async () => {
    const file = media();
    shfs(true);
    const item = bin().recycleFile(await cap(), file, "cleanup");
    await expect(item).rejects.toBeInstanceOf(SimulatedCrash);
    const intent = await ctx.handle.db
      .selectFrom("recycle_intents")
      .selectAll()
      .executeTakeFirstOrThrow();
    rmSync(file);
    writeFileSync(file, "SOMEONE-ELSES-FILE");
    shfs();
    await bin().recoverInterrupted(await cap());
    expect(readFileSync(file, "utf8")).toBe("SOMEONE-ELSES-FILE");
    expect(readFileSync(intent.recycle_path, "utf8")).toBe("synthetic-movie-bytes");
  });

  it("a restore interrupted between link and retire is finished on the next restore/recovery", async () => {
    const file = media();
    const original = ino(file);
    const item = await bin().recycleFile(await cap(), file, "test");
    shfs(true);
    await expect(bin().restore(item.id)).rejects.toBeInstanceOf(SimulatedCrash);
    expect(await intentState(item.id)).toBe("restoring");
    expect(ino(file)).toBe(original);
    expect(statSync(file).nlink).toBe(2);

    shfs();
    expect(await bin().recoverInterrupted(await cap())).toBe(1);
    expect(existsSync(item.recycle_path)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("synthetic-movie-bytes");
    expect(statSync(file).nlink).toBe(1);
    expect(await intentState(item.id)).toBe("completed");
    const receipt = await ctx.handle.db
      .selectFrom("recycle_items")
      .selectAll()
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(receipt.restored_at).not.toBeNull();
  });

  it("an interrupted restore is also finished by calling restore again", async () => {
    const file = media();
    const item = await bin().recycleFile(await cap(), file, "test");
    shfs(true);
    await expect(bin().restore(item.id)).rejects.toBeInstanceOf(SimulatedCrash);
    shfs();
    // P3 — finishing retires a name: without destructive authority both names are kept
    await expect(bin().restore(item.id)).rejects.toThrow(/destructive authority/);
    expect(statSync(file).nlink).toBe(2);
    await bin().restore(item.id, await cap());
    expect(existsSync(item.recycle_path)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("synthetic-movie-bytes");
  });
});

describe("S7 quarantine on shfs (link + retire fallback)", () => {
  const PE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const quarantine = () => new Quarantine(ctx.handle.db, path.join(tmp, "quarantine"));
  const payload = async () => {
    const bad = path.join(tmp, "downloads", "bonus.exe");
    writeFileSync(bad, PE);
    return { bad, scan: await scanPayload([bad]) };
  };

  it("quarantines end to end and confirms the write-ahead record", async () => {
    const { bad, scan } = await payload();
    const original = ino(bad);
    const [record] = await quarantine().quarantine(await cap(), scan.denied, {
      reason: "denied-payload",
    });
    expect(existsSync(bad)).toBe(false);
    expect(ino(record!.quarantinePath)).toBe(original);
    const row = await ctx.handle.db
      .selectFrom("quarantine_items")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(row.evidence).not.toContain("mediarrPendingMove");
  });

  it("a quarantine interrupted between link and retire is settled by recoverInterrupted", async () => {
    const { bad, scan } = await payload();
    shfs(true);
    await expect(
      quarantine().quarantine(await cap(), scan.denied, { reason: "denied-payload" })
    ).rejects.toBeInstanceOf(SimulatedCrash);
    const row = await ctx.handle.db
      .selectFrom("quarantine_items")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(row.evidence).toContain("mediarrPendingMove");
    expect(statSync(bad).nlink).toBe(2);

    shfs();
    expect(await quarantine().recoverInterrupted(await cap())).toBe(1);
    expect(existsSync(bad)).toBe(false);
    expect(statSync(row.quarantine_path).nlink).toBe(1);
    const settled = await ctx.handle.db
      .selectFrom("quarantine_items")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(settled.evidence).not.toContain("mediarrPendingMove");
  });

  it("a refused move drops its write-ahead record and leaves the payload in place", async () => {
    const { bad, scan } = await payload();
    setNoReplaceMoveTestHooks({
      nativeRename: async () => {
        throw new NoReplaceRenameUnsupportedError("EINVAL");
      },
      beforeLink: async () => {
        // a different object at the source path (the old one stays allocated: no inode reuse)
        renameSync(bad, `${bad}.original`);
        writeFileSync(bad, PE);
      },
    });
    await expect(
      quarantine().quarantine(await cap(), scan.denied, { reason: "denied-payload" })
    ).rejects.toThrow(/SOURCE_REPLACED/);
    expect(existsSync(bad)).toBe(true);
    expect(await ctx.handle.db.selectFrom("quarantine_items").selectAll().execute()).toEqual([]);
  });
});

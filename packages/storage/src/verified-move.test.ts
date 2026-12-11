import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifiedCrossDeviceMove } from "./fsops.js";

describe("verified cross-device move", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "mediarr-verified-move-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const paths = () => ({
    source: path.join(dir, "source.bin"),
    target: path.join(dir, "target.bin"),
  });

  it("places identical bytes before deleting the reviewed source", async () => {
    const { source, target } = paths();
    writeFileSync(source, "reviewed-payload");
    await verifiedCrossDeviceMove(source, target);
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("reviewed-payload");
  });

  it("preserves the source when final source-retirement authority is revoked after placement", async () => {
    const { source, target } = paths();
    writeFileSync(source, "reviewed-payload");
    let checks = 0;
    await expect(
      verifiedCrossDeviceMove(source, target, {
        beforeSourceUnlink: async () => {
          checks++;
          throw new Error("current restore authority revoked");
        },
      })
    ).rejects.toThrow(/authority revoked/);
    expect(checks).toBe(1);
    expect(readFileSync(source, "utf8")).toBe("reviewed-payload");
    expect(existsSync(target)).toBe(false);
  });

  it("refuses the cross-device algorithm for a reviewed recycle", async () => {
    const { source, target } = paths();
    writeFileSync(source, "reviewed-payload");
    await expect(
      verifiedCrossDeviceMove(source, target, { requireSameDevice: true })
    ).rejects.toThrow(/same-device atomic move/);
    expect(readFileSync(source, "utf8")).toBe("reviewed-payload");
    expect(existsSync(target)).toBe(false);
  });

  it("keeps the source and removes its owned target when destination bytes are corrupted", async () => {
    const { source, target } = paths();
    writeFileSync(source, "reviewed-payload");
    await expect(
      verifiedCrossDeviceMove(source, target, {
        afterPlace: async () => writeFileSync(target, "corrupted-bytes!"),
      })
    ).rejects.toThrow(/verification failed/);
    expect(readFileSync(source, "utf8")).toBe("reviewed-payload");
    expect(existsSync(target)).toBe(false);
  });

  it("does not unlink a replacement source object even when its bytes are identical", async () => {
    const { source, target } = paths();
    writeFileSync(source, "reviewed-payload");
    const inode = lstatSync(source, { bigint: true }).ino;
    await expect(
      verifiedCrossDeviceMove(source, target, {
        afterPlace: async () => {
          renameSync(source, path.join(dir, "retained-source.bin"));
          writeFileSync(source, "reviewed-payload");
        },
      })
    ).rejects.toThrow(/kept for review/);
    expect(lstatSync(source, { bigint: true }).ino).not.toBe(inode);
    // P2-1 — the source is no longer the reviewed object, so the verified copy may be the last
    // one: it is kept for review instead of being rolled back.
    expect(readFileSync(target, "utf8")).toBe("reviewed-payload");
  });

  it("detects a same-inode same-size content rewrite", async () => {
    const { source, target } = paths();
    writeFileSync(source, "AAAA");
    const inode = lstatSync(source, { bigint: true }).ino;
    await expect(
      verifiedCrossDeviceMove(source, target, {
        afterPlace: async () => writeFileSync(source, "BBBB"),
      })
    ).rejects.toThrow(/verification failed/);
    expect(lstatSync(source, { bigint: true }).ino).toBe(inode);
    expect(readFileSync(source, "utf8")).toBe("BBBB");
    expect(existsSync(target)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "rejects symlink sources without following them",
    async () => {
      const { source, target } = paths();
      const actual = path.join(dir, "actual.bin");
      writeFileSync(actual, "payload");
      symlinkSync(actual, source, "file");
      await expect(verifiedCrossDeviceMove(source, target)).rejects.toThrow(
        /reviewed regular file/
      );
      expect(readFileSync(actual, "utf8")).toBe("payload");
      expect(existsSync(target)).toBe(false);
    }
  );
});

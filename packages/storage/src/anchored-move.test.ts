import {
  existsSync,
  linkSync,
  mkdirSync,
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
import { sourceContentSnapshot, verifiedMove } from "./fsops.js";
import { isWithin } from "./target-containment.js";

describe("native anchored reviewed move", () => {
  let root: string;
  let source: string;
  let destination: string;
  let target: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "mediarr-anchored-move-"));
    source = path.join(root, "source.bin");
    destination = path.join(root, "destination");
    target = path.join(destination, "reviewed.bin");
    mkdirSync(destination);
    writeFileSync(source, "reviewed bytes");
  });
  afterEach(() => {
    if (!isWithin(tmpdir(), root) || !path.basename(root).startsWith("mediarr-anchored-move-"))
      throw new Error("Unsafe fixture cleanup");
    rmSync(root, { recursive: true, force: true });
  });
  async function move(beforeRename?: () => Promise<void>) {
    const snapshot = await sourceContentSnapshot(source);
    return verifiedMove(source, target, {
      anchorParents: true,
      requireSameDevice: true,
      expectedSource: snapshot.identity,
      expectedSourceSha256: snapshot.sha256,
      ...(beforeRename ? { beforeRename } : {}),
    });
  }
  it("moves the exact reviewed object without changing bytes", async () => {
    await move();
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("reviewed bytes");
  });
  it("captures a current native link-count fence when the original identity omits it", async () => {
    const snapshot = await sourceContentSnapshot(source);
    const { linkCount: _linkCount, ...expectedSource } = snapshot.identity;
    await verifiedMove(source, target, { anchorParents: true, expectedSource,
      expectedSourceSha256: snapshot.sha256 });
    expect(existsSync(source)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("reviewed bytes");
  });
  it("still refuses a new hardlink when the original identity omitted its link count", async () => {
    const snapshot = await sourceContentSnapshot(source);
    const { linkCount: _linkCount, ...expectedSource } = snapshot.identity;
    await expect(verifiedMove(source, target, { anchorParents: true, expectedSource,
      expectedSourceSha256: snapshot.sha256,
      beforeRename: async () => { linkSync(source, path.join(root, "new-alias.bin")); },
    })).rejects.toThrow("source ownership changed");
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("reviewed bytes");
  });
  it("does not launch a native move after cancellation", async () => {
    const snapshot = await sourceContentSnapshot(source);
    await expect(
      verifiedMove(source, target, {
        anchorParents: true,
        expectedSource: snapshot.identity,
        expectedSourceSha256: snapshot.sha256,
        signal: AbortSignal.abort(),
      })
    ).rejects.toThrow();
    expect(readFileSync(source, "utf8")).toBe("reviewed bytes");
    expect(existsSync(target)).toBe(false);
  });
  it("refuses an occupied target at the native boundary", async () => {
    await expect(
      move(async () => {
        writeFileSync(target, "unrelated");
      })
    ).rejects.toThrow();
    expect(readFileSync(source, "utf8")).toBe("reviewed bytes");
    expect(readFileSync(target, "utf8")).toBe("unrelated");
  });
  it("refuses a same-byte replacement source at the native boundary", async () => {
    await expect(
      move(async () => {
        renameSync(source, path.join(root, "original.bin"));
        writeFileSync(source, "reviewed bytes");
      })
    ).rejects.toThrow("reviewed object changed");
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("reviewed bytes");
    expect(readFileSync(path.join(root, "original.bin"), "utf8")).toBe("reviewed bytes");
  });
  it("refuses a newly shared source at the native boundary", async () => {
    await expect(
      move(async () => {
        linkSync(source, path.join(root, "alias.bin"));
      })
    ).rejects.toThrow("source ownership changed");
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("reviewed bytes");
  });
  it("refuses a redirected destination parent without escaping its reviewed directory", async () => {
    const outside = path.join(root, "unapproved");
    mkdirSync(outside);
    await expect(
      move(async () => {
        renameSync(destination, path.join(root, "original-destination"));
        symlinkSync(outside, destination, process.platform === "win32" ? "junction" : "dir");
      })
    ).rejects.toThrow();
    expect(readFileSync(source, "utf8")).toBe("reviewed bytes");
    expect(existsSync(path.join(outside, "reviewed.bin"))).toBe(false);
    expect(existsSync(path.join(root, "original-destination", "reviewed.bin"))).toBe(false);
  });
});

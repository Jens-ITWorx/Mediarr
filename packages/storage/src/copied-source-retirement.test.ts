import { mkdtemp, writeFile, readFile, rm, rename, lstat } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { captureTargetContainment } from "./target-containment.js";
import { sourceContentSnapshot } from "./fsops.js";
import {
  copiedSourceParkedPath,
  copiedSourceRetirementToken,
  retireCopiedSource,
  COPIED_SOURCE_RETIREMENT_PROGRAM,
  type CopiedSourceRetirement,
} from "./copied-source-retirement.js";

describe("journaled copied-source retirement", () => {
  it("compiles the Linux native helper even on the portable qualification lane", () => {
    const result = spawnSync(
      process.platform === "win32" ? "python" : "python3",
      ["-I", "-c", "import ast,sys; ast.parse(sys.stdin.read())"],
      { input: COPIED_SOURCE_RETIREMENT_PROGRAM, encoding: "utf8", windowsHide: true }
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
  let root: string | undefined;
  afterEach(async () => {
    if (root) {
      if (!path.basename(root).startsWith("mediarr-copied-retire-"))
        throw new Error("Unsafe test cleanup");
      await rm(root, { recursive: true, force: true });
      root = undefined;
    }
  });
  async function fixture(): Promise<CopiedSourceRetirement> {
    root = await mkdtemp(path.join(tmpdir(), "mediarr-copied-retire-"));
    const sourcePath = path.join(root, "source.mkv"),
      targetPath = path.join(root, "target.mkv");
    await writeFile(sourcePath, "synthetic byte-identical copy");
    await writeFile(targetPath, "synthetic byte-identical copy");
    const source = await sourceContentSnapshot(sourcePath),
      target = await sourceContentSnapshot(targetPath);
    return {
      sourcePath,
      targetPath,
      source: source.identity,
      target: target.identity,
      sha256: source.sha256,
      token: copiedSourceRetirementToken("plan", sourcePath, targetPath),
      sourceContainment: await captureTargetContainment(root, sourcePath),
      targetContainment: await captureTargetContainment(root, targetPath),
    };
  }
  it.runIf(process.platform === "linux")(
    "settles a source parked by an interrupted retirement exactly once",
    async () => {
      const intent = await fixture();
      expect(await retireCopiedSource(intent, true)).toBe("parked");
      await expect(lstat(intent.sourcePath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(copiedSourceParkedPath(intent), "utf8")).toBe(
        "synthetic byte-identical copy"
      );
      expect(await retireCopiedSource(intent)).toBe("done");
      expect(await retireCopiedSource(intent)).toBe("gone");
      expect(await readFile(intent.targetPath, "utf8")).toBe("synthetic byte-identical copy");
    }
  );
  it.runIf(process.platform === "linux")(
    "never retires a replacement source even when its bytes match",
    async () => {
      const intent = await fixture();
      await rename(intent.sourcePath, `${intent.sourcePath}.original`);
      await writeFile(intent.sourcePath, "synthetic byte-identical copy");
      expect(await retireCopiedSource(intent)).toBe("SOURCE_CHANGED");
      expect(await readFile(intent.sourcePath, "utf8")).toBe("synthetic byte-identical copy");
      expect(await readFile(intent.targetPath, "utf8")).toBe("synthetic byte-identical copy");
    }
  );
  it.runIf(process.platform === "linux")(
    "keeps a parked original when the placed copy changes",
    async () => {
      const intent = await fixture();
      expect(await retireCopiedSource(intent, true)).toBe("parked");
      await writeFile(intent.targetPath, "changed destination");
      expect(await retireCopiedSource(intent)).toBe("TARGET_CHANGED");
      expect(await readFile(copiedSourceParkedPath(intent), "utf8")).toBe(
        "synthetic byte-identical copy"
      );
      expect(await readFile(intent.targetPath, "utf8")).toBe("changed destination");
    }
  );
  it.runIf(process.platform === "linux")(
    "does not overwrite an occupied private parking name",
    async () => {
      const intent = await fixture();
      await writeFile(copiedSourceParkedPath(intent), "foreign parking occupant");
      expect(await retireCopiedSource(intent)).toBe("PARKED_REVIEW");
      expect(await readFile(intent.sourcePath, "utf8")).toBe("synthetic byte-identical copy");
      expect(await readFile(copiedSourceParkedPath(intent), "utf8")).toBe(
        "foreign parking occupant"
      );
    }
  );
  it.runIf(process.platform === "linux")(
    "leaves an unowned parked object in place when the original source name is absent",
    async () => {
      const intent = await fixture();
      await rename(intent.sourcePath, `${intent.sourcePath}.original`);
      const parked = copiedSourceParkedPath(intent);
      await writeFile(parked, "synthetic byte-identical copy");
      const foreignIdentity = await lstat(parked);
      expect(await retireCopiedSource(intent)).toBe("PARKED_REVIEW");
      await expect(lstat(intent.sourcePath)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await lstat(parked)).ino).toBe(foreignIdentity.ino);
      expect(await readFile(`${intent.sourcePath}.original`, "utf8")).toBe(
        "synthetic byte-identical copy"
      );
      expect(await readFile(intent.targetPath, "utf8")).toBe("synthetic byte-identical copy");
    }
  );
});

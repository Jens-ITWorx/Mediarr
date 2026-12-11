import { constants } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { diagnosePair } from "./topology.js";
import * as fsops from "./fsops.js";

let root: string, source: string, target: string;
beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(tmpdir(), "mediarr-pair-diagnosis-"));
  source = path.join(root, "source"); target = path.join(root, "target");
  await fsp.mkdir(source); await fsp.mkdir(target);
});
afterEach(async () => {
  vi.restoreAllMocks();
  expect(await fsp.readdir(source)).toEqual([]);
  expect(await fsp.readdir(target)).toEqual([]);
  expect(path.basename(root)).toMatch(/^mediarr-pair-diagnosis-/);
  await fsp.rm(root, { recursive: true, force: true });
});

it("does not infer cross-directory hardlinks from equal device IDs and successful individual probes", async () => {
  const link = fsp.link.bind(fsp);
  vi.spyOn(fsp, "link").mockImplementation(async (from, to) => {
    if (path.dirname(String(from)) !== path.dirname(String(to)))
      throw Object.assign(new Error("owned split-share fixture"), { code: "EXDEV" });
    return link(from, to);
  });
  const result = await diagnosePair(source, target, { preferHardlink: true, allowReflink: false });
  expect(result.sameDevice).toBe(true);
  expect(result.hardlinkPossible).toBe(false);
  expect(result).toMatchObject({ hardlinkTested: true, strategyAvailable: true, recommendedStrategy: "copy" });
});

it("reports an unavailable strategy rather than recommending an import into a read-only target", async () => {
  const write = fsp.writeFile.bind(fsp);
  vi.spyOn(fsp, "writeFile").mockImplementation(async (file, data, options) => {
    if (typeof file === "string" && path.dirname(file) === target)
      throw Object.assign(new Error("owned read-only mount fixture"), { code: "EROFS" });
    return write(file, data, options);
  });
  const result = await diagnosePair(source, target, { preferHardlink: true, allowReflink: true });
  expect(result).toMatchObject({ sourceReadable: true, targetWritable: false,
    strategyAvailable: false, hardlinkTested: false, reflinkTested: false, hardlinkPossible: false });
});

it("does not infer cross-directory reflinks from the target's own clone support", async () => {
  const copy = fsp.copyFile.bind(fsp);
  vi.spyOn(fsp, "copyFile").mockImplementation(async (from, to, mode) => {
    if ((mode ?? 0) & constants.COPYFILE_FICLONE_FORCE) {
      if (path.dirname(String(from)) !== path.dirname(String(to)))
        throw Object.assign(new Error("owned unsupported cross-subvolume clone"), { code: "EXDEV" });
      return copy(from, to); // Controlled per-directory support, not a native reflink claim.
    }
    return copy(from, to, mode);
  });
  const result = await diagnosePair(source, target, { preferHardlink: false, allowReflink: true });
  expect(result.reflinkPossible).toBe(false);
  expect(result.recommendedStrategy).toBe("copy");
});

it("proves real same-filesystem pair linking with its own disposable objects", async () => {
  const result = await diagnosePair(source, target, { preferHardlink: true, allowReflink: false });
  expect(result).toMatchObject({ sameDevice: true, hardlinkTested: true, hardlinkPossible: true,
    sourceReadable: true, targetWritable: true, strategyAvailable: true, recommendedStrategy: "hardlink" });
});

it("does not advertise COPY into a writable target lacking safe no-replace placement", async () => {
  vi.spyOn(fsp, "link").mockRejectedValue(Object.assign(new Error("owned unsupported-link fixture"), { code: "EOPNOTSUPP" }));
  vi.spyOn(fsops, "probeNoReplacePlacement").mockResolvedValue(false);
  const result = await diagnosePair(source, target, { preferHardlink: true, allowReflink: false });
  expect(result).toMatchObject({ targetWritable: true, hardlinkPossible: false,
    recommendedStrategy: "copy", strategyAvailable: false });
});

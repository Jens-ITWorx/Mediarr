import { mkdtemp, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as topology from "./topology.js";
import { planImport } from "./plan.js";
import { isWithin } from "./target-containment.js";

const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    if (
      !isWithin(tmpdir(), directory) ||
      !path.basename(directory).startsWith("mediarr-readonly-plan-")
    )
      throw new Error("Fixture cleanup escaped its temporary root");
    await rm(directory, { recursive: true, force: true });
  }
});

it("plans a reviewed move without write probes or creating target directories", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mediarr-readonly-plan-"));
  directories.push(root);
  const sourcePath = path.join(root, "source.mkv");
  await writeFile(sourcePath, "synthetic media");
  const probe = vi.spyOn(topology, "probeDirectory");
  const plan = await planImport({
    files: [{ sourcePath, targetPath: path.join(root, "new", "target.mkv"), role: "media" }],
    policy: { preferHardlink: false, allowReflink: false, allowMove: true },
    preserveSource: false,
    probeCapabilities: false,
  });
  expect(probe).not.toHaveBeenCalled();
  expect(await readdir(root)).toEqual(["source.mkv"]);
  expect(plan.files[0]?.strategy).toBe("move");
  expect(plan.files[0]?.crossDevice).toBe(false);
  expect(plan.collisions).toEqual([]);
});

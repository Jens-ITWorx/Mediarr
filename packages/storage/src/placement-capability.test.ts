import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as FsOps from "./fsops.js";

// Simulate a CIFS-like library filesystem: no hardlinks and no kernel no-replace rename.
vi.mock("./fsops.js", async (importOriginal) => ({
  ...(await importOriginal<typeof FsOps>()),
  probeNoReplacePlacement: async () => false,
}));

const { planImport, PlacementCapabilityError } = await import("./plan.js");
const { probeDirectory } = await import("./topology.js");

describe("S1 placement capability is refused at planning time", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(tmpdir(), "mediarr-placement-cap-"));
    await fsp.mkdir(path.join(tmp, "library"), { recursive: true });
    await fsp.writeFile(path.join(tmp, "source.mkv"), "synthetic-release-bytes");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it("flags the probe and refuses a copy plan before any execution", async () => {
    vi.spyOn(fsp, "link").mockRejectedValue(Object.assign(new Error("no"), { code: "EPERM" }));
    const probe = await probeDirectory(path.join(tmp, "library"));
    expect(probe.supportsHardlink).toBe(false);
    expect(probe.supportsNoReplacePlacement).toBe(false);
    expect(probe.warnings.some((w) => w.includes("no-replace rename"))).toBe(true);
    await expect(
      planImport({
        files: [
          {
            sourcePath: path.join(tmp, "source.mkv"),
            targetPath: path.join(tmp, "library", "Movie.mkv"),
            role: "media",
          },
        ],
        policy: { preferHardlink: false, allowReflink: false, allowMove: false },
        preserveSource: true,
      })
    ).rejects.toBeInstanceOf(PlacementCapabilityError);
    expect(await fsp.readdir(path.join(tmp, "library"))).toEqual([]);
  });

  it("keeps planning on a filesystem with hardlinks", async () => {
    const probe = await probeDirectory(path.join(tmp, "library"));
    expect(probe.supportsNoReplacePlacement).toBe(probe.supportsHardlink);
  });
});

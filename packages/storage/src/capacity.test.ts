import { describe, expect, it } from "vitest";
import { assessSingleFileCapacity, mountCapacityScope } from "./capacity.js";

describe("shfs capacity evidence", () => {
  const pooled = { scope: "pooled" as const, availableBytes: 200, requiredBytes: 100 };
  it("does not combine smaller backing disks into a single-file fit", () => {
    expect(
      assessSingleFileCapacity({
        ...pooled,
        backing: {
          policyKnown: true,
          eligibleDevices: [
            { id: "a", availableBytes: 80 },
            { id: "b", availableBytes: 80 },
          ],
        },
      })
    ).toBe("insufficient");
  });
  it("uses only the pinned existing-file backing device", () => {
    const backing = {
      policyKnown: false,
      pinnedDeviceId: "a",
      eligibleDevices: [
        { id: "a", availableBytes: 80 },
        { id: "b", availableBytes: 500 },
      ],
    };
    expect(assessSingleFileCapacity({ ...pooled, backing })).toBe("insufficient");
    expect(assessSingleFileCapacity({ ...pooled, requiredBytes: 60, backing })).toBe("available");
    expect(
      assessSingleFileCapacity({ ...pooled, backing: { ...backing, pinnedDeviceId: "missing" } })
    ).toBe("unknown");
  });
  it("does not infer share policy or allocator choice from aggregate free space", () => {
    expect(assessSingleFileCapacity(pooled)).toBe("unknown");
    const eligibleDevices = [{ id: "a", availableBytes: 500 }];
    expect(
      assessSingleFileCapacity({ ...pooled, backing: { policyKnown: false, eligibleDevices } })
    ).toBe("unknown");
    expect(
      assessSingleFileCapacity({ ...pooled, backing: { policyKnown: true, eligibleDevices } })
    ).toBe("possible");
    expect(
      assessSingleFileCapacity({
        ...pooled,
        backing: {
          policyKnown: true,
          eligibleDevices: [...eligibleDevices, { id: "b", availableBytes: null }],
        },
      })
    ).toBe("unknown");
  });
  it("preserves ordinary filesystem checks and rejects invalid or unknown capacity", () => {
    expect(assessSingleFileCapacity({ ...pooled, scope: "filesystem" })).toBe("available");
    expect(assessSingleFileCapacity({ ...pooled, scope: "filesystem", availableBytes: 99 })).toBe(
      "insufficient"
    );
    expect(assessSingleFileCapacity({ ...pooled, scope: "filesystem", availableBytes: null })).toBe(
      "unknown"
    );
    expect(assessSingleFileCapacity({ ...pooled, requiredBytes: NaN })).toBe("unknown");
  });
  it("recognises container-remapped shfs and decodes mount escapes at path boundaries", () => {
    const mounts =
      "/dev/root / ext4 rw 0 0\nshfs /data fuse rw 0 0\n/dev/sda /data/local xfs rw 0 0\nshfs /media\\040files fuse.shfs rw 0 0\n";
    expect(mountCapacityScope("/data/movie", mounts)).toBe("pooled");
    expect(mountCapacityScope("/data/local/movie", mounts)).toBe("filesystem");
    expect(mountCapacityScope("/database/movie", mounts)).toBe("filesystem");
    expect(mountCapacityScope("/media files/movie", mounts)).toBe("pooled");
    expect(mountCapacityScope("/data", "")).toBe("unknown");
    expect(mountCapacityScope("/a\tb/movie", "shfs /a\\011b fuse.shfs rw 0 0")).toBe("pooled");
  });
});

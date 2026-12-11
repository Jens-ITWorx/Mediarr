import { describe, expect, it } from "vitest";
import { filesystemAdvice, unraidPathAdvice, unraidShareOf } from "./topology.js";

const probe = (
  filesystemType: string | null,
  supportsReflink = false,
  supportsHardlink = true
) => ({
  filesystemType,
  supportsReflink,
  supportsHardlink,
});

describe("filesystem-specific advice (TODO 121)", () => {
  it("explains ZFS, Btrfs, XFS, shfs, overlay and network mounts", () => {
    expect(filesystemAdvice("/data", probe("zfs")).join()).toMatch(/one dataset.*block cloning/);
    expect(filesystemAdvice("/data", probe("zfs", true)).join()).not.toMatch(/block cloning/);
    expect(filesystemAdvice("/data", probe("btrfs", true)).join()).toMatch(
      /subvolume.*reflink copies work/
    );
    expect(filesystemAdvice("/data", probe("xfs", false)).join()).toMatch(/reflink=0/);
    expect(filesystemAdvice("/data", probe("xfs", true))).toEqual([]);
    expect(filesystemAdvice("/mnt/user/data", probe("fuse.shfs")).join()).toMatch(/same share/);
    expect(filesystemAdvice("/media", probe("overlay")).join()).toMatch(
      /lost when the container is recreated/
    );
    expect(filesystemAdvice("/nas", probe("nfs4")).join()).toMatch(/network filesystem/);
    expect(filesystemAdvice("/x", probe("fuse.rclone", false, false)).join()).toMatch(
      /hardlinks were refused/
    );
    expect(filesystemAdvice("/x", probe("ext4"))).toEqual([]);
    expect(filesystemAdvice("/x", probe(null))).toEqual([]);
  });
});

describe("Unraid path awareness (TODO 122)", () => {
  it("tells array disks and pools apart from user shares", () => {
    expect(unraidPathAdvice("/mnt/disk3/Media").join()).toMatch(/array disk directly/);
    expect(unraidPathAdvice("/mnt/cache/appdata/x").join()).toMatch(/pool directly/);
    expect(unraidPathAdvice("/mnt/user/ExampleMedia")).toEqual([]);
    expect(unraidPathAdvice("/mnt/disks/usb/x")).toEqual([]);
    expect(unraidPathAdvice("/data/media")).toEqual([]);
  });

  it("finds the share a path belongs to", () => {
    expect(unraidShareOf("/mnt/user/data/downloads")).toBe("data");
    expect(unraidShareOf("/mnt/cache/data/media")).toBe("data");
    expect(unraidShareOf("/mnt/disk2/Media/Films")).toBe("Media");
    expect(unraidShareOf("/data/media")).toBeNull();
  });
});

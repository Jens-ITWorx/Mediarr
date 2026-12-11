import { describe, expect, it } from "vitest";
import { isPermissionError, permissionDetail } from "./permission-fix.js";

const DIR = 0o040000;
const FILE = 0o100000;

describe("permission failure detail (OP106)", () => {
  it("recognises permission errors only", () => {
    expect(isPermissionError("EACCES: permission denied, open '/data/movies/Dune.mkv'")).toBe(true);
    expect(isPermissionError("EPERM: operation not permitted, rename '/a' -> '/b'")).toBe(true);
    expect(isPermissionError("ENOENT: no such file")).toBe(false);
  });

  it("names owner, mode and the user Mediarr runs as, with a fix for the folder", () => {
    const detail = permissionDetail("import failed: EACCES: permission denied, open '/data/movies/Dune (2021)/Dune.mkv'", {
      stat: (target) => {
        if (target.endsWith(".mkv")) throw new Error("ENOENT");
        return { uid: 0, gid: 0, mode: DIR | 0o755 };
      },
      uid: 99,
      gid: 100,
    });
    expect(detail).toEqual({
      path: "/data/movies/Dune (2021)/Dune.mkv",
      ownerUid: 0,
      ownerGid: 0,
      mode: "0755",
      processUid: 99,
      processGid: 100,
      fixCommand: "chown -R 99:100 '/data/movies/Dune (2021)' && chmod -R u+rwX,g+rwX '/data/movies/Dune (2021)'",
    });
  });

  it("targets a folder itself when the error names one, and quotes awkward names", () => {
    const detail = permissionDetail("EACCES: permission denied, mkdir \"/data/it's here\"", {
      stat: () => ({ uid: 1000, gid: 1000, mode: DIR | 0o700 }),
      uid: 99,
      gid: 100,
    });
    expect(detail?.fixCommand).toBe("chown -R 99:100 '/data/it'\\''s here' && chmod -R u+rwX,g+rwX '/data/it'\\''s here'");
    expect(detail?.mode).toBe("0700");
  });

  it("still gives a command when nothing can be read and no path owner is known", () => {
    const detail = permissionDetail("EACCES: permission denied, open '/x/y.mkv'", {
      stat: () => {
        throw new Error("EACCES");
      },
      uid: null,
      gid: null,
    });
    expect(detail).toMatchObject({ ownerUid: null, mode: null, fixCommand: "chown -R 99:100 '/x' && chmod -R u+rwX,g+rwX '/x'" });
    expect(permissionDetail("permission denied without a path")).toBeNull();
    expect(permissionDetail("file mode", { stat: () => ({ uid: 1, gid: 1, mode: FILE | 0o644 }) })).toBeNull();
  });
});

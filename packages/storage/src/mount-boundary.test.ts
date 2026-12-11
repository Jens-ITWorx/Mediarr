import { mkdtemp, writeFile, lstat, symlink, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { observeMountContext, directPlacementMountsMatch } from "./mount-boundary.js";

it.runIf(process.platform === "linux")("binds mount IDs to opened objects without linking or changing the source", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mediarr-mount-fd-"));
  try {
    const file = path.join(root, "source"), alias = path.join(root, "alias");
    await writeFile(file, "synthetic mount evidence");
    const original = await lstat(file, { bigint: true });
    const expected = { deviceId: String(original.dev), inode: String(original.ino) };
    const observation = await observeMountContext(file, "file", expected);
    expect(observation).toMatchObject(expected);
    expect(observation?.key).toMatch(/^\d+:\d+:\d+$/);
    expect(await directPlacementMountsMatch(file, root, expected)).toBe(true);
    expect(await observeMountContext(file, "file", { ...expected, inode: "0" })).toBeNull();
    expect(await observeMountContext(root, "file")).toBeNull();
    await symlink(file, alias);
    expect(await observeMountContext(alias, "file", expected)).toBeNull();
    const after = await lstat(file, { bigint: true });
    expect([after.dev, after.ino, after.size, after.nlink, after.mtimeNs, after.ctimeNs])
      .toEqual([original.dev, original.ino, original.size, original.nlink, original.mtimeNs, original.ctimeNs]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

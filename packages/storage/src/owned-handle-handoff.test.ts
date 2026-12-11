import { constants } from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handoffOwnedFileHandle, lstatFence } from "./fsops.js";

let root: string, file: string, old: FileHandle;
const handles: FileHandle[] = [];
beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(tmpdir(), "mediarr-handoff-"));
  file = path.join(root, "owned.bin");
  await fsp.writeFile(file, "owned bytes", { flag: "wx" });
  old = await fsp.open(file, constants.O_RDWR | constants.O_NOFOLLOW);
  handles.push(old);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  if (path.dirname(root) !== tmpdir() || !path.basename(root).startsWith("mediarr-handoff-"))
    throw new Error("Unsafe handoff cleanup");
  await fsp.rm(root, { recursive: true });
});

it("pins the same inode with its new descriptor before closing the creator", async () => {
  const expected = await lstatFence(file);
  const next = await fsp.open(file, constants.O_RDWR | constants.O_NOFOLLOW);
  handles.push(next);
  const close = vi.spyOn(old, "close");
  vi.spyOn(fsp, "open").mockImplementation(async (_path, flags) => {
    expect(close).not.toHaveBeenCalled();
    expect(flags).toBe(constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return next;
  });
  expect(await handoffOwnedFileHandle(old, file, expected)).toBe(next);
  expect(close).toHaveBeenCalledOnce();
  expect((await next.stat({ bigint: true })).ino.toString()).toBe(expected.inode);
  expect(await lstatFence(file)).toEqual(expected);
});

it.each(["foreign", "extra link", "changed bytes"])(
  "refuses %s before retiring its descriptor",
  async (change) => {
    const expected = await lstatFence(file);
    if (change === "foreign") {
      await fsp.rename(file, path.join(root, "original.bin"));
      await fsp.writeFile(file, "owned bytes");
    } else if (change === "extra link") await fsp.link(file, path.join(root, "alias.bin"));
    else await old.write("changed bytes with different length", 0, "utf8");
    const close = vi.spyOn(old, "close");
    await expect(handoffOwnedFileHandle(old, file, expected)).rejects.toThrow(/changed|exclusive/);
    expect(close).not.toHaveBeenCalled();
    expect((await old.stat()).isFile()).toBe(true);
  }
);

it("refuses a late alias after closing the old descriptor", async () => {
  const expected = await lstatFence(file);
  const close = old.close.bind(old);
  vi.spyOn(old, "close").mockImplementation(async () => {
    await close();
    await fsp.link(file, path.join(root, "late-alias.bin"));
  });
  await expect(handoffOwnedFileHandle(old, file, expected)).rejects.toThrow(/changed|exclusive/);
  expect(await fsp.readFile(file, "utf8")).toBe("owned bytes");
});

it("accepts cached FUSE count two only until the creator descriptor closes", async () => {
  const expected = await lstatFence(file);
  const next = await fsp.open(file, constants.O_RDWR | constants.O_NOFOLLOW);
  handles.push(next);
  const stat = next.stat.bind(next);
  const close = old.close.bind(old);
  let released = false;
  vi.spyOn(next, "stat").mockImplementation(async () => {
    const actual = await stat({ bigint: true });
    return Object.assign(Object.create(Object.getPrototypeOf(actual)), actual, {
      nlink: released ? 1n : 2n,
    });
  });
  vi.spyOn(old, "close").mockImplementation(async () => {
    await close();
    released = true;
  });
  vi.spyOn(fsp, "open").mockResolvedValue(next);
  vi.spyOn(fsp, "statfs").mockResolvedValue({ type: 0x65735546 } as never);
  expect(await handoffOwnedFileHandle(old, file, expected)).toBe(next);
  expect(released).toBe(true);
});

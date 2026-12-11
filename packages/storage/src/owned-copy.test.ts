import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import fsp from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyToPartial, partialPathFor, type SourceObjectIdentity } from "./fsops.js";
import { captureTargetContainment, verifyTargetContainment } from "./target-containment.js";

describe("exclusive copy ownership persistence", () => {
  let root: string, source: string, target: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mediarr-owned-copy-"));
    source = path.join(root, "original.flac");
    target = path.join(root, "stage.flac");
    await writeFile(source, "original synthetic bytes", { flag: "wx" });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (
      path.dirname(path.resolve(root)) !== path.resolve(tmpdir()) ||
      !path.basename(root).startsWith("mediarr-owned-copy-")
    )
      throw new Error("Refusing cleanup outside the owned-copy fixture root");
    await rm(root, { recursive: true, force: true });
  });

  it.runIf(process.platform === "linux")(
    "anchors exclusive creation when the target parent is swapped after the last containment fence",
    async () => {
      const library = path.join(root, "library"),
        parent = path.join(library, "album");
      const foreign = path.join(root, "foreign"),
        detached = path.join(library, "album-detached");
      await mkdir(parent, { recursive: true });
      await mkdir(foreign);
      target = path.join(parent, "stage.flac");
      const partial = partialPathFor(target);
      const witness = await captureTargetContainment(library, target);
      const realOpen = fsp.open.bind(fsp);
      const opened: FileHandle[] = [];
      let sourceOpened = false,
        lastFencePassed = false,
        swapped = false;
      let owned: FileHandle | undefined;
      vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
        if (args[1] === "wx+") {
          expect(sourceOpened).toBe(true);
          expect(lastFencePassed).toBe(true);
          expect(String(args[0])).toMatch(new RegExp(`^/proc/${process.pid}/fd/\\d+/`));
          await rename(parent, detached);
          await symlink(foreign, parent, "dir");
          swapped = true;
        }
        const handle = await realOpen(...args);
        opened.push(handle);
        if (args[0] === source && args[1] === "r") sourceOpened = true;
        return handle;
      });
      const onCreated = vi.fn(async (_identity: SourceObjectIdentity, handle: FileHandle) => {
        owned = handle;
        expect(await verifyTargetContainment(witness)).toBe(false);
        throw new Error("fixture reviewed containment changed");
      });
      await expect(
        copyToPartial(source, target, {
          targetContainment: witness,
          cleanupExisting: false,
          retainCreatedHandle: true,
          beforeOpen: async () => {
            expect(sourceOpened).toBe(true);
            expect(await verifyTargetContainment(witness)).toBe(true);
            lastFencePassed = true;
          },
          onCreated,
        })
      ).rejects.toThrow("fixture reviewed containment changed");
      expect(swapped).toBe(true);
      expect(onCreated).toHaveBeenCalledOnce();
      expect(onCreated.mock.calls[0]![0]).toMatchObject({
        type: "file",
        sizeBytes: 0,
        linkCount: 1,
      });
      await expect(owned!.stat()).rejects.toThrow();
      for (const handle of opened) await expect(handle.stat()).rejects.toThrow();
      expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
      const detachedArtifact = await stat(path.join(detached, path.basename(partial)), {
        bigint: true,
      });
      expect({
        deviceId: String(detachedArtifact.dev),
        inode: String(detachedArtifact.ino),
        type: detachedArtifact.isFile() ? "file" : "other",
        sizeBytes: Number(detachedArtifact.size),
        linkCount: Number(detachedArtifact.nlink),
      }).toEqual(onCreated.mock.calls[0]![0]);
      const foreignEntries = await readdir(foreign);
      const foreignPartialBytes = await stat(path.join(foreign, path.basename(partial))).then(
        (entry) => entry.size,
        () => null
      );
      expect({ foreignEntries, foreignPartialBytes }).toEqual({
        foreignEntries: [],
        foreignPartialBytes: null,
      });
    }
  );

  it.runIf(process.platform !== "linux")(
    "refuses root-bound copy before source open, cleanup, admission or ownership on unsupported platforms",
    async () => {
      const witness = await captureTargetContainment(root, target);
      const partial = partialPathFor(target);
      await writeFile(partial, "unowned partial preserved", { flag: "wx" });
      const open = vi.spyOn(fsp, "open"),
        cleanup = vi.spyOn(fsp, "rm");
      const beforeOpen = vi.fn(),
        onCreated = vi.fn();
      // Default cleanup and explicitly disabled cleanup must both refuse before touching files.
      for (const cleanupExisting of [undefined, false]) {
        await expect(
          copyToPartial(source, target, {
            targetContainment: witness,
            ...(cleanupExisting === undefined ? {} : { cleanupExisting }),
            beforeOpen,
            onCreated,
          })
        ).rejects.toThrow("Root-bound exclusive copy requires Linux and no unowned cleanup");
      }
      expect(open).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(beforeOpen).not.toHaveBeenCalled();
      expect(onCreated).not.toHaveBeenCalled();
      expect(await readFile(partial, "utf8")).toBe("unowned partial preserved");
      expect(await readdir(root)).toEqual([".stage.flac.mediarr-partial", "original.flac"]);
      await rm(partial);
      await expect(
        copyToPartial(source, target, {
          targetContainment: witness,
          cleanupExisting: false,
          beforeOpen,
          onCreated,
        })
      ).rejects.toThrow("Root-bound exclusive copy requires Linux and no unowned cleanup");
      expect(await readdir(root)).toEqual(["original.flac"]);
      expect(open).not.toHaveBeenCalled();
      expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
    }
  );

  it.runIf(process.platform === "linux")(
    "closes source and anchored directories when the final admission fence refuses",
    async () => {
      target = path.join(root, "album", "stage.flac");
      await mkdir(path.dirname(target));
      const witness = await captureTargetContainment(root, target);
      const realOpen = fsp.open.bind(fsp),
        opened: FileHandle[] = [];
      vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        opened.push(handle);
        return handle;
      });
      const onCreated = vi.fn();
      await expect(
        copyToPartial(source, target, {
          targetContainment: witness,
          cleanupExisting: false,
          onCreated,
          beforeOpen: async () => {
            expect(opened).toHaveLength(3);
            throw new Error("fixture admission refused after anchoring");
          },
        })
      ).rejects.toThrow("fixture admission refused after anchoring");
      expect(onCreated).not.toHaveBeenCalled();
      for (const handle of opened) await expect(handle.stat()).rejects.toThrow();
      expect(await readdir(path.dirname(target))).toEqual([]);
    }
  );

  it.runIf(process.platform === "linux")(
    "rejects a relative binding to another parent before creating any partial",
    async () => {
      const parent = path.join(root, "album"),
        other = path.join(root, "other");
      await mkdir(parent);
      await mkdir(other);
      target = path.join(parent, "stage.flac");
      const witness = await captureTargetContainment(root, target);
      const malformed = { ...witness, relativePath: "other/stage.flac" };
      const beforeOpen = vi.fn(),
        onCreated = vi.fn();
      await expect(
        copyToPartial(source, target, {
          targetContainment: malformed,
          cleanupExisting: false,
          beforeOpen,
          onCreated,
        })
      ).rejects.toThrow("Reviewed copy-root relative destination changed");
      expect(beforeOpen).not.toHaveBeenCalled();
      expect(onCreated).not.toHaveBeenCalled();
      expect(await readdir(parent)).toEqual([]);
      expect(await readdir(other)).toEqual([]);
    }
  );

  it("awaits durable exclusive-object ownership before copying any source bytes", async () => {
    let entered!: () => void, release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const persisted = new Promise<void>((resolve) => {
      release = resolve;
    });
    const copying = copyToPartial(source, target, {
      cleanupExisting: false,
      onCreated: async () => {
        entered();
        await persisted;
      },
    });
    await enteredPromise;
    try {
      expect(
        await Promise.race([
          copying.then(() => "copied-before-persistence"),
          delay(100).then(() => "waiting"),
        ])
      ).toBe("waiting");
      expect((await stat(partialPathFor(target))).size).toBe(0);
    } finally {
      release();
      await copying;
    }
    expect(await readFile(partialPathFor(target), "utf8")).toBe("original synthetic bytes");
  });

  it("does not write bytes when asynchronous ownership persistence refuses", async () => {
    const refused = Promise.reject(new Error("fixture durable ownership refused"));
    void refused.catch(() => undefined);
    await expect(
      copyToPartial(source, target, { cleanupExisting: false, onCreated: () => refused })
    ).rejects.toThrow("fixture durable ownership refused");
    expect((await stat(partialPathFor(target))).size).toBe(0);
    expect(await readFile(source, "utf8")).toBe("original synthetic bytes");
  });

  it("hands the original exclusive R/W descriptor to its owner and retains it after a successful copy", async () => {
    let owned: FileHandle | undefined;
    try {
      await copyToPartial(source, target, {
        cleanupExisting: false,
        retainCreatedHandle: true,
        onCreated: async (identity, handle) => {
          expect(identity.sizeBytes).toBe(0);
          owned = handle;
        },
      });
      expect(owned).toBeDefined();
      const facts = await owned!.stat({ bigint: true });
      expect(facts.size).toBe(BigInt(Buffer.byteLength("original synthetic bytes")));
      expect(facts.ino).not.toBe((await stat(source, { bigint: true })).ino);
      const bytes = Buffer.alloc(8);
      expect((await owned!.read(bytes, 0, 8, 0)).bytesRead).toBe(8);
      expect(bytes.toString()).toBe("original");
    } finally {
      await owned?.close();
    }
  });

  it("rejects path substitution without overwriting the substituted file", async () => {
    const partial = partialPathFor(target);
    await expect(
      copyToPartial(source, target, {
        cleanupExisting: false,
        onCreated: async () => {
          await rename(partial, `${partial}.owned`);
          await writeFile(partial, "foreign preserved bytes", { flag: "wx" });
        },
      })
    ).rejects.toThrow();
    expect(await readFile(partial, "utf8")).toBe("foreign preserved bytes");
    expect(await readFile(`${partial}.owned`, "utf8")).toBe("original synthetic bytes");
  });

  it("refuses pre-cancellation before creating a partial", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      copyToPartial(source, target, { cleanupExisting: false, signal: controller.signal })
    ).rejects.toThrow();
    await expect(stat(partialPathFor(target))).rejects.toThrow();
  });

  it("refuses existing unowned output without calling the ownership callback", async () => {
    await writeFile(partialPathFor(target), "foreign bytes", { flag: "wx" });
    const onCreated = vi.fn();
    await expect(
      copyToPartial(source, target, { cleanupExisting: false, onCreated })
    ).rejects.toThrow();
    expect(onCreated).not.toHaveBeenCalled();
    expect(await readFile(partialPathFor(target), "utf8")).toBe("foreign bytes");
  });

  it("closes retained output when final source-descriptor cleanup fails", async () => {
    const realOpen = fsp.open.bind(fsp);
    let input: FileHandle | undefined, owned: FileHandle | undefined;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      if (args[0] === source) {
        input = handle;
        vi.spyOn(handle, "close").mockRejectedValueOnce(new Error("fixture source close failed"));
      }
      return handle;
    });
    try {
      await expect(
        copyToPartial(source, target, {
          cleanupExisting: false,
          retainCreatedHandle: true,
          onCreated: (_identity, handle) => {
            owned = handle;
          },
        })
      ).rejects.toThrow("fixture source close failed");
      await expect(owned!.stat()).rejects.toThrow();
    } finally {
      vi.restoreAllMocks();
      await input?.close();
      await owned?.close();
    }
  });

  it("keeps bytes unwritten and closes the descriptor when cancelled during ownership persistence", async () => {
    const controller = new AbortController();
    let owned: FileHandle | undefined;
    await expect(
      copyToPartial(source, target, {
        cleanupExisting: false,
        retainCreatedHandle: true,
        signal: controller.signal,
        onCreated: async (_identity, handle) => {
          owned = handle;
          controller.abort();
          await Promise.resolve();
        },
      })
    ).rejects.toThrow();
    expect((await stat(partialPathFor(target))).size).toBe(0);
    await expect(owned!.stat()).rejects.toThrow();
  });

  it("completes short descriptor writes without dropping copied bytes", async () => {
    await copyToPartial(source, target, {
      cleanupExisting: false,
      onCreated: (_identity, handle) => {
        const actualWrite = handle.write.bind(handle);
        vi.spyOn(handle, "write").mockImplementationOnce(() => actualWrite("ori", 0, "utf8"));
      },
    });
    expect(await readFile(partialPathFor(target), "utf8")).toBe("original synthetic bytes");
  });
});

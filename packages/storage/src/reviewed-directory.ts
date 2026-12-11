import { constants } from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { verifyTargetContainment, type TargetContainmentEvidence } from "./target-containment.js";

/** Creates only the reviewed file's parents through no-follow Linux directory descriptors. */
export async function ensureReviewedTargetDirectory(
  evidence: TargetContainmentEvidence,
  beforeCreate: () => Promise<void>,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  if (process.platform !== "linux") throw new Error("Reviewed directory creation requires Linux");
  const components = evidence.relativePath.split("/");
  if (
    !path.isAbsolute(evidence.rootPath) ||
    !path.isAbsolute(evidence.rootRealPath) ||
    !path.isAbsolute(evidence.targetPath) ||
    evidence.relativePath.length > 8192 ||
    evidence.relativePath.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(evidence.relativePath) ||
    components.length > 128 ||
    components.some((part) => !part || part === "." || part === "..") ||
    !/^\d{1,64}$/.test(evidence.rootDeviceId) ||
    !/^\d{1,64}$/.test(evidence.rootInode) ||
    ![
      path.resolve(evidence.rootPath, ...components),
      path.resolve(evidence.rootRealPath, ...components),
    ].includes(path.resolve(evidence.targetPath))
  )
    throw new Error("Invalid reviewed directory binding");
  const handles: FileHandle[] = [];
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const verify = async () => {
    signal?.throwIfAborted();
    if (!(await verifyTargetContainment(evidence)))
      throw new Error("Reviewed directory root changed");
  };
  try {
    await verify();
    let directory = await fsp.open(evidence.rootRealPath, flags);
    handles.push(directory);
    const root = await directory.stat({ bigint: true });
    if (
      !root.isDirectory() ||
      String(root.dev) !== evidence.rootDeviceId ||
      String(root.ino) !== evidence.rootInode
    )
      throw new Error("Reviewed directory root identity changed");
    let currentPath = evidence.rootRealPath;
    const verifyDirectory = async () => {
      await verify();
      // A held descriptor must not authorize mkdir after its parent was moved out of the root.
      if ((await fsp.realpath(`/proc/${process.pid}/fd/${directory.fd}`)) !== currentPath)
        throw new Error("Reviewed directory descriptor moved");
    };
    for (const component of components.slice(0, -1)) {
      await verifyDirectory();
      const anchored = `/proc/${process.pid}/fd/${directory.fd}/${component}`;
      let child: FileHandle;
      try {
        child = await fsp.open(anchored, flags);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        await beforeCreate();
        await verifyDirectory();
        try {
          await fsp.mkdir(anchored);
          await directory.sync();
        } catch (creation) {
          if ((creation as NodeJS.ErrnoException).code !== "EEXIST") throw creation;
        }
        child = await fsp.open(anchored, flags);
      }
      handles.push(child);
      directory = child;
      currentPath = path.join(currentPath, component);
    }
    await verifyDirectory();
  } finally {
    for (const handle of handles.reverse()) await handle.close();
  }
}

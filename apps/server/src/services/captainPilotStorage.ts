import { constants } from "node:fs";
import { access, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { captureTargetContainment, observeMountContext } from "@mediarr/storage";

export const CAPTAIN_MOVIE_REF = "movie:8754d510-dcaf-45c4-a04e-655798c9ba8c";
export const CAPTAIN_SLOT = "default";
export const CAPTAIN_LIBRARY = "/Films";
export const CAPTAIN_LEAF = "/Films/Captain Fantastic (2016)";

function mountAccess(inventory: string, key: string, directory: string, mode: "ro" | "rw") {
  const id = key.split(":").at(-1);
  return inventory.split("\n").some((line) => {
    const fields = line.split(" ");
    return (
      fields[0] === id &&
      fields[4]?.replace(/\\040/g, " ") === directory &&
      fields[5]?.split(",").includes(mode)
    );
  });
}

/** Prove that the current process sees just the canonical film leaf as a distinct writable bind. */
export async function observeCaptainPilotMount(): Promise<string | null> {
  if (process.platform !== "linux") return null;
  try {
    const [source, leaf, library, destination, inventory] = await Promise.all([
      observeMountContext(CAPTAIN_LIBRARY, "dir"),
      observeMountContext(CAPTAIN_LEAF, "dir"),
      realpath(CAPTAIN_LIBRARY),
      realpath(CAPTAIN_LEAF),
      readFile("/proc/self/mountinfo", "utf8"),
    ]);
    if (
      !source ||
      !leaf ||
      source.key === leaf.key ||
      library !== CAPTAIN_LIBRARY ||
      destination !== CAPTAIN_LEAF ||
      !mountAccess(inventory, source.key, library, "ro") ||
      !mountAccess(inventory, leaf.key, destination, "rw")
    )
      return null;
    await access(destination, constants.W_OK);
    return JSON.stringify([source, leaf]);
  } catch {
    return null;
  }
}

export async function verifyCaptainPilotTarget(target: string): Promise<boolean> {
  if (
    !path.posix.isAbsolute(target) ||
    path.posix.normalize(target) !== target ||
    (target !== CAPTAIN_LEAF && !target.startsWith(CAPTAIN_LEAF + "/"))
  )
    return false;
  try {
    if (target !== CAPTAIN_LEAF) await captureTargetContainment(CAPTAIN_LEAF, target);
    return true;
  } catch {
    return false;
  }
}

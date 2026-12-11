import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

export type CapacityScope = "filesystem" | "pooled" | "unknown";
export type CapacityReason = "shfs-placement-unknown" | "capacity-unavailable" | null;
export interface MountFilesystem {
  type: string;
  source: string;
  pooled: boolean;
}

/** Read-only mount observation. Never infer a backing disk from shfs's virtual device id. */
export function mountCapacityScope(dir: string, mounts: string): CapacityScope {
  const mount = mountFilesystem(dir, mounts);
  return mount?.pooled ? "pooled" : mount ? "filesystem" : "unknown";
}

export function mountFilesystem(dir: string, mounts: string): MountFilesystem | null {
  const resolved = path.posix.resolve(dir);
  let best: { length: number; filesystem: MountFilesystem } | null = null;
  const decode = (value: string) =>
    value.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8))
    );
  for (const line of mounts.split("\n")) {
    const [source, encodedMount, type] = line.trim().split(/\s+/);
    if (!source || !encodedMount || !type) continue;
    const mount = decode(encodedMount);
    if (resolved !== mount && !resolved.startsWith(mount.endsWith("/") ? mount : `${mount}/`))
      continue;
    if (best && best.length >= mount.length) continue;
    best = {
      length: mount.length,
      filesystem: {
        type: type.toLowerCase(),
        source: decode(source),
        pooled:
          type.toLowerCase() === "fuse.shfs" ||
          (type.toLowerCase() === "fuse" && decode(source).toLowerCase() === "shfs"),
      },
    };
  }
  return best?.filesystem ?? null;
}

export async function observeMountFilesystem(dir: string): Promise<MountFilesystem | null> {
  if (process.platform !== "linux") return null;
  try {
    return mountFilesystem(await realpath(dir), await readFile("/proc/mounts", "utf8"));
  } catch {
    return null;
  }
}

export async function observeCapacityScope(dir: string): Promise<CapacityScope> {
  // Windows has no proc mount table; retain the existing ordinary-filesystem behavior.
  if (process.platform !== "linux") return "filesystem";
  const mount = await observeMountFilesystem(dir);
  return mount?.pooled ? "pooled" : mount ? "filesystem" : "unknown";
}

export interface BackingCapacityEvidence {
  /** Only an authoritative share-policy observation can establish this eligible set. */
  policyKnown: boolean;
  eligibleDevices: { id: string; availableBytes: number | null }[];
  /** Existing material may be pinned to one physical backing filesystem. */
  pinnedDeviceId?: string;
}

/** A snapshot, not a reservation or a guarantee about the allocator's next choice. */
export function assessSingleFileCapacity(input: {
  scope: CapacityScope;
  availableBytes: number | null;
  requiredBytes: number;
  backing?: BackingCapacityEvidence;
}): "available" | "possible" | "insufficient" | "unknown" {
  const valid = (value: number | null | undefined): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!valid(input.requiredBytes)) return "unknown";
  if (input.scope === "filesystem")
    return !valid(input.availableBytes)
      ? "unknown"
      : input.availableBytes >= input.requiredBytes
        ? "available"
        : "insufficient";
  if (input.scope !== "pooled") return "unknown";
  const evidence = input.backing;
  if (!evidence) return "unknown";
  if (evidence.pinnedDeviceId !== undefined) {
    const matches = evidence.eligibleDevices.filter(
      (device) => device.id === evidence.pinnedDeviceId
    );
    if (matches.length !== 1 || !valid(matches[0]!.availableBytes)) return "unknown";
    return matches[0]!.availableBytes! >= input.requiredBytes ? "available" : "insufficient";
  }
  if (
    !evidence.policyKnown ||
    evidence.eligibleDevices.length === 0 ||
    new Set(evidence.eligibleDevices.map((device) => device.id)).size !==
      evidence.eligibleDevices.length ||
    evidence.eligibleDevices.some((device) => !valid(device.availableBytes))
  )
    return "unknown";
  return evidence.eligibleDevices.some((device) => device.availableBytes! >= input.requiredBytes)
    ? "possible"
    : "insufficient";
}

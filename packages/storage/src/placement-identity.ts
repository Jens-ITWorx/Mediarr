import { lstat } from "node:fs/promises";

/** Metadata-only journal observation. It is not a content digest or a source-consuming grant. */
export interface PlacementIdentity {
  version: 1; type: "file"; deviceId: string; inode: string; sizeBytes: number; mtimeNs: string; ctimeNs: string; mtime: string;
}
export function parsePlacementIdentity(raw: unknown): PlacementIdentity | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== 8 || value.version !== 1 || value.type !== "file" ||
      typeof value.deviceId !== "string" || !/^\d{1,64}$/.test(value.deviceId) || typeof value.inode !== "string" || !/^\d{1,64}$/.test(value.inode) ||
      typeof value.sizeBytes !== "number" || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes < 0 ||
      typeof value.mtimeNs !== "string" || !/^-?\d{1,30}$/.test(value.mtimeNs) || typeof value.ctimeNs !== "string" || !/^-?\d{1,30}$/.test(value.ctimeNs) ||
      typeof value.mtime !== "string" || value.mtime.length > 40 || !Number.isFinite(Date.parse(value.mtime)) || new Date(value.mtime).toISOString() !== value.mtime) return null;
  if (BigInt(value.mtimeNs) / 1_000_000n !== BigInt(Date.parse(value.mtime))) return null;
  return { version: 1, type: "file", deviceId: value.deviceId, inode: value.inode, sizeBytes: value.sizeBytes,
    mtimeNs: value.mtimeNs, ctimeNs: value.ctimeNs, mtime: value.mtime };
}
export async function capturePlacementIdentity(file: string): Promise<PlacementIdentity | null> {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || !Number.isSafeInteger(Number(stat.size))) return null;
  return { version: 1, type: "file", deviceId: String(stat.dev), inode: String(stat.ino), sizeBytes: Number(stat.size),
    mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), mtime: new Date(Number(stat.mtimeMs)).toISOString() };
}

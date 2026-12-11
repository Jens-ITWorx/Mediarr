import { createHash } from "node:crypto";
import type { OrphanScanResult } from "@mediarr/storage";
import { z } from "zod";

export const MAX_ORPHAN_FINDINGS = 2_000;
export const MAX_ORPHAN_UNAVAILABLE_PATHS = 100;

const inventorySchema = z.object({
  version: z.literal(1),
  roots: z.array(z.string()).min(1).max(32),
  orphans: z.array(z.object({ path: z.string(), sizeBytes: z.number().safe().nonnegative() })).max(MAX_ORPHAN_FINDINGS),
  examined: z.number().safe().int().nonnegative(),
  complete: z.boolean(),
  truncatedOrphans: z.boolean(),
  unavailableCount: z.number().safe().int().nonnegative(),
  unavailablePaths: z.array(z.object({
    path: z.string(),
    operation: z.enum(["list-directory", "stat-file"]),
    reason: z.enum(["permission-denied", "missing", "read-failed"]),
  })).max(MAX_ORPHAN_UNAVAILABLE_PATHS),
  nextCursor: z.object({
    rootIndex: z.number().int().min(0).max(31),
    after: z.array(z.string().regex(/^(?!\.{1,2}$)[^/\\\0]+$/)).min(1),
  }).nullable(),
});

type OrphanInventory = z.infer<typeof inventorySchema>;

export function orphanInventoryKey(roots: string[]): string {
  return `ownership-orphans:${createHash("sha256").update(JSON.stringify(roots)).digest("hex").slice(0, 32)}`;
}

export function readOrphanInventory(value: string | null | undefined, roots: string[]): OrphanInventory | null {
  if (!value) return null;
  try {
    const parsed = inventorySchema.safeParse(JSON.parse(value));
    if (!parsed.success) return null;
    const result = parsed.data;
    if (JSON.stringify(result.roots) !== JSON.stringify(roots)) return null;
    if (result.nextCursor && result.nextCursor.rootIndex >= roots.length) return null;
    if (result.unavailableCount < result.unavailablePaths.length) return null;
    if (result.complete !== (!result.nextCursor && result.unavailableCount === 0)) return null;
    return result;
  } catch {
    return null;
  }
}

export function appendOrphanInventory(roots: string[], previous: OrphanInventory | null, scan: OrphanScanResult): OrphanInventory {
  const orphans = new Map((previous?.orphans ?? []).map((orphan) => [orphan.path, orphan]));
  for (const orphan of scan.orphans) orphans.set(orphan.path, orphan);
  const unavailableCount = (previous?.unavailableCount ?? 0) + scan.unavailableCount;
  return {
    version: 1,
    roots,
    orphans: [...orphans.values()].slice(0, MAX_ORPHAN_FINDINGS),
    examined: (previous?.examined ?? 0) + scan.examined,
    complete: scan.complete && unavailableCount === 0,
    truncatedOrphans: Boolean(previous?.truncatedOrphans) || scan.truncatedOrphans || orphans.size > MAX_ORPHAN_FINDINGS,
    unavailableCount,
    unavailablePaths: [...(previous?.unavailablePaths ?? []), ...scan.unavailablePaths].slice(0, MAX_ORPHAN_UNAVAILABLE_PATHS),
    nextCursor: scan.nextCursor,
  };
}

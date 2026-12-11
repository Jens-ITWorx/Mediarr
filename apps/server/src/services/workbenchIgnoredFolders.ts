import { randomUUID } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";

/**
 * OP102 — "ignore this folder from now on" for Workbench sources. A row only hides a folder from
 * the import browser's suggestions; it never touches disk, never deletes media and can be undone.
 * Paths are root-relative with forward slashes; a folder inside an ignored folder counts as ignored.
 */
export interface IgnoredFolderRow {
  id: string;
  rootId: string;
  relativePath: string;
  createdAt: string;
}

/** Canonical root-relative folder path, or null when it is the root itself or escapes it. */
export function normalizeIgnoredRelative(value: string): string | null {
  const parts = value.replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return null;
  const joined = parts.join("/");
  return joined.length > 4096 ? null : joined;
}

/** The ignored folder that equals or contains `relativePath`, if any. */
export function ignoredAncestor<T extends { relativePath: string }>(
  relativePath: string,
  ignored: readonly T[]
): T | null {
  const target = normalizeIgnoredRelative(relativePath);
  if (!target) return null;
  let best: T | null = null;
  for (const row of ignored) {
    if (target === row.relativePath || target.startsWith(`${row.relativePath}/`)) {
      if (!best || row.relativePath.length > best.relativePath.length) best = row;
    }
  }
  return best;
}

export async function listIgnoredFolders(db: Db, rootId?: string): Promise<IgnoredFolderRow[]> {
  let query = db
    .selectFrom("workbench_ignored_folders")
    .select(["id", "root_id", "relative_path", "created_at"])
    .orderBy("root_id")
    .orderBy("relative_path")
    .limit(1000);
  if (rootId) query = query.where("root_id", "=", rootId);
  const rows = await query.execute();
  return rows.map((row) => ({
    id: row.id,
    rootId: row.root_id,
    relativePath: row.relative_path,
    createdAt: row.created_at,
  }));
}

/** Idempotent: ignoring an already ignored folder returns the existing row. */
export async function addIgnoredFolder(
  trx: Db,
  rootId: string,
  relativePath: string
): Promise<IgnoredFolderRow> {
  const existing = await trx
    .selectFrom("workbench_ignored_folders")
    .select(["id", "root_id", "relative_path", "created_at"])
    .where("root_id", "=", rootId)
    .where("relative_path", "=", relativePath)
    .executeTakeFirst();
  if (existing)
    return {
      id: existing.id,
      rootId: existing.root_id,
      relativePath: existing.relative_path,
      createdAt: existing.created_at,
    };
  const row = { id: randomUUID(), root_id: rootId, relative_path: relativePath, created_at: nowIso() };
  await trx.insertInto("workbench_ignored_folders").values(row).execute();
  return { id: row.id, rootId, relativePath, createdAt: row.created_at };
}

export async function removeIgnoredFolder(trx: Db, id: string): Promise<boolean> {
  const result = await trx
    .deleteFrom("workbench_ignored_folders")
    .where("id", "=", id)
    .executeTakeFirst();
  return Number(result.numDeletedRows ?? 0) > 0;
}

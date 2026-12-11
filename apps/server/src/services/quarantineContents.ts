import path from "node:path";
import type { Db, QuarantineItemsTable } from "@mediarr/database";
import { classifyPayload, lstatSourceIdentity } from "@mediarr/storage";

/**
 * OP083 — what a quarantined item holds, read-only, before the operator decides: whether the file
 * is still there unchanged (device/inode/size as recorded), what its leading bytes say now (the same
 * cheap magic-byte check the payload gate uses; nothing is parsed, played or unpacked), and the other
 * files of the same payload still in quarantine. Never moves, opens for writing or deletes anything.
 */
export interface QuarantineContents {
  state: "unchanged" | "changed" | "missing" | "not_a_file" | "outside_root";
  sizeBytes: number | null;
  declaredKind: string | null;
  detectedType: string | null;
  classificationNow: string | null;
  payload: { id: string; name: string; sizeBytes: number; classification: string }[];
}

export async function quarantineContents(
  db: Db,
  root: string,
  item: QuarantineItemsTable,
  visibleSiblings: (rows: QuarantineItemsTable[]) => Promise<QuarantineItemsTable[]>
): Promise<QuarantineContents> {
  const siblingRows = item.grab_id
    ? await db
        .selectFrom("quarantine_items")
        .selectAll()
        .where("grab_id", "=", item.grab_id)
        .where("released_at", "is", null)
        .orderBy("original_path")
        .limit(200)
        .execute()
    : [item];
  const payload = (await visibleSiblings(siblingRows)).map((row) => ({
    id: row.id,
    name: path.basename(row.original_path),
    sizeBytes: Number(row.size_bytes),
    classification: row.classification,
  }));
  const base = { sizeBytes: null, declaredKind: null, detectedType: null, classificationNow: null, payload };
  const relative = path.relative(path.resolve(root), path.resolve(item.quarantine_path));
  if (relative === "" || (relative === ".." || relative.startsWith(`..${path.sep}`)) || path.isAbsolute(relative)) return { state: "outside_root", ...base };
  let identity;
  try {
    identity = await lstatSourceIdentity(item.quarantine_path);
  } catch {
    return { state: "missing", ...base };
  }
  if (identity.type !== "file") return { state: "not_a_file", ...base, sizeBytes: identity.sizeBytes };
  const unchanged =
    identity.deviceId === item.device_id &&
    identity.inode === item.inode &&
    identity.sizeBytes === Number(item.size_bytes);
  let verdict: Awaited<ReturnType<typeof classifyPayload>> | null = null;
  try {
    verdict = await classifyPayload(item.quarantine_path);
  } catch {
    verdict = null;
  }
  return {
    state: unchanged ? "unchanged" : "changed",
    sizeBytes: identity.sizeBytes,
    declaredKind: verdict?.declaredKind ?? null,
    detectedType: verdict?.detectedType ?? null,
    classificationNow: verdict?.classification ?? null,
    payload,
  };
}

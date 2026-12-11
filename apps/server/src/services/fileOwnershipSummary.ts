import type { Db } from "@mediarr/database";

/**
 * VI029 — the ownership seal shown on every library file row. Read-only presentation of the
 * Ownership Graph (M29); it never authorizes an effect.
 *
 * - `managed`: an active `library` claim binds this FileAsset to its physical bytes.
 * - `external`: the bytes are claimed only by other owners (torrent, import source, …).
 * - `unknown`: no ownership evidence has been recorded; it is never presented as managed.
 *
 * `checkedAt` is the physical file's last ownership observation (`physical_files.last_seen_at`).
 */
export type FileOwnershipState = "managed" | "external" | "unknown";
export interface FileOwnershipSummary {
  state: FileOwnershipState;
  checkedAt: string | null;
  /** other active owners of the same bytes (for example a seeding torrent) */
  sharedWith: string[];
}

const CHUNK = 400;

export async function fileOwnershipSummaries(
  db: Db,
  fileAssetIds: readonly string[]
): Promise<Map<string, FileOwnershipSummary>> {
  const ids = [...new Set(fileAssetIds.filter((id) => typeof id === "string" && id.length > 0))];
  const out = new Map<string, FileOwnershipSummary>();
  for (const id of ids) out.set(id, { state: "unknown", checkedAt: null, sharedWith: [] });
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const library = await db
      .selectFrom("ownership_claims as c")
      .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
      .select(["c.owner_ref", "c.physical_file_id", "p.last_seen_at"])
      .where("c.owner_kind", "=", "library")
      .where("c.active", "=", 1)
      .where("c.owner_ref", "in", chunk)
      .execute();
    const physicalIds = [...new Set(library.map((row) => row.physical_file_id))];
    const others = physicalIds.length
      ? await db
          .selectFrom("ownership_claims")
          .select(["physical_file_id", "owner_kind"])
          .where("active", "=", 1)
          .where("owner_kind", "!=", "library")
          .where("physical_file_id", "in", physicalIds)
          .execute()
      : [];
    for (const row of library) {
      const shared = [
        ...new Set(
          others.filter((o) => o.physical_file_id === row.physical_file_id).map((o) => o.owner_kind)
        ),
      ].sort();
      const previous = out.get(row.owner_ref);
      const checkedAt =
        previous?.checkedAt && previous.checkedAt > row.last_seen_at
          ? previous.checkedAt
          : row.last_seen_at;
      out.set(row.owner_ref, {
        state: "managed",
        checkedAt,
        sharedWith: [...new Set([...(previous?.sharedWith ?? []), ...shared])].sort(),
      });
    }
    // Files without a library claim: are the same bytes (device + inode) owned by someone else?
    const unclaimed = chunk.filter((id) => out.get(id)?.state === "unknown");
    if (!unclaimed.length) continue;
    const external = await db
      .selectFrom("file_assets as f")
      .innerJoin("physical_files as p", (join) =>
        join.onRef("p.device_id", "=", "f.device_id").onRef("p.inode", "=", "f.inode")
      )
      .innerJoin("ownership_claims as c", "c.physical_file_id", "p.id")
      .select(["f.id", "c.owner_kind", "p.last_seen_at"])
      .where("c.active", "=", 1)
      .where("c.owner_kind", "!=", "library")
      .where("f.id", "in", unclaimed)
      .execute();
    for (const row of external) {
      const previous = out.get(row.id)!;
      out.set(row.id, {
        state: "external",
        checkedAt:
          previous.checkedAt && previous.checkedAt > row.last_seen_at
            ? previous.checkedAt
            : row.last_seen_at,
        sharedWith: [...new Set([...previous.sharedWith, row.owner_kind])].sort(),
      });
    }
  }
  return out;
}

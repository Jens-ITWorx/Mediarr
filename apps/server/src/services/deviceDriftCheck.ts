import type { Db } from "@mediarr/database";
import { statIdentity, type StatIdentity } from "@mediarr/storage";

/**
 * A container or host restart can renumber every mount, which leaves each recorded device number
 * stale until the next library scan (see fileDeviceRefresh.ts). The scan runs once a day, so
 * without this check every identity guard refused files for up to a day after each deploy.
 *
 * This reads the metadata of a handful of registered files at start-up. When one of them is
 * provably the same file (same inode) on another device number than recorded, the library scan is
 * due now. It reads metadata only and decides nothing else.
 */
export async function libraryDeviceDrifted(
  db: Db,
  options: { sample?: number; identity?: (filePath: string) => Promise<StatIdentity> } = {}
): Promise<boolean> {
  const identity = options.identity ?? statIdentity;
  const rows = await db
    .selectFrom("file_assets")
    .select(["path", "device_id", "inode"])
    .where("missing_since", "is", null)
    .where("device_id", "is not", null)
    .where("inode", "is not", null)
    .orderBy("id") // ids are random, so this is a spread over the library, not one folder
    .limit(options.sample ?? 24)
    .execute();
  for (const row of rows) {
    let live: StatIdentity;
    try {
      live = await identity(row.path);
    } catch {
      continue; // gone or unreadable: says nothing about the mount
    }
    if (live.inode === row.inode && live.deviceId !== row.device_id) return true;
  }
  return false;
}

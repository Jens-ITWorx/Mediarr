import path from "node:path";
import type { Db } from "@mediarr/database";
import { statIdentity, documentAnalysisIsStale, type StatIdentity } from "@mediarr/storage";

/**
 * The kernel numbers a mount when it is set up, so a container recreate or a host restart can hand
 * every library folder a new device number while the files themselves are untouched (live: every
 * recorded "62" became "70"). A recorded device number that no longer matches made each identity
 * guard refuse the file and kept a deleted file "unknown" instead of "missing".
 *
 * Step 1 repairs the recorded number, and only that, for a file that is provably the same one:
 * same registered path, same inode, same size and same modification time.
 *
 * Step 2 uses those files as proof about the mount itself. When enough provably unchanged files
 * under one registered library folder all moved from the same old number to the same new number,
 * and that folder itself now reports the new number, the old number simply is the new one for
 * that folder. The rows step 1 could not prove then get the truth that follows from it:
 *  - a file that is no longer at its path keeps everything but the device number, so the ordinary
 *    missing check can finally see that it is gone (live: 9,839 files stayed "unknown");
 *  - a file that another program rewrote in place (new inode or modification time, live: 15,000
 *    retagged music files) gets its recorded identity brought up to date; its quick hash is
 *    dropped, and its media details too when the size changed, so they are read again.
 *
 * The proof does not have to come from the same scan. Once step 1 has repaired a folder, a later
 * scan finds nothing left to repair there, yet the rows it could not prove are still waiting (live:
 * the first scan repaired 64,277 rows, so the next one had no proof and corrected nothing). The
 * settled state proves the same thing: the folder itself reports the new number, enough files
 * recorded on that number are provably unchanged, and enough rows that still carry the old number
 * sit at their registered path on the new number, none of them anywhere else.
 *
 * Both steps read file metadata only and write to Mediarr's own database only. They never open,
 * move or change a media file. Anything not covered by the proof is left exactly as recorded.
 */
export interface DeviceRefreshAsset {
  id: string;
  path: string;
  size_bytes: number | bigint | string;
  mtime: string | null;
  device_id: string | null;
  inode: string | null;
}

export interface DeviceRefreshReport {
  /** Rows whose recorded device number was brought up to date for a provably unchanged file. */
  refreshed: number;
  /** Rows of files on disk whose device number differs and that no proof covered: untouched. */
  held: number;
  /** Rows of files no longer at their path whose device number follows the proven renumbering. */
  renumbered: number;
  /** Rows of files rewritten in place whose recorded identity was brought up to date. */
  reobserved: number;
}

/** Fewer unchanged files than this prove nothing about a whole folder. */
export const RENUMBERING_PROOF_MIN_FILES = 5;
/** How many already-current rows per folder are read back at most to find that many unchanged. */
const SETTLED_PROOF_MAX_READS = 25;

const within = (root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate);
  return (
    relative !== "" &&
    !(relative === ".." || relative.startsWith(`..${path.sep}`)) &&
    !path.isAbsolute(relative)
  );
};

export async function refreshRenumberedDevices(
  db: Db,
  assets: DeviceRefreshAsset[],
  options: {
    /** The device the scan saw for this path now, or undefined when the scan did not see the file. */
    currentDevice: (assetPath: string) => string | undefined;
    identity?: (assetPath: string) => Promise<StatIdentity>;
    /** Registered library folders. Without them only step 1 runs. */
    roots?: string[];
    signal?: AbortSignal;
  }
): Promise<DeviceRefreshReport> {
  const identity = options.identity ?? statIdentity;
  const report: DeviceRefreshReport = { refreshed: 0, held: 0, renumbered: 0, reobserved: 0 };
  const changedDocumentCandidates: string[] = [];
  const roots = (options.roots ?? [])
    .map((root) => path.resolve(root))
    .sort((a, b) => b.length - a.length);
  const rootOf = (assetPath: string) => roots.find((root) => within(root, path.resolve(assetPath)));
  // root → old number → new number → how many provably unchanged files moved that way
  const proof = new Map<string, Map<string, Map<string, number>>>();
  const unproven: DeviceRefreshAsset[] = [];
  // root → rows already recorded on the device the scan sees them on (candidates, read back lazily)
  const settled = new Map<string, DeviceRefreshAsset[]>();

  for (const asset of assets) {
    if (asset.device_id === null) continue;
    const seen = options.currentDevice(asset.path);
    if (seen === asset.device_id) {
      const root = asset.inode !== null && asset.mtime !== null ? rootOf(asset.path) : undefined;
      if (root) {
        const rows = settled.get(root) ?? [];
        if (rows.length < SETTLED_PROOF_MAX_READS) rows.push(asset);
        settled.set(root, rows);
      }
      continue;
    }
    if (seen === undefined) {
      unproven.push(asset);
      continue;
    }
    options.signal?.throwIfAborted();
    let live: StatIdentity;
    try {
      // Exact (bigint) identity: the scan's own stats round large inode numbers.
      live = await identity(asset.path);
    } catch {
      report.held++;
      continue;
    }
    if (live.deviceId === asset.device_id) {
      // The scan and this read disagree about the device; leave the row alone.
      report.held++;
      continue;
    }
    if (
      asset.inode === null ||
      asset.mtime === null ||
      live.inode !== asset.inode ||
      live.sizeBytes !== Number(asset.size_bytes) ||
      live.mtime !== asset.mtime
    ) {
      unproven.push(asset);
      continue;
    }
    const oldDevice = asset.device_id;
    // Compare-and-set on everything the proof rested on, so a row changed meanwhile is not rewritten.
    const changed = await db
      .updateTable("file_assets")
      .set({ device_id: live.deviceId, updated_at: new Date().toISOString() })
      .where("id", "=", asset.id)
      .where("path", "=", asset.path)
      .where("device_id", "=", oldDevice)
      .where("inode", "=", asset.inode)
      .where("mtime", "=", asset.mtime)
      .where("missing_since", "is", null)
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows) !== 1) {
      report.held++;
      continue;
    }
    asset.device_id = live.deviceId;
    changedDocumentCandidates.push(asset.id);
    report.refreshed++;
    const root = rootOf(asset.path);
    if (root) {
      const byOld = proof.get(root) ?? new Map<string, Map<string, number>>();
      const byNew = byOld.get(oldDevice) ?? new Map<string, number>();
      byNew.set(live.deviceId, (byNew.get(live.deviceId) ?? 0) + 1);
      byOld.set(oldDevice, byNew);
      proof.set(root, byOld);
    }
  }

  // Step 2: what the proven renumbering of a folder means for the rows step 1 could not prove.
  const rootDevice = new Map<string, string | null>();
  const deviceOfRoot = async (root: string): Promise<string | null> => {
    if (!rootDevice.has(root)) {
      try {
        rootDevice.set(root, (await identity(root)).deviceId);
      } catch {
        rootDevice.set(root, null);
      }
    }
    return rootDevice.get(root) ?? null;
  };
  // root → old number → device the scan sees those rows' paths on → how many
  const present = new Map<string, Map<string, Map<string, number>>>();
  for (const asset of unproven) {
    const seen = options.currentDevice(asset.path);
    const root = rootOf(asset.path);
    if (seen === undefined || !root || asset.device_id === null) continue;
    const byOld = present.get(root) ?? new Map<string, Map<string, number>>();
    const bySeen = byOld.get(asset.device_id) ?? new Map<string, number>();
    bySeen.set(seen, (bySeen.get(seen) ?? 0) + 1);
    byOld.set(asset.device_id, bySeen);
    present.set(root, byOld);
  }
  const settledOn = new Map<string, Promise<boolean>>();
  /** Enough rows recorded on `device` under this folder are provably the same files still. */
  const settledProof = (root: string, device: string): Promise<boolean> => {
    const key = `${device}
${root}`;
    let result = settledOn.get(key);
    if (!result) {
      result = (async () => {
        let unchanged = 0;
        for (const asset of settled.get(root) ?? []) {
          if (asset.device_id !== device) continue;
          options.signal?.throwIfAborted();
          try {
            const live = await identity(asset.path);
            if (
              live.deviceId === device &&
              live.inode === asset.inode &&
              live.sizeBytes === Number(asset.size_bytes) &&
              live.mtime === asset.mtime
            )
              unchanged++;
          } catch {
            // an unreadable candidate proves nothing
          }
          if (unchanged >= RENUMBERING_PROOF_MIN_FILES) return true;
        }
        return false;
      })();
      settledOn.set(key, result);
    }
    return result;
  };
  const single = (counts: Map<string, number> | undefined): string | null => {
    if (!counts || counts.size !== 1) return null; // no proof, or files on different numbers
    const [device, files] = [...counts][0]!;
    return files >= RENUMBERING_PROOF_MIN_FILES ? device : null;
  };
  const provenNewDevice = async (root: string, oldDevice: string): Promise<string | null> => {
    // Proof from this scan: provably unchanged files all moved from the old number to one new one.
    const moved = single(proof.get(root)?.get(oldDevice));
    if (moved !== null) return (await deviceOfRoot(root)) === moved ? moved : null;
    if (proof.get(root)?.has(oldDevice)) return null;
    // Proof from the settled state, when an earlier scan already repaired the unchanged files.
    const sits = single(present.get(root)?.get(oldDevice));
    if (sits === null || sits === oldDevice) return null;
    if ((await deviceOfRoot(root)) !== sits) return null;
    return (await settledProof(root, sits)) ? sits : null;
  };

  for (const asset of unproven) {
    options.signal?.throwIfAborted();
    const seen = options.currentDevice(asset.path);
    const root = rootOf(asset.path);
    const oldDevice = asset.device_id;
    const newDevice = root && oldDevice !== null ? await provenNewDevice(root, oldDevice) : null;
    if (oldDevice === null || newDevice === null) {
      // An absent file without proof is the missing check's business, not a held row.
      if (seen !== undefined) report.held++;
      continue;
    }
    const now = new Date().toISOString();
    if (seen === undefined) {
      // Not at its path any more. Only the mount's number is corrected; the missing check that
      // follows decides, with its own proof, whether the file is really gone.
      const changed = await db
        .updateTable("file_assets")
        .set({ device_id: newDevice, updated_at: now })
        .where("id", "=", asset.id)
        .where("path", "=", asset.path)
        .where("device_id", "=", oldDevice)
        .where("missing_since", "is", null)
        .executeTakeFirst();
      if (Number(changed.numUpdatedRows) === 1) {
        asset.device_id = newDevice;
        changedDocumentCandidates.push(asset.id);
        report.renumbered++;
      }
      continue;
    }
    let live: StatIdentity | null = null;
    if (seen === newDevice) {
      try {
        live = await identity(asset.path);
      } catch {
        live = null;
      }
    }
    if (!live || live.deviceId !== newDevice) {
      report.held++;
      continue;
    }
    // Rewritten in place by another program: the registered path holds a new version of the file.
    const sizeChanged = live.sizeBytes !== Number(asset.size_bytes);
    const changed = await db
      .updateTable("file_assets")
      .set({
        device_id: live.deviceId,
        inode: live.inode,
        mtime: live.mtime,
        size_bytes: live.sizeBytes,
        link_count: live.linkCount,
        quick_hash: null,
        ...(sizeChanged ? { media_info: null } : {}),
        updated_at: now,
      })
      .where("id", "=", asset.id)
      .where("path", "=", asset.path)
      .where("device_id", "=", oldDevice)
      .where("missing_since", "is", null)
      .executeTakeFirst();
    if (Number(changed.numUpdatedRows) === 1) {
      changedDocumentCandidates.push(asset.id);
      asset.device_id = live.deviceId;
      asset.inode = live.inode;
      asset.mtime = live.mtime;
      asset.size_bytes = live.sizeBytes;
      report.reobserved++;
    } else report.held++;
  }
  // Only concretely changed, currently bound ebook rows are read. No catalogue-wide JSON walk,
  // and no legacy/video reset when a container mount is merely assigned another device number.
  for (let offset = 0; offset < changedDocumentCandidates.length; offset += 100) {
    options.signal?.throwIfAborted();
    const candidates = await db
      .selectFrom("file_assets as file")
      .innerJoin("edition_format_assets as mapping", "mapping.file_asset_id", "file.id")
      .selectAll("file")
      .distinct()
      .where("file.id", "in", changedDocumentCandidates.slice(offset, offset + 100))
      .where("mapping.format", "in", ["epub", "pdf"])
      .where("file.missing_since", "is", null)
      .limit(101)
      .execute();
    for (const file of candidates) {
      if (!documentAnalysisIsStale(file.media_info, file)) continue;
      await db
        .updateTable("file_assets")
        .set({ media_info: null })
        .where("id", "=", file.id)
        .where("path", "=", file.path)
        .where("device_id", file.device_id === null ? "is" : "=", file.device_id)
        .where("inode", file.inode === null ? "is" : "=", file.inode)
        .where("size_bytes", "=", file.size_bytes)
        .where("mtime", file.mtime === null ? "is" : "=", file.mtime)
        .where("media_info", "=", file.media_info)
        .execute();
    }
  }
  return report;
}

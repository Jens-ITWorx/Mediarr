import { applicationMessage } from "@mediarr/contracts/api-messages";
import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nativeMusic } from "@mediarr/storage/native-media";
import { sourceContentSnapshot } from "@mediarr/storage";
import type { RegisteredRoot } from "@mediarr/workbench";
import { adultEnabled, adultNotFound } from "./adultScope.js";
import { privateDuplicateEvidence } from "./integrityDuplicatePrivacy.js";

export function integrityDuplicateChild(correlation: string | null): boolean {
  return (
    correlation?.startsWith("integrity-duplicate-remediation:") === true ||
    correlation?.startsWith("integrity-generic-duplicate-remediation:") === true
  );
}

/** Shared request/worker admission; session role caches never grant byte authority. */
export async function assertMusicDuplicateAccess(
  db: Db,
  roots: readonly RegisteredRoot[],
  actorId: string | undefined,
  evidence: unknown
): Promise<boolean> {
  const actor = actorId
    ? await db
        .selectFrom("users")
        .select(["role", "disabled_at"])
        .where("id", "=", actorId)
        .executeTakeFirst()
    : null;
  if (!actor || actor.role !== "admin" || actor.disabled_at)
    throw new AppError(
      ErrorCode.FORBIDDEN,
      applicationMessage("apiMessage.admin_access_required_812fc83710"),
      403
    );
  const hidden = await privateDuplicateEvidence(db, roots, evidence);
  if (hidden) {
    const grant = await db
      .selectFrom("user_permissions")
      .select("permission")
      .where("user_id", "=", actorId!)
      .where("permission", "=", "adult")
      .executeTakeFirst();
    if (!grant || !(await adultEnabled(db))) throw adultNotFound();
  }
  return hidden;
}

export async function scopeMusicDuplicateScan(
  scan: MusicDedupScan,
  visible: (value: unknown) => Promise<boolean>
): Promise<MusicDedupScan> {
  const candidates = [],
    skipped = [];
  for (const member of scan.candidates) if (await visible(member)) candidates.push(member);
  for (const member of scan.skipped) if (await visible(member)) skipped.push(member);
  const groups = [];
  for (const group of scan.groups) if (await visible(group)) groups.push(group);
  // Keep the existing bounded continuation counter; filtering must never reset the20k scan cap.
  return { ...scan, candidates, skipped, groups };
}

export interface MusicDedupCandidate {
  assetId: string;
  path: string;
  deviceId: string;
  inode: string;
  linkCount: number;
  sha256: string;
  sizeBytes: number;
}
export interface MusicDedupScan {
  root: string;
  checked: number;
  complete: boolean;
  nextAfter: string | null;
  candidates: MusicDedupCandidate[];
  skipped: { assetId: string; path: string; reason: string }[];
  groups: {
    sha256: string;
    sizeBytes: number;
    candidates: MusicDedupCandidate[];
    potentialSavingsBytes: number;
  }[];
}

/** Reject links at every path component, including inside the configured root. */
export async function verifyMusicPath(root: string, file: string): Promise<void> {
  const base = path.resolve(root);
  const absolute = path.resolve(file);
  const relative = path.relative(base, absolute);
  if (
    !relative ||
    relative.startsWith(`..${path.sep}`) ||
    relative === ".." ||
    path.isAbsolute(relative)
  )
    throw new Error("File is outside the configured music library");
  if ((await realpath(base)) !== base) throw new Error("Music root contains a symbolic link");
  let current = base;
  for (const component of relative.split(path.sep)) {
    current = path.join(current, component);
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) throw new Error("Symbolic links are not deduplication candidates");
    if (current !== absolute && !stat.isDirectory()) throw new Error("Invalid parent directory");
    if (current === absolute && !stat.isFile()) throw new Error("Not a regular file");
  }
}

export async function loadMusicAsset(db: Db, id: string) {
  return db
    .selectFrom("file_assets")
    .innerJoin("track_file_mappings", "track_file_mappings.file_asset_id", "file_assets.id")
    .selectAll("file_assets")
    .distinct()
    .where("file_assets.id", "=", id)
    .where("missing_since", "is", null)
    .executeTakeFirst();
}

/** One bounded, restartable page. Reports live in durable job results; no media is changed. */
export async function scanMusicDuplicates(
  db: Db,
  root: string,
  previous: MusicDedupScan | null,
  signal?: AbortSignal,
  progress?: (checked: number) => Promise<void>,
  visible?: (value: unknown) => Promise<boolean>
): Promise<MusicDedupScan> {
  if (previous && visible) previous = await scopeMusicDuplicateScan(previous, visible);
  if (previous && (previous.root !== root || !previous.nextAfter || previous.complete))
    throw new Error("Scan continuation no longer matches this library");
  let query = db
    .selectFrom("file_assets")
    .innerJoin("track_file_mappings", "track_file_mappings.file_asset_id", "file_assets.id")
    .selectAll("file_assets")
    .distinct()
    .where("missing_since", "is", null);
  if (previous?.nextAfter) query = query.where("file_assets.id", ">", previous.nextAfter);
  const rows = await query.orderBy("file_assets.id").limit(101).execute();
  const report: MusicDedupScan = {
    root,
    checked: previous?.checked ?? 0,
    complete: rows.length <= 100,
    nextAfter: rows.length > 100 ? rows[99]!.id : null,
    candidates: [...(previous?.candidates ?? [])],
    skipped: [...(previous?.skipped ?? [])],
    groups: [],
  };
  if (report.checked >= 20000)
    throw new Error(
      "Scan reached 20,000 registered files; narrow the music library before scanning again"
    );
  for (const row of rows.slice(0, 100)) {
    signal?.throwIfAborted();
    if (visible && !(await visible(row))) {
      report.checked++;
      continue;
    }
    try {
      if (path.basename(row.path).startsWith(".mediarr-dedup-"))
        throw new Error("Reserved deduplication journal artifact");
      if (row.post_processing_until && Date.parse(row.post_processing_until) > Date.now())
        throw new Error("External post-processing is active");
      await verifyMusicPath(root, row.path);
      const stat = await lstat(row.path, { bigint: true });
      // Bound a single read so cancellation remains useful on unexpected non-track payloads.
      if (stat.size <= 0 || stat.size > 512n * 1024n * 1024n)
        throw new Error("Empty file or larger than the 512 MiB per-track scan limit");
      const snapshot = await sourceContentSnapshot(row.path);
      await verifyMusicPath(root, row.path);
      report.candidates.push({
        assetId: row.id,
        path: row.path,
        deviceId: snapshot.identity.deviceId,
        inode: snapshot.identity.inode,
        linkCount: Number(stat.nlink),
        sha256: snapshot.sha256,
        sizeBytes: snapshot.identity.sizeBytes,
      });
    } catch (error) {
      report.skipped.push({
        assetId: row.id,
        path: row.path,
        reason: error instanceof Error ? error.message : "File could not be inspected",
      });
    }
    report.checked++;
    await progress?.(report.checked);
  }
  signal?.throwIfAborted();
  const native = nativeMusic(report.candidates);
  if (native) {
    report.groups = native;
    return report;
  }
  const buckets = new Map<string, MusicDedupCandidate[]>();
  for (const candidate of report.candidates) {
    const key = `${candidate.sizeBytes}:${candidate.sha256}`;
    const group = buckets.get(key) ?? [];
    group.push(candidate);
    buckets.set(key, group);
  }
  report.groups = [...buckets.values()]
    .filter((group) => group.length > 1)
    .map((candidates) => {
      const devices = new Map<string, MusicDedupCandidate[]>();
      for (const candidate of candidates) {
        const peers = devices.get(candidate.deviceId) ?? [];
        if (!peers.some((p) => p.inode === candidate.inode)) peers.push(candidate);
        devices.set(candidate.deviceId, peers);
      }
      const eligible = [...devices.values()].reduce(
        (total, peers) =>
          total +
          Math.max(
            0,
            peers.filter((p) => p.linkCount === 1).length -
              (peers.some((p) => p.linkCount > 1) ? 0 : 1)
          ),
        0
      );
      return {
        sha256: candidates[0]!.sha256,
        sizeBytes: candidates[0]!.sizeBytes,
        candidates,
        potentialSavingsBytes: eligible * candidates[0]!.sizeBytes,
      };
    });
  return report;
}

export async function loadDedupScan(db: Db, id: string): Promise<MusicDedupScan> {
  const job = await db
    .selectFrom("jobs")
    .select(["result", "status"])
    .where("id", "=", id)
    .where("type", "=", "music.dedup-scan")
    .executeTakeFirst();
  if (!job?.result || job.status !== "succeeded")
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.a_completed_deduplication_scan_is_9282121f9e"),
      409
    );
  return JSON.parse(job.result) as MusicDedupScan;
}

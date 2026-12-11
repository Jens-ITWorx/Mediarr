import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  caseFoldSibling,
  existingAncestor,
  freeBytes,
  quickHash,
  statIdentity,
  lstatSourceIdentity,
  sourceContentSnapshot,
} from "./fsops.js";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { observeMountContext } from "./mount-boundary.js";
import { classifySidecar, type SidecarKind } from "./sidecars.js";
import { cachedDeviceProbe, probeDirectory, type DirectoryProbe } from "./topology.js";

export type ImportStrategy = "hardlink" | "reflink" | "copy" | "move";

export interface PlannedFile {
  sourcePath: string;
  targetPath: string;
  sizeBytes: number;
  sourceQuickHash: string;
  sourceDevice: string;
  /** V3-H8 — the source object's inode + type captured at plan time. The pre-syscall fence refuses if
   * the path no longer resolves to THIS (dev, ino, type), even when the bytes happen to match: the
   * operator reviewed an object identity, not a path. */
  sourceInode: string;
  /** Optional ownership fence for a reviewed source-consuming rename. */
  sourceLinkCount?: number;
  sourceType: "file" | "dir" | "symlink" | "other";
  /** Optional full-content fence supplied by a persisted, operator-reviewed Workbench plan. */
  sourceContentSha256?: string;
  targetDevice: string;
  strategy: ImportStrategy;
  crossDevice: boolean;
  /** Explicit copied move; crossDevice remains physical device inequality. */
  moveMode?: "copy-verify-retire" | undefined;
  /** media payload vs typed sidecar */
  role: "media" | SidecarKind;
}

/** One predicate for the persisted copy/verify/place/retire journal contract. */
export function isCopiedMove(file: Pick<PlannedFile, "strategy" | "crossDevice" | "moveMode">): boolean {
  return file.strategy === "move" && (file.crossDevice || file.moveMode === "copy-verify-retire");
}

export interface PlanCollision {
  targetPath: string;
  existingPath: string;
  kind: "exact" | "casefold" | "in-plan-casefold";
}

export interface VolumeReservation {
  /** filesystem identity the bytes are consumed on (device id) */
  deviceId: string;
  /** a representative existing directory on that filesystem (for the free-space query) */
  volumeRoot: string;
  /** bytes newly consumed on THIS filesystem */
  bytes: number;
}

export interface ImportPlan {
  id: string;
  /** Persist exact final objects for a domain fulfillment handoff; legacy plans cannot infer them. */
  captureTargetIdentity?: boolean;
  correlationId: string;
  files: PlannedFile[];
  collisions: PlanCollision[];
  /** bytes the plan will newly consume across all target volumes (sum of volumeReservations) */
  requiredBytes: number;
  targetVolumeRoot: string;
  /** H-multi-fs: newly-consumed bytes bucketed PER target filesystem — the durable reservation books
   * and checks each filesystem independently, so a multi-volume plan never over-reserves one volume
   * nor leaves another unchecked. */
  volumeReservations: VolumeReservation[];
  /** free bytes that must remain after import */
  minFreeBytes: number;
  /** true = source files must survive (torrent still seeding) — move is forbidden */
  preserveSource: boolean;
  permissions: { mode: string | null };
  warnings: string[];
}

export interface ImportPolicy {
  preferHardlink: boolean;
  allowReflink: boolean;
  /** allow releasing the source (non-seeding usenet/http downloads) */
  allowMove: boolean;
  minFreeBytes?: number;
  fileMode?: string;
}

export class PlanningError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanningError";
  }
}

/** A persisted reviewed digest no longer matches the live source bytes. */
export class ReviewedSourceChangedError extends PlanningError {
  constructor(sourcePath: string) {
    super(`Source content no longer matches its reviewed SHA-256: ${sourcePath}`);
    this.name = "ReviewedSourceChangedError";
  }
}

/**
 * S1 — the target filesystem cannot place a file without risking an overwrite (no hardlinks and no
 * kernel no-replace rename, e.g. some CIFS mounts). Refused at planning, never mid-execution.
 */
export class PlacementCapabilityError extends PlanningError {
  constructor(targetRoot: string) {
    super(
      `The library filesystem at "${targetRoot}" supports neither hardlinks nor an atomic no-replace rename; Mediarr cannot copy or move files into it without risking an overwrite. Use hardlink/reflink imports or a filesystem with hardlink support.`
    );
    this.name = "PlacementCapabilityError";
  }
}

/**
 * Builds a serializable ImportPlan. The plan is the single source of truth for dry-run display
 * AND journal execution — nothing executes that is not visible in the plan. Collisions never
 * abort planning: they are surfaced so callers/UI decide (fail-closed happens at execution,
 * which refuses to run a plan with unresolved collisions).
 */
export async function planImport(input: {
  /** Disable write-based capability probes for read-only planning. Links are not inferred. */
  probeCapabilities?: boolean;
  /**
   * S14 — capability probes write throwaway files into the target filesystem, so they run only
   * when this returns a FILESYSTEM_WRITE capability (null under Observe/deny-all). Without it the
   * plan uses the per-device probe cache; nothing cached means no hardlink/reflink is assumed.
   * Omitted = legacy behaviour (probe unconditionally) for callers not yet wired to a broker.
   */
  authorizeProbe?: () => Promise<EffectCapability | null>;
  files: {
    sourcePath: string;
    targetPath: string;
    role?: "media" | "auto";
    /** Required reviewed digest for Workbench execution; ordinary imports may omit it. */
    sourceContentSha256?: string;
  }[];
  policy: ImportPolicy;
  preserveSource: boolean;
  /** Keep copied sources: owned staging is retired after domain completion; client-owned files
   * remain with the client. Proven hardlink/reflink/atomic placement remains available. */
  retainCopiedSource?: boolean;
  correlationId?: string;
}): Promise<ImportPlan> {
  if (input.files.length === 0) throw new PlanningError("No files to plan");
  const warnings: string[] = [];
  const collisions: PlanCollision[] = [];
  const planned: PlannedFile[] = [];

  const firstTargetDir = path.dirname(input.files[0]!.targetPath);
  const targetRoot = await existingAncestor(firstTargetDir);
  // S14 — one probe per target FILESYSTEM: a multi-volume plan must not pick hardlink for a
  // volume because a different volume supports it.
  const probes = new Map<string, Promise<DirectoryProbe | null>>();
  const probeFor = (deviceId: string, dir: string, mountContext: string | null): Promise<DirectoryProbe | null> => {
    if (input.probeCapabilities === false) return Promise.resolve(null);
    const probeKey = `${deviceId}\0${mountContext ?? "unknown"}\0${path.resolve(dir)}`;
    let pending = probes.get(probeKey);
    if (!pending) {
      pending = (async () => {
        let probe: DirectoryProbe | null;
        if (!input.authorizeProbe) probe = await probeDirectory(dir);
        else {
          probe = cachedDeviceProbe(deviceId, dir, mountContext);
          // A policy that never links or clones needs no capability answer to choose a strategy;
          // its no-replace placement stays enforced by the kernel at execution (link/renameat2
          // refusal fails the plan closed), so planning asks for no write authority at all.
          if (!probe && (input.policy.preferHardlink || input.policy.allowReflink)) {
            // Each actual uncached probe is a separate write boundary. A prior directory's grant
            // cannot authorize a later one after its policy or target containment has changed.
            const capability = await input.authorizeProbe();
            if (capability) {
              assertCapability(capability, "FILESYSTEM_WRITE", "storage.topology-probe");
              probe = await probeDirectory(dir);
            } else {
              warnings.push(
                `Filesystem capabilities of "${dir}" were not probed because filesystem writes are not authorized right now; hardlink and reflink are not assumed for this plan.`
              );
            }
          }
        }
        if (probe && probe.deviceId !== null && probe.deviceId !== deviceId) probe = null;
        for (const warning of probe?.warnings ?? [])
          if (!warnings.includes(warning)) warnings.push(warning);
        return probe;
      })();
      probes.set(probeKey, pending);
    }
    return pending;
  };

  const seenTargetsFolded = new Map<string, string>();
  let requiredBytes = 0;
  // R2.4 — reserve space PER TARGET FILESYSTEM. A single plan can place files on different volumes;
  // summing all bytes and checking only the first file's volume both over-reserves there and never
  // checks the others. Bucket the newly-consumed bytes by target device, with a representative
  // directory on each device to query its free space.
  const perVolume = new Map<string, { requiredBytes: number; probeDir: string }>();

  for (const file of input.files) {
    // Never follow a source link while planning. The executor re-checks this exact regular-file
    // object immediately before the consuming syscall, closing the contain→plan swap window.
    const sourceObj = await lstatSourceIdentity(file.sourcePath).catch(() => null);
    if (!sourceObj || sourceObj.type !== "file") {
      throw new PlanningError(`Source must be a regular file: ${file.sourcePath}`);
    }
    const source = await statIdentity(file.sourcePath).catch(() => null);
    if (!source) throw new PlanningError(`Source file missing: ${file.sourcePath}`);
    if (file.sourceContentSha256) {
      const current = await sourceContentSnapshot(file.sourcePath, sourceObj).catch(() => null);
      if (!current || current.sha256 !== file.sourceContentSha256) {
        throw new ReviewedSourceChangedError(file.sourcePath);
      }
    }

    const targetAncestor = await existingAncestor(path.dirname(file.targetPath));
    const targetDevice = String((await fsp.stat(targetAncestor, { bigint: true })).dev);
    const crossDevice = source.deviceId !== targetDevice;
    const [sourceMount, targetMount] = await Promise.all([
      observeMountContext(file.sourcePath, "file", sourceObj),
      observeMountContext(targetAncestor, "dir"),
    ]);
    const sameMount = process.platform !== "linux" ||
      (sourceMount !== null && targetMount !== null && sourceMount.key === targetMount.key);
    const targetProbe = await probeFor(targetDevice, targetAncestor, targetMount?.key ?? null);

    let strategy: ImportStrategy;
    if (!crossDevice && sameMount && input.policy.preferHardlink && targetProbe?.supportsHardlink) {
      strategy = "hardlink";
    } else if (!crossDevice && input.policy.allowReflink && targetProbe?.supportsReflink) {
      strategy = "reflink";
    } else if (!input.preserveSource && input.policy.allowMove &&
      !(input.retainCopiedSource && (crossDevice || !sameMount))) {
      strategy = "move";
    } else {
      strategy = "copy";
      if ((crossDevice || !sameMount) && input.preserveSource) {
        warnings.push(
          `"${file.sourcePath}" must remain for seeding but cannot use a proven shared placement mount with the library — importing will COPY ${source.sizeBytes} bytes, doubling storage for this release.`
        );
      }
    }

    if (
      (strategy === "copy" || strategy === "move") &&
      targetProbe?.writable &&
      targetProbe.supportsNoReplacePlacement === false
    ) {
      throw new PlacementCapabilityError(targetAncestor);
    }

    const copiedMove = strategy === "move" && (crossDevice || !sameMount);
    if (strategy === "copy" || copiedMove) {
      requiredBytes += source.sizeBytes;
      const bucket = perVolume.get(targetDevice) ?? { requiredBytes: 0, probeDir: targetAncestor };
      bucket.requiredBytes += source.sizeBytes;
      perVolume.set(targetDevice, bucket);
    }

    // collision detection: exact, on-disk case-fold, and case-fold within the plan itself
    const exact = await fsp.stat(file.targetPath).catch(() => null);
    if (exact) {
      collisions.push({
        targetPath: file.targetPath,
        existingPath: file.targetPath,
        kind: "exact",
      });
    } else {
      const sibling = await caseFoldSibling(file.targetPath);
      if (sibling) {
        collisions.push({ targetPath: file.targetPath, existingPath: sibling, kind: "casefold" });
      }
    }
    const folded = file.targetPath.normalize("NFC").toLowerCase(); // S18
    const priorSameFold = seenTargetsFolded.get(folded);
    if (priorSameFold) {
      collisions.push({
        targetPath: file.targetPath,
        existingPath: priorSameFold,
        kind: priorSameFold === file.targetPath ? "exact" : "in-plan-casefold",
      });
    }
    seenTargetsFolded.set(folded, file.targetPath);

    planned.push({
      sourcePath: file.sourcePath,
      targetPath: file.targetPath,
      sizeBytes: source.sizeBytes,
      sourceQuickHash: await quickHash(file.sourcePath),
      sourceDevice: source.deviceId,
      sourceInode: sourceObj.inode,
      sourceType: sourceObj.type,
      ...(file.sourceContentSha256 ? { sourceContentSha256: file.sourceContentSha256 } : {}),
      targetDevice,
      strategy,
      crossDevice,
      ...(strategy === "move" && !crossDevice && !sameMount ? { moveMode: "copy-verify-retire" as const } : {}),
      role:
        file.role === "media"
          ? "media"
          : ((): PlannedFile["role"] => {
              const cls = classifySidecar(file.sourcePath);
              return cls.kind === "unknown" ? "unknown" : cls.kind;
            })(),
    });
  }

  const minFreeBytes = input.policy.minFreeBytes ?? 0;
  // R2.4 — check EACH target filesystem against the bytes destined for IT (not the whole plan against
  // one volume). When every file lands on one volume this collapses to the original single check.
  for (const [, bucket] of perVolume) {
    const free = await freeBytes(bucket.probeDir);
    if (free !== null && free < bucket.requiredBytes + minFreeBytes) {
      warnings.push(
        `Insufficient free space on "${bucket.probeDir}": ${free} bytes free, need ${bucket.requiredBytes} plus ${minFreeBytes} reserved.`
      );
    }
  }

  const volumeReservations: VolumeReservation[] = [...perVolume.entries()].map(
    ([deviceId, bucket]) => ({
      deviceId,
      volumeRoot: bucket.probeDir,
      bytes: bucket.requiredBytes,
    })
  );

  return {
    id: randomUUID(),
    correlationId: input.correlationId ?? randomUUID(),
    files: planned,
    collisions,
    requiredBytes,
    targetVolumeRoot: targetRoot,
    volumeReservations,
    minFreeBytes,
    preserveSource: input.preserveSource,
    permissions: { mode: input.policy.fileMode ?? null },
    warnings,
  };
}

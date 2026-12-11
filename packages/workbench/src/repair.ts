import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import type { Db, FileAssetsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import {
  lstatSourceIdentity,
  OwnershipGraph,
  OwnershipIdentityChangedError,
  quickHash,
  statIdentity,
  type SourceObjectIdentity,
} from "@mediarr/storage";
import { containPath, type ContainedPath, type RegisteredRoot } from "./roots.js";

export type WorkbenchRepairMode = "all" | "restore" | "rebuild";
export type WorkbenchRepairKind = "restore_presence" | "rebuild_ownership" | "restore_and_rebuild";

/** Existing domain evidence only. Restore/Rebuild never creates one of these mappings. */
export interface WorkbenchRepairBinding {
  domain: string;
  resourceRef: string;
  targetRef: string;
  /** The currently attached representation/format when the domain models one. */
  representation: string | null;
}

export interface WorkbenchRepairCandidate {
  id: string;
  kind: WorkbenchRepairKind;
  fileAssetId: string;
  path: string;
  title: string;
  detail: string;
  actions: string[];
  /** False means the item is evidence for an operator, never an apply target. */
  actionable: boolean;
  reviewReason: string | null;
  rootId: string | null;
  rootDomain: string | null;
  rootRelativePath: string | null;
  bindings: WorkbenchRepairBinding[];
  expectedUpdatedAt: string;
  expectedSizeBytes: number;
  expectedMtime: string | null;
  expectedStoredDeviceId: string | null;
  expectedStoredInode: string | null;
  expectedQuickHash: string | null;
  expectedDeviceId: string;
  expectedInode: string;
  mediaBytesMutated: false;
}

export interface WorkbenchRepairBatchResult {
  dryRun: boolean;
  requested: number;
  planned: number;
  applied: number;
  mediaBytesMutated: false;
  results: { candidateId: string; kind: WorkbenchRepairKind; status: "planned" | "applied" }[];
}

export interface WorkbenchRepairApplyOptions {
  dryRun?: boolean;
  /** Server-derived actor identity for the durable repair audit. */
  actorId?: string | null;
  /** Server-derived request/job correlation for the durable repair audit. */
  correlationId?: string | null;
}

export interface WorkbenchRepairOptions {
  /** The same registered-root boundary used by the rest of the Workbench. */
  roots: RegisteredRoot[];
  identityOf?: (filePath: string) => Promise<RepairIdentity>;
  quickHashOf?: (filePath: string) => Promise<string>;
}

export class WorkbenchRepairError extends Error {
  constructor(
    readonly code: "REPAIR_STALE" | "REPAIR_INVALID_ID" | "REPAIR_REVIEW_REQUIRED",
    message: string
  ) {
    super(message);
    this.name = "WorkbenchRepairError";
  }
}

type AssetRow = Pick<
  FileAssetsTable,
  | "id"
  | "path"
  | "size_bytes"
  | "mtime"
  | "missing_since"
  | "updated_at"
  | "device_id"
  | "inode"
  | "quick_hash"
>;
type RepairIdentity = SourceObjectIdentity & { linkCount: number; mtime: string };
type ReadDb = Pick<Db, "selectFrom">;

async function readIdentity(filePath: string): Promise<RepairIdentity> {
  const [object, physical] = await Promise.all([
    lstatSourceIdentity(filePath),
    statIdentity(filePath),
  ]);
  // lstat and stat are deliberately paired. A path swapped between them is not evidence about a
  // single object, even if it still looks like a regular file by the time the second read finishes.
  if (
    object.type === "file" &&
    (object.deviceId !== physical.deviceId ||
      object.inode !== physical.inode ||
      object.sizeBytes !== physical.sizeBytes)
  ) {
    throw new Error("source identity changed while it was being inspected");
  }
  return { ...object, linkCount: physical.linkCount, mtime: physical.mtime };
}

/**
 * S11 — filesystem evidence for one asset, collected OUTSIDE any database transaction. The
 * repair transaction then re-checks database state against it plus one final cheap stat; it never
 * hashes, resolves real paths or reads file content while holding the write lock.
 */
interface RepairEvidence {
  identity: RepairIdentity | null;
  quickHash: string | null;
  afterIdentity: RepairIdentity | null;
  contained: ContainedPath | null;
}

function sameObservedIdentity(a: RepairIdentity, b: RepairIdentity): boolean {
  return (
    a.type === b.type &&
    a.deviceId === b.deviceId &&
    a.inode === b.inode &&
    a.sizeBytes === b.sizeBytes &&
    a.mtime === b.mtime
  );
}

function sameBindings(a: WorkbenchRepairBinding[], b: WorkbenchRepairBinding[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function uniqueBindings(bindings: WorkbenchRepairBinding[]): WorkbenchRepairBinding[] {
  const byKey = new Map<string, WorkbenchRepairBinding>();
  for (const binding of bindings) {
    byKey.set(
      `${binding.domain}\u0000${binding.resourceRef}\u0000${binding.targetRef}\u0000${binding.representation ?? ""}`,
      binding
    );
  }
  return [...byKey.values()].sort((a, b) =>
    `${a.domain}\u0000${a.resourceRef}\u0000${a.targetRef}\u0000${a.representation ?? ""}`.localeCompare(
      `${b.domain}\u0000${b.resourceRef}\u0000${b.targetRef}\u0000${b.representation ?? ""}`
    )
  );
}

const REPAIR_INSPECT_CONCURRENCY = 8;

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

/**
 * Guided Workbench repair for registered assets. It intentionally has no filesystem mutation
 * dependency: it reads proof about an existing file, then reconciles only durable database
 * presence plus library ownership metadata. It never adopts an unbound file into an entity.
 */
export class WorkbenchRepairService {
  private readonly roots: RegisteredRoot[];
  private readonly identityOf: (filePath: string) => Promise<RepairIdentity>;
  private readonly quickHashOf: (filePath: string) => Promise<string>;

  constructor(
    private readonly db: Db,
    options: WorkbenchRepairOptions
  ) {
    this.roots = options.roots;
    this.identityOf = options.identityOf ?? readIdentity;
    this.quickHashOf = options.quickHashOf ?? quickHash;
  }

  async candidates(
    mode: WorkbenchRepairMode = "all",
    limit = 500
  ): Promise<WorkbenchRepairCandidate[]> {
    const bounded = Math.max(1, Math.min(5000, Math.trunc(limit)));
    const rows = await this.db
      .selectFrom("file_assets")
      .select([
        "id",
        "path",
        "size_bytes",
        "mtime",
        "missing_since",
        "updated_at",
        "device_id",
        "inode",
        "quick_hash",
      ])
      .orderBy("path", "asc")
      .orderBy("id", "asc")
      .limit(bounded)
      .execute();
    // Filesystem reads dominate (a network share on the live host), so a few rows are inspected at
    // once; the result keeps the inventory order.
    const found = await mapBounded(rows, REPAIR_INSPECT_CONCURRENCY, (row) => this.#candidate(row));
    return found.filter(
      (candidate): candidate is WorkbenchRepairCandidate =>
        candidate !== null && this.#included(candidate.kind, mode)
    );
  }

  /**
   * Resolve repair evidence only for exact FileAsset ids already named by another bounded integrity
   * projection. This avoids a broad inventory scan and still reuses the same live filesystem,
   * binding and ownership proof as the normal Restore/Rebuild candidate list.
   */
  async candidatesForAssets(fileAssetIds: string[]): Promise<WorkbenchRepairCandidate[]> {
    const ids = [...new Set(fileAssetIds.filter((id) => id.length > 0))].sort();
    if (ids.length === 0) return [];
    if (ids.length > 500) {
      throw new WorkbenchRepairError(
        "REPAIR_INVALID_ID",
        "select at most 500 file assets for targeted repair evidence"
      );
    }

    const rows = await this.db
      .selectFrom("file_assets")
      .select([
        "id",
        "path",
        "size_bytes",
        "mtime",
        "missing_since",
        "updated_at",
        "device_id",
        "inode",
        "quick_hash",
      ])
      .where("id", "in", ids)
      .orderBy("path", "asc")
      .orderBy("id", "asc")
      .execute();

    const found = await mapBounded(rows, REPAIR_INSPECT_CONCURRENCY, (row) => this.#candidate(row));
    return found.filter((candidate): candidate is WorkbenchRepairCandidate => candidate !== null);
  }

  async apply(
    candidateIds: string[],
    opts: WorkbenchRepairApplyOptions = {}
  ): Promise<WorkbenchRepairBatchResult> {
    const ids = [...new Set(candidateIds)].sort();
    if (ids.length === 0 || ids.length > 2000) {
      throw new WorkbenchRepairError(
        "REPAIR_INVALID_ID",
        "select between 1 and 2000 repair candidates"
      );
    }
    const selected: WorkbenchRepairCandidate[] = [];
    for (const id of ids) {
      const assetId = this.#assetId(id);
      const row = await this.#asset(assetId);
      const candidate = row ? await this.#candidate(row) : null;
      if (!candidate || candidate.id !== id) {
        throw new WorkbenchRepairError(
          "REPAIR_STALE",
          "repair evidence changed; refresh candidates before applying"
        );
      }
      if (!candidate.actionable) {
        throw new WorkbenchRepairError(
          "REPAIR_REVIEW_REQUIRED",
          candidate.reviewReason ??
            "repair evidence is incomplete; resolve it through reviewed Workbench mapping"
        );
      }
      selected.push(candidate);
    }

    // Revalidate every selected identity before the first database mutation, so a mixed batch is
    // rejected as a whole instead of partially applying against replacement bytes. S11 — this is
    // also the evidence the transaction below re-checks: all filesystem reads happen here.
    const evidence = new Map<string, RepairEvidence>();
    for (const candidate of selected) {
      const observed = await this.#observe(candidate.path, Boolean(candidate.expectedQuickHash));
      if (!this.#evidenceMatches(candidate, observed)) {
        throw new WorkbenchRepairError(
          "REPAIR_STALE",
          "source evidence changed; no repair was applied"
        );
      }
      evidence.set(candidate.id, observed);
    }

    const dryRun = opts.dryRun !== false;
    const results = selected.map((candidate) => ({
      candidateId: candidate.id,
      kind: candidate.kind,
      status: (dryRun ? "planned" : "applied") as "planned" | "applied",
    }));
    if (dryRun) {
      return {
        dryRun: true,
        requested: candidateIds.length,
        planned: selected.length,
        applied: 0,
        mediaBytesMutated: false,
        results,
      };
    }

    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      for (const candidate of selected) {
        // Rebuild every proof inside the transaction. This fences changes to the mapping graph as
        // well as to file inventory and on-disk content between preview and commit.
        const before = await this.#asset(candidate.fileAssetId, trx);
        if (!before) {
          throw new WorkbenchRepairError(
            "REPAIR_STALE",
            "file inventory changed during repair; batch rolled back"
          );
        }
        // S11 — database state is re-derived inside the transaction from the evidence collected
        // above (no hashing, no real-path resolution here) ...
        const observedEvidence = evidence.get(candidate.id);
        const confirmed = observedEvidence
          ? await this.#candidate(before, trx, observedEvidence)
          : null;
        if (!confirmed || !confirmed.actionable || confirmed.id !== candidate.id) {
          throw new WorkbenchRepairError(
            "REPAIR_STALE",
            "repair evidence changed during repair; batch rolled back"
          );
        }
        if (
          !sameBindings(candidate.bindings, confirmed.bindings) ||
          !this.#evidenceMatches(candidate, observedEvidence!)
        ) {
          throw new WorkbenchRepairError(
            "REPAIR_STALE",
            "source evidence changed during repair; batch rolled back"
          );
        }
        // ... plus ONE final cheap stat proving the object is still the one the evidence describes.
        const live = await this.identityOf(candidate.path);
        if (
          live.type !== "file" ||
          !observedEvidence!.identity ||
          !sameObservedIdentity(live, observedEvidence!.identity) ||
          live.deviceId !== candidate.expectedDeviceId ||
          live.inode !== candidate.expectedInode ||
          live.sizeBytes !== candidate.expectedSizeBytes ||
          live.mtime !== candidate.expectedMtime
        ) {
          throw new WorkbenchRepairError(
            "REPAIR_STALE",
            "source identity changed during repair; batch rolled back"
          );
        }

        if (candidate.kind !== "restore_presence") {
          const ownership = new OwnershipGraph(trx, async (filePath) => {
            // the final stat above is the ownership observation for the repaired path
            const observed =
              path.resolve(filePath) === path.resolve(candidate.path)
                ? live
                : await this.identityOf(filePath);
            if (observed.type !== "file") {
              throw new WorkbenchRepairError(
                "REPAIR_STALE",
                "source is no longer a regular file; batch rolled back"
              );
            }
            return {
              deviceId: observed.deviceId,
              inode: observed.inode,
              sizeBytes: observed.sizeBytes,
              linkCount: observed.linkCount,
              mtime: observed.mtime,
            };
          });
          try {
            await ownership.ingestLibraryFile(candidate.fileAssetId, candidate.path, {
              deviceId: live.deviceId,
              inode: live.inode,
              sizeBytes: live.sizeBytes,
              linkCount: live.linkCount,
              mtime: live.mtime,
            });
          } catch (error) {
            if (error instanceof WorkbenchRepairError) throw error;
            if (error instanceof OwnershipIdentityChangedError) {
              throw new WorkbenchRepairError(
                "REPAIR_STALE",
                "source identity changed while rebuilding ownership; batch rolled back"
              );
            }
            throw error;
          }
        }

        const updated = await trx
          .updateTable("file_assets")
          .set({
            ...(candidate.kind !== "rebuild_ownership" ? { missing_since: null } : {}),
            device_id: live.deviceId,
            inode: live.inode,
            link_count: live.linkCount,
            size_bytes: live.sizeBytes,
            mtime: live.mtime,
            verified_at: now,
            updated_at: now,
          })
          .where("id", "=", candidate.fileAssetId)
          .where("path", "=", candidate.path)
          .where("updated_at", "=", candidate.expectedUpdatedAt)
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows) !== 1) {
          throw new WorkbenchRepairError(
            "REPAIR_STALE",
            "file inventory changed during repair; batch rolled back"
          );
        }

        // The audit is inserted in the same transaction as the metadata update. It deliberately
        // records IDs/evidence, not a raw host path, and does not trigger a filesystem effect.
        await trx
          .insertInto("events")
          .values({
            id: randomUUID(),
            type: "workbench.repair.applied",
            occurred_at: now,
            correlation_id: opts.correlationId ?? null,
            resource_ref:
              candidate.bindings[0]?.resourceRef ?? `file-asset:${candidate.fileAssetId}`,
            job_id: null,
            payload: JSON.stringify({
              actorUserId: opts.actorId ?? null,
              candidateId: candidate.id,
              fileAssetId: candidate.fileAssetId,
              kind: candidate.kind,
              root: {
                id: candidate.rootId,
                domain: candidate.rootDomain,
                relativePath: candidate.rootRelativePath,
              },
              bindings: candidate.bindings,
              before: {
                missingSince: before.missing_since,
                deviceId: before.device_id,
                inode: before.inode,
                sizeBytes: before.size_bytes,
                mtime: before.mtime,
              },
              after: {
                missingSince: candidate.kind === "rebuild_ownership" ? before.missing_since : null,
                deviceId: live.deviceId,
                inode: live.inode,
                sizeBytes: live.sizeBytes,
                mtime: live.mtime,
              },
              mediaBytesMutated: false,
            }),
          })
          .execute();
      }
    });
    return {
      dryRun: false,
      requested: candidateIds.length,
      planned: selected.length,
      applied: selected.length,
      mediaBytesMutated: false,
      results,
    };
  }

  async #asset(id: string, reader: ReadDb = this.db): Promise<AssetRow | undefined> {
    return reader
      .selectFrom("file_assets")
      .select([
        "id",
        "path",
        "size_bytes",
        "mtime",
        "missing_since",
        "updated_at",
        "device_id",
        "inode",
        "quick_hash",
      ])
      .where("id", "=", id)
      .executeTakeFirst();
  }

  /** S11 — every filesystem read a candidate needs, done outside any transaction. */
  async #observe(
    filePath: string,
    withQuickHash: boolean,
    first?: RepairIdentity | null
  ): Promise<RepairEvidence> {
    const identity =
      first === undefined ? await this.identityOf(filePath).catch(() => null) : first;
    const contained = await containPath(filePath, this.roots).catch(() => null);
    const quickHash =
      identity && withQuickHash ? await this.quickHashOf(filePath).catch(() => null) : null;
    const afterIdentity = identity ? await this.identityOf(filePath).catch(() => null) : null;
    return { identity, quickHash, afterIdentity, contained };
  }

  /** Pure check of collected evidence against a previewed candidate (no filesystem access). */
  #evidenceMatches(candidate: WorkbenchRepairCandidate, observed: RepairEvidence): boolean {
    const contained = observed.contained;
    const live = observed.identity;
    return Boolean(
      candidate.actionable &&
        candidate.rootId &&
        candidate.rootDomain &&
        candidate.rootRelativePath &&
        candidate.expectedMtime &&
        contained &&
        contained.root.kind === "library" &&
        contained.root.id === candidate.rootId &&
        contained.root.domain === candidate.rootDomain &&
        contained.relativePath === candidate.rootRelativePath &&
        live &&
        live.type === "file" &&
        live.deviceId === candidate.expectedDeviceId &&
        live.inode === candidate.expectedInode &&
        live.sizeBytes === candidate.expectedSizeBytes &&
        live.mtime === candidate.expectedMtime &&
        observed.afterIdentity &&
        sameObservedIdentity(live, observed.afterIdentity) &&
        (!candidate.expectedQuickHash || observed.quickHash === candidate.expectedQuickHash)
    );
  }

  async #candidate(
    row: AssetRow,
    reader: ReadDb = this.db,
    evidence?: RepairEvidence
  ): Promise<WorkbenchRepairCandidate | null> {
    // AU-P5: the first identity read alone decides whether a row is a candidate at all. Containment,
    // the content fingerprint (which reads file bytes) and the second identity read are collected
    // only for rows that are one, so a healthy library is not fingerprinted on every list.
    const identity =
      evidence?.identity ?? (evidence ? null : await this.identityOf(row.path).catch(() => null));
    if (!identity || identity.type !== "file") return null;
    const [currentClaim, bindings] = await Promise.all([
      this.#matchingClaim(reader, row, identity),
      this.#bindings(reader, row.id),
    ]);
    const restore = row.missing_since !== null;
    const rebuild = !currentClaim;
    if (!restore && !rebuild) return null;
    const observed = evidence ?? (await this.#observe(row.path, Boolean(row.quick_hash), identity));
    const contained = observed.contained;

    const kind: WorkbenchRepairKind =
      restore && rebuild
        ? "restore_and_rebuild"
        : restore
          ? "restore_presence"
          : "rebuild_ownership";
    const root = contained?.root.kind === "library" ? contained.root : null;
    const reviewReasons: string[] = [];
    if (!root || !contained) {
      reviewReasons.push("The file is not proven inside a registered library root.");
    }
    const domains = [...new Set(bindings.map((binding) => binding.domain))];
    const resources = [...new Set(bindings.map((binding) => binding.resourceRef))];
    if (bindings.length === 0) {
      reviewReasons.push("No existing domain binding proves which media entity owns this asset.");
    } else if (!root?.domain || !bindings.some((binding) => binding.domain === root.domain)) {
      reviewReasons.push("The existing domain binding does not match the registered library root.");
    }
    if (domains.length > 1 || resources.length > 1) {
      reviewReasons.push(
        "The asset has conflicting current domain bindings and needs operator review."
      );
    }
    if (!Number.isSafeInteger(row.size_bytes) || row.size_bytes < 0) {
      reviewReasons.push("The stored byte length is invalid.");
    } else if (identity.sizeBytes !== row.size_bytes) {
      reviewReasons.push(
        "The on-disk byte length no longer matches the stored inventory evidence."
      );
    }
    if (!row.mtime) {
      reviewReasons.push(
        "The stored modification time is missing, so historical byte evidence is incomplete."
      );
    } else if (identity.mtime !== row.mtime) {
      reviewReasons.push(
        "The on-disk modification time no longer matches the stored inventory evidence."
      );
    }
    if ((row.device_id === null) !== (row.inode === null)) {
      reviewReasons.push("The stored device/inode identity is incomplete.");
    } else if (
      row.device_id !== null &&
      row.inode !== null &&
      (row.device_id !== identity.deviceId || row.inode !== identity.inode)
    ) {
      reviewReasons.push(
        "The on-disk device/inode no longer matches the stored inventory evidence."
      );
    }

    let observedQuickHash: string | null = null;
    if (row.quick_hash) {
      observedQuickHash = observed.quickHash;
      if (!observedQuickHash || observedQuickHash !== row.quick_hash) {
        reviewReasons.push(
          "The on-disk content fingerprint no longer matches the stored inventory evidence."
        );
      }
    }
    const afterIdentity = observed.afterIdentity;
    if (!afterIdentity || !sameObservedIdentity(identity, afterIdentity)) {
      reviewReasons.push("The file changed while repair evidence was being captured.");
    }

    const actionable = reviewReasons.length === 0;
    const idEvidence = {
      version: "wr2",
      kind,
      fileAsset: {
        id: row.id,
        path: row.path,
        updatedAt: row.updated_at,
        sizeBytes: row.size_bytes,
        mtime: row.mtime,
        deviceId: row.device_id,
        inode: row.inode,
        quickHash: row.quick_hash,
      },
      observed: {
        deviceId: identity.deviceId,
        inode: identity.inode,
        sizeBytes: identity.sizeBytes,
        mtime: identity.mtime,
        quickHash: observedQuickHash,
      },
      root:
        root && contained
          ? { id: root.id, domain: root.domain ?? null, relativePath: contained.relativePath }
          : null,
      bindings,
      actionable,
      reviewReasons,
    };
    const hash = createHash("sha256").update(JSON.stringify(idEvidence)).digest("hex");
    const id = `wr2.${Buffer.from(row.id, "utf8").toString("base64url")}.${hash}`;
    const actions = actionable
      ? [
          ...(restore
            ? ["Clear the stale missing_since marker after all stored evidence is reverified."]
            : []),
          ...(rebuild
            ? ["Create or reactivate the library ownership claim for these exact bytes."]
            : []),
          "Update verified file identity metadata in the database.",
        ]
      : [
          "Do not apply a database repair until the listed binding or evidence gap is resolved through reviewed Workbench work.",
        ];
    return {
      id,
      kind,
      fileAssetId: row.id,
      path: row.path,
      title: actionable
        ? kind === "restore_and_rebuild"
          ? "Restore presence and rebuild ownership"
          : kind === "restore_presence"
            ? "Restore file presence"
            : "Rebuild library ownership"
        : "Repair requires review",
      detail: actionable
        ? `Registered ${root!.domain} asset with stable content and mapping evidence. ${actions.join(" ")}`
        : `Review only: ${reviewReasons.join(" ")}`,
      actions,
      actionable,
      reviewReason: actionable ? null : reviewReasons.join(" "),
      rootId: root?.id ?? null,
      rootDomain: root?.domain ?? null,
      rootRelativePath: root && contained ? contained.relativePath : null,
      bindings,
      expectedUpdatedAt: row.updated_at,
      expectedSizeBytes: row.size_bytes,
      expectedMtime: row.mtime,
      expectedStoredDeviceId: row.device_id,
      expectedStoredInode: row.inode,
      expectedQuickHash: row.quick_hash,
      expectedDeviceId: identity.deviceId,
      expectedInode: identity.inode,
      mediaBytesMutated: false,
    };
  }

  async #matchingClaim(
    reader: ReadDb,
    row: AssetRow,
    identity: RepairIdentity
  ): Promise<{ id: string } | undefined> {
    return reader
      .selectFrom("ownership_claims as claim")
      .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
      .select("claim.id")
      .where("claim.owner_kind", "=", "library")
      .where("claim.owner_ref", "=", row.id)
      .where("claim.path", "=", row.path)
      .where("claim.active", "=", 1)
      .where("physical.device_id", "=", identity.deviceId)
      .where("physical.inode", "=", identity.inode)
      .where("physical.size_bytes", "=", identity.sizeBytes)
      .executeTakeFirst();
  }

  async #bindings(reader: ReadDb, fileAssetId: string): Promise<WorkbenchRepairBinding[]> {
    const [
      movieFiles,
      movieRepresentations,
      episodeFiles,
      episodeRepresentations,
      bookFiles,
      musicFiles,
      audiobookParts,
      comicIssues,
      creatorMedia,
      podcastEpisodes,
      gameEditions,
      mangaChapters,
      videos,
      courseLessons,
      adultScenes,
    ] = await Promise.all([
      reader
        .selectFrom("movie_edition_files as mapping")
        .innerJoin("movie_editions as edition", "edition.id", "mapping.edition_id")
        .select(["edition.movie_identity_id as resourceId", "edition.id as targetId"])
        .where("mapping.file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("movie_representation_files as mapping")
        .innerJoin(
          "movie_representations as representation",
          "representation.id",
          "mapping.representation_id"
        )
        .innerJoin("movie_editions as edition", "edition.id", "representation.edition_id")
        .select([
          "edition.movie_identity_id as resourceId",
          "edition.id as targetId",
          "representation.slot_key as representation",
        ])
        .where("mapping.file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("episode_file_mappings as mapping")
        .innerJoin("episodes as episode", "episode.identity_id", "mapping.episode_identity_id")
        .select(["episode.series_identity_id as resourceId", "episode.identity_id as targetId"])
        .where("mapping.file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("episode_representation_files as mapping")
        .innerJoin(
          "episode_representations as representation",
          "representation.id",
          "mapping.representation_id"
        )
        .innerJoin(
          "episodes as episode",
          "episode.identity_id",
          "representation.episode_identity_id"
        )
        .select([
          "episode.series_identity_id as resourceId",
          "episode.identity_id as targetId",
          "representation.slot_key as representation",
        ])
        .where("mapping.file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("edition_format_assets as mapping")
        .innerJoin("book_editions as edition", "edition.id", "mapping.edition_id")
        .select([
          "edition.work_identity_id as resourceId",
          "edition.id as targetId",
          "mapping.format as representation",
        ])
        .where("mapping.file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("track_file_mappings as mapping")
        .innerJoin("tracks as track", "track.id", "mapping.track_id")
        .innerJoin("album_editions as edition", "edition.id", "track.album_edition_id")
        .select([
          "edition.album_group_identity_id as resourceId",
          "track.id as targetId",
          "edition.id as representation",
        ])
        .where("mapping.file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("audiobook_parts as part")
        .innerJoin(
          "audiobook_representations as representation",
          "representation.id",
          "part.representation_id"
        )
        .innerJoin(
          "audiobook_editions as edition",
          "edition.identity_id",
          "representation.edition_identity_id"
        )
        .select([
          "edition.identity_id as resourceId",
          "part.id as targetId",
          "representation.id as representation",
        ])
        .where("part.file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("comic_issues")
        .select(["series_identity_id as resourceId", "identity_id as targetId"])
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("creator_media")
        .select(["identity_id as targetId", "creator_identity_id as resourceId"])
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("podcast_episodes")
        .select(["show_identity_id as resourceId", "identity_id as targetId"])
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("game_editions as edition")
        .innerJoin("games as game", "game.identity_id", "edition.game_identity_id")
        .select(["game.identity_id as resourceId", "edition.id as targetId"])
        .where("edition.file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("manga_chapters")
        .select(["series_identity_id as resourceId", "id as targetId"])
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("videos")
        .select(["source_identity_id as resourceId", "id as targetId"])
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("course_lessons")
        .select(["course_identity_id as resourceId", "id as targetId"])
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
      reader
        .selectFrom("adult_scenes")
        .select(["identity_id as resourceId", "identity_id as targetId", "content_kind as kind"])
        .where("file_asset_id", "=", fileAssetId)
        .execute(),
    ]);
    return uniqueBindings([
      ...movieFiles.map((row) => ({
        domain: "movie",
        resourceRef: `movie:${row.resourceId}`,
        targetRef: `movie-edition:${row.targetId}`,
        representation: null,
      })),
      ...movieRepresentations.map((row) => ({
        domain: "movie",
        resourceRef: `movie:${row.resourceId}`,
        targetRef: `movie-edition:${row.targetId}`,
        representation: row.representation,
      })),
      ...episodeFiles.map((row) => ({
        domain: "series",
        resourceRef: `series:${row.resourceId}`,
        targetRef: `episode:${row.targetId}`,
        representation: null,
      })),
      ...episodeRepresentations.map((row) => ({
        domain: "series",
        resourceRef: `series:${row.resourceId}`,
        targetRef: `episode:${row.targetId}`,
        representation: row.representation,
      })),
      ...bookFiles.map((row) => ({
        domain: "book",
        resourceRef: `book:${row.resourceId}`,
        targetRef: `book-edition:${row.targetId}`,
        representation: row.representation,
      })),
      ...musicFiles.map((row) => ({
        domain: "music",
        resourceRef: `album:${row.resourceId}`,
        targetRef: `track:${row.targetId}`,
        representation: row.representation,
      })),
      ...audiobookParts.map((row) => ({
        domain: "audiobook",
        resourceRef: `audiobook:${row.resourceId}`,
        targetRef: `audiobook-part:${row.targetId}`,
        representation: row.representation,
      })),
      ...comicIssues.map((row) => ({
        domain: "comic",
        resourceRef: `comic:${row.resourceId}`,
        targetRef: `comic-issue:${row.targetId}`,
        representation: null,
      })),
      ...creatorMedia.map((row) => ({
        domain: "creator",
        resourceRef: row.resourceId ? `creator:${row.resourceId}` : `creator-media:${row.targetId}`,
        targetRef: `creator-media:${row.targetId}`,
        representation: null,
      })),
      ...podcastEpisodes.map((row) => ({
        domain: "podcast",
        resourceRef: `podcast:${row.resourceId}`,
        targetRef: `podcast-episode:${row.targetId}`,
        representation: null,
      })),
      ...gameEditions.map((row) => ({
        domain: "rom",
        resourceRef: `game:${row.resourceId}`,
        targetRef: `game-edition:${row.targetId}`,
        representation: null,
      })),
      ...mangaChapters.map((row) => ({
        domain: "manga",
        resourceRef: `manga:${row.resourceId}`,
        targetRef: `manga-chapter:${row.targetId}`,
        representation: null,
      })),
      ...videos.map((row) => ({
        domain: "creator",
        resourceRef: `video-source:${row.resourceId}`,
        targetRef: `video:${row.targetId}`,
        representation: null,
      })),
      ...courseLessons.map((row) => ({
        domain: "course",
        resourceRef: `course:${row.resourceId}`,
        targetRef: `course-lesson:${row.targetId}`,
        representation: null,
      })),
      ...adultScenes.map((row) => ({
        domain: "adult",
        // `adult-scene:` / `adult-movie:` (adultItemRef): the shared `adult-` prefix is what keeps
        // the repair audit event hidden outside the adult privacy scope.
        resourceRef: `adult-${row.kind}:${row.resourceId}`,
        targetRef: `adult-${row.kind}:${row.targetId}`,
        representation: null,
      })),
    ]);
  }

  #included(kind: WorkbenchRepairKind, mode: WorkbenchRepairMode): boolean {
    return (
      mode === "all" ||
      (mode === "restore" ? kind !== "rebuild_ownership" : kind !== "restore_presence")
    );
  }

  #assetId(candidateId: string): string {
    const parts = candidateId.split(".");
    if (parts.length !== 3 || parts[0] !== "wr2" || !parts[1] || !parts[2]) {
      throw new WorkbenchRepairError("REPAIR_INVALID_ID", "invalid repair candidate id");
    }
    try {
      const id = Buffer.from(parts[1], "base64url").toString("utf8");
      if (!id) throw new Error("empty id");
      return id;
    } catch {
      throw new WorkbenchRepairError("REPAIR_INVALID_ID", "invalid repair candidate id");
    }
  }
}

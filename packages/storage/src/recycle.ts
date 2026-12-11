import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Db, RecycleItemsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  assertDeletionTargetExclusive,
  parseDeletionTargetWitness,
  type DeletionTargetWitness,
} from "./deletion-target.js";
import {
  linkedMoveParkedPath,
  lstatSourceIdentity,
  MoveSourceChangedAtRenameError,
  retireLinkedSource,
  sameSourceObject,
  sameDevice,
  sourceContentSnapshot,
  statIdentity,
  verifiedMove,
  type SourceObjectIdentity,
} from "./fsops.js";
import { RECYCLE_DIR_NAME } from "./internal-entries.js";
import { containPath, isWithin } from "./target-containment.js";

/**
 * S2 — the registered library roots. When supplied, a file is recycled into
 * `<owning root>/.mediarr-recycle/<day>/` (the same filesystem as the media), and the legacy
 * application recycle directory is used only when it is on the same device as the source. Media
 * bytes are never copied across filesystems into application data.
 */
export type RecycleLibraryRoots = () => Promise<readonly string[]> | readonly string[];

export interface RecyclePurgeReport {
  /** files removed after an identity match, plus receipts whose file was already gone */
  purged: number;
  /** items newly found not to hold the recorded object — left untouched, intent set to review */
  needsReview: number;
  /** items whose recycle area (library root) is unavailable right now — retried next run */
  skipped: number;
  /** items whose purge failed unexpectedly — left untouched, retried next run */
  failed: number;
  /** items already awaiting review from an earlier run (not re-evaluated) */
  alreadyInReview: number;
  /** the newly reviewed items; callers raise one fingerprinted incident for them */
  review: { id: string; reason: string }[];
}

export interface RecyclePurgeOptions {
  /** Owner-configured minimum age; the per-item retention recorded at recycle time also applies. */
  olderThanDays?: number;
}

type AreaState = "available" | "unavailable" | "escaped";

type RecordedIdentity =
  | { state: "ok"; identity: SourceObjectIdentity }
  | { state: "missing" }
  | { state: "mismatch"; reason: string };

export interface ReviewedRecycle {
  /** Immutable privacy provenance; absence denotes a legacy unclassified intent. */
  privacyScope?: "public" | "adult";
  targetWitness?: DeletionTargetWitness;
  /** Stable journal identity; retries must refer to the same immutable intent. */
  intentId: string;
  expectedSource: SourceObjectIdentity;
  sha256: string;
  expectedMtime?: string;
}

/**
 * The application recycle contract consuming packages depend on. It is implemented by a GUARDED
 * wrapper (which mints capabilities after authorization); the raw {@link RecycleBin} does NOT
 * implement it because its `recycleFile` requires a capability. Restore is optional for legacy/test
 * recyclers, while the production guarded wrapper implements it for the unified Operations undo flow.
 */
export interface Recycler {
  recycleFile(
    filePath: string,
    reason: string,
    reviewed?: ReviewedRecycle
  ): Promise<RecycleItemsTable>;
  /** Optional execution fence, rechecked immediately before a same-device source-consuming move. */
  recycleFileFenced?(
    filePath: string,
    reason: string,
    assertActive: () => Promise<void>
  ): Promise<RecycleItemsTable>;
  /** Carries immutable source review AND the live execution fence through the same atomic move. */
  recycleFileReviewedFenced?(
    filePath: string,
    reason: string,
    reviewed: ReviewedRecycle,
    assertActive: () => Promise<void>
  ): Promise<RecycleItemsTable>;
  /** DB-only recovery of a moved file whose receipt could not be committed. */
  recoverIntent?(intentId: string): Promise<RecycleItemsTable | null>;
  restore?(id: string): Promise<void>;
  restoreFenced?(id: string, assertAuthorized: () => Promise<void>): Promise<void>;
}

/**
 * Recycle bin: destructive file removal is soft by default. Files move into the recycle
 * directory (rename on same device, copy→verify→unlink across devices) and are only truly
 * deleted by retention purge. Restore is first-class.
 *
 * V3-C1 — `recycleFile` is a low-level DESTRUCTIVE mutator: it REQUIRES a guard-issued
 * FILESYSTEM_DESTRUCTIVE {@link EffectCapability}. Even if a future developer reaches the raw bin
 * directly, the delete cannot execute without a capability the central EffectBroker minted.
 */
export class RecycleBin {
  constructor(
    private readonly db: Db,
    private readonly recycleDir: string,
    private readonly retentionDays = 14,
    private readonly moveFile: typeof verifiedMove = verifiedMove,
    private readonly libraryRoots?: RecycleLibraryRoots
  ) {}

  async #roots(): Promise<string[]> {
    if (!this.libraryRoots) return [];
    return [...new Set((await this.libraryRoots()).map((root) => path.resolve(root)))];
  }

  /** The most specific registered library root lexically containing `filePath`, if any. */
  async #owningRoot(filePath: string): Promise<string | null> {
    const resolved = path.resolve(filePath);
    return (
      (await this.#roots())
        .filter((root) => root !== resolved && isWithin(root, resolved))
        .sort((a, b) => b.length - a.length)[0] ?? null
    );
  }

  #inLegacyDir(recyclePath: string): boolean {
    return isWithin(path.resolve(this.recycleDir), path.resolve(recyclePath));
  }

  /**
   * S2 — choose a recycle directory on the SAME filesystem as the source. Without registered roots
   * (legacy wiring and package tests) the application recycle directory is used exactly as before.
   */
  async #recycleDirectoryFor(filePath: string, day: string): Promise<string> {
    const legacy = path.join(this.recycleDir, day);
    if (!this.libraryRoots) return legacy;
    const root = await this.#owningRoot(filePath);
    if (root) {
      const base = await ensureOwnedDirectory(path.join(root, RECYCLE_DIR_NAME), root);
      // Media servers that scan hidden folders honour these per-folder ignore markers.
      for (const marker of [".plexignore", ".ignore"]) {
        await fsp.writeFile(path.join(base, marker), "*\n", { flag: "wx" }).catch(() => undefined);
      }
      const dir = await ensureOwnedDirectory(path.join(base, day), root);
      if (await sameDevice(filePath, dir)) return dir;
      // A nested mount inside the root: fall through to the remaining same-device candidate.
    }
    await fsp.mkdir(legacy, { recursive: true });
    if (await sameDevice(filePath, legacy)) return legacy;
    throw new Error(
      "No same-filesystem recycle location for this file; the recycle bin never copies media into application data"
    );
  }

  /**
   * S2/S22 — the recycle path must still hold the object that was recycled. Same-device recycles
   * keep (dev, ino); a legacy cross-device copy inside the application recycle directory can only be
   * proven by type and size, exactly as before.
   */
  async #recordedIdentity(item: RecycleItemsTable): Promise<RecordedIdentity> {
    const current = await lstatSourceIdentity(item.recycle_path).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    );
    if (!current) return { state: "missing" };
    if (current.type !== "file")
      return { state: "mismatch", reason: "recycle path is no longer a regular file" };
    if (current.sizeBytes !== item.size_bytes)
      return { state: "mismatch", reason: "recycled file size changed" };
    const intent = await this.db
      .selectFrom("recycle_intents")
      .select(["recycle_path", "expected"])
      .where("id", "=", item.id)
      .executeTakeFirst();
    if (intent) {
      if (path.resolve(intent.recycle_path) !== path.resolve(item.recycle_path))
        return { state: "mismatch", reason: "recycle receipt does not match its intent" };
      const expected = (JSON.parse(intent.expected) as { source: SourceObjectIdentity }).source;
      if (current.deviceId === expected.deviceId) {
        if (current.inode !== expected.inode || current.sizeBytes !== expected.sizeBytes)
          return { state: "mismatch", reason: "a different object occupies the recycle path" };
        // P3-1 — more names than the recycled file had (e.g. an interrupted link+unlink move left
        // the original name behind): purging would only drop a name and report freed space, and a
        // restore would find its original path occupied. Review instead of bookkeeping a lie.
        if ((current.linkCount ?? 1) > (expected.linkCount ?? 1))
          return {
            state: "mismatch",
            reason: "the recycled object still has another name (interrupted move?)",
          };
      } else if (!this.#inLegacyDir(item.recycle_path)) {
        return { state: "mismatch", reason: "recycled object identity cannot be proven" };
      }
    } else if (!this.#inLegacyDir(item.recycle_path)) {
      return { state: "mismatch", reason: "recycle item has no recorded identity" };
    }
    return {
      state: "ok",
      identity: {
        deviceId: current.deviceId,
        inode: current.inode,
        type: current.type,
        sizeBytes: current.sizeBytes,
      },
    };
  }

  /**
   * The library root whose `.mediarr-recycle/<day>/` holds `recyclePath` (from the RECORDED path,
   * so an item stays restorable/purgeable after its root leaves the registration); null for the
   * legacy application recycle directory; false when the path is in no recycle area Mediarr owns.
   */
  #recycleAreaRoot(recyclePath: string): string | null | false {
    if (this.#inLegacyDir(recyclePath)) return null;
    const day = path.dirname(path.resolve(recyclePath));
    const bin = path.dirname(day);
    const dated = /^\d{4}-\d{2}-\d{2}$/.test(path.basename(day));
    if (path.basename(bin) !== RECYCLE_DIR_NAME || !dated) return false;
    return path.dirname(bin);
  }

  /**
   * Whether the recycle area itself is reachable. A missing root or `.mediarr-recycle` (unmounted
   * share, offline disk) is "unavailable" — never proof that the item is gone. A planted symlink
   * that redirects the recorded path out of the area is "escaped".
   */
  async #areaState(recyclePath: string, areaRoot: string | null): Promise<AreaState> {
    const base = areaRoot === null ? this.recycleDir : path.join(areaRoot, RECYCLE_DIR_NAME);
    const stat = await fsp.lstat(base).catch(() => null);
    if (!stat) return "unavailable";
    if (!stat.isDirectory() || stat.isSymbolicLink()) return "escaped";
    const [realBase, realParent] = await Promise.all([
      fsp.realpath(base).catch(() => null),
      fsp.realpath(path.dirname(recyclePath)).catch(() => undefined),
    ]);
    if (!realBase) return "unavailable";
    // The day directory may legitimately be gone together with the file.
    if (realParent === undefined) return "available";
    return realParent && isWithin(realBase, realParent) ? "available" : "escaped";
  }

  /**
   * S7 — retire `name` of a linked move whose other name is `kept`, through the safe retire phase
   * (the name is parked and only the proven object's parked name is removed; anything else is put
   * back). True when the move is complete; false means review.
   */
  async #retireName(
    name: string,
    kept: string,
    recorded: SourceObjectIdentity,
    linkCount = recorded.linkCount ?? 1,
    assertAuthorized?: () => Promise<void>
  ): Promise<boolean> {
    await assertAuthorized?.();
    const retired = await retireLinkedSource(
      { sourcePath: name, targetPath: kept, deviceId: recorded.deviceId, inode: recorded.inode },
      linkCount
    );
    // A foreign object at the name is left untouched; the move itself is complete.
    return retired === "ok" || retired === "source-gone" || retired === "foreign";
  }

  /**
   * S7 / P2-1 — a linked move of `name` → `kept` is half done: `kept` holds the recorded object and
   * either `name` still holds it too, or an interrupted retire parked `name` under the intent's
   * private name.
   */
  async #linkedMovePending(
    name: string,
    kept: string,
    nameIdentity: SourceObjectIdentity | null,
    keptIdentity: SourceObjectIdentity | null,
    recorded: SourceObjectIdentity
  ): Promise<boolean> {
    const isRecorded = (identity: SourceObjectIdentity | null) =>
      !!identity &&
      identity.type === "file" &&
      identity.deviceId === recorded.deviceId &&
      identity.inode === recorded.inode;
    if (!isRecorded(keptIdentity)) return false;
    if (isRecorded(nameIdentity)) return true;
    const parked = linkedMoveParkedPath({
      sourcePath: name,
      targetPath: kept,
      deviceId: recorded.deviceId,
      inode: recorded.inode,
    });
    return !!(await fsp.lstat(parked).catch(() => null));
  }

  /**
   * S7 — the journal hook for a link+unlink move: the write-ahead intent row must exist in the
   * expected state for exactly this move and object before the link is created.
   */
  async #assertLinkJournal(
    id: string,
    state: "planned" | "restoring",
    sourcePath: string,
    targetPath: string,
    linked: { sourcePath: string; targetPath: string; deviceId: string; inode: string }
  ): Promise<void> {
    const intent = await this.db
      .selectFrom("recycle_intents")
      .select(["state", "original_path", "recycle_path", "expected"])
      .where("id", "=", id)
      .executeTakeFirst();
    const recorded = intent
      ? (JSON.parse(intent.expected) as { source: SourceObjectIdentity }).source
      : undefined;
    const [original, recycled] =
      state === "planned" ? [sourcePath, targetPath] : [targetPath, sourcePath];
    if (
      !intent ||
      !recorded ||
      intent.state !== state ||
      path.resolve(intent.original_path) !== path.resolve(original) ||
      path.resolve(intent.recycle_path) !== path.resolve(recycled) ||
      path.resolve(linked.sourcePath) !== path.resolve(sourcePath) ||
      path.resolve(linked.targetPath) !== path.resolve(targetPath) ||
      linked.deviceId !== recorded.deviceId ||
      linked.inode !== recorded.inode
    )
      throw new Error("Recycle link move has no matching write-ahead intent");
  }

  async #markIntentForReview(id: string): Promise<void> {
    await this.db
      .updateTable("recycle_intents")
      .set({ state: "needs_review" })
      .where("id", "=", id)
      .execute();
  }

  async recycleFile(
    cap: EffectCapability,
    filePath: string,
    reason: string,
    reviewed?: ReviewedRecycle,
    assertActive?: () => Promise<void>
  ): Promise<RecycleItemsTable> {
    assertCapability(cap, "FILESYSTEM_DESTRUCTIVE", "recycle");
    if (
      reviewed?.privacyScope !== undefined &&
      reviewed.privacyScope !== "public" &&
      reviewed.privacyScope !== "adult"
    )
      throw new Error("Invalid recycle privacy scope");
    await assertActive?.();
    const target =
      reviewed && Object.hasOwn(reviewed, "targetWitness")
        ? parseDeletionTargetWitness(reviewed.targetWitness)
        : undefined;
    const id = reviewed?.intentId ?? randomUUID();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid recycle intent identity");
    const existing = await this.db
      .selectFrom("recycle_intents")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (existing) {
      if (existing.state === "needs_review") throw new Error("Recycle intent requires review");
      if (
        existing.original_path !== filePath ||
        existing.reason !== reason ||
        (reviewed &&
          (existing.expected !==
            JSON.stringify({
              source: reviewed.expectedSource,
              mtime: reviewed.expectedMtime ?? null,
              ...(reviewed.privacyScope ? { privacyScope: reviewed.privacyScope } : {}),
              ...(target ? { targetWitness: target } : {}),
              ...(JSON.parse(existing.expected).requireActiveFence === true
                ? { requireActiveFence: true }
                : {}),
            }) ||
            existing.sha256 !== reviewed.sha256))
      ) {
        throw new Error("Recycle intent does not match the reviewed request");
      }
      const recovered = await this.recoverIntent(
        id,
        cap,
        assertActive
          ? async () => {
              if (target) await assertDeletionTargetExclusive(this.db, target);
              await assertActive();
            }
          : undefined
      );
      if (recovered) return recovered;
      if (JSON.parse(existing.expected).requireActiveFence === true && !assertActive)
        throw new Error("Recycle intent requires a current source fence");
      const existingTarget = await lstatSourceIdentity(existing.recycle_path).catch(() => null);
      if (existingTarget)
        throw new Error("Recycle destination is occupied without verified completion");
    }
    if (target) await assertDeletionTargetExclusive(this.db, target);
    const identity = reviewed?.expectedSource ?? (await lstatSourceIdentity(filePath));
    if (identity.type !== "file")
      throw new Error(`Recycle source is not a regular file: ${filePath}`);
    const snapshot = await sourceContentSnapshot(filePath, identity);
    if (reviewed?.sha256 && snapshot.sha256 !== reviewed.sha256)
      throw new Error("Recycle source content changed after review");
    if (
      reviewed?.expectedMtime &&
      (await statIdentity(filePath)).mtime !== reviewed.expectedMtime
    ) {
      throw new Error("Recycle source timestamp changed after review");
    }
    const createdAt = nowIso();
    const targetDir = existing
      ? path.dirname(existing.recycle_path)
      : await this.#recycleDirectoryFor(filePath, createdAt.slice(0, 10));
    await fsp.mkdir(targetDir, { recursive: true });
    if ((reviewed || assertActive) && !(await sameDevice(filePath, targetDir))) {
      throw new Error("Reviewed recycle requires a same-device atomic move");
    }
    const recyclePath =
      existing?.recycle_path ?? path.join(targetDir, `${id}-${path.basename(filePath)}`);
    if (!existing) {
      await this.db
        .insertInto("recycle_intents")
        .values({
          id,
          original_path: filePath,
          recycle_path: recyclePath,
          expected: JSON.stringify({
            source: identity,
            mtime: reviewed?.expectedMtime ?? null,
            ...(reviewed?.privacyScope ? { privacyScope: reviewed.privacyScope } : {}),
            ...(target ? { targetWitness: target } : {}),
            ...(assertActive ? { requireActiveFence: true } : {}),
          }),
          sha256: reviewed?.sha256 ?? snapshot.sha256,
          reason,
          created_at: createdAt,
          state: "planned",
        })
        .execute();
    }
    // Never promote a fresh observation of B at the same path to authority. The reviewed A is
    // checked by the mover immediately before its source-consuming syscall.
    try {
      if (target) await assertDeletionTargetExclusive(this.db, target);
      await this.moveFile(filePath, recyclePath, {
        expectedSource: identity,
        expectedSourceSha256: reviewed?.sha256 ?? snapshot.sha256,
        ...(reviewed?.expectedMtime ? { expectedSourceMtime: reviewed.expectedMtime } : {}),
        requireSameDevice: !!reviewed || !!assertActive,
        // Reviewed transforms need native parent/object admission after the final async fence.
        ...(reviewed && assertActive ? { anchorParents: true } : {}),
        // S7 — on filesystems without RENAME_NOREPLACE (Unraid shfs) the move is link + retire. The
        // planned recycle intent (original path, recycle path, source identity) was committed
        // before any byte moved and is the write-ahead record `recoverIntent` finishes from.
        onLinkedMoveIntent: async (linked) => {
          await this.#assertLinkJournal(id, "planned", filePath, recyclePath, linked);
        },
        ...(target || assertActive
          ? {
              beforeRename: async () => {
                if (target) await assertDeletionTargetExclusive(this.db, target);
                await assertActive?.();
              },
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof MoveSourceChangedAtRenameError) {
        // The moved replacement remains at this intent's unique destination. Never issue a
        // receipt or retry it as the reviewed file, even if the original path is reused.
        await this.db
          .updateTable("recycle_intents")
          .set({ state: "needs_review" })
          .where("id", "=", id)
          .where("state", "=", "planned")
          .execute();
      }
      throw error;
    }

    const row: RecycleItemsTable = {
      id,
      original_path: filePath,
      recycle_path: recyclePath,
      size_bytes: identity.sizeBytes,
      reason,
      deleted_at: createdAt,
      retention_until: new Date(Date.now() + this.retentionDays * 86_400_000).toISOString(),
      restored_at: null,
      purged_at: null,
    };
    await this.db.transaction().execute(async (trx) => {
      await trx.insertInto("recycle_items").values(row).execute();
      await trx
        .updateTable("recycle_intents")
        .set({ state: "completed" })
        .where("id", "=", id)
        .execute();
    });
    return row;
  }

  /**
   * Commit the receipt of a recycle whose move finished before a crash or DB failure. S7 — a move
   * interrupted between the link+unlink fallback's link and retire is finished (the original NAME
   * retired) only with a FILESYSTEM_DESTRUCTIVE capability; without one (startup under Observe) both
   * names are left exactly as they are and no receipt is written.
   */
  async recoverIntent(
    intentId: string,
    cap?: EffectCapability,
    assertActive?: () => Promise<void>
  ): Promise<RecycleItemsTable | null> {
    const intent = await this.db
      .selectFrom("recycle_intents")
      .selectAll()
      .where("id", "=", intentId)
      .executeTakeFirst();
    if (!intent) return null;
    if (intent.state === "needs_review") return null;
    const receipt = await this.db
      .selectFrom("recycle_items")
      .selectAll()
      .where("id", "=", intentId)
      .executeTakeFirst();
    if (receipt) return receipt;
    const source = await lstatSourceIdentity(intent.original_path).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    );
    const destination = await lstatSourceIdentity(intent.recycle_path).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }
    );
    const expected = JSON.parse(intent.expected) as {
      source: SourceObjectIdentity;
      mtime?: string | null;
      targetWitness?: unknown;
      requireActiveFence?: true;
    };
    if (expected.requireActiveFence !== undefined && expected.requireActiveFence !== true)
      return null;
    if (
      await this.#linkedMovePending(
        intent.original_path,
        intent.recycle_path,
        source,
        destination,
        expected.source
      )
    ) {
      // S7 — a crash between the fallback's link and retire (or inside the retire): finish by
      // retiring the ORIGINAL name (park + identity/nlink proof + unlink; idempotent). Any
      // hardlink churn or parked name it cannot prove becomes review work, never a deletion.
      if (!cap) return null;
      // Startup cannot replace a live job/actor fence. Old retained witnesses are also held:
      // absence of the new marker does not establish that their original caller was unfenced.
      if ((expected.requireActiveFence || expected.targetWitness) && !assertActive) return null;
      assertCapability(cap, "FILESYSTEM_DESTRUCTIVE", "recycle.recover");
      const finished = await this.#retireName(
        intent.original_path,
        intent.recycle_path,
        expected.source,
        expected.source.linkCount ?? 1,
        async () => {
          if (expected.targetWitness)
            await assertDeletionTargetExclusive(
              this.db,
              parseDeletionTargetWitness(expected.targetWitness)
            );
          await assertActive?.();
        }
      );
      if (!finished) {
        await this.#markIntentForReview(intentId);
        return null;
      }
      return this.recoverIntent(intentId, cap, assertActive);
    }
    // A new file may occupy the original pathname after the reviewed object moved. Its distinct
    // identity must not prevent committing the exact old object's receipt after a DB failure.
    if (
      (source && sameSourceObject(source, expected.source)) ||
      !destination ||
      destination.type !== "file"
    )
      return null;
    const snapshot = await sourceContentSnapshot(intent.recycle_path, destination);
    if (
      snapshot.sha256 !== intent.sha256 ||
      snapshot.identity.sizeBytes !== expected.source.sizeBytes ||
      (destination.deviceId === expected.source.deviceId &&
        !sameSourceObject(destination, expected.source)) ||
      (expected.mtime && (await statIdentity(intent.recycle_path)).mtime !== expected.mtime)
    ) {
      await this.db
        .updateTable("recycle_intents")
        .set({ state: "needs_review" })
        .where("id", "=", intentId)
        .execute();
      return null;
    }
    const row: RecycleItemsTable = {
      id: intent.id,
      original_path: intent.original_path,
      recycle_path: intent.recycle_path,
      size_bytes: expected.source.sizeBytes,
      reason: intent.reason,
      deleted_at: intent.created_at,
      retention_until: new Date(
        Date.parse(intent.created_at) + this.retentionDays * 86_400_000
      ).toISOString(),
      restored_at: null,
      purged_at: null,
    };
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto("recycle_items")
        .values(row)
        .onConflict((oc) => oc.column("id").doNothing())
        .execute();
      await trx
        .updateTable("recycle_intents")
        .set({ state: "completed" })
        .where("id", "=", intentId)
        .execute();
    });
    return await this.db
      .selectFrom("recycle_items")
      .selectAll()
      .where("id", "=", intentId)
      .executeTakeFirstOrThrow();
  }

  /** `cap` (FILESYSTEM_DESTRUCTIVE) lets recovery finish S7 linked moves; without it only receipts. */
  async recoverInterrupted(cap?: EffectCapability): Promise<number> {
    const rows = await this.db
      .selectFrom("recycle_intents")
      .select("id")
      .where("state", "=", "planned")
      .execute();
    let recovered = 0;
    for (const row of rows) {
      try {
        if (await this.recoverIntent(row.id, cap)) recovered++;
      } catch {
        // An inaccessible path or transient DB failure supplies no completion proof. Keep the
        // intent pending rather than preventing the server from starting or guessing a receipt.
      }
    }
    // S7 — restores interrupted between link and retire (finishing retires a name: needs `cap`).
    if (!cap) return recovered;
    assertCapability(cap, "FILESYSTEM_DESTRUCTIVE", "recycle.recover");
    const restoring = await this.db
      .selectFrom("recycle_items")
      .innerJoin("recycle_intents", "recycle_intents.id", "recycle_items.id")
      .selectAll("recycle_items")
      .where("recycle_intents.state", "=", "restoring")
      .where("recycle_items.restored_at", "is", null)
      .execute();
    for (const item of restoring) {
      try {
        if (await this.#resumeRestore(item, cap)) recovered++;
      } catch {
        // marked for review (or transiently unavailable); never guessed
      }
    }
    return recovered;
  }

  /**
   * Restore a recycled file to its original path. S7 — finishing a restore interrupted between a
   * link+unlink fallback's link and retire retires the recycle NAME, which needs `cap`
   * (FILESYSTEM_DESTRUCTIVE, consistent with startup recovery); it runs after the containment
   * checks.
   */
  async restore(
    id: string,
    cap?: EffectCapability,
    assertAuthorized?: () => Promise<void>
  ): Promise<void> {
    await assertAuthorized?.();
    const item = await this.db
      .selectFrom("recycle_items")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    if (item.restored_at || item.purged_at) throw new Error("Item already restored or purged");
    // S22 — re-check root containment and the recorded identity before moving anything back.
    const area = this.#recycleAreaRoot(item.recycle_path);
    if (area === false) throw new Error("Recycle item is outside every Mediarr recycle area");
    const areaState = await this.#areaState(item.recycle_path, area);
    if (areaState === "unavailable") throw new Error("Recycle area is unavailable");
    if (areaState === "escaped") throw new Error("Recycle item escapes its recycle area");
    // A per-root item goes back only inside the root it was recycled from (even if that root has
    // since left the registration); a legacy item inside a registered root is contained there.
    const containingRoot =
      area ?? (this.libraryRoots ? await this.#owningRoot(item.original_path) : null);
    if (containingRoot) {
      if (!isWithin(containingRoot, path.resolve(item.original_path)))
        throw new Error("Recycle item does not belong to its original library root");
      await containPath(item.original_path, [
        { id: "restore", kind: "library", path: containingRoot, writable: true },
      ]);
    }
    if (await this.#resumeRestore(item, cap, assertAuthorized)) return;
    const recorded = await this.#recordedIdentity(item);
    if (recorded.state === "missing") throw new Error("Recycled file is missing");
    if (recorded.state === "mismatch") throw new Error(`Restore refused: ${recorded.reason}`);
    const occupied = await fsp.lstat(item.original_path).catch(() => null);
    if (occupied) throw new Error(`Original path is occupied: ${item.original_path}`);
    await assertAuthorized?.();
    await fsp.mkdir(path.dirname(item.original_path), { recursive: true });
    try {
      await verifiedMove(item.recycle_path, item.original_path, {
        expectedSource: recorded.identity,
        ...(assertAuthorized
          ? {
              beforeReserve: assertAuthorized,
              beforeRename: assertAuthorized,
              beforeSourceUnlink: assertAuthorized,
            }
          : {}),
        // S7 — link + retire on shfs: mark the intent "restoring" (write-ahead) before the link,
        // with the restore-time link count (P3-3), so `restore`/`recoverInterrupted` can finish a
        // half-done restore by retiring the recycle name.
        onLinkedMoveIntent: async (linked) => {
          const row = await this.db
            .selectFrom("recycle_intents")
            .select("expected")
            .where("id", "=", id)
            .where("state", "=", "completed")
            .executeTakeFirst();
          const marked = row
            ? await this.db
                .updateTable("recycle_intents")
                .set({
                  state: "restoring",
                  expected: JSON.stringify({
                    ...(JSON.parse(row.expected) as object),
                    restoreLinkCount: linked.linkCount ?? 1,
                  }),
                })
                .where("id", "=", id)
                .where("state", "=", "completed")
                .executeTakeFirst()
            : null;
          if (!marked || Number(marked.numUpdatedRows) !== 1)
            throw new Error("Recycle restore has no write-ahead intent for a link move");
          await this.#assertLinkJournal(
            id,
            "restoring",
            item.recycle_path,
            item.original_path,
            linked
          );
        },
      });
    } catch (error) {
      // P3-6 — a link phase that placed nothing (occupied target, swapped source, an EXDEV copy
      // that never placed) returns the item to plain "completed"; anything placed stays.
      await this.#resetRestoringIfUntouched(item, recorded.identity);
      throw error;
    }
    await this.#markRestored(id);
  }

  async #resetRestoringIfUntouched(
    item: RecycleItemsTable,
    recorded: SourceObjectIdentity
  ): Promise<void> {
    const [original, parked] = await Promise.all([
      lstatSourceIdentity(item.original_path).catch(() => null),
      fsp
        .lstat(
          linkedMoveParkedPath({
            sourcePath: item.recycle_path,
            targetPath: item.original_path,
            deviceId: recorded.deviceId,
            inode: recorded.inode,
          })
        )
        .catch(() => null),
    ]);
    const placed =
      !!original && original.deviceId === recorded.deviceId && original.inode === recorded.inode;
    if (placed || parked) return;
    await this.#clearRestoring(item.id);
  }

  /** Back to "completed", dropping the restore-time journal fields. */
  async #clearRestoring(id: string, db: Db = this.db): Promise<void> {
    const row = await db
      .selectFrom("recycle_intents")
      .select(["expected", "state"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (row?.state !== "restoring") return;
    const { restoreLinkCount: _count, ...expected } = JSON.parse(row.expected) as Record<
      string,
      unknown
    >;
    void _count;
    await db
      .updateTable("recycle_intents")
      .set({ state: "completed", expected: JSON.stringify(expected) })
      .where("id", "=", id)
      .where("state", "=", "restoring")
      .execute();
  }

  async #markRestored(id: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("recycle_items")
        .set({ restored_at: nowIso() })
        .where("id", "=", id)
        .execute();
      await this.#clearRestoring(id, trx);
    });
  }

  /**
   * S7 — a restore interrupted between link and retire. With the intent "restoring" and both names
   * holding the recorded object, the recycle NAME is retired and the restore recorded. A restoring
   * intent whose link never happened is reset so the normal restore runs. True when handled here.
   */
  async #resumeRestore(
    item: RecycleItemsTable,
    cap?: EffectCapability,
    assertAuthorized?: () => Promise<void>
  ): Promise<boolean> {
    const intent = await this.db
      .selectFrom("recycle_intents")
      .select(["state", "expected"])
      .where("id", "=", item.id)
      .executeTakeFirst();
    if (intent?.state !== "restoring") return false;
    await assertAuthorized?.();
    const journal = JSON.parse(intent.expected) as {
      source: SourceObjectIdentity;
      restoreLinkCount?: number;
    };
    const recorded = journal.source;
    // P3-3 — the link count journaled when the restore started (the recycled file may have lost
    // a hardlink while it sat in the recycle bin).
    const linkCount = journal.restoreLinkCount ?? recorded.linkCount ?? 1;
    const [original, recycled] = await Promise.all([
      lstatSourceIdentity(item.original_path).catch(() => null),
      lstatSourceIdentity(item.recycle_path).catch(() => null),
    ]);
    const isRecorded = (identity: SourceObjectIdentity | null) =>
      !!identity && identity.deviceId === recorded.deviceId && identity.inode === recorded.inode;
    if (
      await this.#linkedMovePending(
        item.recycle_path,
        item.original_path,
        recycled,
        original,
        recorded
      )
    ) {
      if (!cap)
        throw new Error(
          "Restore was interrupted mid-move; finishing it needs destructive authority (both names are kept)"
        );
      assertCapability(cap, "FILESYSTEM_DESTRUCTIVE", "recycle.restore.finish");
      if (
        !(await this.#retireName(
          item.recycle_path,
          item.original_path,
          recorded,
          linkCount,
          assertAuthorized
        ))
      ) {
        await this.#markIntentForReview(item.id);
        throw new Error("Restore could not finish safely; the item needs review");
      }
      await this.#markRestored(item.id);
      return true;
    }
    if (!recycled && isRecorded(original) && original!.linkCount === linkCount) {
      await this.#markRestored(item.id); // the retire completed before the receipt was written
      return true;
    }
    if (!original && isRecorded(recycled)) {
      // The link never happened: back to a plain recycled item; the normal restore runs.
      await this.#clearRestoring(item.id);
      return false;
    }
    // Any other state (extra hardlinks, a copy at the original path, a foreign object): review.
    await this.#markIntentForReview(item.id);
    throw new Error("Interrupted restore does not match its recorded file; the item needs review");
  }

  /**
   * Permanently removes items past retention. The ONLY hard-delete path in this package.
   *
   * S2 — requires a broker-minted FILESYSTEM_DESTRUCTIVE capability and unlinks only a regular file
   * whose current (dev, ino, size) still matches the recorded recycle intent. Anything else is left
   * untouched and its intent is marked for review; a file that is already gone is bookkeeping.
   */
  async purgeExpired(
    cap: EffectCapability,
    options: RecyclePurgeOptions = {}
  ): Promise<RecyclePurgeReport> {
    assertCapability(cap, "FILESYSTEM_DESTRUCTIVE", "recycle.purge");
    const now = nowIso();
    let query = this.db
      .selectFrom("recycle_items")
      .selectAll()
      .where("retention_until", "<=", now)
      .where("purged_at", "is", null)
      .where("restored_at", "is", null);
    if (options.olderThanDays !== undefined)
      query = query.where(
        "deleted_at",
        "<=",
        new Date(Date.now() - options.olderThanDays * 86_400_000).toISOString()
      );
    const expired = await query.execute();
    const report: RecyclePurgeReport = {
      purged: 0,
      needsReview: 0,
      skipped: 0,
      failed: 0,
      alreadyInReview: 0,
      review: [],
    };
    const flag = async (id: string, reason: string) => {
      await this.#markIntentForReview(id);
      report.needsReview++;
      report.review.push({ id, reason });
    };
    for (const item of expired) {
      // One item's failure never aborts the run; it is retried next time.
      try {
        const intent = await this.db
          .selectFrom("recycle_intents")
          .select("state")
          .where("id", "=", item.id)
          .executeTakeFirst();
        if (intent?.state === "needs_review") {
          report.alreadyInReview++;
          continue;
        }
        const area = this.#recycleAreaRoot(item.recycle_path);
        if (area === false) {
          await flag(item.id, "outside every recycle area");
          continue;
        }
        const areaState = await this.#areaState(item.recycle_path, area);
        if (areaState === "unavailable") {
          report.skipped++;
          continue;
        }
        if (areaState === "escaped") {
          await flag(item.id, "recycle path escapes its recycle area");
          continue;
        }
        const recorded = await this.#recordedIdentity(item);
        if (recorded.state === "mismatch") {
          await flag(item.id, recorded.reason);
          continue;
        }
        if (recorded.state === "ok") {
          // Final fence immediately before the unlink.
          const final = await lstatSourceIdentity(item.recycle_path).catch(() => null);
          if (!final || !sameSourceObject(final, recorded.identity)) {
            await flag(item.id, "recycled object changed before purge");
            continue;
          }
          await fsp.unlink(item.recycle_path);
        }
        await this.db
          .updateTable("recycle_items")
          .set({ purged_at: nowIso() })
          .where("id", "=", item.id)
          .execute();
        report.purged++;
      } catch {
        report.failed++;
      }
    }
    return report;
  }
}

/**
 * Create (if needed) one directory component and prove it is a real directory — not a planted
 * symlink — that still resolves inside `root`.
 */
async function ensureOwnedDirectory(dir: string, root: string): Promise<string> {
  await fsp.mkdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const stat = await fsp.lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error(`Recycle directory is not a real directory: ${dir}`);
  const [realDir, realRoot] = await Promise.all([fsp.realpath(dir), fsp.realpath(root)]);
  if (!isWithin(realRoot, realDir) || realDir === realRoot)
    throw new Error(`Recycle directory escapes its library root: ${dir}`);
  return dir;
}

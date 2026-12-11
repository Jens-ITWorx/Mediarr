import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import {
  linkedMoveParkedPath,
  lstatSourceIdentity,
  partialPathFor,
  retireLinkedSource,
  verifiedMove,
  type SourceObjectIdentity,
} from "./fsops.js";
import type { PayloadVerdict } from "./payload-guard.js";

/**
 * Quarantine (§29).
 *
 * A payload that failed the suspicious-payload gate must not sit in the completed-downloads area
 * where a retry, a rescan or a human could still walk it into the library. It moves into a dedicated,
 * contained quarantine root, and the move is recorded with full provenance so the decision stays
 * reviewable and reversible.
 *
 * Three properties matter more than convenience here:
 *  - **Contained**: quarantine has its own root; nothing is written outside it.
 *  - **Provenance-preserving**: the original path, device/inode identity and the verdict that caused
 *    the quarantine are all recorded, so "why is this here?" always has an answer.
 *  - **Guarded**: moving a file is a filesystem mutation, so it requires a broker-minted capability.
 *    Under Safe Mode / Shadow Observe no capability is issued, the move never happens, and the caller
 *    receives a PLAN instead — diagnosis stays available while the effect does not.
 */

export type QuarantineReason = "denied-payload" | "suspicious-payload" | "corrupt-archive" | "operator";

export interface QuarantinePlanItem {
  sourcePath: string;
  quarantinePath: string;
  sizeBytes: number;
  verdict: string;
}

export interface QuarantinePlan {
  planOnly: true;
  reason: QuarantineReason;
  items: QuarantinePlanItem[];
  /** why this would happen, in operator language */
  explanation: string;
}

export interface QuarantineRecord {
  id: string;
  grabId: string | null;
  originalPath: string;
  quarantinePath: string;
  sizeBytes: number;
  deviceId: string;
  inode: string;
  reason: QuarantineReason;
  classification: string;
  evidence: string;
  quarantinedAt: string;
}

/** S7 — the write-ahead marker of a quarantine move that has not been confirmed yet. */
const PENDING_MOVE = "mediarrPendingMove";

function pendingEvidence(evidence: string, linkCount: number): string {
  return JSON.stringify({ ...(JSON.parse(evidence) as object), [PENDING_MOVE]: { linkCount } });
}

/** The pending-move marker's recorded source link count, or null for a confirmed record. */
function pendingMove(evidence: string): { linkCount: number; review?: string } | null {
  try {
    const value = (JSON.parse(evidence) as Record<string, unknown>)[PENDING_MOVE] as
      | { linkCount?: unknown; review?: unknown }
      | undefined;
    return value && Number.isSafeInteger(value.linkCount) && Number(value.linkCount) >= 1
      ? {
          linkCount: Number(value.linkCount),
          ...(typeof value.review === "string" ? { review: value.review } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

function markPendingReview(evidence: string, review: string): string {
  const value = JSON.parse(evidence) as Record<string, Record<string, unknown>>;
  return JSON.stringify({ ...value, [PENDING_MOVE]: { ...value[PENDING_MOVE], review } });
}

function withoutPending(evidence: string): string {
  const value = JSON.parse(evidence) as Record<string, unknown>;
  delete value[PENDING_MOVE];
  return JSON.stringify(value);
}

export class Quarantine {
  constructor(
    private readonly db: Db,
    private readonly quarantineDir: string
  ) {}

  /** OP083: the contained quarantine root, for read-only inspection of what it holds. */
  get root(): string {
    return this.quarantineDir;
  }

  #linkIntent(sourcePath: string, targetPath: string, identity: { deviceId: string; inode: string }) {
    return { sourcePath, targetPath, deviceId: identity.deviceId, inode: identity.inode };
  }

  /** Where a given source would land. Deterministic and always inside the quarantine root. */
  #destinationFor(batchId: string, sourcePath: string): string {
    return path.join(this.quarantineDir, batchId, path.basename(sourcePath));
  }

  /**
   * Describe what quarantining WOULD do, without touching anything. This is what Safe Mode / Observe
   * returns, and what the UI previews.
   */
  plan(
    verdicts: PayloadVerdict[],
    reason: QuarantineReason,
    sizes: Map<string, number> = new Map()
  ): QuarantinePlan {
    const batchId = "<pending>";
    return {
      planOnly: true,
      reason,
      items: verdicts.map((v) => ({
        sourcePath: v.path,
        quarantinePath: this.#destinationFor(batchId, v.path),
        sizeBytes: sizes.get(v.path) ?? 0,
        verdict: `${v.classification}: ${v.reason}`,
      })),
      explanation:
        reason === "denied-payload"
          ? "The payload contains a file that is never importable into a media library. Quarantining moves the whole payload out of the completed area so no later retry or rescan can import around the decision."
          : "The payload could not be accepted automatically. Quarantining preserves it, with provenance, for operator review.",
    };
  }

  /**
   * Move payload files into quarantine. REQUIRES a FILESYSTEM_DESTRUCTIVE capability: this relocates
   * real files. Same-device moves are a rename; cross-device uses the copy→verify→place path so a
   * crash cannot leave a half-file at the destination.
   */
  async quarantine(
    cap: EffectCapability,
    verdicts: PayloadVerdict[],
    opts: { grabId?: string | null; reason: QuarantineReason }
  ): Promise<QuarantineRecord[]> {
    assertCapability(cap, "FILESYSTEM_DESTRUCTIVE", "quarantine");
    await this.recoverInterrupted(cap);
    const batchId = randomUUID();
    const targetDir = path.join(this.quarantineDir, batchId);
    await fsp.mkdir(targetDir, { recursive: true });

    const records: QuarantineRecord[] = [];
    for (const verdict of verdicts) {
      const identity = await lstatSourceIdentity(verdict.path).catch(() => null);
      if (!identity) continue; // vanished before we got to it — nothing to contain
      if (identity.type !== "file") {
        throw new Error(`Quarantine source is not a regular file: ${verdict.path}`);
      }

      let quarantinePath = path.join(targetDir, path.basename(verdict.path));
      for (let i = 1; ; i++) {
        const clash = await fsp.stat(quarantinePath).catch(() => null);
        if (!clash) break;
        const ext = path.extname(verdict.path);
        quarantinePath = path.join(
          targetDir,
          `${path.basename(verdict.path, ext)}.${i}${ext}`
        );
      }

      const record: QuarantineRecord = {
        id: randomUUID(),
        grabId: opts.grabId ?? null,
        originalPath: verdict.path,
        quarantinePath,
        sizeBytes: identity.sizeBytes,
        deviceId: identity.deviceId,
        inode: identity.inode,
        reason: opts.reason,
        classification: verdict.classification,
        evidence: JSON.stringify({ reason: verdict.reason, evidence: verdict.evidence }),
        quarantinedAt: nowIso(),
      };
      // S7 — write-ahead: the record (with the source's link count and a pending-move marker) is
      // durable before any byte moves, so a crash between a link+unlink fallback's link and retire
      // (Unraid shfs) is finished by `recoverInterrupted` from exactly this evidence.
      await this.db
        .insertInto("quarantine_items")
        .values({
          id: record.id,
          grab_id: record.grabId,
          original_path: record.originalPath,
          quarantine_path: record.quarantinePath,
          size_bytes: record.sizeBytes,
          device_id: record.deviceId,
          inode: record.inode,
          reason: record.reason,
          classification: record.classification,
          evidence: pendingEvidence(record.evidence, identity.linkCount ?? 1),
          quarantined_at: record.quarantinedAt,
          released_at: null,
          released_reason: null,
        })
        .execute();
      try {
        await verifiedMove(verdict.path, quarantinePath, {
          expectedSource: identity,
          onLinkedMoveIntent: async (linked) => {
            const row = await this.db
              .selectFrom("quarantine_items")
              .select(["original_path", "quarantine_path", "device_id", "inode", "evidence"])
              .where("id", "=", record.id)
              .executeTakeFirst();
            if (
              !row ||
              pendingMove(row.evidence) === null ||
              row.original_path !== linked.sourcePath ||
              row.quarantine_path !== linked.targetPath ||
              row.device_id !== linked.deviceId ||
              row.inode !== linked.inode
            )
              throw new Error("Quarantine link move has no matching write-ahead record");
          },
        });
      } catch (error) {
        // P3 — drop the write-ahead record only when provably nothing moved; otherwise recovery
        // settles it.
        const [placed, partial, parked] = await Promise.all([
          fsp.lstat(quarantinePath).catch(() => null),
          fsp.lstat(partialPathFor(quarantinePath)).catch(() => null),
          fsp.lstat(linkedMoveParkedPath(this.#linkIntent(verdict.path, quarantinePath, identity))).catch(() => null),
        ]);
        // Nothing at the quarantine path, its partial or the parked name: nothing was placed
        // (a cross-device move never rolls its target back once the source is gone), so the
        // record has nothing to settle — whatever now sits at the original path was never moved.
        const untouched = !placed && !partial && !parked;
        if (untouched)
          await this.db.deleteFrom("quarantine_items").where("id", "=", record.id).execute();
        throw error;
      }
      await this.db
        .updateTable("quarantine_items")
        .set({ evidence: record.evidence })
        .where("id", "=", record.id)
        .execute();
      records.push(record);
    }
    return records;
  }

  /**
   * S7 — settle quarantine moves interrupted after their write-ahead record:
   * - linked move half done (the quarantine name holds the recorded object and the original name
   *   still does too, or an interrupted retire parked it) → retire the ORIGINAL name (idempotent
   *   park-and-prove); hardlink churn or an unprovable parked name stays pending (review)
   * - only the quarantine name holds the recorded object → confirmed
   * - verified copy finished and the original is gone → confirmed
   * - verified copy placed but the original is still the recorded file → rolled back: the copy is
   *   removed only when its bytes equal the original's (nothing unique is lost), record dropped
   * - nothing placed → a leftover partial is removed and the record dropped
   * Every filesystem change needs `cap` (FILESYSTEM_DESTRUCTIVE); without it only the DB-only
   * confirmations run and everything else is left exactly as it is.
   */
  async recoverInterrupted(cap?: EffectCapability): Promise<number> {
    const rows = await this.db
      .selectFrom("quarantine_items")
      .selectAll()
      .where("evidence", "like", `%${PENDING_MOVE}%`)
      .execute();
    let settled = 0;
    for (const row of rows) {
      const pending = pendingMove(row.evidence);
      if (!pending || pending.review) continue; // review-marked: the operator decides
      try {
        const recorded = (identity: SourceObjectIdentity | null) =>
          !!identity &&
          identity.type === "file" &&
          identity.deviceId === row.device_id &&
          identity.inode === row.inode;
        const [original, quarantined] = await Promise.all([
          lstatSourceIdentity(row.original_path).catch(() => null),
          lstatSourceIdentity(row.quarantine_path).catch(() => null),
        ]);
        const intent = this.#linkIntent(row.original_path, row.quarantine_path, {
          deviceId: row.device_id,
          inode: row.inode,
        });
        const parked = await fsp.lstat(linkedMoveParkedPath(intent)).catch(() => null);
        const confirm = async () => {
          await this.db
            .updateTable("quarantine_items")
            .set({ evidence: withoutPending(row.evidence) })
            .where("id", "=", row.id)
            .execute();
          settled++;
        };
        const drop = async () => {
          await this.db.deleteFrom("quarantine_items").where("id", "=", row.id).execute();
          settled++;
        };
        const authorized = () => {
          if (!cap) return false;
          assertCapability(cap, "FILESYSTEM_DESTRUCTIVE", "quarantine.recover");
          return true;
        };
        if (recorded(quarantined) && (recorded(original) || parked)) {
          if (!authorized()) continue;
          const retired = await retireLinkedSource(intent, pending.linkCount);
          if (retired === "ok" || retired === "source-gone" || retired === "foreign")
            await confirm();
          continue; // review: hardlink churn or an unprovable parked name — never deleted
        }
        if (recorded(quarantined)) {
          await confirm();
          continue;
        }
        if (quarantined && quarantined.type === "file") {
          if (!original && quarantined.sizeBytes === Number(row.size_bytes)) {
            await confirm(); // verified copy completed, original unlinked
            continue;
          }
          if (recorded(original)) {
            // P3-1 — a copy was placed but the original was never unlinked: keep both and hand it
            // to an operator (no automatic deletion of either, no re-hashing on every call).
            await this.db
              .updateTable("quarantine_items")
              .set({
                evidence: markPendingReview(
                  row.evidence,
                  "a quarantine copy was placed but the original was not removed; both are kept"
                ),
              })
              .where("id", "=", row.id)
              .execute();
            settled++;
          }
          continue;
        }
        if (!quarantined && recorded(original) && !parked && authorized()) {
          const partial = partialPathFor(row.quarantine_path);
          const leftover = await lstatSourceIdentity(partial).catch(() => null);
          if (leftover?.type === "file") await fsp.unlink(partial);
          await drop();
        }
      } catch {
        // inaccessible path or transient failure: keep the record pending, never guess
      }
    }
    return settled;
  }

  async list(limit = 200): Promise<QuarantineRecord[]> {
    const rows = await this.db
      .selectFrom("quarantine_items")
      .selectAll()
      .where("released_at", "is", null)
      .orderBy("quarantined_at", "desc")
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      grabId: r.grab_id,
      originalPath: r.original_path,
      quarantinePath: r.quarantine_path,
      sizeBytes: Number(r.size_bytes),
      deviceId: r.device_id,
      inode: r.inode,
      reason: r.reason as QuarantineReason,
      classification: r.classification,
      evidence: r.evidence,
      quarantinedAt: r.quarantined_at,
    }));
  }

  /**
   * Record an operator decision about a quarantined item. This deliberately does NOT delete the file:
   * purging quarantine is a separate, retention-controlled destructive action, so a mis-click here can
   * never destroy evidence.
   */
  async resolve(id: string, decision: "released" | "discarded", reason: string): Promise<void> {
    const row = await this.db
      .selectFrom("quarantine_items")
      .select("evidence")
      .where("id", "=", id)
      .executeTakeFirst();
    // P3 — a record whose move is still settling stays in recovery; resolving it would hide it.
    const pending = row ? pendingMove(row.evidence) : null;
    if (pending && !pending.review)
      throw new Error("Quarantine move is still being settled; resolve it after recovery");
    await this.db
      .updateTable("quarantine_items")
      .set({ released_at: nowIso(), released_reason: `${decision}: ${reason}` })
      .where("id", "=", id)
      .execute();
  }

  /** OP122: the most recent decisions, newest first, so one can still be revisited. */
  async listResolved(limit = 50): Promise<Array<QuarantineRecord & { resolvedAt: string; resolution: string | null }>> {
    const rows = await this.db
      .selectFrom("quarantine_items")
      .selectAll()
      .where("released_at", "is not", null)
      .orderBy("released_at", "desc")
      .limit(limit)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      grabId: r.grab_id,
      originalPath: r.original_path,
      quarantinePath: r.quarantine_path,
      sizeBytes: Number(r.size_bytes),
      deviceId: r.device_id,
      inode: r.inode,
      reason: r.reason as QuarantineReason,
      classification: r.classification,
      evidence: r.evidence,
      quarantinedAt: r.quarantined_at,
      resolvedAt: r.released_at!,
      resolution: r.released_reason,
    }));
  }

  /**
   * OP122: take back a decision — the item waits for a decision again. Only the decision record
   * changes (the file never moved when it was decided); the caller checks it was not imported.
   * Returns false when the item is unknown or has no decision to take back.
   */
  async reopen(id: string): Promise<boolean> {
    const result = await this.db
      .updateTable("quarantine_items")
      .set({ released_at: null, released_reason: null })
      .where("id", "=", id)
      .where("released_at", "is not", null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) === 1;
  }
}

import path from "node:path";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { lstatSourceIdentity, statIdentity, type RegisteredRoot } from "@mediarr/storage";
import type { UnregisteredMediaCandidate } from "@mediarr/workbench";
import { hidePrivateCorrelation } from "./adultScope.js";

/**
 * General Book post-placement recovery detection (ledger #282).
 *
 * Every Book import places its bytes through the shared File Operation Journal before any domain
 * follow-through (inventory registration, OwnershipGraph claim, Edition/format binding, Wanted
 * fulfilment). An edition-pinned import also records an immutable original intent
 * (`book_import_fulfillments`) and is recovered from the Book detail page. A Work-scoped or direct
 * import has no such Edition intent: when its follow-through fails or the process stops after the
 * placement step, the journal is the only durable evidence that Mediarr itself put the file in the
 * Book library.
 *
 * This module derives those interrupted placements from the durable journal. It never writes:
 * detection is idempotent by construction and disappears once any reviewed path (normally the
 * existing Workbench explicit binding) registers the object. Because no original Edition intent
 * exists, recovery is never automatic — choosing an Edition from filename or embedded metadata would
 * be a guessed identity. An object the journal does not fully prove (changed, never verified, or
 * failed verification) is reported as review-only and is never offered for binding from this origin.
 */

export const BOOK_PLACEMENT_RECOVERY_LIMIT = 200;
/** Journal placement rows inspected per read, newest first; beyond this the result is truncated. */
export const BOOK_PLACEMENT_SCAN_BUDGET = 2_000;
const SCAN_PAGE = 250;
/** A completed/failed journal may still be finishing its domain transaction inside the importer. */
export const BOOK_PLACEMENT_SETTLE_MS = 15 * 60 * 1000;
/** No executor resumes on startup; an executing journal this old has lost its process. */
export const BOOK_PLACEMENT_EXECUTING_STALE_MS = 60 * 60 * 1000;

/** How long a placement recovered by a later reviewed binding stays visible as "registered". */
const RECOVERED_VISIBLE_MS = 60 * 60 * 1000;

export type BookPlacementJournalStatus = "completed" | "failed" | "needs_review" | "executing";

export interface InterruptedBookPlacement {
  planId: string;
  /** Internal server path; never returned by an API. */
  path: string;
  rootId: string;
  journalStatus: BookPlacementJournalStatus;
  journalUpdatedAt: string;
  /** null while the journal still proves the present object; otherwise the review reason. */
  mismatch: string | null;
  /** The journal is too recent to distinguish an interrupted import from one still finishing. */
  settling: boolean;
}

export interface BookPlacementScan {
  placements: InterruptedBookPlacement[];
  /** More journal evidence exists than this bounded read inspected or returned. */
  truncated: boolean;
}

export interface BookPlacementScanOptions {
  now?: Date;
  limit?: number;
  scanBudget?: number;
  /** Roots outside the caller's privacy scope (e.g. an adult root nested under the Book root). */
  hiddenRoots?: string[];
  /** Drop journals whose correlation is registered as private. */
  hidePrivateCorrelations?: boolean;
  /** Current inventory/ownership evidence, compared with host path semantics (case on Windows). */
  isRegistered?: (identity: { path: string; deviceId: string; inode: string }) => boolean;
}

const bytes = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(coalesce(${sql.ref(column)}, ''))`
    : sql<number>`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;

interface StepExpectation {
  sizeBytes?: unknown;
  strategy?: unknown;
  sourceInode?: unknown;
  sourceDevice?: unknown;
  sourceContentSha256?: unknown;
  placeMode?: unknown;
  targetReceipt?: { deviceId?: unknown; inode?: unknown; sizeBytes?: unknown; sha256?: unknown } | undefined;
}

function parseExpectation(serialized: string): StepExpectation | null {
  try {
    const value: unknown = JSON.parse(serialized);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as StepExpectation) : null;
  } catch {
    return null;
  }
}

const MISMATCH = "The placed file no longer matches its Book import journal; review it before binding.";
export const VERIFY_FAILED =
  "The import journal could not verify this placed file; review it before binding.";
export const VERIFY_MISSING =
  "The import journal stopped before verifying this placed file; review it before binding.";

/**
 * Prove the present object against the journal step that placed it and the step that verified it.
 * The executor journals `reflink→verify`, `place(rename)→verify` and `copy→verify→place→verify`; only a
 * hardlink has no verify step and may rely on the source inode alone. A complete-byte receipt whose
 * digest equals the reviewed source digest is equivalent to a done verify. Anything else — a verify
 * that failed, needs review or never ran — is review work, never a bindable finding.
 */
function journalEvidence(
  kind: string,
  expected: StepExpectation | null,
  verifyState: string | null,
  object: { deviceId: string; inode: string; sizeBytes: number }
): string | null {
  if (!expected || !Number.isSafeInteger(expected.sizeBytes)) return MISMATCH;
  if (object.sizeBytes !== expected.sizeBytes) return MISMATCH;
  const receipt = expected.targetReceipt;
  if (receipt !== undefined &&
      (!receipt || String(receipt.deviceId) !== object.deviceId || String(receipt.inode) !== object.inode ||
        receipt.sizeBytes !== object.sizeBytes)) return MISMATCH;
  const keepsSourceInode = kind === "hardlink" || (kind === "place" && expected.placeMode === "rename-source");
  if (keepsSourceInode &&
      (String(expected.sourceInode) !== object.inode || String(expected.sourceDevice) !== object.deviceId))
    return MISMATCH;
  if (kind === "hardlink") return null;
  const digest = typeof expected.sourceContentSha256 === "string" ? expected.sourceContentSha256 : null;
  if (receipt && digest && /^[a-f0-9]{64}$/.test(digest) && receipt.sha256 === digest) return null;
  if (verifyState === "done") return null;
  if (verifyState === "failed" || verifyState === "needs_review") return VERIFY_FAILED;
  return VERIFY_MISSING;
}

function bookLibraryRoots(roots: RegisteredRoot[]): RegisteredRoot[] {
  return roots.filter((root) => root.kind === "library" && root.domain === "book");
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== "" && !(relative === ".." || relative.startsWith(`..${path.sep}`)) && !path.isAbsolute(relative);
}

/** Exclusive upper bound for a sargable `prefix <= value < upper` range. */
function prefixUpperBound(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

type VerifyStep = { stepIndex: number; targetPath: string | null; state: string };

async function verifySteps(db: Db, planIds: string[]): Promise<Map<string, VerifyStep[]>> {
  const result = new Map<string, VerifyStep[]>();
  if (planIds.length === 0) return result;
  const rows = await db
    .selectFrom("file_operations")
    .select(["plan_id as planId", "step_index as stepIndex", "target_path as targetPath", "state"])
    .where("plan_id", "in", planIds)
    .where("kind", "=", "verify")
    .where(bytes(db, "target_path"), "<=", 32_768)
    .orderBy("plan_id")
    .orderBy("step_index")
    .execute();
  for (const row of rows) {
    const steps = result.get(row.planId) ?? [];
    steps.push({ stepIndex: row.stepIndex, targetPath: row.targetPath, state: row.state });
    result.set(row.planId, steps);
  }
  return result;
}

/** State of the first verify step after a placement that names the same final target, if any. */
function verifyAfter(steps: VerifyStep[], placementIndex: number, target: string): string | null {
  const step = steps.find(
    (candidate) =>
      candidate.stepIndex > placementIndex &&
      candidate.targetPath !== null &&
      path.resolve(candidate.targetPath) === path.resolve(target)
  );
  return step?.state ?? null;
}

/**
 * Bounded read-only projection of journaled Book placements whose object is present in a registered
 * Book library root but has no inventory, ownership claim or original pinned intent. Rows are read
 * newest first in pages; a row whose file has since moved or gone costs scan budget, and exhausting
 * that budget (or the result limit) is reported as `truncated` instead of silently hiding findings.
 */
export async function findInterruptedBookPlacements(
  db: Db,
  roots: RegisteredRoot[],
  options: BookPlacementScanOptions = {}
): Promise<BookPlacementScan> {
  const libraries = bookLibraryRoots(roots);
  if (libraries.length === 0) return { placements: [], truncated: false };
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? BOOK_PLACEMENT_RECOVERY_LIMIT), 1), 500);
  const budget = Math.min(Math.max(Math.trunc(options.scanBudget ?? BOOK_PLACEMENT_SCAN_BUDGET), 1), 10_000);
  const now = (options.now ?? new Date()).getTime();
  const hiddenRoots = options.hiddenRoots ?? [];
  const prefixes = libraries.map((root) => path.resolve(root.path) + path.sep);
  const recoveredSince = new Date(now - RECOVERED_VISIBLE_MS).toISOString();
  let query = db
    .selectFrom("file_operations as op")
    .innerJoin("import_plans as journal", "journal.id", "op.plan_id")
    .leftJoin("file_assets as asset", "asset.path", "op.target_path")
    .select([
      "op.plan_id as planId",
      "op.step_index as stepIndex",
      "op.kind as kind",
      "op.target_path as targetPath",
      "op.expected as expected",
      "journal.status as status",
      "journal.updated_at as updatedAt",
      "asset.id as assetId",
      "asset.created_at as assetCreatedAt",
    ])
    // Sargable range on the indexed target path (migration 0130), one per Book library root.
    .where((eb) =>
      eb.or(
        prefixes.map((prefix) =>
          eb.and([eb("op.target_path", ">=", prefix), eb("op.target_path", "<", prefixUpperBound(prefix))])
        )
      )
    )
    .where("op.kind", "in", ["place", "hardlink", "reflink"])
    .where("op.state", "=", "done")
    .where("journal.status", "in", ["completed", "failed", "needs_review", "executing"])
    .where(bytes(db, "op.target_path"), "<=", 32_768)
    .where(bytes(db, "op.expected"), "<=", 64_000)
    .where(bytes(db, "op.plan_id"), "<=", 256)
    .where(bytes(db, "journal.updated_at"), "<=", 40)
    // A successful import owns its target in inventory; only unregistered placements (or a recent
    // reviewed recovery of one, kept visible for idempotent retries) are candidates.
    .where((eb) => eb.or([eb("asset.id", "is", null), eb("asset.created_at", ">=", recoveredSince)]))
    .where(sql<boolean>`not exists (select 1 from book_import_fulfillments as intent
      where intent.plan_id = op.plan_id)`);
  if (options.hidePrivateCorrelations) query = query.where(hidePrivateCorrelation("journal.correlation_id"));
  const ordered = query.orderBy("journal.updated_at", "desc").orderBy("op.plan_id").orderBy("op.step_index");

  const seen = new Set<string>();
  const findings: InterruptedBookPlacement[] = [];
  let scanned = 0;
  let truncated = false;
  scan: for (;;) {
    const pageSize = Math.min(SCAN_PAGE, budget - scanned);
    const rows = await ordered.limit(pageSize + 1).offset(scanned).execute();
    const page = rows.slice(0, pageSize);
    scanned += page.length;
    const verifies = await verifySteps(db, [...new Set(page.map((row) => row.planId))]);
    for (const row of page) {
      const target = row.targetPath;
      if (!target || target.endsWith(".mediarr-partial")) continue;
      const resolved = path.resolve(target);
      if (seen.has(resolved)) continue;
      const root = libraries.find((candidate) => within(candidate.path, target));
      if (!root || hiddenRoots.some((hidden) => within(hidden, target))) continue;
      const updatedAt = Date.parse(row.updatedAt);
      // An asset registered within the importer's own window is an ordinary successful import.
      if (row.assetId && !(Date.parse(row.assetCreatedAt ?? "") - updatedAt >= BOOK_PLACEMENT_SETTLE_MS)) continue;
      // A present regular file is the only thing worth recovering; a later rename/delete is not.
      const [object, physical] = await Promise.all([
        lstatSourceIdentity(target).catch(() => null),
        statIdentity(target).catch(() => null),
      ]);
      if (!object || !physical || object.type !== "file") continue;
      if (!row.assetId && options.isRegistered?.({ path: resolved, deviceId: physical.deviceId, inode: physical.inode }))
        continue;
      if (findings.length >= limit) {
        truncated = true;
        break scan;
      }
      seen.add(resolved);
      const status = row.status as BookPlacementJournalStatus;
      const age = Number.isFinite(updatedAt) ? now - updatedAt : 0;
      const settling =
        status === "executing" ? age < BOOK_PLACEMENT_EXECUTING_STALE_MS : age < BOOK_PLACEMENT_SETTLE_MS;
      const paired =
        object.deviceId === physical.deviceId && object.inode === physical.inode &&
        object.sizeBytes === physical.sizeBytes;
      findings.push({
        planId: row.planId,
        path: resolved,
        rootId: root.id,
        journalStatus: status,
        journalUpdatedAt: row.updatedAt,
        mismatch: paired
          ? journalEvidence(
              row.kind,
              parseExpectation(row.expected),
              verifyAfter(verifies.get(row.planId) ?? [], row.stepIndex, target),
              physical
            )
          : "The placed file changed while it was inspected; refresh before binding.",
        settling,
      });
    }
    if (rows.length <= pageSize) break;
    if (scanned >= budget) {
      truncated = true;
      break;
    }
  }
  return { placements: findings, truncated };
}

export type BookPlacementOrigin = {
  kind: "book_import_journal";
  journalStatus: BookPlacementJournalStatus;
  /** The journal is too recent to tell an interrupted import from one still running. */
  settling: boolean;
};

export type RecoveryAnnotatedCandidate = UnregisteredMediaCandidate & {
  origin: "integrity" | "book_import_journal";
  bookImport: BookPlacementOrigin | null;
};

const origin = (placement: InterruptedBookPlacement): BookPlacementOrigin => ({
  kind: "book_import_journal",
  journalStatus: placement.journalStatus,
  settling: placement.settling,
});

/** Journal-origin findings an operator still has to act on (bindable or review-only). */
export function countInterruptedBookImports(candidates: RecoveryAnnotatedCandidate[]): number {
  return candidates.filter(
    (candidate) => candidate.origin === "book_import_journal" && candidate.status !== "registered"
  ).length;
}

/**
 * Merge journal-derived Book placements into the Workbench unregistered-media evidence. Integrity
 * findings keep their existing behaviour (annotated when a journal explains them). Journal-only
 * findings are offered for the existing explicit binding only while settled and journal-proven; held
 * findings expose no identity evidence, exactly like stale Integrity findings.
 */
export async function withInterruptedBookPlacements(
  integrity: UnregisteredMediaCandidate[],
  integrityPaths: Iterable<string>,
  placements: InterruptedBookPlacement[],
  discover: (paths: string[]) => Promise<UnregisteredMediaCandidate[]>,
  comparable: (value: string) => string
): Promise<RecoveryAnnotatedCandidate[]> {
  const byPath = new Map(placements.map((placement) => [comparable(placement.path), placement]));
  const reported = new Set([...integrityPaths].map(comparable));
  const journalOnly = placements.filter((placement) => !reported.has(comparable(placement.path)));
  // One path per discovery call: a registered/stale candidate carries no path, so provenance must be
  // attached from the placement that produced it rather than matched back afterwards.
  const discovered: { candidate: UnregisteredMediaCandidate; placement: InterruptedBookPlacement }[] = [];
  for (const placement of journalOnly)
    for (const candidate of await discover([placement.path])) discovered.push({ candidate, placement });
  const offered = new Set(
    integrity
      .filter((candidate) => candidate.status === "available" && candidate.deviceId && candidate.inode)
      .map((candidate) => `${candidate.deviceId}\u0000${candidate.inode}`)
  );
  const merged: RecoveryAnnotatedCandidate[] = integrity.map((candidate) => {
    const placement = candidate.path ? byPath.get(comparable(candidate.path)) : undefined;
    return { ...candidate, origin: "integrity", bookImport: placement ? origin(placement) : null };
  });
  for (const { candidate, placement } of discovered) {
    const annotated: RecoveryAnnotatedCandidate = {
      ...candidate,
      origin: "book_import_journal",
      bookImport: origin(placement),
    };
    if (annotated.status !== "available") {
      // A registered result is this recovery's own completed binding; a stale one adds nothing safe.
      if (annotated.status === "registered") merged.push(annotated);
      continue;
    }
    const key = `${candidate.deviceId}\u0000${candidate.inode}`;
    const blocked =
      placement.mismatch ??
      (placement.settling ? "This Book import may still be finishing; refresh later before binding." : null) ??
      (offered.has(key) ? "This placed file aliases another current finding; review that finding first." : null);
    if (blocked) {
      merged.push({
        ...annotated,
        status: "stale",
        path: null,
        rootId: null,
        domain: null,
        relativePath: null,
        sizeBytes: null,
        mtime: null,
        deviceId: null,
        inode: null,
        reason: blocked,
      });
      continue;
    }
    offered.add(key);
    merged.push(annotated);
  }
  return merged;
}

import { createHash } from "node:crypto";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  normalizeRepresentationLifecycle,
  type RepresentationRetentionPolicy,
} from "@mediarr/domain";
import {
  isWithin,
  lstatSourceIdentity,
  mediaIntegritySourceSnapshot,
  statIdentity,
  type MediaIntegritySourceSnapshot,
} from "@mediarr/storage";
import {
  evaluateRetentionLifecycle,
  retentionHoldForUnit,
  type RepresentationRetentionHold,
} from "./representationRetentionControl.js";
import { storagePressureAt } from "./storageBudget.js";
import type { Runtime } from "./runtime.js";

/**
 * Ledger #42 — the representation slot lifecycle (grace / protect / postpone plus the narrowing
 * conditions) for the domains whose representations are MULTI-FILE units:
 *
 * - `music-rendition`: one extra rendition slot of an album edition (one file per track); its policy
 *   is the music representation profile slot's own lifecycle, exactly like a Movie/Episode slot.
 *   Prepared music representation mappings are ownership HOLDS in the canonical deletion journal
 *   (`hasMusicRepresentationClaim`). Ledger #279: a reviewed retirement lifts that hold only through
 *   `recycleMusicRenditionFiles`, which records a release grant for exactly the reviewed files of
 *   exactly one journaled plan; no other path bypasses the hold. The album stays monitored and its
 *   primary tracks untouched; the slot is left prepared and empty (no tombstone: renditions are
 *   never re-acquired automatically).
 * - `audiobook-edition`: one audiobook edition (every part plus its journaled sidecars).
 * - `book`: one Work's ebook format set (every format file of every edition).
 *
 * Audiobook editions and books have no profile slots, so their retention policy is one per-domain
 * setting with the same shape. Decisions go through the shared `evaluateRetentionLifecycle`; a unit
 * is offered only as a whole and is bound to a revision over every file it contains. Retirement
 * always runs the domain's existing reviewed deletion command (journal + recycle + tombstone);
 * nothing here touches the filesystem except read-only stat/snapshot evidence.
 *
 * The reviewed revision includes each file's LIVE stat identity (device, inode, size, mtime, link
 * count) next to its Media Truth facts, so a same-size in-place rewrite or a new inode at the same
 * path is drift. Retirement is synchronous, like the operator library deletion it reuses (not a
 * durable job like the Movie/Episode path). Crash window: if the process dies after the journal
 * recycled the files but before finalization, the deletion plan stays unfinalized and the unit's
 * mappings and monitoring stay unchanged; that plan is review work in the deletion journal, never a
 * silent half-retirement.
 */
export const RETENTION_UNIT_DOMAINS = ["music-rendition", "audiobook-edition", "book"] as const;
export type RetentionUnitDomain = (typeof RETENTION_UNIT_DOMAINS)[number];
/** Domains whose retention policy is a per-domain setting rather than a profile slot. */
export const DOMAIN_POLICY_UNITS = ["audiobook-edition", "book"] as const;
export type DomainPolicyUnit = (typeof DOMAIN_POLICY_UNITS)[number];

const DAY_MS = 86_400_000;
const POLICY_PREFIX = "representation.lifecycle.domain.";

export type RetentionUnitState =
  | "keep"
  | "aging"
  | "grace"
  | "protected"
  | "postponed"
  | "blocked"
  | "actionable";

export interface LiveFileIdentity {
  deviceId: string;
  inode: string;
  sizeBytes: number;
  mtime: string;
  linkCount: number;
}

export interface RetentionUnitFile {
  id: string;
  path: string;
  sizeBytes: number;
  mtime: string | null;
  createdAt: string;
  postProcessingUntil: string | null;
  /** the identity Media Truth recorded (null when never captured) */
  recordedDeviceId: string | null;
  recordedInode: string | null;
  /** the identity observed on disk now; null when missing or not a regular file */
  live: LiveFileIdentity | null;
}

export interface RetentionUnit {
  domain: RetentionUnitDomain;
  unitId: string;
  /** album / audiobook-edition / book identity the unit belongs to */
  parentId: string;
  resourceRef: string;
  itemLabel: string;
  title: string;
  slotKey: string | null;
  slotLabel: string | null;
  profileId: string | null;
  /** music only: the album edition the rendition belongs to */
  editionId: string | null;
  /** null when the policy source (profile/slot) no longer exists */
  retention: Required<RepresentationRetentionPolicy> | null;
  files: RetentionUnitFile[];
}

export interface RetentionUnitView {
  domain: RetentionUnitDomain;
  unitId: string;
  parentId: string;
  itemLabel: string;
  slotKey: string | null;
  slotLabel: string | null;
  fileCount: number;
  totalBytes: number;
  retention: Required<RepresentationRetentionPolicy> | null;
  state: RetentionUnitState;
  actionable: boolean;
  eligibleSince: string | null;
  graceUntil: string | null;
  hold: RepresentationRetentionHold | null;
  reason: string | null;
  /** how an actionable unit leaves: the domain's reviewed deletion */
  retirement: "reviewed_deletion";
  revision: string;
}

export type RetentionUnitRetireResult =
  | { status: "retired"; reason: null; planId?: string; filesRecycled: number; tombstoneRecorded: boolean }
  | { status: "plan_only"; reason: string | null; planId?: string }
  | { status: "review_required"; reason: string; planId?: string };

type UnitRuntime = Pick<Runtime, "commands" | "authorizeDatabaseMutation">;
export interface RetentionUnitFilter {
  parentId?: string;
  unitId?: string;
  /** library-wide listing only: resume after this unit/parent id */
  cursor?: string;
  /** library-wide listing only: candidate rows scanned per page (bounded) */
  limit?: number;
}
export const RETENTION_UNIT_PAGE_DEFAULT = 50;
export const RETENTION_UNIT_PAGE_MAX = 200;
type PressureAt = (filePath: string) => Promise<boolean>;

const defaultRetention = (): Required<RepresentationRetentionPolicy> =>
  normalizeRepresentationLifecycle(null).retention as Required<RepresentationRetentionPolicy>;

export const isRetentionUnitDomain = (value: string): value is RetentionUnitDomain =>
  (RETENTION_UNIT_DOMAINS as readonly string[]).includes(value);
export const isDomainPolicyUnit = (value: string): value is DomainPolicyUnit =>
  (DOMAIN_POLICY_UNITS as readonly string[]).includes(value);

// ---- per-domain policy (audiobook editions, books) ---------------------------------------------

/** Malformed stored policy normalizes to `keep`: it can never widen retention. */
export async function readDomainRetentionPolicy(
  db: Db,
  domain: DomainPolicyUnit
): Promise<Required<RepresentationRetentionPolicy>> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", `${POLICY_PREFIX}${domain}`)
    .executeTakeFirst();
  if (!row) return defaultRetention();
  try {
    const parsed = JSON.parse(row.value) as Partial<RepresentationRetentionPolicy>;
    return normalizeRepresentationLifecycle({ retention: parsed as RepresentationRetentionPolicy })
      .retention as Required<RepresentationRetentionPolicy>;
  } catch {
    return defaultRetention();
  }
}

export async function writeDomainRetentionPolicy(
  db: Db,
  domain: DomainPolicyUnit,
  policy: RepresentationRetentionPolicy
): Promise<Required<RepresentationRetentionPolicy>> {
  const normalized = normalizeRepresentationLifecycle({ retention: policy })
    .retention as Required<RepresentationRetentionPolicy>;
  // no domain has watched/listened evidence for these units: never persist a condition that
  // would silently be unsatisfiable
  const stored = { ...normalized, requireWatched: false };
  const key = `${POLICY_PREFIX}${domain}`;
  const now = nowIso();
  await db
    .insertInto("app_settings")
    .values({ key, value: JSON.stringify(stored), updated_at: now })
    .onConflict((c) => c.column("key").doUpdateSet({ value: JSON.stringify(stored), updated_at: now }))
    .execute();
  return stored;
}

// ---- unit discovery (read-only Media Truth) ----------------------------------------------------

async function liveIdentity(filePath: string): Promise<LiveFileIdentity | null> {
  const object = await lstatSourceIdentity(filePath).catch(() => null);
  if (object?.type !== "file") return null;
  const stat = await statIdentity(filePath).catch(() => null);
  return stat
    ? {
        deviceId: stat.deviceId,
        inode: stat.inode,
        sizeBytes: stat.sizeBytes,
        mtime: stat.mtime,
        linkCount: stat.linkCount,
      }
    : null;
}

async function fileFacts(db: Db, ids: readonly string[]): Promise<RetentionUnitFile[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .selectFrom("file_assets")
    .select([
      "id",
      "path",
      "size_bytes",
      "mtime",
      "created_at",
      "post_processing_until",
      "device_id",
      "inode",
    ])
    .where("id", "in", [...new Set(ids)])
    .where("missing_since", "is", null)
    .orderBy("id")
    .execute();
  const files: RetentionUnitFile[] = [];
  for (const row of rows)
    files.push({
      id: row.id,
      path: row.path,
      sizeBytes: Number(row.size_bytes ?? 0),
      mtime: row.mtime === null || row.mtime === undefined ? null : String(row.mtime),
      createdAt: row.created_at,
      postProcessingUntil: row.post_processing_until,
      recordedDeviceId: row.device_id ?? null,
      recordedInode: row.inode ?? null,
      live: await liveIdentity(row.path),
    });
  return files;
}

const pageLimit = (filter: RetentionUnitFilter) =>
  Math.min(
    RETENTION_UNIT_PAGE_MAX,
    Math.max(1, Math.floor(filter.limit ?? RETENTION_UNIT_PAGE_DEFAULT))
  );
const libraryWide = (filter: RetentionUnitFilter) => !filter.parentId && !filter.unitId;

/** Page bookkeeping: rows were fetched with limit + 1, so one extra row means more remain. */
function paged<T extends { id: string }>(rows: T[], filter: RetentionUnitFilter) {
  if (!libraryWide(filter)) return { rows, nextCursor: null as string | null };
  const limit = pageLimit(filter);
  const page = rows.slice(0, limit);
  return {
    rows: page,
    nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  };
}

async function musicUnits(db: Db, filter: RetentionUnitFilter) {
  let query = db
    .selectFrom("music_representations as r")
    .innerJoin("album_editions as e", "e.id", "r.edition_id")
    .innerJoin("album_groups as g", "g.identity_id", "e.album_group_identity_id")
    .select([
      "r.id as id",
      "r.edition_id as edition_id",
      "r.slot_key as slot_key",
      "r.profile_id as profile_id",
      "g.identity_id as album_id",
      "g.title as title",
      "g.monitored as monitored",
    ]);
  if (filter.parentId) query = query.where("g.identity_id", "=", filter.parentId);
  if (filter.unitId) query = query.where("r.id", "=", filter.unitId);
  if (libraryWide(filter)) {
    if (filter.cursor) query = query.where("r.id", ">", filter.cursor);
    query = query.limit(pageLimit(filter) + 1);
  }
  const page = paged(await query.orderBy("r.id").execute(), filter);
  const profiles = new RepresentationProfileRepository(db);
  const units: RetentionUnit[] = [];
  for (const rep of page.rows) {
    if (rep.monitored !== 1) continue;
    const mapped = await db
      .selectFrom("music_representation_files")
      .select("file_asset_id")
      .where("representation_id", "=", rep.id)
      .where("edition_id", "=", rep.edition_id)
      .execute();
    const files = await fileFacts(
      db,
      mapped.map((row) => row.file_asset_id)
    );
    if (files.length === 0) continue;
    const profile = await profiles.get(rep.profile_id);
    const slot = profile?.domain === "music" ? profile.slots.find((s) => s.key === rep.slot_key) : undefined;
    units.push({
      domain: "music-rendition",
      unitId: rep.id,
      parentId: rep.album_id,
      resourceRef: `album:${rep.album_id}`,
      itemLabel: `${rep.title} · ${slot?.label ?? rep.slot_key}`,
      title: rep.title,
      slotKey: rep.slot_key,
      slotLabel: slot?.label ?? null,
      profileId: rep.profile_id,
      editionId: rep.edition_id,
      retention: slot
        ? (normalizeRepresentationLifecycle(slot.lifecycle).retention as Required<RepresentationRetentionPolicy>)
        : null,
      files,
    });
  }
  return { units, nextCursor: page.nextCursor };
}

async function audiobookUnits(db: Db, runtime: UnitRuntime, filter: RetentionUnitFilter) {
  let query = db
    .selectFrom("audiobook_editions as e")
    .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
    .select(["e.identity_id as id", "e.subtitle", "e.monitored", "w.title"]);
  const id = filter.unitId ?? filter.parentId;
  if (id) query = query.where("e.identity_id", "=", id);
  else {
    if (filter.cursor) query = query.where("e.identity_id", ">", filter.cursor);
    query = query.limit(pageLimit(filter) + 1);
  }
  const page = paged(await query.orderBy("e.identity_id").execute(), filter);
  const retention = await readDomainRetentionPolicy(db, "audiobook-edition");
  const units: RetentionUnit[] = [];
  for (const edition of page.rows) {
    if (edition.monitored !== 1) continue;
    const preview = await runtime.commands.previewFileSet("audiobook-edition", edition.id, db);
    const files = await fileFacts(db, preview.fileIds);
    if (files.length === 0 || files.length !== preview.fileIds.length) continue;
    const title = edition.subtitle ? `${edition.title}: ${edition.subtitle}` : edition.title;
    units.push({
      domain: "audiobook-edition",
      unitId: edition.id,
      parentId: edition.id,
      resourceRef: `audiobook-edition:${edition.id}`,
      itemLabel: `${title} · audiobook`,
      title,
      slotKey: null,
      slotLabel: null,
      profileId: null,
      editionId: null,
      retention,
      files,
    });
  }
  return { units, nextCursor: page.nextCursor };
}

async function bookUnits(db: Db, runtime: UnitRuntime, filter: RetentionUnitFilter) {
  let query = db.selectFrom("works").select(["identity_id as id", "title", "monitored"]);
  const id = filter.unitId ?? filter.parentId;
  if (id) query = query.where("identity_id", "=", id);
  else
    query = query.where((eb) =>
      eb.exists(
        eb
          .selectFrom("book_editions as e")
          .innerJoin("edition_format_assets as a", "a.edition_id", "e.id")
          .select("a.file_asset_id")
          .whereRef("e.work_identity_id", "=", "works.identity_id")
      )
    );
  if (!id) {
    if (filter.cursor) query = query.where("identity_id", ">", filter.cursor);
    query = query.limit(pageLimit(filter) + 1);
  }
  const page = paged(await query.orderBy("identity_id").execute(), filter);
  const retention = await readDomainRetentionPolicy(db, "book");
  const units: RetentionUnit[] = [];
  for (const work of page.rows) {
    if (work.monitored !== 1) continue;
    const preview = await runtime.commands.previewFileSet("book", work.id, db);
    const files = await fileFacts(db, preview.fileIds);
    if (files.length === 0 || files.length !== preview.fileIds.length) continue;
    units.push({
      domain: "book",
      unitId: work.id,
      parentId: work.id,
      resourceRef: `book:${work.id}`,
      itemLabel: `${work.title} · ebook formats`,
      title: work.title,
      slotKey: null,
      slotLabel: null,
      profileId: null,
      editionId: null,
      retention,
      files,
    });
  }
  return { units, nextCursor: page.nextCursor };
}

export async function listRetentionUnits(
  db: Db,
  runtime: UnitRuntime,
  domain: RetentionUnitDomain,
  filter: RetentionUnitFilter = {}
): Promise<{ units: RetentionUnit[]; nextCursor: string | null }> {
  if (domain === "music-rendition") return musicUnits(db, filter);
  if (domain === "audiobook-edition") return audiobookUnits(db, runtime, filter);
  return bookUnits(db, runtime, filter);
}

/** True when any file of the unit lies under one of these roots (used to hide adult paths). */
export function retentionUnitUnder(unit: RetentionUnit, roots: readonly string[]): boolean {
  return unit.files.some((file) =>
    roots.some((root) => isWithin(path.resolve(root), path.resolve(file.path)))
  );
}

export async function loadRetentionUnit(
  db: Db,
  runtime: UnitRuntime,
  domain: RetentionUnitDomain,
  unitId: string
): Promise<RetentionUnit | null> {
  const { units } = await listRetentionUnits(db, runtime, domain, { unitId });
  return units.find((unit) => unit.unitId === unitId) ?? null;
}

// ---- evaluation ---------------------------------------------------------------------------------

/** One digest over the unit identity, its policy and every file it contains. */
export function retentionUnitRevision(unit: RetentionUnit): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        domain: unit.domain,
        unitId: unit.unitId,
        parentId: unit.parentId,
        profileId: unit.profileId,
        slotKey: unit.slotKey,
        retention: unit.retention,
        files: unit.files.map((file) => [
          file.id,
          file.path,
          file.sizeBytes,
          file.mtime,
          file.createdAt,
          file.recordedDeviceId,
          file.recordedInode,
          file.live,
        ]),
      })
    )
    .digest("hex");
}

/** A unit ages from its YOUNGEST file: a multi-file unit is eligible only as a whole. */
export function retentionUnitEligibleSince(unit: RetentionUnit): string | null {
  if (!unit.retention) return null;
  let youngest = -Infinity;
  for (const file of unit.files) {
    const created = Date.parse(file.createdAt);
    if (!Number.isFinite(created)) return null;
    youngest = Math.max(youngest, created);
  }
  if (!Number.isFinite(youngest)) return null;
  return new Date(youngest + unit.retention.minimumAgeDays * DAY_MS).toISOString();
}

export async function evaluateRetentionUnit(
  db: Db,
  unit: RetentionUnit,
  now = new Date(),
  pressureAt: PressureAt = (filePath) => storagePressureAt(filePath)
): Promise<RetentionUnitView> {
  const hold = await retentionHoldForUnit(db, unit.domain, unit.unitId, now);
  const base = {
    domain: unit.domain,
    unitId: unit.unitId,
    parentId: unit.parentId,
    itemLabel: unit.itemLabel,
    slotKey: unit.slotKey,
    slotLabel: unit.slotLabel,
    fileCount: unit.files.length,
    totalBytes: unit.files.reduce((sum, file) => sum + file.sizeBytes, 0),
    retention: unit.retention,
    hold,
    retirement: "reviewed_deletion" as const,
    revision: retentionUnitRevision(unit),
  };
  const fromHold = (reason: string): RetentionUnitView => ({
    ...base,
    state: hold ? (hold.mode === "protect" ? "protected" : "postponed") : "blocked",
    actionable: false,
    eligibleSince: null,
    graceUntil: null,
    reason: hold?.reason && hold.mode === "protect" ? hold.reason : reason,
  });
  if (!unit.retention)
    return fromHold("The representation profile or slot changed; refresh retention evidence.");
  if (unit.retention.mode !== "managed")
    return {
      ...base,
      state: hold ? (hold.mode === "protect" ? "protected" : "postponed") : "keep",
      actionable: false,
      eligibleSince: null,
      graceUntil: null,
      reason: "This policy keeps the representation; managed retention is off.",
    };
  if (unit.files.some((file) => file.live === null))
    return fromHold(
      "A file of this unit is missing on disk or is not a regular file; rescan the library."
    );
  if (
    unit.files.some(
      (file) =>
        file.live!.sizeBytes !== file.sizeBytes ||
        (file.recordedDeviceId !== null && file.recordedDeviceId !== file.live!.deviceId) ||
        (file.recordedInode !== null && file.recordedInode !== file.live!.inode)
    )
  )
    return fromHold(
      "A file on disk is not the file Media Truth recorded (size, device or inode differ); rescan the library."
    );
  const nowMs = now.getTime();
  const processing = unit.files.find(
    (file) =>
      file.postProcessingUntil !== null &&
      (!Number.isFinite(Date.parse(file.postProcessingUntil)) ||
        Date.parse(file.postProcessingUntil) > nowMs)
  );
  if (processing) return fromHold("A file of this unit is still in post-processing.");
  const eligibleSince = retentionUnitEligibleSince(unit);
  if (!eligibleSince)
    return fromHold("Retention eligibility evidence is malformed; refresh before continuing.");
  if (Date.parse(eligibleSince) > nowMs)
    return {
      ...base,
      state: hold ? (hold.mode === "protect" ? "protected" : "postponed") : "aging",
      actionable: false,
      eligibleSince,
      graceUntil: null,
      reason: `Every file must reach the minimum age; the unit is eligible from ${eligibleSince}.`,
    };
  const pressureCache = new Map<string, Promise<boolean>>();
  const control = await evaluateRetentionLifecycle({
    retention: unit.retention,
    eligibleSince,
    hold,
    // no watched/listened evidence exists for these units: requireWatched fails closed
    watched: null,
    storagePressure: async () => {
      for (const file of unit.files) {
        const dir = path.dirname(file.path);
        if (!pressureCache.has(dir)) pressureCache.set(dir, pressureAt(file.path));
        if (!(await pressureCache.get(dir))) return false;
      }
      return true;
    },
    now,
  });
  const state: RetentionUnitState = control.actionable
    ? "actionable"
    : control.hold
      ? control.hold.mode === "protect"
        ? "protected"
        : "postponed"
      : Date.parse(control.graceUntil) > nowMs
        ? "grace"
        : "blocked";
  return {
    ...base,
    state,
    actionable: control.actionable,
    eligibleSince,
    graceUntil: control.graceUntil,
    hold: control.hold,
    reason: control.reason,
  };
}

export async function retentionUnitViews(
  db: Db,
  runtime: UnitRuntime,
  domain: RetentionUnitDomain,
  filter: RetentionUnitFilter & { hiddenRoots?: readonly string[] } = {},
  now = new Date(),
  pressureAt?: PressureAt
): Promise<{ units: RetentionUnitView[]; nextCursor: string | null }> {
  const { hiddenRoots = [], ...query } = filter;
  const page = await listRetentionUnits(db, runtime, domain, query);
  const views: RetentionUnitView[] = [];
  for (const unit of page.units) {
    if (hiddenRoots.length > 0 && retentionUnitUnder(unit, hiddenRoots)) continue;
    views.push(await evaluateRetentionUnit(db, unit, now, pressureAt));
  }
  return { units: views, nextCursor: page.nextCursor };
}

// ---- reviewed retirement -----------------------------------------------------------------------

const runtimeDenied = "Retention changes are disabled in the current runtime mode";

/**
 * Retire ONE reviewed unit. Everything is rebuilt from live Media Truth: the unit must still exist
 * with exactly the reviewed revision (policy + every file), still be actionable (hold, grace and
 * narrowing conditions re-evaluated), and every file on disk must still be the size Media Truth
 * records. The exact per-file content snapshots are then pinned into the domain's own reviewed
 * deletion journal, which re-checks them right before recycling.
 */
export async function retireRetentionUnit(
  db: Db,
  runtime: UnitRuntime,
  input: {
    domain: RetentionUnitDomain;
    unitId: string;
    expectedRevision: string;
    createdBy: string | null;
  },
  correlationId: string,
  options: { now?: Date; pressureAt?: PressureAt } = {}
): Promise<RetentionUnitRetireResult> {
  const now = options.now ?? new Date();
  const authorize = async (connection: Db) => {
    if (!(await runtime.authorizeDatabaseMutation(connection, `${input.domain}.retention`)))
      throw new AppError(ErrorCode.EFFECT_DENIED, runtimeDenied, 503);
  };
  await authorize(db);
  const unit = await loadRetentionUnit(db, runtime, input.domain, input.unitId);
  if (!unit)
    return {
      status: "review_required",
      reason: "This representation is no longer a present, monitored retention unit. Refresh the review.",
    };
  if (retentionUnitRevision(unit) !== input.expectedRevision)
    return {
      status: "review_required",
      reason:
        "The unit's files or retention policy changed since review. Mediarr left every file unchanged; review it again.",
    };
  const view = await evaluateRetentionUnit(db, unit, now, options.pressureAt);
  if (!view.actionable)
    return {
      status: "review_required",
      reason: view.reason ?? "This unit is not currently actionable for managed retention.",
    };
  const expectedContent: Record<string, MediaIntegritySourceSnapshot> = {};
  for (const file of unit.files) {
    const live = await lstatSourceIdentity(file.path).catch(() => null);
    const snapshot =
      live?.type === "file" ? await mediaIntegritySourceSnapshot(file.path).catch(() => null) : null;
    // the revision matched, so file.live is the reviewed identity; the snapshot must still be it
    if (
      !snapshot ||
      !file.live ||
      snapshot.sizeBytes !== file.sizeBytes ||
      snapshot.deviceId !== file.live.deviceId ||
      snapshot.inode !== file.live.inode ||
      snapshot.sizeBytes !== file.live.sizeBytes ||
      snapshot.mtime !== file.live.mtime ||
      snapshot.linkCount !== file.live.linkCount
    )
      return {
        status: "review_required",
        reason:
          "A file of this unit is missing or changed on disk since review; rescan the library and review again.",
      };
    expectedContent[file.id] = snapshot;
  }
  if (unit.domain === "music-rendition") return retireMusicRendition(db, unit, input, expectedContent, authorize, runtime, correlationId);
  const expectedFileIds = unit.files.map((file) => file.id);
  const result = await runtime.commands.recycleFileSet(
    unit.domain,
    unit.unitId,
    {
      stopMonitoring: true,
      title: unit.title,
      authorize,
      expectedFileIds,
      createdBy: input.createdBy,
      retention: { expectedContent },
    },
    correlationId
  );
  if (result.status === "removed")
    return {
      status: "retired",
      reason: null,
      ...(result.planId ? { planId: result.planId } : {}),
      filesRecycled: result.filesRecycled,
      tombstoneRecorded: Boolean(result.tombstoneId),
    };
  if (result.status === "plan_only")
    return {
      status: "plan_only",
      reason: result.reason,
      ...(result.planId ? { planId: result.planId } : {}),
    };
  return {
    status: "review_required",
    reason: result.reason ?? "The deletion journal needs review; the unit was not retired.",
    ...(result.planId ? { planId: result.planId } : {}),
  };
}

/**
 * A reviewed music rendition retires as a whole through the rendition release path: every mapped
 * track file, bound to the reviewed stat identity and content snapshot, all-or-nothing.
 */
async function retireMusicRendition(
  db: Db,
  unit: RetentionUnit,
  input: { createdBy: string | null },
  expectedContent: Record<string, MediaIntegritySourceSnapshot>,
  authorize: (connection: Db) => Promise<void>,
  runtime: UnitRuntime,
  correlationId: string
): Promise<RetentionUnitRetireResult> {
  const mappings = await db
    .selectFrom("music_representation_files")
    .select(["track_id", "file_asset_id"])
    .where("representation_id", "=", unit.unitId)
    .execute();
  const byFile = new Map(mappings.map((row) => [row.file_asset_id, row.track_id]));
  if (
    !unit.editionId ||
    mappings.length !== unit.files.length ||
    unit.files.some((file) => !byFile.has(file.id) || !file.live)
  )
    return {
      status: "review_required",
      reason:
        "The rendition's track mappings changed since review. Mediarr left every file unchanged; review it again.",
    };
  // the same gate as the per-slot review: hardlinked bytes are shared and are kept
  if (unit.files.some((file) => file.live!.linkCount !== 1))
    return {
      status: "review_required",
      reason:
        "A file of this rendition is hardlinked; its bytes are shared, so Mediarr left every file unchanged.",
    };
  const result = await runtime.commands.recycleMusicRenditionFiles(
    {
      albumId: unit.parentId,
      editionId: unit.editionId,
      representationId: unit.unitId,
      purpose: "retire",
      files: unit.files.map((file) => ({
        trackId: byFile.get(file.id)!,
        fileId: file.id,
        expected: {
          path: file.path,
          deviceId: file.live!.deviceId,
          inode: file.live!.inode,
          sizeBytes: file.live!.sizeBytes,
          mtime: file.live!.mtime,
          linkCount: file.live!.linkCount,
        },
        expectedContent: expectedContent[file.id]!,
      })),
      title: unit.itemLabel,
      createdBy: input.createdBy,
      authorize,
    },
    correlationId
  );
  if (result.status === "removed")
    return {
      status: "retired",
      reason: null,
      ...(result.planId ? { planId: result.planId } : {}),
      filesRecycled: result.filesRecycled,
      tombstoneRecorded: false,
    };
  if (result.status === "plan_only")
    return {
      status: "plan_only",
      reason: result.reason,
      ...(result.planId ? { planId: result.planId } : {}),
    };
  return {
    status: "review_required",
    reason: result.reason ?? "The deletion journal needs review; the rendition was not retired.",
    ...(result.planId ? { planId: result.planId } : {}),
  };
}

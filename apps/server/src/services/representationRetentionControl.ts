import { nowIso, type Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  normalizeRepresentationLifecycle,
  type RepresentationRetentionPolicy,
} from "@mediarr/domain";
import { mediaServerPlayed } from "./mediaServerDrift.js";
import { storagePressureAt } from "./storageBudget.js";

const HOLD_PREFIX = "representation.retention.hold.";
const DAY_MS = 86_400_000;

export type RepresentationRetentionHoldMode = "protect" | "postpone";

export interface RepresentationRetentionHold {
  mode: RepresentationRetentionHoldMode;
  /** `null` means protected until an administrator explicitly clears it. */
  until: string | null;
  reason: string | null;
  createdBy: string | null;
  updatedAt: string;
}

export interface RepresentationRetentionControlState {
  actionable: boolean;
  hold: RepresentationRetentionHold | null;
  graceUntil: string;
  reason: string | null;
}

function holdKey(fileAssetId: string): string {
  return `${HOLD_PREFIX}${fileAssetId}`;
}

/**
 * Durable hold key for a multi-file retention unit (ledger #42). A unit key can never collide with
 * a Movie/Episode file-asset key: file-asset ids are UUIDs, unit keys always carry `unit.`.
 */
export function retentionUnitHoldKey(domain: string, unitId: string): string {
  return `${HOLD_PREFIX}unit.${domain}:${unitId}`;
}

function parseHold(raw: string): RepresentationRetentionHold {
  try {
    const parsed = JSON.parse(raw) as Partial<RepresentationRetentionHold>;
    if (
      (parsed.mode === "protect" || parsed.mode === "postpone") &&
      (parsed.until === null || typeof parsed.until === "string") &&
      (parsed.reason === null || typeof parsed.reason === "string") &&
      (parsed.createdBy === null || typeof parsed.createdBy === "string") &&
      typeof parsed.updatedAt === "string"
    ) {
      return {
        mode: parsed.mode,
        until: parsed.until ?? null,
        reason: parsed.reason ?? null,
        createdBy: parsed.createdBy ?? null,
        updatedAt: parsed.updatedAt,
      };
    }
  } catch {
    // malformed durable operator state fails closed below
  }
  return {
    mode: "protect",
    until: null,
    reason: "Malformed durable retention hold; clear it explicitly before retention can continue.",
    createdBy: null,
    updatedAt: nowIso(),
  };
}

function activeHold(hold: RepresentationRetentionHold, nowMs: number): RepresentationRetentionHold | null {
  if (hold.mode === "protect" || hold.until === null) return hold;
  const untilMs = Date.parse(hold.until);
  // A malformed deadline is not permission to recycle: fail closed as an indefinite protection.
  if (!Number.isFinite(untilMs)) return { ...hold, mode: "protect", until: null };
  return untilMs > nowMs ? hold : null;
}

async function retentionHoldForKey(
  db: Db,
  key: string,
  now: Date
): Promise<RepresentationRetentionHold | null> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  return row ? activeHold(parseHold(row.value), now.getTime()) : null;
}

export async function retentionHoldForAsset(
  db: Db,
  fileAssetId: string,
  now = new Date()
): Promise<RepresentationRetentionHold | null> {
  return retentionHoldForKey(db, holdKey(fileAssetId), now);
}

export async function retentionHoldForUnit(
  db: Db,
  domain: string,
  unitId: string,
  now = new Date()
): Promise<RepresentationRetentionHold | null> {
  return retentionHoldForKey(db, retentionUnitHoldKey(domain, unitId), now);
}

export async function retentionHoldsForAssets(
  db: Db,
  fileAssetIds: readonly string[],
  now = new Date()
): Promise<Map<string, RepresentationRetentionHold>> {
  const ids = [...new Set(fileAssetIds)];
  if (ids.length === 0) return new Map();
  const keys = ids.map(holdKey);
  const rows = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where("key", "in", keys)
    .execute();
  const byId = new Map<string, RepresentationRetentionHold>();
  for (const row of rows) {
    const id = row.key.slice(HOLD_PREFIX.length);
    const hold = activeHold(parseHold(row.value), now.getTime());
    if (hold) byId.set(id, hold);
  }
  return byId;
}

export interface RetentionHoldInput {
  mode: RepresentationRetentionHoldMode;
  until?: string | null;
  reason?: string | null;
  createdBy?: string | null;
}

export async function setRetentionHold(
  db: Db,
  fileAssetId: string,
  input: RetentionHoldInput,
  now = new Date()
): Promise<RepresentationRetentionHold> {
  return setRetentionHoldForKey(db, holdKey(fileAssetId), input, now);
}

export async function setRetentionUnitHold(
  db: Db,
  domain: string,
  unitId: string,
  input: RetentionHoldInput,
  now = new Date()
): Promise<RepresentationRetentionHold> {
  return setRetentionHoldForKey(db, retentionUnitHoldKey(domain, unitId), input, now);
}

async function setRetentionHoldForKey(
  db: Db,
  key: string,
  input: RetentionHoldInput,
  now: Date
): Promise<RepresentationRetentionHold> {
  let until: string | null = null;
  if (input.mode === "postpone") {
    if (!input.until) throw new Error("Postpone requires a future deadline");
    const parsed = Date.parse(input.until);
    if (!Number.isFinite(parsed) || parsed <= now.getTime())
      throw new Error("Postpone requires a valid future deadline");
    // Bound a single postpone to five years; an indefinite operator decision is `protect` instead.
    if (parsed > now.getTime() + 5 * 365 * DAY_MS)
      throw new Error("Postpone deadline cannot be more than five years in the future");
    until = new Date(parsed).toISOString();
  }
  const hold: RepresentationRetentionHold = {
    mode: input.mode,
    until,
    reason: input.reason?.trim().slice(0, 500) || null,
    createdBy: input.createdBy ?? null,
    updatedAt: now.toISOString(),
  };
  const existing = await db
    .selectFrom("app_settings")
    .select("key")
    .where("key", "=", key)
    .executeTakeFirst();
  if (existing) {
    await db
      .updateTable("app_settings")
      .set({ value: JSON.stringify(hold), updated_at: now.toISOString() })
      .where("key", "=", key)
      .execute();
  } else {
    await db
      .insertInto("app_settings")
      .values({ key, value: JSON.stringify(hold), updated_at: now.toISOString() })
      .execute();
  }
  return hold;
}

export async function clearRetentionHold(db: Db, fileAssetId: string): Promise<boolean> {
  const result = await db.deleteFrom("app_settings").where("key", "=", holdKey(fileAssetId)).executeTakeFirst();
  return Number(result.numDeletedRows ?? 0) > 0;
}

export async function clearRetentionUnitHold(
  db: Db,
  domain: string,
  unitId: string
): Promise<boolean> {
  const result = await db
    .deleteFrom("app_settings")
    .where("key", "=", retentionUnitHoldKey(domain, unitId))
    .executeTakeFirst();
  return Number(result.numDeletedRows ?? 0) > 0;
}

/**
 * The ONE lifecycle evaluator (ledger #42): grace, protect/postpone and the narrowing conditions
 * (watched, storage pressure) in a fixed order. Movie/Episode files and the multi-file units of the
 * other domains all decide through here, so a hold or a narrowing condition means the same
 * everywhere. `watched: null` means the domain has no watched/listened evidence: requireWatched
 * then fails closed instead of being ignored.
 */
export async function evaluateRetentionLifecycle(input: {
  retention: RepresentationRetentionPolicy;
  eligibleSince: string;
  hold: RepresentationRetentionHold | null;
  watched: (() => Promise<boolean>) | null;
  storagePressure: () => Promise<boolean>;
  now: Date;
}): Promise<RepresentationRetentionControlState> {
  const { retention, hold } = input;
  const baseMs = Date.parse(input.eligibleSince);
  if (!Number.isFinite(baseMs)) {
    return {
      actionable: false,
      hold,
      graceUntil: input.eligibleSince,
      reason: "Retention eligibility evidence is malformed; refresh before continuing.",
    };
  }
  const graceDays = retention.gracePeriodDays ?? 0;
  const graceUntil = new Date(baseMs + graceDays * DAY_MS).toISOString();
  if (hold) {
    return {
      actionable: false,
      hold,
      graceUntil,
      reason:
        hold.mode === "protect"
          ? hold.reason ?? "This representation is protected from managed retention."
          : `Retention is postponed until ${hold.until}.`,
    };
  }
  if (retention.requireWatched && !(input.watched !== null && (await input.watched()))) {
    return {
      actionable: false,
      hold: null,
      graceUntil,
      reason:
        input.watched === null
          ? "This policy keeps copies until they are watched, but this domain has no watched or listened evidence, so nothing is offered."
          : "This copy is kept until a media server reports it watched; read watched state from the Plex, Jellyfin or Emby integration.",
    };
  }
  if (retention.requireStoragePressure && !(await input.storagePressure())) {
    return {
      actionable: false,
      hold: null,
      graceUntil,
      reason:
        "This copy is kept until its storage pool drops below its free-space reserve (storage pressure).",
    };
  }
  if (Date.parse(graceUntil) > input.now.getTime()) {
    return {
      actionable: false,
      hold: null,
      graceUntil,
      reason: `Retention grace period runs until ${graceUntil}.`,
    };
  }
  return { actionable: true, hold: null, graceUntil, reason: null };
}

export async function retentionControlState(
  db: Db,
  input: { profileId: string; slotKey: string; fileAssetId: string; eligibleSince: string },
  now = new Date(),
  pressureAt: (filePath: string) => Promise<boolean> = (filePath) => storagePressureAt(filePath)
): Promise<RepresentationRetentionControlState> {
  const [profile, hold] = await Promise.all([
    new RepresentationProfileRepository(db).get(input.profileId),
    retentionHoldForAsset(db, input.fileAssetId, now),
  ]);
  const slot = profile?.slots.find((candidate) => candidate.key === input.slotKey);
  if (!profile || !slot) {
    return {
      actionable: false,
      hold,
      graceUntil: input.eligibleSince,
      reason: "The representation profile or slot changed; refresh retention evidence.",
    };
  }
  const lifecycle = normalizeRepresentationLifecycle(slot.lifecycle);
  return evaluateRetentionLifecycle({
    retention: lifecycle.retention,
    eligibleSince: input.eligibleSince,
    hold,
    watched: () => mediaServerPlayed(db, input.fileAssetId),
    storagePressure: async () => {
      const file = await db
        .selectFrom("file_assets")
        .select("path")
        .where("id", "=", input.fileAssetId)
        .where("missing_since", "is", null)
        .executeTakeFirst();
      return !!file && (await pressureAt(file.path));
    },
    now,
  });
}

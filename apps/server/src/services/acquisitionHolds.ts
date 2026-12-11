import { nowIso, sql, type Db } from "@mediarr/database";
import { resourceLabels } from "../routes/blocklist.js";
import { hideAdultRef, hidePrivateCorrelation } from "./adultScope.js";

/**
 * ST041 — delayed grabs that wait for a delay-profile window, shown with time left and a way to end
 * the hold. Read helpers project the durable `acquisition_delays` ledger; ending a hold only marks
 * the intent, after which the regular one-minute delay sweep runs the NORMAL acquisition path
 * (authority, tombstones, existing-grab and pre-grab re-checks included) with the window treated as
 * elapsed for that intent. Nothing is grabbed from here directly.
 */

export type HoldKind = "delay" | "budget" | "retry";

export interface HeldAcquisitionView {
  id: string;
  resourceRef: string;
  label: string;
  href: string | null;
  slotKey: string | null;
  nextAt: string;
  createdAt: string;
  kind: HoldKind;
  holdEndedAt: string | null;
  /** "Grab now" applies only to a delay-profile hold on a video target */
  canGrabNow: boolean;
}

export function holdKind(reason: string): HoldKind {
  if (/delay window|delay hold/i.test(reason)) return "delay";
  if (/budget/i.test(reason)) return "budget";
  return "retry";
}

const VIDEO_REF = /^(movie|episode|season):/;

type Row = {
  id: string;
  resource_ref: string;
  slot_key: string | null;
  next_at: string;
  created_at: string;
  reason: string;
  hold_ended_at?: string | null | undefined;
};

async function views(db: Db, rows: Row[]): Promise<HeldAcquisitionView[]> {
  const labels = await resourceLabels(
    db,
    rows.map((row) => row.resource_ref)
  );
  const seasonSeries = rows
    .filter((row) => row.resource_ref.startsWith("season:"))
    .map((row) => row.resource_ref.split(":")[1]!)
    .filter(Boolean);
  const seriesTitles = new Map(
    seasonSeries.length
      ? (
          await db
            .selectFrom("series")
            .select(["identity_id", "title"])
            .where("identity_id", "in", seasonSeries)
            .execute()
        ).map((row) => [row.identity_id, row.title])
      : []
  );
  return rows.map((row) => {
    const kind = holdKind(row.reason);
    const [prefix, id, season] = row.resource_ref.split(":");
    const known = labels.get(row.resource_ref);
    const label =
      known?.title ??
      (prefix === "season" && id && seriesTitles.has(id)
        ? `${seriesTitles.get(id)} S${String(Number(season)).padStart(2, "0")}`
        : row.resource_ref);
    return {
      id: row.id,
      resourceRef: row.resource_ref,
      label,
      href: known?.href ?? (prefix === "season" && id ? `/series/${id}` : null),
      slotKey: row.slot_key,
      nextAt: row.next_at,
      createdAt: row.created_at,
      kind,
      holdEndedAt: row.hold_ended_at ?? null,
      canGrabNow: kind === "delay" && VIDEO_REF.test(row.resource_ref) && !row.hold_ended_at,
    };
  });
}

const PENDING_COLUMNS = [
  "id",
  "resource_ref",
  "slot_key",
  "next_at",
  "created_at",
  "reason",
  "hold_ended_at",
] as const;

/** Every waiting delayed grab the reader may see (bounded, soonest first). */
export async function listHeldAcquisitions(
  db: Db,
  scope: { adult: boolean },
  limit = 200
): Promise<HeldAcquisitionView[]> {
  let query = db
    .selectFrom("acquisition_delays")
    .select([...PENDING_COLUMNS])
    .where("state", "=", "pending");
  if (!scope.adult)
    query = query
      .where(hideAdultRef("acquisition_delays.resource_ref"))
      .where(hidePrivateCorrelation("acquisition_delays.correlation_id"));
  return views(db, await query.orderBy("next_at").orderBy("id").limit(limit).execute());
}

/** Waiting delayed grabs for one movie, or for every episode/season of one series. */
export async function heldAcquisitionsFor(
  db: Db,
  target: { movieId: string } | { seriesId: string }
): Promise<HeldAcquisitionView[]> {
  let query = db
    .selectFrom("acquisition_delays")
    .select([...PENDING_COLUMNS])
    .where("state", "=", "pending");
  if ("movieId" in target) query = query.where("resource_ref", "=", `movie:${target.movieId}`);
  else {
    const seriesId = target.seriesId;
    query = query.where((eb) =>
      eb.or([
        eb("resource_ref", "like", `season:${seriesId}:%`),
        eb(
          "resource_ref",
          "in",
          eb
            .selectFrom("episodes")
            .select(sql<string>`'episode:' || episodes.identity_id`.as("ref"))
            .where("episodes.series_identity_id", "=", seriesId)
        ),
      ])
    );
  }
  return views(db, await query.orderBy("next_at").orderBy("id").limit(50).execute());
}

export type EndHoldResult =
  | { ended: true; view: HeldAcquisitionView }
  | { ended: false; reason: "not_found" | "not_pending" | "not_a_delay" | "unsupported_target" | "already_ended" };

/**
 * Mark one pending delay hold as ended by an operator and make it due now. Compare-and-set on the
 * pending state: a sweep that already claimed the intent wins, and the caller is told so.
 */
export async function endAcquisitionHold(db: Db, id: string, actorId: string): Promise<EndHoldResult> {
  const row = await db
    .selectFrom("acquisition_delays")
    .select([...PENDING_COLUMNS, "state"])
    .where("id", "=", id)
    .executeTakeFirst();
  if (!row) return { ended: false, reason: "not_found" };
  if (row.state !== "pending") return { ended: false, reason: "not_pending" };
  if (row.hold_ended_at) return { ended: false, reason: "already_ended" };
  if (!VIDEO_REF.test(row.resource_ref)) return { ended: false, reason: "unsupported_target" };
  if (holdKind(row.reason) !== "delay") return { ended: false, reason: "not_a_delay" };
  const now = nowIso();
  const updated = await db
    .updateTable("acquisition_delays")
    .set({
      hold_ended_at: now,
      hold_ended_by: actorId,
      next_at: now,
      reason: "delay hold ended by operator; grab runs on the next sweep",
      updated_at: now,
    })
    .where("id", "=", id)
    .where("state", "=", "pending")
    .where("hold_ended_at", "is", null)
    .executeTakeFirst();
  if (Number(updated.numUpdatedRows) !== 1) return { ended: false, reason: "not_pending" };
  const [view] = await views(db, [{ ...row, hold_ended_at: now, next_at: now, reason: "delay window" }]);
  return { ended: true, view: view! };
}

import { randomUUID } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";
import { isAdultRef } from "./adultScope.js";

export type ReleaseAction = "blocked" | "forgiven" | "rehunt" | "rehunt_cleared";

/**
 * OP121 — record one operator action on a download problem. Bookkeeping only; a failure to write
 * the trace never undoes or blocks the action itself (the caller already performed it).
 */
export async function recordReleaseAction(
  db: Db,
  input: {
    action: ReleaseAction;
    fingerprint?: string | null;
    releaseTitle?: string | null;
    resourceRef?: string | null;
    actorUserId?: string | null;
  }
): Promise<void> {
  try {
    await db
      .insertInto("release_action_history")
      .values({
        id: randomUUID(),
        fingerprint: input.fingerprint ?? null,
        release_title: input.releaseTitle ?? null,
        resource_ref: input.resourceRef ?? null,
        action: input.action,
        actor_user_id: input.actorUserId ?? null,
        occurred_at: nowIso(),
      })
      .execute();
  } catch {
    /* the trace is best-effort; the action already happened */
  }
}

export interface ReleaseActionEntry {
  action: ReleaseAction;
  occurredAt: string;
  /** the username of the operator, or null when the system acted or the account is gone */
  actor: string | null;
}

/**
 * The newest actions for one release (by fingerprint) and its item (by resource ref), newest first,
 * bounded. Rows of an adult item are left out outside the adult privacy scope.
 */
export async function readReleaseActions(
  db: Db,
  input: { fingerprint: string; resourceRef?: string | null; adult: boolean; limit?: number }
): Promise<ReleaseActionEntry[]> {
  const limit = Math.max(1, Math.min(50, input.limit ?? 20));
  const rows = await db
    .selectFrom("release_action_history as h")
    .leftJoin("users as u", "u.id", "h.actor_user_id")
    .select(["h.action", "h.occurred_at", "h.resource_ref", "u.username"])
    .where((eb) =>
      input.resourceRef
        ? eb.or([eb("h.fingerprint", "=", input.fingerprint), eb("h.resource_ref", "=", input.resourceRef)])
        : eb("h.fingerprint", "=", input.fingerprint)
    )
    .orderBy("h.occurred_at", "desc")
    .orderBy("h.id", "desc")
    .limit(limit)
    .execute();
  return rows
    .filter((row) => input.adult || !isAdultRef(row.resource_ref))
    .map((row) => ({
      action: row.action as ReleaseAction,
      occurredAt: row.occurred_at,
      actor: row.username ?? null,
    }));
}

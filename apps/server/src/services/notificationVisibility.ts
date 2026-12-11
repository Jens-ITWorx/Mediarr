import type { Db } from "@mediarr/database";
import { isRoleAuthorized, type AuthorizationAction } from "../plugins/auth.js";
import {
  adultEnabled,
  hideAdultRef,
  hidePrivateCorrelation,
  hidePrivateIncident,
} from "./adultScope.js";

type IncidentPredicate = ReturnType<typeof hidePrivateIncident>;

/**
 * Who may see a notification incident in Mediarr (the in-app incident list) — and therefore who may
 * receive it on another channel addressed to a person (Web Push). One rule, used by both:
 *  - the role that may read the incident list (`GET /notifications/incidents` is admin-only), and
 *  - the adult privacy scope: outside it, privacy-scoped incidents, adult refs and private
 *    correlations are hidden.
 */
export const NOTIFICATION_VIEW_ACTION: AuthorizationAction = "ADMIN_CONFIGURATION";

/** Apply the privacy filter of the in-app incident list to a `notification_incidents` query. */
export function visibleIncidents<Q extends { where(expression: IncidentPredicate): Q }>(
  query: Q,
  scope: { adult: boolean }
): Q {
  if (scope.adult) return query;
  return query
    .where(hidePrivateIncident("notification_incidents.privacy_scope"))
    .where(hideAdultRef("notification_incidents.resource_ref"))
    .where(hidePrivateCorrelation("notification_incidents.correlation_id"));
}

/**
 * The scope of one user as it stands NOW (re-read from the database, not from a session): a
 * disabled user or a role outside the incident list sees nothing; the adult scope needs the explicit
 * permission AND the domain enabled.
 */
export async function userNotificationScope(
  db: Db,
  userId: string
): Promise<{ allowed: boolean; adult: boolean }> {
  const user = await db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", userId)
    .executeTakeFirst();
  if (!user || user.disabled_at || !isRoleAuthorized(user.role, NOTIFICATION_VIEW_ACTION))
    return { allowed: false, adult: false };
  const granted = await db
    .selectFrom("user_permissions")
    .select("permission")
    .where("user_id", "=", userId)
    .where("permission", "=", "adult")
    .executeTakeFirst();
  return { allowed: true, adult: granted ? await adultEnabled(db) : false };
}

/** True when every incident is visible to the user right now (an empty list is never visible). */
export async function incidentsVisibleToUser(
  db: Db,
  userId: string,
  incidentIds: readonly string[]
): Promise<boolean> {
  const ids = [...new Set(incidentIds)];
  if (ids.length === 0) return false;
  const scope = await userNotificationScope(db, userId);
  if (!scope.allowed) return false;
  const rows = await visibleIncidents(
    db.selectFrom("notification_incidents").select("id").where("id", "in", ids),
    scope
  ).execute();
  return rows.length === ids.length;
}

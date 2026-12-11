import type { Db } from "@mediarr/database";
import type { NotificationGroup } from "@mediarr/notifications";

const EPISODE_REF = /^episode:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/**
 * FE066 / SN088: the title an import notification belongs to, so a season pack's twelve episode
 * imports become one "Severance: 12 episodes imported". Only an episode resolves (to its series);
 * every other ref keeps its own notification. Private (adult) refs never resolve.
 */
export async function notificationGroupFor(
  db: Db,
  resourceRef: string | null
): Promise<NotificationGroup | undefined> {
  const match = resourceRef ? EPISODE_REF.exec(resourceRef) : null;
  if (!match) return undefined;
  const row = await db
    .selectFrom("episodes as e")
    .innerJoin("series as s", "s.identity_id", "e.series_identity_id")
    .select(["s.identity_id", "s.title"])
    .where("e.identity_id", "=", match[1]!)
    .executeTakeFirst();
  if (!row || !row.title.trim()) return undefined;
  return { ref: `series:${row.identity_id}`, title: row.title.trim(), unit: "episode" };
}

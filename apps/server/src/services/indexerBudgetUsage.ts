import { indexerBudgetUsagePageSchema, type IndexerBudgetUsagePage } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { indexerBudgetPacing } from "@mediarr/indexers";

type Usage = IndexerBudgetUsagePage["indexers"][number]["queries"];
function usage(rawLimit: number | null, rawSince: string | null, rawCount: number | string | null, oldest: string | null, latest: string | null, now: number): Usage {
  const limit = rawLimit === null || (Number.isSafeInteger(rawLimit) && rawLimit > 0) ? rawLimit : null;
  const tracked = rawSince === null ? null : Date.parse(rawSince);
  const trackingSince = tracked !== null && Number.isFinite(tracked) && tracked <= now && new Date(tracked).toISOString() === rawSince ? rawSince : null;
  const used = Number(rawCount ?? 0);
  let unknownReason: Usage["unknownReason"] = null;
  if (rawLimit !== null && limit === null) unknownReason = "invalid_limit";
  else if (rawSince !== null && trackingSince === null) unknownReason = "invalid_ledger";
  else if (trackingSince === null) unknownReason = "tracking_unavailable";
  else if (tracked! > now - 86_400_000) unknownReason = "legacy_window";
  else if (!Number.isSafeInteger(used) || used < 0 || (used > 0 && (!oldest || !latest || !Number.isFinite(Date.parse(oldest)) || !Number.isFinite(Date.parse(latest)) || Date.parse(latest) > now))) unknownReason = "invalid_ledger";
  if (unknownReason) return { limit, used: null, remaining: null, state: "unknown", nextExpiryAt: null, trackingSince, unknownReason, pacing: { active: false, nextEligibleAt: null } };
  let pacing = indexerBudgetPacing(used, limit, oldest, latest, now);
  if (limit !== null && used === limit && oldest)
    pacing = { active: false, nextEligibleAt: new Date(Date.parse(oldest) + 86_400_001).toISOString() };
  return { limit, used, remaining: limit === null ? null : Math.max(0, limit - used),
    state: limit === null ? "unlimited" : used >= limit ? "exhausted" : used / limit >= 0.8 ? "warning" : "ok",
    nextExpiryAt: oldest ? new Date(Date.parse(oldest) + 86_400_001).toISOString() : null, trackingSince, unknownReason: null, pacing };
}

/** Same durable ledger and inclusive rolling cutoff as IndexerAdmission, never calendar-day stats. */
export async function readIndexerBudgetUsage(db: Db, offset: number, limit: number, now = Date.now()): Promise<IndexerBudgetUsagePage> {
  if (!db.isTransaction) {
    const transaction = db.transaction();
    return (isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction).execute(trx => readIndexerBudgetUsage(trx, offset, limit, now));
  }
  const asOf = new Date(now).toISOString(), startsAt = new Date(now - 86_400_000).toISOString();
  const rows = await db.selectFrom(db.selectFrom("indexers").select(eb => eb.fn.countAll<number>().as("total")).as("counts"))
    .leftJoin(db.selectFrom("indexers").select(["id", "name", "enabled", "query_limit_per_day", "grab_limit_per_day"])
      .orderBy("id").offset(offset).limit(limit).as("i"), join => join.onTrue())
    .leftJoin("app_settings as qt", join => join.on("qt.key", "=", sql<string>`'indexer.budget-tracking.search.' || i.id`))
    .leftJoin("app_settings as gt", join => join.on("gt.key", "=", sql<string>`'indexer.budget-tracking.grab.' || i.id`))
    .select(["counts.total", "i.id", "i.name", "i.enabled", "i.query_limit_per_day", "i.grab_limit_per_day", "qt.value as querySince", "gt.value as grabSince"])
    .select([
      sql<number>`(select count(*) from indexer_events e where e.indexer_id = i.id and e.kind in ('search','search_reserved') and e.occurred_at >= ${startsAt})`.as("queries"),
      sql<string | null>`(select min(occurred_at) from indexer_events e where e.indexer_id = i.id and e.kind in ('search','search_reserved') and e.occurred_at >= ${startsAt})`.as("queryOldest"),
      sql<string | null>`(select max(occurred_at) from indexer_events e where e.indexer_id = i.id and e.kind in ('search','search_reserved') and e.occurred_at >= ${startsAt})`.as("queryLatest"),
      sql<number>`(select count(*) from indexer_events e where e.indexer_id = i.id and e.kind in ('grab','grab_reserved') and e.occurred_at >= ${startsAt})`.as("grabs"),
      sql<string | null>`(select min(occurred_at) from indexer_events e where e.indexer_id = i.id and e.kind in ('grab','grab_reserved') and e.occurred_at >= ${startsAt})`.as("grabOldest"),
      sql<string | null>`(select max(occurred_at) from indexer_events e where e.indexer_id = i.id and e.kind in ('grab','grab_reserved') and e.occurred_at >= ${startsAt})`.as("grabLatest"),
    ]).orderBy("i.id").execute();
  const indexers = rows.filter(row => row.id !== null).map(row => ({ indexerId: row.id!, name: row.name!, enabled: row.enabled === 1,
    queries: usage(row.query_limit_per_day, row.querySince, row.queries, row.queryOldest, row.queryLatest, now),
    grabs: usage(row.grab_limit_per_day, row.grabSince, row.grabs, row.grabOldest, row.grabLatest, now) }));
  return indexerBudgetUsagePageSchema.parse({ window: { kind: "rolling_24h", asOf, startsAt }, offset, limit, total: Number(rows[0]?.total ?? 0), indexers });
}

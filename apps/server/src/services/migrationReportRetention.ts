import { sql, type Db } from "@mediarr/database";

/**
 * Migration report modes a kept-source sync writes on every run (a preview and an apply per link,
 * the Prowlarr comparison, the donor file check). Only these are pruned; reviewed one-off reports
 * (takeover, adoption, quality bases, …) are never touched.
 */
export const REPEATED_MIGRATION_REPORT_MODES = [
  "preview",
  "apply",
  "indexers-preview",
  "files-preview",
  "files-apply",
] as const;

/** Newest reports kept per source app, location and mode. The latest apply (sync options) stays. */
export const MIGRATION_REPORTS_KEPT = 10;

/**
 * Remove migration reports of the repeated modes beyond the newest `MIGRATION_REPORTS_KEPT` per
 * source app, location and mode. Each report carries the full redacted plan, so the 6-hourly source
 * sync grew the table without bound (131 MB of a 766 MB live database). The newest apply per donor,
 * which `latestApplyOptions`, `sourceWasApplied` and the readiness and takeover checks read, is
 * always among the kept ones. The Sonarr hold rows of a removed file report go with it (they also
 * cascade). Runs with the retention job and after every sync. Bounded per call; returns how many
 * reports were removed.
 */
export async function pruneMigrationReports(
  db: Db,
  options: { batchSize?: number; maxBatches?: number } = {}
): Promise<number> {
  // a batch binds its ids once per statement; stay far below SQLite's bound-variable limit
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 500, 500));
  const maxBatches = Math.max(1, options.maxBatches ?? 100);
  const modes = sql.join(REPEATED_MIGRATION_REPORT_MODES.map((mode) => sql`${mode}`));
  let total = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const rows = await sql<{ id: string }>`
      select id from (
        select id, row_number() over (
          partition by source_app, source_location, mode order by created_at desc, id desc
        ) as position
        from migration_reports where mode in (${modes})
      ) ranked
      where position > ${MIGRATION_REPORTS_KEPT}
      limit ${batchSize}
    `.execute(db);
    const ids = rows.rows.map((row) => row.id);
    if (!ids.length) break;
    const removed = await db.transaction().execute(async (trx) => {
      await trx.deleteFrom("sonarr_report_holds").where("report_id", "in", ids).execute();
      return trx.deleteFrom("migration_reports").where("id", "in", ids).executeTakeFirst();
    });
    total += Number(removed.numDeletedRows ?? 0);
    if (ids.length < batchSize) break;
    // one macrotask between batches, so a large first prune never holds the server
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return total;
}

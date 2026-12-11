import type { Db } from "@mediarr/database";
import type { ReconcileFinding, ReconcileReport } from "@mediarr/migration";

export async function storeFileReconciliation(
  db: Db,
  reportId: string,
  report: ReconcileReport,
  held: readonly ReconcileFinding[]
) {
  if (held.length !== (report.sonarrIdentity?.held ?? 0))
    throw new Error("Incomplete Sonarr report findings");
  const result = {
    created: report.changes.linksCreated,
    merged: report.changes.assetsUpdated,
    skipped:
      report.sonarrIdentity?.held ?? report.counts.unmatchedItem + report.counts.unmatchedEpisode,
    failed: [],
    counts: report.counts,
    changes: report.changes,
    ...(report.sonarrIdentity
      ? {
          sonarrIdentity: report.sonarrIdentity,
          sonarrHistoricalAlternates: report.sonarrHistoricalAlternates,
        }
      : {}),
  };
  await db.transaction().execute(async (trx) => {
    await trx
      .insertInto("migration_reports")
      .values({
        id: reportId,
        source_app: report.source.app,
        source_version: report.source.version,
        source_location: report.source.location,
        mode: `files-${report.mode}`,
        plan: JSON.stringify(
          report.sonarrIdentity ? { ...report, sonarrHoldIndexVersion: 1 } : report
        ),
        result: report.mode === "apply" ? JSON.stringify(result) : null,
        created_at: new Date().toISOString(),
        plan_hash: null,
      })
      .execute();
    // Four parameters per row, within SQLite's 999-variable limit.
    for (let start = 0; start < held.length; start += 200) {
      await trx
        .insertInto("sonarr_report_holds")
        .values(
          held.slice(start, start + 200).map((finding, i) => ({
            report_id: reportId,
            position: start + i + 1,
            reason: finding.reason,
            finding: JSON.stringify(finding),
          }))
        )
        .execute();
    }
  });
}

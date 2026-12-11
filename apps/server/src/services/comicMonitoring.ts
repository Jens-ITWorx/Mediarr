import { AppError, ErrorCode, comicIssueMonitoringResultSchema } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";

/** Changes one stored monitoring preference; no search, Wanted rewrite, file or job effect. */
export async function setComicIssueMonitoring(db: Db, seriesId: string, issueId: string, input: {
  expectedMonitored: boolean; expectedSeriesMonitored: boolean; monitored: boolean;
}, authorize: (transaction: Db) => Promise<void>) {
  return db.transaction().execute(async trx => {
    await authorize(trx);
    let parentQuery = trx.selectFrom("comic_series").select(["identity_id", "monitored"]).where("identity_id", "=", seriesId);
    if (isPostgresDb(trx)) parentQuery = parentQuery.forShare().noWait();
    const parent = await parentQuery.executeTakeFirst();
    if (!parent) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.issue_not_found_in_this_b22150c860"), 404);
    if (parent.monitored !== (input.expectedSeriesMonitored ? 1 : 0))
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.current_authority_is_unavailable_d7c78ee959", { apiValue0: "comic issue monitoring; refresh the current series" }), 409);
    const result = await trx.updateTable("comic_issues")
      .set({ monitored: input.monitored ? 1 : 0,
        ...(input.monitored !== input.expectedMonitored ? { updated_at: nowIso() } : {}) })
      .where("identity_id", "=", issueId).where("series_identity_id", "=", seriesId)
      .where("monitored", "=", input.expectedMonitored ? 1 : 0)
      .where(eb => eb.exists(eb.selectFrom("comic_series").select("identity_id")
        .where("identity_id", "=", seriesId).where("monitored", "=", input.expectedSeriesMonitored ? 1 : 0)))
      .executeTakeFirst();
    const row = await trx.selectFrom("comic_issues as i").innerJoin("comic_series as s", "s.identity_id", "i.series_identity_id")
      .select(["i.monitored as issue", "s.monitored as series", "i.series_identity_id as seriesId"])
      .where("i.identity_id", "=", issueId).executeTakeFirst();
    if (!row || row.seriesId !== seriesId) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.issue_not_found_in_this_b22150c860"), 404);
    if (Number(result.numUpdatedRows) !== 1 || row.series !== (input.expectedSeriesMonitored ? 1 : 0))
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.current_authority_is_unavailable_d7c78ee959", { apiValue0: "comic issue monitoring; refresh the current issue" }), 409);
    return comicIssueMonitoringResultSchema.parse({ ok: true, issueId, seriesId,
      monitored: row.issue === 1, monitoring: { issue: row.issue === 1, series: row.series === 1, effective: row.issue === 1 && row.series === 1 } });
  }).catch(error => {
    if (error && typeof error === "object" && "code" in error &&
      ["55P03", "40P01", "40001", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"].includes(String(error.code)))
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.current_authority_is_unavailable_d7c78ee959", { apiValue0: "comic issue monitoring; refresh the current series" }), 409);
    throw error;
  });
}

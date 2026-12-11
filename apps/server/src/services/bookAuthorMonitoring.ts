import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { hasLegacyPendingAudiobookImport } from "@mediarr/domain";

export function bookAuthorMonitoring(value: unknown): { stored: boolean | null } {
  return { stored: value === 1 ? true : value === 0 ? false : null };
}

export async function setBookAuthorMonitoring(
  db: Db,
  id: string,
  input: { expectedMonitored: boolean; monitored: boolean }
) {
  return db.transaction().execute(async (trx) => {
    // First statement acquires the SQLite writer; PostgreSQL rechecks the old flag
    // after a competing row writer commits. Even a no-op requires the current flag.
    const result = await trx
      .updateTable("authors")
      .set({ monitored: input.monitored ? 1 : 0 })
      .where("identity_id", "=", id)
      .where("monitored", "=", input.expectedMonitored ? 1 : 0)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) {
      const author = await trx
        .selectFrom("authors")
        .select("identity_id")
        .where("identity_id", "=", id)
        .executeTakeFirst();
      if (!author) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.author_not_found_f48700de77"), 404);
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.author_monitoring_changed_or_is_6797652605"),
        409
      );
    }
    if (
      input.expectedMonitored !== input.monitored &&
      (await hasLegacyPendingAudiobookImport(trx, { kind: "author", identityId: id }))
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.recover_retained_legacy_audiobook_imports_df211daf74"),
        409,
        { reason: "legacy-audiobook-import-pending" }
      );
    // The shared parent preference suppresses Book and Audiobook eligibility.
    // Descendant settings, existing acquisitions and media remain untouched.
    return { ok: true, monitoring: { stored: input.monitored } };
  });
}

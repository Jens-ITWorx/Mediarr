import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { bookWorkMonitoring, hasLegacyPendingAudiobookImport } from "@mediarr/domain";

export interface BookWorkMonitoringInput {
  expectedMonitored: boolean;
  expectedAuthorId: string;
  expectedAuthorMonitored: boolean;
  monitored: boolean;
}

const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.work_monitoring_or_its_author_a52860bbf4"),
    409
  );

export async function setBookWorkMonitoring(db: Db, id: string, input: BookWorkMonitoringInput) {
  const change = async (trx: Db) => {
    // The first statement acquires the SQLite writer and includes the reviewed
    // Work flag, parent identity and parent flag. Existing acquisitions stay intact.
    const result = await trx
      .updateTable("works")
      .set({ monitored: input.monitored ? 1 : 0 })
      .where("identity_id", "=", id)
      .where("monitored", "=", input.expectedMonitored ? 1 : 0)
      .where("author_identity_id", "=", input.expectedAuthorId)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("authors")
            .select("identity_id")
            .whereRef("authors.identity_id", "=", "works.author_identity_id")
            .where("authors.monitored", "=", input.expectedAuthorMonitored ? 1 : 0)
        )
      )
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) {
      const work = await trx
        .selectFrom("works")
        .select("identity_id")
        .where("identity_id", "=", id)
        .executeTakeFirst();
      if (!work)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.work_not_found_bd5f8842e1"),
          404
        );
      throw conflict();
    }
    if (
      input.expectedMonitored !== input.monitored &&
      (await hasLegacyPendingAudiobookImport(trx, { kind: "work", identityId: id }))
    )
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.recover_retained_legacy_audiobook_imports_df211daf74"),
        409,
        { reason: "legacy-audiobook-import-pending" }
      );
    const row = await trx
      .selectFrom("works")
      .leftJoin("authors", "authors.identity_id", "works.author_identity_id")
      .select([
        "works.monitored as work",
        "works.author_identity_id as authorId",
        "authors.monitored as author",
      ])
      .where("works.identity_id", "=", id)
      .executeTakeFirst();
    const monitoring = row ? bookWorkMonitoring(row.work, row.author) : null;
    // Re-read after the CAS/row-lock wait. A committed parent change observed
    // here rolls back; later independent parent toggles can suppress this preference.
    if (
      !monitoring ||
      monitoring.stored !== input.monitored ||
      row?.authorId !== input.expectedAuthorId ||
      monitoring.author !== input.expectedAuthorMonitored
    )
      throw conflict();
    return { ok: true, monitoring };
  };
  return db.isTransaction ? change(db) : db.transaction().execute(change);
}

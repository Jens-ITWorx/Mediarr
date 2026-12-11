import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { bookEditionMonitoring } from "@mediarr/domain";

export interface BookEditionMonitoringInput {
  expectedMonitored: boolean;
  expectedWorkMonitored: boolean;
  expectedAuthorId: string;
  expectedAuthorMonitored: boolean;
  monitored: boolean;
}

const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.edition_work_or_author_monitoring_e3c1ab23b5"),
    409
  );

export async function setBookEditionMonitoring(
  db: Db,
  workId: string,
  editionId: string,
  input: BookEditionMonitoringInput
) {
  return db.transaction().execute(async (trx) => {
    // Acquire the Edition writer with the reviewed identity/flags in the first
    // statement. Changing this preference never edits descendants or acquisitions.
    const result = await trx
      .updateTable("book_editions")
      .set({ monitored: input.monitored ? 1 : 0 })
      .where("id", "=", editionId)
      .where("kind", "=", "ebook")
      .where("work_identity_id", "=", workId)
      .where("monitored", "=", input.expectedMonitored ? 1 : 0)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("works")
            .innerJoin("authors", "authors.identity_id", "works.author_identity_id")
            .select("works.identity_id")
            .whereRef("works.identity_id", "=", "book_editions.work_identity_id")
            .where("works.monitored", "=", input.expectedWorkMonitored ? 1 : 0)
            .where("works.author_identity_id", "=", input.expectedAuthorId)
            .where("authors.monitored", "=", input.expectedAuthorMonitored ? 1 : 0)
        )
      )
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) {
      const edition = await trx
        .selectFrom("book_editions")
        .select("id")
        .where("id", "=", editionId)
        .executeTakeFirst();
      if (!edition) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.edition_not_found_9168537939"), 404);
      throw conflict();
    }
    const row = await trx
      .selectFrom("book_editions")
      .innerJoin("works", "works.identity_id", "book_editions.work_identity_id")
      .leftJoin("authors", "authors.identity_id", "works.author_identity_id")
      .select([
        "book_editions.monitored as edition",
        "book_editions.kind as kind",
        "book_editions.work_identity_id as workId",
        "works.monitored as work",
        "works.author_identity_id as authorId",
        "authors.monitored as author",
      ])
      .where("book_editions.id", "=", editionId)
      .executeTakeFirst();
    const monitoring = row ? bookEditionMonitoring(row.edition, row.work, row.author) : null;
    // A parent change observed after the CAS rolls back the preference. Later
    // independent parent toggles can suppress it; this is current-value CAS.
    if (
      !monitoring ||
      row?.kind !== "ebook" ||
      row.workId !== workId ||
      row.authorId !== input.expectedAuthorId ||
      monitoring.stored !== input.monitored ||
      monitoring.work !== input.expectedWorkMonitored ||
      monitoring.author !== input.expectedAuthorMonitored
    )
      throw conflict();
    return { ok: true, monitoring };
  });
}

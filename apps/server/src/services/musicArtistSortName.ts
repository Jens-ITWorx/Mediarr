import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";

const validSortName = z
  .string()
  .max(300)
  .refine((value) => value.trim().length > 0, "Sort name must not be blank")
  .refine(
    (value) => !/[\u0000-\u001f\u007f-\u009f]/u.test(value),
    "Sort name must not contain control characters"
  );
export const artistSortNameUpdateSchema = z
  .object({
    expectedSortName: validSortName,
    sortName: validSortName.transform((value) => value.trim()),
  })
  .strict();

/** Library ordering preference only; never changes acquisition/import names or identities. */
export async function setArtistSortName(
  db: Db,
  id: string,
  input: z.infer<typeof artistSortNameUpdateSchema>
) {
  const parsed = artistSortNameUpdateSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_artist_sort_name_review_8280552e89"), 400);
  const { expectedSortName, sortName } = parsed.data;
  return db.transaction().execute(async (trx) => {
    // First SQL statement acquires the SQLite writer and makes PostgreSQL recheck the exact
    // reviewed value after competing writes. Do not normalize the old-value CAS witness.
    const result = await trx
      .updateTable("artists")
      .set({
        sort_name: sortName,
        ...(sortName !== expectedSortName ? { updated_at: nowIso() } : {}),
      })
      .where("identity_id", "=", id)
      .where("sort_name", "=", expectedSortName)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) {
      const found = await trx
        .selectFrom("artists")
        .select("identity_id")
        .where("identity_id", "=", id)
        .executeTakeFirst();
      if (!found) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.artist_not_found_868b28c0f5"), 404);
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.artist_sort_name_changed_refresh_051341fef4"),
        409
      );
    }
    return { ok: true as const, sortName };
  });
}

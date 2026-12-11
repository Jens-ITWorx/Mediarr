import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import {
  validateReviewedRepresentationSelection,
  type RepresentationSelection,
} from "./representationSelection.js";
import { validateRepresentationAssignmentCompatibility } from "./representationAssignmentCompatibility.js";

/**
 * Item-level representation profile assignment, shared by the single-item editor and the mass
 * editor (ledger #269 G7). Reviewed selection and assignment compatibility are always enforced.
 */
export async function assignItemRepresentationProfile(
  db: Db,
  kind: "movie" | "series",
  id: string,
  body: RepresentationSelection & {
    representationProfileId: string | null;
    expectedCurrentRepresentationProfileId?: string | null;
  },
  legacyArrPolicyOnly = false
): Promise<{ changed: boolean }> {
  const table = kind === "movie" ? "movies" : "series";
  return withRepresentationWrite(db, async (trx) => {
    // Acquire the item's writer lock before reading assignment; manual prepare also locks it.
    const locked = await trx
      .updateTable(table)
      .set((eb) => ({ updated_at: eb.ref("updated_at") }))
      .where("identity_id", "=", id)
      .executeTakeFirst();
    if (Number(locked.numUpdatedRows) === 0)
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }), 404);
    const existing = await trx
      .selectFrom(table)
      .select("representation_profile_id")
      .where("identity_id", "=", id)
      .executeTakeFirstOrThrow();
    if (
      body.expectedCurrentRepresentationProfileId !== undefined &&
      existing.representation_profile_id !== body.expectedCurrentRepresentationProfileId
    ) {
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_item_s_setup_assignment_4d576b6948"),
        409
      );
    }
    const prospective = await validateReviewedRepresentationSelection(trx, kind, body);
    await validateRepresentationAssignmentCompatibility(
      trx,
      kind,
      id,
      existing.representation_profile_id,
      body.representationProfileId,
      prospective,
      legacyArrPolicyOnly
    );
    await trx
      .updateTable(table)
      .set({ representation_profile_id: body.representationProfileId })
      .where("identity_id", "=", id)
      .execute();
    return { changed: existing.representation_profile_id !== body.representationProfileId };
  });
}

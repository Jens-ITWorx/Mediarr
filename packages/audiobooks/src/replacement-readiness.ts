import type { Db } from "@mediarr/database";
import { hasAudiobookJobHistory, inspectAudiobookJobsForReadiness } from "./job-history.js";

export type AudiobookAcquisitionAdmissibility =
  | { kind: "pristine" }
  /** every representation was retired by a reviewed recycle; its history is settled */
  | { kind: "replacement"; retiredRepresentationIds: string[] }
  | {
      kind: "blocked";
      code: "has_files" | "job_history" | "import_in_flight" | "retired_files_linked";
    };

/**
 * Whether an Edition may be acquired. A pristine Edition has no representation, fulfillment or
 * Audio job. A replaced Edition (TODO 286) keeps all of that history, but every representation
 * is retired, no part still owns a file, every import is completed into one of those retired
 * representations and no job is active or ambiguous. Callers own the admission locks.
 */
export async function audiobookAcquisitionAdmissibility(
  db: Db,
  editionId: string
): Promise<AudiobookAcquisitionAdmissibility> {
  const representations = await db
    .selectFrom("audiobook_representations")
    .select(["id", "status"])
    .where("edition_identity_id", "=", editionId)
    .execute();
  const fulfillments = await db
    .selectFrom("audiobook_import_fulfillments")
    .select(["status", "representation_id"])
    .where("edition_identity_id", "=", editionId)
    .execute();
  if (representations.length === 0) {
    if (fulfillments.length > 0 || (await hasAudiobookJobHistory(db, editionId)))
      return { kind: "blocked", code: "job_history" };
    return { kind: "pristine" };
  }
  if (representations.some((rep) => rep.status !== "retired"))
    return { kind: "blocked", code: "has_files" };
  const retired = representations.map((rep) => rep.id).sort();
  const linked = await db
    .selectFrom("audiobook_parts")
    .select("id")
    .where("representation_id", "in", retired)
    .where((eb) => eb.or([eb("file_asset_id", "is not", null), eb("status", "=", "present")]))
    .limit(1)
    .executeTakeFirst();
  if (linked) return { kind: "blocked", code: "retired_files_linked" };
  if (
    fulfillments.some(
      (row) =>
        row.status !== "completed" ||
        row.representation_id === null ||
        !retired.includes(row.representation_id)
    )
  )
    return { kind: "blocked", code: "import_in_flight" };
  const jobs = await inspectAudiobookJobsForReadiness(db, editionId);
  if (jobs.blockers.length > 0) return { kind: "blocked", code: "job_history" };
  return { kind: "replacement", retiredRepresentationIds: retired };
}

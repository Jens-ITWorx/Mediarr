import { sql } from "kysely";
import type { Db } from "./connect.js";

export class QualityProfileReferenceError extends Error {
  constructor() {
    super("The selected quality profile is unavailable; reload before saving.");
    this.name = "QualityProfileReferenceError";
  }
}

/** Hold referenced profile rows until the caller's reference write commits. Null inherits. */
export async function lockQualityProfileReferences(
  db: Db,
  profileIds: readonly (string | null | undefined)[]
): Promise<void> {
  if (!db.isTransaction)
    throw new Error("Quality profile reference admission requires a transaction");
  const ids = [...new Set(profileIds.filter((id) => id != null))];
  if (ids.some((id) => typeof id !== "string" || !id.trim()))
    throw new QualityProfileReferenceError();
  // No-op updates provide portable row locks without changing profile revision or policy.
  for (const id of ids.sort()) {
    const row = await db
      .updateTable("quality_profiles")
      .set({ updated_at: sql.ref("updated_at") })
      .where("id", "=", id)
      .returning("id")
      .executeTakeFirst();
    if (!row) throw new QualityProfileReferenceError();
  }
}

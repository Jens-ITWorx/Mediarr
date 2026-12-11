import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { isWithin } from "@mediarr/storage";

const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.original_audiobook_import_root_or_9d585fcab4"),
    409
  );
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const validPath = (value: unknown): value is string =>
  typeof value === "string" &&
  Buffer.byteLength(value) <= 4096 &&
  !value.includes("\0") &&
  path.isAbsolute(value);

/** Registration is SQL evidence only; physical containment and metadata authority remain mandatory. */
export async function approveAudiobookImportRecoveryRoot(
  db: Db,
  libraryRoot: string,
  configuredRoot: string,
  approvePhysicalRoot: (root: string) => Promise<void>
) {
  if (
    !validPath(libraryRoot) ||
    !validPath(configuredRoot) ||
    !isWithin(path.resolve(configuredRoot), path.resolve(libraryRoot))
  )
    throw conflict();
  let registrationId: string | null = null;
  if (path.resolve(libraryRoot) !== path.resolve(configuredRoot)) {
    const idBytes = isPostgresDb(db) ? sql`octet_length(id)` : sql`length(cast(id as blob))`;
    let query = db
      .selectFrom("root_folders")
      .select(sql<string | null>`case when ${idBytes} = 36 then id else null end`.as("id"))
      .where("domain", "=", "audiobook")
      .where("path", "=", libraryRoot);
    // A metadata transaction retains the current registration until its commit/rollback.
    if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
    const row = await query.executeTakeFirst().catch((error: unknown) => {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["40001", "40P01", "55P03"].includes(String(error.code))
      )
        throw conflict();
      throw error;
    });
    if (!row?.id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(row.id))
      throw conflict();
    registrationId = row.id;
  }
  try {
    await approvePhysicalRoot(libraryRoot);
  } catch {
    throw conflict();
  }
  return { libraryRoot, registrationId, configuredRoot };
}

/** Recover the stored recipe's root, never the Edition's current desired assignment. */
export async function reviewAudiobookImportRecoveryRoot(
  db: Db,
  planId: string,
  editionId: string,
  configuredRoot: string,
  approvePhysicalRoot: (root: string) => Promise<void>
) {
  const bytes = isPostgresDb(db) ? sql`octet_length(payload)` : sql`length(cast(payload as blob))`;
  const row = await db
    .selectFrom("audiobook_import_fulfillments")
    .select([
      sql<string | null>`case when ${bytes} <= 262144 then payload else null end`.as("payload"),
      "status",
    ])
    .where("plan_id", "=", planId)
    .where("edition_identity_id", "=", editionId)
    .executeTakeFirst();
  if (!row?.payload || !["pending", "completed"].includes(row.status)) throw conflict();
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload);
  } catch {
    throw conflict();
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !("libraryRoot" in parsed) ||
    !validPath(parsed.libraryRoot)
  )
    throw conflict();
  const root = await approveAudiobookImportRecoveryRoot(
    db,
    parsed.libraryRoot,
    configuredRoot,
    approvePhysicalRoot
  );
  return { libraryRoot: root.libraryRoot, revision: digest({ payload: row.payload, root }) };
}

import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { ApiMessageDescriptor } from "@mediarr/contracts/core";
import { isPostgresDb, type Db } from "@mediarr/database";

/** Fence the current mode, actor and session through the owning metadata transaction's commit. */
export async function lockWriteAuthority(
  db: Db,
  actorId: string,
  token: string | null,
  label: string,
  displayDenied?: ApiMessageDescriptor
) {
  if (!db.isTransaction) throw new Error(`${label} authority requires an owning transaction`);
  if (!isPostgresDb(db)) return;
  const denied = () =>
    new AppError(ErrorCode.FORBIDDEN, {
      ...applicationMessage("apiMessage.current_authority_is_unavailable_d7c78ee959", { apiValue0: `${label}` }),
      ...(displayDenied ? { displayMessage: displayDenied } : {}),
    }, 403);
  if (!token) throw denied();
  const setting = await db
    .selectFrom("app_settings")
    .select("key")
    .where("key", "=", "runtime.denyAllSideEffects")
    .forShare()
    .noWait()
    .executeTakeFirst();
  if (!setting) throw denied();
  const actor = await db
    .selectFrom("users")
    .select("id")
    .where("id", "=", actorId)
    .forShare()
    .noWait()
    .executeTakeFirst();
  if (!actor) throw denied();
  // Session validation can update activity or delete expiry; take its exclusive fence first.
  const session = await db
    .selectFrom("sessions")
    .select("token_hash")
    .where("token_hash", "=", createHash("sha256").update(token).digest("hex"))
    .where("user_id", "=", actorId)
    .forUpdate()
    .noWait()
    .executeTakeFirst();
  if (!session) throw denied();
}

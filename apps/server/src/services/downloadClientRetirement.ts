import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { type Db, nowIso, sql } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import { MigrationTakeoverService } from "./migrationTakeover.js";

function conflict(message: ConstructorParameters<typeof AppError>[1]): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

/** Current unused evidence only; retiring a registration never deletes or transfers ownership. */
export async function downloadClientRetirementSnapshot(db: Db, id: string) {
  const client = await db
    .selectFrom("download_clients")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirst();
  if (!client) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.download_client_not_found_03f5c13b32"), 404);
  const takeover = await new MigrationTakeoverService(db).state();
  const denyAll = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "runtime.denyAllSideEffects")
    .executeTakeFirst();
  // Include encrypted credential columns in the opaque witness so concurrent repair invalidates
  // review. No credential, endpoint, adapter settings or queue details leave this boundary.
  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        scope: "download-client-retirement-v1",
        client: Object.fromEntries(Object.entries(client).sort(([a], [b]) => a.localeCompare(b))),
        takeover,
        denyAll: denyAll?.value ?? null,
      })
    )
    .digest("hex");
  let blockReason: string | null = null;
  if (takeover.mode !== "observe" || denyAll?.value !== "1") blockReason = "observe_required";
  else if (
    await db.selectFrom("jobs").select("id").where("status", "=", "running").executeTakeFirst()
  )
    blockReason = "running_jobs";
  else if (
    await db
      .selectFrom("grabs")
      .select("id")
      .where("download_client_id", "=", id)
      .where("status", "not in", ["failed", "abandoned", "imported"])
      .executeTakeFirst()
  )
    blockReason = "active_grabs";
  else if (
    await db
      .selectFrom("owned_torrents")
      .select("id")
      .where("client_id", "=", id)
      .executeTakeFirst()
  )
    blockReason = "owned_torrents";
  else if (
    await db
      .selectFrom("ownership_claims")
      .select("id")
      .where("owner_kind", "=", "torrent")
      .where("active", "=", 1)
      .where("owner_ref", "like", `${id}:%`)
      .executeTakeFirst()
  )
    blockReason = "active_claims";
  return {
    clientId: id,
    name: client.name,
    kind: client.kind,
    enabled: client.enabled === 1,
    revision,
    canDisable: blockReason === null,
    blockReason,
  };
}

export async function disableUnusedDownloadClient(
  db: Db,
  id: string,
  expectedRevision: string,
  actorUserId: string,
  correlationId: string
) {
  return db.transaction().execute(async (trx) => {
    // Same control order as takeover transitions; missing deny-all fails closed. Client-row lock
    // also serializes adoption/apply, which rechecks enabled before adding ownership.
    for (const key of ["migration.takeover.state", "runtime.denyAllSideEffects"]) {
      await trx
        .updateTable("app_settings")
        .set({ value: sql.ref("value") })
        .where("key", "=", key)
        .execute();
    }
    await trx
      .updateTable("download_clients")
      .set({ enabled: sql.ref("enabled") })
      .where("id", "=", id)
      .execute();
    const current = await downloadClientRetirementSnapshot(trx, id);
    if (current.revision !== expectedRevision)
      conflict(applicationMessage("apiMessage.client_or_control_state_changed_73870049a3"));
    if (!current.canDisable)
      conflict(
        applicationMessage("apiMessage.client_cannot_be_disabled_wait_c2cb1f8751", { apiValue0: `${current.blockReason}` })
      );
    if (!current.enabled) return { disabled: true, clientId: id };
    await trx
      .updateTable("download_clients")
      .set({ enabled: 0, updated_at: nowIso() })
      .where("id", "=", id)
      .execute();
    // Transactional audit only, with no event fan-out, adapter call, queue or filesystem effect.
    await new EventLog(trx).append("download_client.unused.disabled", {
      payload: { clientId: id, actorUserId },
      correlationId,
    });
    return { disabled: true, clientId: id };
  });
}

import { nowIso, type Db } from "@mediarr/database";
import { HOLD_GRABS_SETTING, probeClient } from "@mediarr/acquisition";
import { toClientConfig, type AdapterRegistry, type SecretCipher } from "@mediarr/download-clients";
import { isAdultRef, isPrivateCorrelation } from "./adultScope.js";

/**
 * FE082 — read model and scheduled release for grabs held while a download client was down.
 * Release never replays the held release: it queues the normal durable `acquire.search` for the
 * item, so the current decision, blocklist, wanted-state and mode guard decide again. The job is
 * an ACQUISITION job and is refused under Observe / deny-all by the engine like every other.
 */
export async function readHeldGrabs(db: Db) {
  const enabled = (await db.selectFrom("app_settings").select("value").where("key", "=", HOLD_GRABS_SETTING).executeTakeFirst())?.value === "1";
  const rows = await db
    .selectFrom("held_grabs as h")
    .leftJoin("download_clients as c", "c.id", "h.download_client_id")
    .select(["h.id", "h.resource_ref", "h.release_title", "h.download_client_id", "h.correlation_id", "h.held_at", "c.name as client_name"])
    .where("h.status", "=", "held")
    .orderBy("h.held_at", "desc")
    .limit(200)
    .execute();
  const held = [];
  for (const row of rows) {
    // privately scoped items are never listed in the shared queue view
    if (isAdultRef(row.resource_ref) || (await isPrivateCorrelation(db, row.correlation_id))) continue;
    held.push({ id: row.id, title: row.release_title, resourceRef: row.resource_ref, clientId: row.download_client_id, clientName: row.client_name ?? null, heldAt: row.held_at });
  }
  return { enabled, held };
}

export interface HeldGrabReleaseDeps {
  registry: AdapterRegistry;
  cipher?: SecretCipher | undefined;
  /** Mode guard for the acquisition this release starts; false = leave the rows held. */
  allowed: () => Promise<boolean>;
  enqueueSearch: (resourceRef: string, representationSlot: string | null, correlationId: string) => Promise<string>;
}

/** One pass: for each client with held rows that now answers, queue a fresh search per held item. */
export async function releaseHeldGrabs(db: Db, deps: HeldGrabReleaseDeps): Promise<{ released: number; stillHeld: number }> {
  const rows = await db.selectFrom("held_grabs").selectAll().where("status", "=", "held").orderBy("held_at").limit(500).execute();
  if (!rows.length) return { released: 0, stillHeld: 0 };
  if (!(await deps.allowed())) return { released: 0, stillHeld: rows.length };
  let released = 0;
  const byClient = new Map<string, typeof rows>();
  for (const row of rows) byClient.set(row.download_client_id, [...(byClient.get(row.download_client_id) ?? []), row]);
  for (const [clientId, held] of byClient) {
    const client = await db.selectFrom("download_clients").selectAll().where("id", "=", clientId).executeTakeFirst();
    // a removed or disabled client: the item still gets a fresh search (routing picks a live client)
    let up = !client || client.enabled !== 1;
    if (!up && client) {
      try {
        up = await probeClient(deps.registry.get(client.kind), toClientConfig(client, deps.cipher));
      } catch {
        up = false;
      }
    }
    if (!up) continue;
    const seen = new Set<string>();
    for (const row of held) {
      const key = `${row.resource_ref}\u0000${row.representation_slot ?? ""}`;
      let jobId: string | null = null;
      if (!seen.has(key)) {
        seen.add(key);
        jobId = await deps.enqueueSearch(row.resource_ref, row.representation_slot, row.correlation_id);
      }
      const updated = await db
        .updateTable("held_grabs")
        .set({ status: "released", released_at: nowIso(), search_job_id: jobId })
        .where("id", "=", row.id)
        .where("status", "=", "held")
        .executeTakeFirst();
      released += Number(updated.numUpdatedRows ?? 0n);
    }
  }
  return { released, stillHeld: rows.length - released };
}

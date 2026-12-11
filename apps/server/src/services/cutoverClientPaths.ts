import type { Db } from "@mediarr/database";
import type { ClientPathValidation } from "./clientPathValidation.js";
import { assessDownloadQueueEvidence, readDownloadQueueEvidence } from "./downloadReadiness.js";

export interface EnabledClient {
  id: string;
  name: string;
  kind: string;
  configuredAt: string;
}

/** A validation that does not answer in time is unknown, never a pass. */
const CLIENT_CHECK_TIMEOUT_MS = 20_000;
const MAX_CLIENTS = 20;

async function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export type CutoverPathValidator = (client: EnabledClient) => Promise<ClientPathValidation>;

export async function readCutoverClientPaths(
  db: Db,
  validateClient: CutoverPathValidator,
  now: number = Date.now()
) {
  const clients = await db
    .selectFrom("download_clients")
    .select(["id", "name", "kind", "updated_at as configuredAt"])
    .where("enabled", "=", 1)
    .orderBy("name")
    .orderBy("id")
    .limit(MAX_CLIENTS + 1)
    .execute();
  const checked = await Promise.all(
    clients.slice(0, MAX_CLIENTS).map(async (client) => {
      try {
        const result = await within(validateClient(client), CLIENT_CHECK_TIMEOUT_MS);
        if (result.verdict === "no_evidence" && result.completeInventory === true &&
            result.jobsInspected === 0 && result.observed.length === 0 && !result.observedTruncated &&
            !result.mappingListRejected && result.mappings.length > 0 && result.mappings.every((mapping) => mapping.local === "ok")) {
          const evidence = await readDownloadQueueEvidence(db, [client.id]);
          const current = evidence.clients[0];
          if (current && current.configuredAt === client.configuredAt && current.job_count === 0) {
            const queue = assessDownloadQueueEvidence(current, evidence.observed, now);
            if (queue.healthy && queue.complete)
              return { id: client.id, name: client.name, verdict: "ok" as const,
                summary: "Fresh authenticated inventory reports an empty queue and all configured mappings are readable." };
          }
        }
        return { id: client.id, name: client.name, verdict: result.verdict, summary: result.summary };
      } catch {
        return { id: client.id, name: client.name, verdict: "unreachable" as const, summary: null };
      }
    })
  );
  const truncated = clients.length > MAX_CLIENTS;
  return {
    clients,
    checked,
    truncated,
    checkedAt: Date.now(),
    ready: clients.length > 0 && !truncated && checked.every((client) => client.verdict === "ok"),
  };
}

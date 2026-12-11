import { sql, type Kysely } from "kysely";
import type { Database } from "./types.js";

/**
 * FE075: tally one health check of a connection into its UTC hour. Best effort: a failure to tally
 * never breaks the check that produced it. Only counts are stored (no error text, URL or secret).
 * Rows older than 31 days are pruned at most once an hour per process.
 */
export type ConnectionHealthKind = "download-client" | "integration" | "metadata";

export const connectionHealthHour = (at: Date) => at.toISOString().slice(0, 13);

const KEEP_DAYS = 31;
let lastPrune = 0;

export async function recordConnectionCheck(
  db: Kysely<Database>,
  kind: ConnectionHealthKind,
  refId: string,
  ok: boolean,
  at = new Date()
): Promise<void> {
  try {
    const hour = connectionHealthHour(at);
    await db
      .insertInto("connection_health_samples")
      .values({ kind, ref_id: refId, hour, ok_count: ok ? 1 : 0, fail_count: ok ? 0 : 1 })
      .onConflict((conflict) =>
        conflict.columns(["kind", "ref_id", "hour"]).doUpdateSet({
          ok_count: ok ? sql<number>`connection_health_samples.ok_count + 1` : sql<number>`connection_health_samples.ok_count`,
          fail_count: ok ? sql<number>`connection_health_samples.fail_count` : sql<number>`connection_health_samples.fail_count + 1`,
        })
      )
      .execute();
    if (at.getTime() - lastPrune > 3_600_000) {
      lastPrune = at.getTime();
      await db
        .deleteFrom("connection_health_samples")
        .where("hour", "<", connectionHealthHour(new Date(at.getTime() - KEEP_DAYS * 86_400_000)))
        .execute();
    }
  } catch {
    // diagnostics only
  }
}

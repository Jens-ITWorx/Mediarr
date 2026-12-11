import { connectionHealthHour, type ConnectionHealthKind, type Db } from "@mediarr/database";

/**
 * FE075: hourly tally of connection health checks (download clients, integrations, metadata
 * providers) and the 30-day strip System shows. Recording is best effort: a failure to tally never
 * breaks the check that produced it. Only counts are stored.
 */

export type ConnectionKind = ConnectionHealthKind;
export const HISTORY_DAYS = 30;

export type DayState = "ok" | "mixed" | "failed" | "none";

export interface HistoryDay {
  day: string;
  okHours: number;
  failedHours: number;
  state: DayState;
}

/**
 * One day of a connection: an hour counts as failed when any check in it failed, as working when all
 * checks in it succeeded; hours without a check are not counted either way.
 */
export function summarizeDays(
  samples: readonly { hour: string; ok_count: number; fail_count: number }[],
  now: Date,
  days = HISTORY_DAYS
): HistoryDay[] {
  const byDay = new Map<string, { ok: number; failed: number }>();
  for (const sample of samples) {
    const day = sample.hour.slice(0, 10);
    const entry = byDay.get(day) ?? { ok: 0, failed: 0 };
    if (Number(sample.fail_count) > 0) entry.failed++;
    else if (Number(sample.ok_count) > 0) entry.ok++;
    byDay.set(day, entry);
  }
  const out: HistoryDay[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10);
    const entry = byDay.get(day) ?? { ok: 0, failed: 0 };
    out.push({
      day,
      okHours: entry.ok,
      failedHours: entry.failed,
      state: entry.ok + entry.failed === 0 ? "none" : entry.failed === 0 ? "ok" : entry.ok === 0 ? "failed" : "mixed",
    });
  }
  return out;
}

export interface ConnectionHistory {
  kind: ConnectionKind;
  id: string;
  name: string;
  days: HistoryDay[];
}

export async function connectionHealthHistory(db: Db, now = new Date()) {
  const since = connectionHealthHour(new Date(now.getTime() - HISTORY_DAYS * 86_400_000));
  const samples = await db
    .selectFrom("connection_health_samples")
    .select(["kind", "ref_id", "hour", "ok_count", "fail_count"])
    .where("hour", ">=", since)
    .execute();
  const clients = await db.selectFrom("download_clients").select(["id", "name"]).execute();
  const integrations = await db.selectFrom("integrations").select(["id", "name"]).execute();
  const providers = await db.selectFrom("metadata_provider_health").select(["provider"]).execute();
  const connections: { kind: ConnectionKind; id: string; name: string }[] = [
    ...clients.map((row) => ({ kind: "download-client" as const, id: row.id, name: row.name })),
    ...integrations.map((row) => ({ kind: "integration" as const, id: row.id, name: row.name })),
    ...providers.map((row) => ({ kind: "metadata" as const, id: row.provider, name: row.provider })),
  ];
  return {
    version: 1 as const,
    days: HISTORY_DAYS,
    connections: connections.map(
      (connection): ConnectionHistory => ({
        ...connection,
        days: summarizeDays(
          samples.filter((sample) => sample.kind === connection.kind && sample.ref_id === connection.id),
          now
        ),
      })
    ),
  };
}

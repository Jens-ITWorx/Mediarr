import { type Db } from "@mediarr/database";
const keyFor = (indexerId: string) => `indexer.retry-after.${indexerId}`;

/** Separate from health streaks: a provider's deadline survives probes, other successes and restart. */
export async function indexerRetryUntil(db: Db, indexerId: string): Promise<string | null> {
  return (await indexerRetryUntilMap(db, [indexerId])).get(indexerId) ?? null;
}
export async function recordIndexerRetryAfter(
  db: Db,
  indexerId: string,
  seconds: number | undefined
): Promise<void> {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return;
  const at = Date.now() + seconds * 1000;
  if (!Number.isFinite(at) || at > 8.64e15) return;
  const until = new Date(at).toISOString();
  await db
    .insertInto("app_settings")
    .values({ key: keyFor(indexerId), value: until, updated_at: new Date().toISOString() })
    .onConflict((conflict) =>
      conflict
        .column("key")
        .doUpdateSet({ value: until, updated_at: new Date().toISOString() })
        .where("app_settings.value", "<", until)
    )
    .execute();
}

export async function indexerRetryUntilMap(db: Db, ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const rows = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where("key", "in", ids.map(keyFor))
    .execute();
  for (const row of rows)
    if (Number.isFinite(Date.parse(row.value)) && Date.parse(row.value) > Date.now())
      out.set(row.key.slice("indexer.retry-after.".length), row.value);
  return out;
}

import { nowIso, sql, type Db } from "@mediarr/database";
import type { ExtractorProvider } from "@mediarr/creator";

/**
 * Livestream lifecycle (master TODO 346/347): upcoming → live → final VOD. Streams are not
 * downloaded mid-stream; each pass re-probes a bounded number of waiting streams and hands an ended
 * one to the normal creator.acquire job. A stream still not finished after GIVE_UP_DAYS is left
 * for review instead of being probed forever.
 */
export const LIVE_STATES = new Set(["is_upcoming", "is_live"]);
/** post_live: the stream ended but the VOD is still processing (often partial); keep waiting. */
const WAITING_STATES = new Set(["is_upcoming", "is_live", "post_live"]);
const BATCH = 20;
const GIVE_UP_DAYS = 14;

export async function recordPendingVod(
  db: Db,
  mediaId: string,
  representation: string,
  sourceId: string | null
) {
  await db
    .insertInto("creator_pending_vods")
    .values({
      media_identity_id: mediaId,
      representation,
      source_id: sourceId,
      created_at: nowIso(),
      last_checked_at: null,
      gave_up_at: null,
    })
    .onConflict((conflict) => conflict.column("media_identity_id").doNothing())
    .execute();
}

export async function sweepPendingVods(deps: {
  db: Db;
  extractor: Pick<ExtractorProvider, "probe">;
  enqueueAcquire: (mediaId: string, representation: string) => Promise<void>;
  now?: Date;
}) {
  const now = deps.now ?? new Date();
  const pending = await deps.db
    .selectFrom("creator_pending_vods as p")
    .innerJoin("creator_media as m", "m.identity_id", "p.media_identity_id")
    .select([
      "p.media_identity_id",
      "p.representation",
      "p.created_at",
      "p.checks",
      "m.url",
      "m.file_asset_id",
    ])
    .where("p.gave_up_at", "is", null)
    // Never-checked streams first on every dialect (PostgreSQL sorts NULLs last).
    .orderBy(sql`coalesce(p.last_checked_at, '')`)
    .orderBy("p.created_at")
    .limit(BATCH)
    .execute();
  let acquired = 0;
  let waiting = 0;
  let gaveUp = 0;
  for (const row of pending) {
    if (row.file_asset_id) {
      // already acquired (for example recorded while live): nothing left to wait for
      await deps.db
        .deleteFrom("creator_pending_vods")
        .where("media_identity_id", "=", row.media_identity_id)
        .execute();
      continue;
    }
    const checkedAt = nowIso();
    const metadata = await deps.extractor.probe(row.url).catch(() => null);
    if (metadata && !WAITING_STATES.has(metadata.liveStatus ?? "")) {
      // Enqueue first: a crash after this leaves a harmless pending row (re-probed), never a lost VOD.
      await deps.enqueueAcquire(row.media_identity_id, row.representation);
      await deps.db
        .updateTable("creator_media")
        .set({
          live_status: metadata.liveStatus ?? null,
          duration_seconds: metadata.durationSeconds,
          updated_at: checkedAt,
        })
        .where("identity_id", "=", row.media_identity_id)
        .execute();
      await deps.db
        .deleteFrom("creator_pending_vods")
        .where("media_identity_id", "=", row.media_identity_id)
        .execute();
      acquired++;
      continue;
    }
    const expired = now.getTime() - Date.parse(row.created_at) > GIVE_UP_DAYS * 86_400_000;
    await deps.db
      .updateTable("creator_pending_vods")
      .set({
        last_checked_at: checkedAt,
        checks: Number(row.checks) + 1,
        ...(expired ? { gave_up_at: checkedAt } : {}),
      })
      .where("media_identity_id", "=", row.media_identity_id)
      .execute();
    if (expired) gaveUp++;
    else waiting++;
  }
  return { acquired, waiting, gaveUp };
}

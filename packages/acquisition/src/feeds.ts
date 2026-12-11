import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { RawRelease } from "@mediarr/indexers";

/**
 * Durable feed catch-up (M32). Makes indexer/RSS ingestion restart-safe and gap-aware: a per-feed
 * cursor + a durable seen-ledger (canonical candidate key) so overlapping pages, multiple indexers and
 * feed+push never acquire twice, and a bounded downtime catch-up that processes everything new since
 * the cursor (up to a limit) and flags an unrecoverable gap when older items have rolled off the page.
 * Never hammers a provider to fill an unlimited historical gap.
 */

/** Canonical candidate identity: infohash → guid → normalized title. Stable across ingestion paths. */
export function candidateKey(r: {
  infohash?: string | null;
  guid?: string | null;
  title: string;
}): string {
  if (r.infohash) return `ih:${r.infohash.toLowerCase()}`;
  if (r.guid) return `guid:${r.guid}`;
  return `title:${r.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()}`;
}

export interface CatchupResult {
  processed: RawRelease[];
  totalNew: number;
  gapDetected: boolean;
  remaining: number;
}

export class FeedCatchup {
  constructor(private readonly db: Db) {}

  async cursor(feedId: string) {
    return this.db
      .selectFrom("feed_cursors")
      .selectAll()
      .where("id", "=", feedId)
      .executeTakeFirst();
  }

  async isSeen(feedId: string, key: string): Promise<boolean> {
    return Boolean(
      await this.db
        .selectFrom("feed_seen")
        .select("candidate_key")
        .where("feed_id", "=", feedId)
        .where("candidate_key", "=", key)
        .executeTakeFirst()
    );
  }

  /**
   * Process a feed page (newest-first) idempotently. Returns the NEW items to act on (bounded by
   * `maxItems`), whether an unrecoverable gap was detected, and how many new items remain for the next
   * pass. Re-running with the same page returns nothing new (idempotent replay).
   */
  async process(
    feedId: string,
    items: RawRelease[],
    opts: { maxItems?: number; deferAcknowledgement?: boolean } = {}
  ): Promise<CatchupResult> {
    const maxItems = opts.maxItems ?? 100;
    const existing = await this.cursor(feedId);
    const lastSeen = existing?.last_seen_key ?? null;

    // gap: the cursor's last-seen item is no longer on the page → items between it and the page's
    // oldest have rolled off and cannot be recovered from this provider.
    const keys = items.map((r) => candidateKey(r));
    const gapDetected = lastSeen != null && items.length > 0 && !keys.includes(lastSeen);

    const newItems: RawRelease[] = [];
    for (let i = 0; i < items.length; i++) {
      const key = keys[i]!;
      if (await this.isSeen(feedId, key)) continue;
      newItems.push(items[i]!);
    }
    const toProcess = newItems.slice(0, maxItems);
    const now = nowIso();
    for (const r of opts.deferAcknowledgement ? [] : toProcess) {
      await this.db
        .insertInto("feed_seen")
        .values({ feed_id: feedId, candidate_key: candidateKey(r), first_seen_at: now })
        .onConflict((oc) => oc.columns(["feed_id", "candidate_key"]).doNothing())
        .execute();
    }

    const newestKey = keys[0] ?? lastSeen;
    const newestPub = items[0]?.publishDate ?? existing?.last_pub_at ?? null;
    const remaining = Math.max(0, newItems.length - toProcess.length);
    const catchup = remaining > 0 ? JSON.stringify({ remaining }) : null;
    await this.db
      .insertInto("feed_cursors")
      .values({
        id: feedId,
        last_seen_key: newestKey,
        last_pub_at: newestPub,
        last_poll_at: now,
        last_success_at: now,
        gap_detected: gapDetected ? 1 : 0,
        catchup_state: catchup,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc
          .column("id")
          .doUpdateSet({
            last_seen_key: newestKey,
            last_pub_at: newestPub,
            last_poll_at: now,
            last_success_at: now,
            gap_detected: gapDetected ? 1 : 0,
            catchup_state: catchup,
            updated_at: now,
          })
      )
      .execute();

    return { processed: toProcess, totalNew: newItems.length, gapDetected, remaining };
  }

  /** Commit seen only after a durable intent or completed handling. Replays are harmless. */
  async acknowledge(feedId: string, release: RawRelease): Promise<void> {
    await this.db
      .insertInto("feed_seen")
      .values({ feed_id: feedId, candidate_key: candidateKey(release), first_seen_at: nowIso() })
      .onConflict((oc) => oc.columns(["feed_id", "candidate_key"]).doNothing())
      .execute();
  }

  /** Whether a candidate has already been acquired (a grab exists) — cross-path dedupe. */
  async alreadyAcquired(key: string): Promise<boolean> {
    // grabs carry the release title/guid; match on the normalized identity we stored as seen anywhere
    const anySeen = await this.db
      .selectFrom("feed_seen")
      .select("candidate_key")
      .where("candidate_key", "=", key)
      .executeTakeFirst();
    return Boolean(anySeen);
  }
}

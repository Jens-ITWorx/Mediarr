import type { Db } from "@mediarr/database";
import type { CreatorSourcePolicy } from "@mediarr/creator";
import type { MediaDeleteResult } from "./commands.js";

/**
 * Creator (YouTube & co.) retention (master TODO 334). A subscription's policy may keep only its
 * newest N downloaded items and/or the items published in the last N days. An item is removed only
 * when EVERY live subscription holding it has a retention rule that releases it — a subscription
 * without retention keeps everything it holds. Removal is the reviewed "delete file, stop
 * monitoring" command: journaled recycle plus a tombstone, so polling never re-downloads it.
 */
const BATCH = 50;

type Rules = { keepLatest: number | null; maxAgeDays: number | null };

function rulesOf(policy: string): Rules | null {
  try {
    const retention = (JSON.parse(policy) as CreatorSourcePolicy).retention;
    if (!retention) return null;
    const keepLatest =
      Number.isInteger(retention.keepLatest) && retention.keepLatest! > 0
        ? retention.keepLatest
        : null;
    const maxAgeDays =
      Number.isInteger(retention.maxAgeDays) && retention.maxAgeDays! > 0
        ? retention.maxAgeDays
        : null;
    return keepLatest === null && maxAgeDays === null ? null : { keepLatest, maxAgeDays };
  } catch {
    return null; // an unreadable policy keeps everything
  }
}

export async function sweepCreatorRetention(deps: {
  db: Db;
  recycleStopMonitoring: (
    mediaId: string,
    title: string,
    fileId: string
  ) => Promise<MediaDeleteResult>;
  now?: Date;
}): Promise<{ candidates: number; removed: number; reconciliation: number }> {
  const now = deps.now ?? new Date();
  const sources = await deps.db
    .selectFrom("monitorable_sources")
    .select(["id", "policy"])
    .where("provider", "=", "creator-extractor")
    .execute();
  const rules = new Map<string, Rules | null>(sources.map((s) => [s.id, rulesOf(s.policy)]));
  const report = { candidates: 0, removed: 0, reconciliation: 0 };
  const retained = [...rules].filter(([, r]) => r !== null).map(([id]) => id);
  if (retained.length === 0) return report;

  const rows = await deps.db
    .selectFrom("creator_source_memberships as mm")
    .innerJoin("creator_media as m", "m.identity_id", "mm.media_identity_id")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select([
      "mm.source_id as sourceId",
      "m.identity_id as mediaId",
      "m.title",
      "m.published_at as publishedAt",
      "f.id as fileId",
    ])
    .where("mm.removed_at", "is", null)
    .where("f.missing_since", "is", null)
    .execute();

  // per source: its downloaded members, newest first (an unknown date counts as newest)
  const bySource = new Map<string, typeof rows>();
  for (const row of rows) bySource.set(row.sourceId, [...(bySource.get(row.sourceId) ?? []), row]);
  const released = new Map<string, Set<string>>(); // mediaId → sources that release it
  const holders = new Map<string, Set<string>>(); // mediaId → every live source holding it
  for (const [sourceId, members] of bySource) {
    const rule = rules.get(sourceId) ?? null;
    members.sort((a, b) => (b.publishedAt ?? "￿").localeCompare(a.publishedAt ?? "￿"));
    members.forEach((member, index) => {
      holders.set(member.mediaId, (holders.get(member.mediaId) ?? new Set()).add(sourceId));
      if (!rule) return;
      const beyondCount = rule.keepLatest !== null && index >= rule.keepLatest;
      const tooOld =
        rule.maxAgeDays !== null &&
        member.publishedAt !== null &&
        now.getTime() - Date.parse(member.publishedAt) > rule.maxAgeDays * 86_400_000;
      if (beyondCount || tooOld)
        released.set(member.mediaId, (released.get(member.mediaId) ?? new Set()).add(sourceId));
    });
  }

  const files = new Map(rows.map((row) => [row.mediaId, row]));
  for (const [mediaId, by] of released) {
    if (report.candidates >= BATCH) break;
    const holding = holders.get(mediaId)!;
    if ([...holding].some((sourceId) => !by.has(sourceId))) continue; // another subscription keeps it
    report.candidates++;
    const row = files.get(mediaId)!;
    const result = await deps
      .recycleStopMonitoring(mediaId, row.title, row.fileId)
      .catch(() => null);
    if (result?.status === "removed") report.removed++;
    else report.reconciliation++;
  }
  return report;
}

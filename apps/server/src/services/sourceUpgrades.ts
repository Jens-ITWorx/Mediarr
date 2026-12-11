import { nowIso, type Db } from "@mediarr/database";
import { CREATOR_REPRESENTATIONS, type ExtractorProvider } from "@mediarr/creator";
import type { MediaDeleteResult } from "./commands.js";

/**
 * Monitoring with upgrades (master TODO 15/16). A source's policy says `upgrades: "off"` (the default:
 * an acquired item is kept as it is) or `"on"`:
 *  - creator subscriptions re-probe recently published items for a better resolution than the file
 *    holds (within the representation's cap) and, when one exists, run the reviewed "delete file,
 *    keep monitoring" path, which recycles through the journal and re-queues the acquisition;
 *  - podcast feeds take a detected revised enclosure automatically instead of leaving it for review.
 * Both reuse the guarded deletion commands; nothing here touches files directly.
 */
const RECENT_DAYS = 30;
const RECHECK_HOURS = 24;
const CREATOR_BATCH = 10;
const PODCAST_BATCH = 10;

/** an unreadable policy means "no upgrades" for that source; it never aborts the sweep */
function readPolicy(raw: string): Record<string, unknown> {
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export async function sweepCreatorUpgrades(deps: {
  db: Db;
  extractor: Pick<ExtractorProvider, "probe">;
  recycleKeepMonitoring: (mediaId: string, title: string) => Promise<MediaDeleteResult>;
  now?: Date;
}): Promise<{ checked: number; upgraded: number }> {
  const now = deps.now ?? new Date();
  const sources = await deps.db
    .selectFrom("monitorable_sources")
    .select(["id", "policy"])
    .where("provider", "=", "creator-extractor")
    .execute();
  const upgradeSources = new Map<string, string>();
  for (const source of sources) {
    const policy = readPolicy(source.policy) as {
      upgrades?: string;
      representationProfileId?: string;
    };
    if (policy.upgrades === "on")
      upgradeSources.set(source.id, policy.representationProfileId ?? "archive");
  }
  if (upgradeSources.size === 0) return { checked: 0, upgraded: 0 };
  const since = new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString();
  const recheck = new Date(now.getTime() - RECHECK_HOURS * 3_600_000).toISOString();
  const rows = await deps.db
    .selectFrom("creator_source_memberships as mm")
    .innerJoin("creator_media as m", "m.identity_id", "mm.media_identity_id")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .leftJoin("creator_upgrade_checks as c", "c.media_identity_id", "m.identity_id")
    .select([
      "m.identity_id as mediaId",
      "m.title",
      "m.url",
      "mm.source_id as sourceId",
      "f.media_info as mediaInfo",
      "c.outcome as lastOutcome",
      "c.current_height as lastCurrent",
      "c.best_height as lastBest",
    ])
    .where("mm.source_id", "in", [...upgradeSources.keys()])
    .where("mm.removed_at", "is", null)
    .where("f.missing_since", "is", null)
    .where("m.published_at", ">=", since)
    // an upgrade that brought no gain is never retried (no download loop)
    .where((eb) => eb.or([eb("c.outcome", "is", null), eb("c.outcome", "!=", "stalled")]))
    .where((eb) => eb.or([eb("c.checked_at", "is", null), eb("c.checked_at", "<", recheck)]))
    .orderBy("m.published_at", "desc")
    .limit(CREATOR_BATCH)
    .execute();
  let checked = 0;
  let upgraded = 0;
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.mediaId)) continue;
    seen.add(row.mediaId);
    const representation = CREATOR_REPRESENTATIONS[upgradeSources.get(row.sourceId) ?? "archive"];
    const record = async (outcome: string, current: number | null, best: number | null) =>
      deps.db
        .insertInto("creator_upgrade_checks")
        .values({
          media_identity_id: row.mediaId,
          checked_at: nowIso(),
          current_height: current,
          best_height: best,
          outcome,
        })
        .onConflict((conflict) =>
          conflict.column("media_identity_id").doUpdateSet({
            checked_at: nowIso(),
            current_height: current,
            best_height: best,
            outcome,
          })
        )
        .execute();
    if (!representation || representation.audioOnly) {
      await record("audio-only", null, null);
      continue;
    }
    const info = row.mediaInfo
      ? (JSON.parse(row.mediaInfo) as { video?: { height?: number | null } | null })
      : null;
    const current = info?.video?.height ?? null;
    // Without Media Truth for the file there is nothing to compare against: wait for analysis.
    if (!current) {
      await record("not-analyzed", null, null);
      continue;
    }
    checked++;
    const metadata = await deps.extractor.probe(row.url).catch(() => null);
    if (!metadata) {
      await record("probe-failed", current, null);
      continue;
    }
    const cap = representation.maxHeight ?? Number.POSITIVE_INFINITY;
    const best = Math.max(
      0,
      ...metadata.formats
        .filter(
          (format) => !format.audioOnly && typeof format.height === "number" && format.height <= cap
        )
        .map((format) => format.height as number)
    );
    if (
      best > current &&
      row.lastOutcome === "upgrading" &&
      Number(row.lastBest) === best &&
      current <= Number(row.lastCurrent)
    ) {
      // the previous upgrade fetched no better file than before: stop here
      await record("stalled", current, best);
      continue;
    }
    if (best > current) {
      const result = await deps.recycleKeepMonitoring(row.mediaId, row.title);
      await record(
        result.status === "removed" ? "upgrading" : `kept:${result.status}`,
        current,
        best
      );
      if (result.status === "removed") upgraded++;
    } else await record("current", current, best || null);
  }
  return { checked, upgraded };
}

export async function sweepPodcastUpgrades(deps: {
  db: Db;
  replaceWithRevision: (showId: string, episodeId: string) => Promise<boolean>;
}): Promise<{ replaced: number }> {
  const sources = await deps.db
    .selectFrom("monitorable_sources")
    .select(["identity_ref", "policy"])
    .where("kind", "=", "podcast")
    .execute();
  const shows = sources
    .filter(
      (source) =>
        source.identity_ref &&
        (readPolicy(source.policy) as { upgrades?: string }).upgrades === "on"
    )
    .map((source) => source.identity_ref!);
  if (shows.length === 0) return { replaced: 0 };
  const episodes = await deps.db
    .selectFrom("podcast_episodes")
    .select(["identity_id", "show_identity_id"])
    .where("show_identity_id", "in", shows)
    .where("revision_detected_at", "is not", null)
    .where("file_asset_id", "is not", null)
    .orderBy("revision_detected_at")
    .limit(PODCAST_BATCH)
    .execute();
  let replaced = 0;
  for (const episode of episodes)
    if (await deps.replaceWithRevision(episode.show_identity_id, episode.identity_id)) replaced++;
  return { replaced };
}

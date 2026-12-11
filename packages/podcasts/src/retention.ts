import type { Db } from "@mediarr/database";

/**
 * The application layer owns the destructive transition: journal planning/execution, the
 * episode↔file Media Truth update and the deliberate-deletion tombstone. Retention only chooses
 * candidates and records reconciliation when that operation cannot complete.
 */
export interface PodcastRetentionDeleter {
  remove(input: {
    episodeIdentityId: string;
    file: { id: string; path: string };
    title: string;
    reason: string;
  }): Promise<{ status: "removed" | "reconciliation_required"; reason?: string | null }>;
}

/**
 * Podcast retention: keep the newest N IMPORTED episodes of a show and/or remove episodes past a
 * maximum age (optionally only listened ones; favorites never); selected episode files are handed
 * to the application-owned guarded remover (soft-delete, reversible — never a hard delete) and
 * unlinked only when that remover completes. This keeps candidate selection separate from deletion.
 */
export interface RetentionRules {
  /** keep the newest N imported episodes; older ones are candidates */
  keepRecent: number | null;
  /** episodes published more than this many days ago are candidates */
  maxAgeDays: number | null;
  /** when true, only listened episodes are ever candidates */
  listenedOnly: boolean;
  /** FE091: an episode listened to at least this many days ago is a candidate; null = off */
  listenedDays?: number | null;
}

export interface RetentionEpisode {
  episodeIdentityId: string;
  title: string;
  publishedAt: string | null;
  favorite: boolean;
  listenedAt: string | null;
  /** when the episode's file entered the library */
  importedAt?: string | null;
  /** OM077: recorded size, so a preview can say how much space a rule frees; null when unknown. */
  file: { id: string; path: string; sizeBytes?: number | null };
}

export type RetentionReason = "beyond_keep_recent" | "older_than_max_age" | "listened_days_ago";

/**
 * Pure candidate selection. Favorites are never candidates. An episode is a candidate when it is
 * beyond the newest N imported episodes or older than the maximum age, and (with listened-only)
 * only when it has been listened to. An unknown publish date is never "too old". With no count
 * or age rule nothing is selected.
 */
export function selectRetentionCandidates(
  episodes: RetentionEpisode[],
  rules: RetentionRules,
  now = Date.now()
): (RetentionEpisode & { reasons: RetentionReason[] })[] {
  const keepRecent = rules.keepRecent != null && rules.keepRecent > 0 ? rules.keepRecent : null;
  const maxAgeDays = rules.maxAgeDays != null && rules.maxAgeDays > 0 ? rules.maxAgeDays : null;
  const listenedDays = rules.listenedDays != null && rules.listenedDays > 0 ? rules.listenedDays : null;
  if (keepRecent === null && maxAgeDays === null && listenedDays === null) return [];
  // An unknown publish date sorts as newest: it is kept by the count rule and never too old.
  const newestFirst = [...episodes].sort((a, b) =>
    a.publishedAt === null
      ? b.publishedAt === null
        ? 0
        : -1
      : b.publishedAt === null
        ? 1
        : b.publishedAt.localeCompare(a.publishedAt)
  );
  const cutoff = maxAgeDays === null ? null : now - maxAgeDays * 86_400_000;
  return newestFirst.flatMap((episode, index) => {
    if (episode.favorite) return [];
    if (rules.listenedOnly && !episode.listenedAt) return [];
    const reasons: RetentionReason[] = [];
    if (keepRecent !== null && index >= keepRecent) reasons.push("beyond_keep_recent");
    // Age counts from the later of publication and import, so an old episode the operator just
    // downloaded (manually or by backfill) is kept for the full window, not recycled at once.
    const published = episode.publishedAt ? Date.parse(episode.publishedAt) : Number.NaN;
    const imported = episode.importedAt ? Date.parse(episode.importedAt) : Number.NaN;
    const reference = Math.max(published, Number.isFinite(imported) ? imported : -Infinity);
    if (cutoff !== null && Number.isFinite(published) && reference < cutoff)
      reasons.push("older_than_max_age");
    // FE091: listened long enough ago (an unreadable listened time never counts)
    const listened = episode.listenedAt ? Date.parse(episode.listenedAt) : Number.NaN;
    if (listenedDays !== null && Number.isFinite(listened) && now - listened >= listenedDays * 86_400_000)
      reasons.push("listened_days_ago");
    return reasons.length ? [{ ...episode, reasons }] : [];
  });
}

/** The current rules and imported episodes of a show (read-only). */
export async function readRetentionInputs(
  db: Db,
  showIdentityId: string,
  keepRecentOverride?: number | null
): Promise<{ rules: RetentionRules; episodes: RetentionEpisode[] }> {
  const show = await db
    .selectFrom("podcast_shows")
    .select(["retention_keep_recent", "retention_max_age_days", "retention_listened_only", "retention_listened_days"])
    .where("identity_id", "=", showIdentityId)
    .executeTakeFirst();
  const rows = await db
    .selectFrom("podcast_episodes")
    .innerJoin("file_assets", "file_assets.id", "podcast_episodes.file_asset_id")
    .select([
      "podcast_episodes.identity_id as epId",
      "podcast_episodes.title as title",
      "podcast_episodes.published_at as publishedAt",
      "podcast_episodes.favorite as favorite",
      "podcast_episodes.listened_at as listenedAt",
      "file_assets.id as fileId",
      "file_assets.path as path",
      "file_assets.created_at as importedAt",
      "file_assets.size_bytes as sizeBytes",
    ])
    .where("podcast_episodes.show_identity_id", "=", showIdentityId)
    .where("podcast_episodes.file_asset_id", "is not", null)
    .execute();
  return {
    rules: {
      // an effective policy value (M27 read-through) wins over the per-show default when provided
      keepRecent: keepRecentOverride ?? show?.retention_keep_recent ?? null,
      maxAgeDays: show?.retention_max_age_days ?? null,
      listenedOnly: show?.retention_listened_only === 1,
      listenedDays: show?.retention_listened_days ?? null,
    },
    episodes: rows.map((row) => ({
      episodeIdentityId: row.epId,
      title: row.title,
      publishedAt: row.publishedAt,
      favorite: Number(row.favorite) === 1,
      listenedAt: row.listenedAt,
      importedAt: row.importedAt,
      file: {
        id: row.fileId,
        path: row.path,
        sizeBytes: row.sizeBytes === null || !Number.isFinite(Number(row.sizeBytes)) ? null : Number(row.sizeBytes),
      },
    })),
  };
}

export interface RetentionResult {
  showIdentityId: string;
  keepRecent: number | null;
  pruned: { episodeIdentityId: string; path: string }[];
  /** FS↔DB truth (R3): episodes whose file could NOT be recycled — kept in the DB, file left on disk. */
  reconciliationRequired: { episodeIdentityId: string; path: string; reason: string }[];
}

export async function applyPodcastRetention(
  db: Db,
  showIdentityId: string,
  deleter: PodcastRetentionDeleter,
  keepRecentOverride?: number | null
): Promise<RetentionResult> {
  const { rules, episodes } = await readRetentionInputs(db, showIdentityId, keepRecentOverride);
  const keepRecent = rules.keepRecent;
  const toPrune = selectRetentionCandidates(episodes, rules);
  const pruned: { episodeIdentityId: string; path: string }[] = [];
  const reconciliationRequired: { episodeIdentityId: string; path: string; reason: string }[] = [];
  for (const ep of toPrune) {
    // A favorite marked while this run was in progress is still protected.
    const current = await db
      .selectFrom("podcast_episodes")
      .select("favorite")
      .where("identity_id", "=", ep.episodeIdentityId)
      .executeTakeFirst();
    if (!current || Number(current.favorite) === 1) continue;
    const result = await deleter.remove({
      episodeIdentityId: ep.episodeIdentityId,
      file: ep.file,
      title: ep.title,
      reason:
        `podcast retention: ${ep.reasons.includes("older_than_max_age") ? `older than ${rules.maxAgeDays} days` : `keep newest ${keepRecent}`}` +
        (rules.listenedOnly ? " (listened)" : ""),
    });
    if (result.status !== "removed") {
      reconciliationRequired.push({
        episodeIdentityId: ep.episodeIdentityId,
        path: ep.file.path,
        reason: result.reason ?? "podcast retention deletion needs review",
      });
      continue; // file remains the truth; keep the episode→file link intact for a later retry
    }
    pruned.push({ episodeIdentityId: ep.episodeIdentityId, path: ep.file.path });
  }
  return { showIdentityId, keepRecent, pruned, reconciliationRequired };
}

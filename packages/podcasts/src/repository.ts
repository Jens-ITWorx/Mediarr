import type { Db } from "@mediarr/database";
import { nowIso, sql, isPostgresDb } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import { withPresentFileBinding, DeletionTargetConflict } from "@mediarr/storage";
import type { PodcastEpisodeExtras, PodcastFeedEpisode, PodcastShowExtras, PodcastShowMeta } from "./feed.js";

/**
 * Podcast shows + episodes on the identity graph (M38, extended for master TODO 106–123).
 * Episodes are keyed by (show, guid); rediscovery is an idempotent update. "Skipped" is an
 * unmonitored episode; "failed" is an episode whose last download attempt left an error and no file.
 */
export interface EpisodeRow {
  identityId: string;
  showIdentityId: string;
  guid: string;
  title: string;
  enclosureUrl: string | null;
  enclosureType: string | null;
  enclosureLength: number | null;
  publishedAt: string | null;
  durationSeconds: number | null;
  season: number | null;
  episode: number | null;
  episodeType: string | null;
  description: string | null;
  imageUrl: string | null;
  link: string | null;
  chaptersUrl: string | null;
  transcriptUrl: string | null;
  monitored: boolean;
  wanted: boolean;
  fileAssetId: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  extras: PodcastEpisodeExtras | null;
  favorite: boolean;
  listenedAt: string | null;
  /** The feed replaced the enclosure after this episode was downloaded; the file is the earlier one. */
  revision: { detectedAt: string; previousUrl: string | null; previousLength: number | null } | null;
}

/**
 * Whether a feed's enclosure is a different upload than the one downloaded. Hosts rotate tracking
 * prefixes and query strings on every fetch, so only the media file name and a material size
 * change (over 5%) count as a revision.
 */
export function enclosureRevised(
  before: { url: string | null; length: number | null },
  after: { url: string | null; length: number | null }
): boolean {
  const fileName = (url: string | null) => {
    if (!url) return null;
    try {
      return decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "").toLowerCase() || null;
    } catch {
      return null;
    }
  };
  const a = fileName(before.url);
  const b = fileName(after.url);
  if (a && b && a !== b) return true;
  return Boolean(before.length && after.length && Math.abs(before.length - after.length) > before.length * 0.05);
}

/** OM086 — "extras" is every trailer or bonus episode as the feed marks it (itunes:episodeType). */
export type EpisodeFilter = "all" | "downloaded" | "wanted" | "skipped" | "failed" | "extras";
export type EpisodeSort = "newest" | "oldest" | "size-asc" | "size-desc";

export interface EpisodeCounts {
  all: number;
  downloaded: number;
  wanted: number;
  skipped: number;
  failed: number;
  /** OM086 — trailers and bonus episodes; only the episode page counts these. */
  extras?: number;
}

export interface EpisodePage {
  episodes: (EpisodeRow & { sizeBytes: number | null })[];
  total: number;
  counts: EpisodeCounts;
  offset: number;
  limit: number;
}

export class PodcastRepository {
  readonly #identities: IdentityRepository;
  constructor(private readonly db: Db) {
    this.#identities = new IdentityRepository(db);
  }

  async findShowByFeed(feedUrl: string): Promise<string | null> {
    const row = await this.db.selectFrom("podcast_shows").select(["identity_id"]).where("feed_url", "=", feedUrl).executeTakeFirst();
    return row?.identity_id ?? null;
  }

  async createShow(input: { feedUrl: string; meta: PodcastShowMeta; monitored?: boolean; retentionKeepRecent?: number | null; rootFolder?: string | null }): Promise<string> {
    const identityId = await this.#identities.create("podcast-show");
    const now = nowIso();
    await this.db
      .insertInto("podcast_shows")
      .values({
        identity_id: identityId,
        title: input.meta.title,
        feed_url: input.feedUrl,
        author: input.meta.author,
        description: input.meta.description,
        image_url: input.meta.imageUrl,
        language: input.meta.language,
        monitored: input.monitored === false ? 0 : 1,
        root_folder: input.rootFolder ?? null,
        retention_keep_recent: input.retentionKeepRecent ?? null,
        created_at: now,
        updated_at: now,
        link: input.meta.link,
        categories: JSON.stringify(input.meta.categories ?? []),
        explicit: input.meta.explicit == null ? null : input.meta.explicit ? 1 : 0,
        feed_etag: null,
        feed_last_modified: null,
        feed_auth: null,
        extras: JSON.stringify(input.meta.extras ?? { persons: [], funding: [], liveItems: [] }),
      })
      .execute();
    return identityId;
  }

  async findOrCreateShow(input: { feedUrl: string; meta: PodcastShowMeta; retentionKeepRecent?: number | null }): Promise<string> {
    const existing = await this.findShowByFeed(input.feedUrl);
    return existing ?? this.createShow(input);
  }

  async getShow(identityId: string) {
    return this.db.selectFrom("podcast_shows").selectAll().where("identity_id", "=", identityId).executeTakeFirst();
  }

  /** Refreshes the show's descriptive metadata from a freshly parsed feed (never its settings). */
  async updateShowMeta(identityId: string, meta: PodcastShowMeta): Promise<void> {
    await this.db
      .updateTable("podcast_shows")
      .set({
        title: meta.title,
        author: meta.author,
        description: meta.description,
        image_url: meta.imageUrl,
        language: meta.language,
        link: meta.link,
        categories: JSON.stringify(meta.categories ?? []),
        explicit: meta.explicit == null ? null : meta.explicit ? 1 : 0,
        extras: JSON.stringify(meta.extras ?? { persons: [], funding: [], liveItems: [] }),
        updated_at: nowIso(),
      })
      .where("identity_id", "=", identityId)
      .execute();
  }

  /** Operator-settable subscription settings. */
  async updateShow(identityId: string, patch: { monitored?: boolean; retentionKeepRecent?: number | null; retentionMaxAgeDays?: number | null; retentionListenedOnly?: boolean; retentionListenedDays?: number | null; rootFolder?: string | null }): Promise<void> {
    const set: Record<string, unknown> = { updated_at: nowIso() };
    if (patch.monitored != null) set.monitored = patch.monitored ? 1 : 0;
    if (patch.retentionKeepRecent !== undefined) set.retention_keep_recent = patch.retentionKeepRecent;
    if (patch.retentionMaxAgeDays !== undefined) set.retention_max_age_days = patch.retentionMaxAgeDays;
    if (patch.retentionListenedOnly !== undefined) set.retention_listened_only = patch.retentionListenedOnly ? 1 : 0;
    if (patch.retentionListenedDays !== undefined) set.retention_listened_days = patch.retentionListenedDays;
    if (patch.rootFolder !== undefined) set.root_folder = patch.rootFolder;
    await this.db.updateTable("podcast_shows").set(set as never).where("identity_id", "=", identityId).execute();
  }

  /** Removes the subscription rows. Files on disk are NEVER touched here (retention/recycle own that). */
  async deleteShow(identityId: string): Promise<{ episodes: number }> {
    const episodes = await this.db.selectFrom("podcast_episodes").select("identity_id").where("show_identity_id", "=", identityId).execute();
    await this.db.deleteFrom("podcast_episodes").where("show_identity_id", "=", identityId).execute();
    await this.db.deleteFrom("podcast_shows").where("identity_id", "=", identityId).execute();
    return { episodes: episodes.length };
  }

  async listShowsWithCounts(): Promise<
    {
      identityId: string;
      title: string;
      author: string | null;
      imageUrl: string | null;
      feedUrl: string;
      monitored: boolean;
      retentionKeepRecent: number | null;
      categories: string[];
      explicit: boolean | null;
      counts: EpisodeCounts;
      latestPublishedAt: string | null;
    }[]
  > {
    const shows = await this.db.selectFrom("podcast_shows").selectAll().orderBy("title").execute();
    // Counted in the database, one row per show, instead of loading every episode into memory.
    // Empty strings count as absent, as they always have: an empty error is no failure and an
    // empty date is never the latest.
    const present = (column: string) => sql`(${sql.ref(column)} is not null and ${sql.ref(column)} <> '')`;
    const aggregates = await this.db
      .selectFrom("podcast_episodes")
      .select((eb) => [
        "show_identity_id",
        eb.fn.countAll<number | string>().as("all"),
        sql<number | string>`sum(case when ${present("file_asset_id")} then 1 else 0 end)`.as("downloaded"),
        sql<number | string>`sum(case when wanted = 1 then 1 else 0 end)`.as("wanted"),
        sql<number | string>`sum(case when monitored = 0 then 1 else 0 end)`.as("skipped"),
        sql<number | string>`sum(case when ${present("last_error")} and not ${present("file_asset_id")} then 1 else 0 end)`.as("failed"),
        sql<string | null>`max(case when ${present("published_at")} then published_at end)`.as("latest"),
      ])
      .groupBy("show_identity_id")
      .execute();
    const byShow = new Map<string, { counts: EpisodeCounts; latest: string | null }>();
    for (const row of aggregates)
      byShow.set(row.show_identity_id, {
        counts: {
          all: Number(row.all),
          downloaded: Number(row.downloaded),
          wanted: Number(row.wanted),
          skipped: Number(row.skipped),
          failed: Number(row.failed),
        },
        latest: row.latest ?? null,
      });
    return shows.map((s) => {
      const agg = byShow.get(s.identity_id);
      return {
        identityId: s.identity_id,
        title: s.title,
        author: s.author,
        imageUrl: s.image_url,
        feedUrl: s.feed_url,
        monitored: s.monitored === 1,
        retentionKeepRecent: s.retention_keep_recent,
        categories: parseCategories(s.categories),
        explicit: s.explicit == null ? null : s.explicit === 1,
        counts: agg?.counts ?? { all: 0, downloaded: 0, wanted: 0, skipped: 0, failed: 0 },
        latestPublishedAt: agg?.latest ?? null,
      };
    });
  }

  /** Upserts an episode by (show, guid). Idempotent — re-discovery is a no-op update. */
  async upsertEpisode(showIdentityId: string, ep: PodcastFeedEpisode): Promise<string> {
    const existing = await this.db
      .selectFrom("podcast_episodes")
      .select(["identity_id", "file_asset_id", "enclosure_url", "enclosure_length", "revision_detected_at"])
      .where("show_identity_id", "=", showIdentityId)
      .where("guid", "=", ep.guid)
      .executeTakeFirst();
    const now = nowIso();
    const extras = {
      enclosure_length: ep.enclosureLength ?? null,
      episode_type: ep.episodeType ?? null,
      image_url: ep.imageUrl ?? null,
      link: ep.link ?? null,
      chapters_url: ep.chaptersUrl ?? null,
      transcript_url: ep.transcriptUrl ?? null,
      extras: ep.extras && (ep.extras.persons.length || ep.extras.alternateEnclosures.length) ? JSON.stringify(ep.extras) : null,
    };
    if (existing) {
      // A downloaded episode whose enclosure was replaced is flagged once (the first previous
      // enclosure is kept); the file itself is never replaced here.
      const revised =
        existing.file_asset_id !== null &&
        existing.revision_detected_at === null &&
        enclosureRevised(
          { url: existing.enclosure_url, length: existing.enclosure_length == null ? null : Number(existing.enclosure_length) },
          { url: ep.enclosureUrl, length: ep.enclosureLength ?? null }
        );
      await this.db
        .updateTable("podcast_episodes")
        .set({
          title: ep.title,
          enclosure_url: ep.enclosureUrl,
          enclosure_type: ep.enclosureType,
          published_at: ep.publishedAt,
          duration_seconds: ep.durationSeconds,
          season: ep.season,
          episode: ep.episode,
          description: ep.description,
          updated_at: now,
          ...extras,
          ...(revised
            ? {
                revision_detected_at: now,
                revision_previous_url: existing.enclosure_url,
                revision_previous_length: existing.enclosure_length,
              }
            : {}),
        })
        .where("identity_id", "=", existing.identity_id)
        .execute();
      return existing.identity_id;
    }
    const identityId = await this.#identities.create("podcast-episode");
    await this.db
      .insertInto("podcast_episodes")
      .values({
        identity_id: identityId,
        show_identity_id: showIdentityId,
        guid: ep.guid,
        title: ep.title,
        enclosure_url: ep.enclosureUrl,
        enclosure_type: ep.enclosureType,
        published_at: ep.publishedAt,
        duration_seconds: ep.durationSeconds,
        season: ep.season,
        episode: ep.episode,
        description: ep.description,
        monitored: 1,
        wanted: 0,
        file_asset_id: null,
        created_at: now,
        updated_at: now,
        last_attempt_at: null,
        last_error: null,
        ...extras,
      })
      .execute();
    return identityId;
  }

  async listEpisodes(showIdentityId: string): Promise<EpisodeRow[]> {
    const rows = await this.db.selectFrom("podcast_episodes").selectAll().where("show_identity_id", "=", showIdentityId).orderBy("published_at", "desc").execute();
    return rows.map(toRow);
  }

  /** A bounded page of a show's episodes with a filter, a sort and the counts per filter. */
  async listEpisodesPage(showIdentityId: string, options: { filter?: EpisodeFilter; sort?: EpisodeSort; limit?: number; offset?: number } = {}): Promise<EpisodePage> {
    const filter = options.filter ?? "all";
    const sort = options.sort ?? "newest";
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    const offset = Math.max(0, options.offset ?? 0);
    let base = this.db.selectFrom("podcast_episodes").where("show_identity_id", "=", showIdentityId);
    if (filter === "downloaded") base = base.where("file_asset_id", "is not", null);
    if (filter === "wanted") base = base.where("wanted", "=", 1);
    if (filter === "skipped") base = base.where("monitored", "=", 0);
    if (filter === "failed") base = base.where("last_error", "is not", null).where("file_asset_id", "is", null);
    if (filter === "extras") base = base.where("episode_type", "in", ["trailer", "bonus"]);
    const total = Number((await base.select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow()).n);
    const diskSize = sql<number | null>`case
      when disk_file.id is null or disk_file.missing_since is not null then 0
      when disk_file.size_bytes is null or disk_file.size_bytes < 0
        or disk_file.size_bytes <> cast(disk_file.size_bytes as bigint)
        or disk_file.size_bytes > ${Number.MAX_SAFE_INTEGER} then null
      else disk_file.size_bytes end`;
    let page = base.leftJoin("file_assets as disk_file", "disk_file.id", "podcast_episodes.file_asset_id")
      .selectAll("podcast_episodes").select(diskSize.as("disk_size_bytes"));
    if (sort === "size-asc" || sort === "size-desc")
      page = page.orderBy(sql`case when ${diskSize} is null then 1 else 0 end`)
        .orderBy(diskSize, sort === "size-asc" ? "asc" : "desc");
    else page = page.orderBy("published_at", sort === "newest" ? "desc" : "asc").orderBy("title");
    const rows = await page.orderBy("podcast_episodes.identity_id").limit(limit).offset(offset).execute();
    const present = (column: string) => sql`(${sql.ref(column)} is not null and ${sql.ref(column)} <> '')`;
    const aggregate = await this.db
      .selectFrom("podcast_episodes")
      .select((eb) => [
        eb.fn.countAll<number | string>().as("all"),
        sql<number | string | null>`sum(case when ${present("file_asset_id")} then 1 else 0 end)`.as("downloaded"),
        sql<number | string | null>`sum(case when wanted = 1 then 1 else 0 end)`.as("wanted"),
        sql<number | string | null>`sum(case when monitored = 0 then 1 else 0 end)`.as("skipped"),
        sql<number | string | null>`sum(case when ${present("last_error")} and not ${present("file_asset_id")} then 1 else 0 end)`.as("failed"),
        sql<number | string | null>`sum(case when episode_type in ('trailer', 'bonus') then 1 else 0 end)`.as("extras"),
      ])
      .where("show_identity_id", "=", showIdentityId)
      .executeTakeFirstOrThrow();
    const counts: EpisodeCounts = {
      all: Number(aggregate.all), downloaded: Number(aggregate.downloaded),
      wanted: Number(aggregate.wanted), skipped: Number(aggregate.skipped),
      failed: Number(aggregate.failed), extras: Number(aggregate.extras),
    };
    return { episodes: rows.map((row) => ({ ...toRow(row), sizeBytes: row.disk_size_bytes === null ? null : Number(row.disk_size_bytes) })), total, counts, offset, limit };
  }

  async getEpisode(identityId: string): Promise<EpisodeRow | null> {
    const r = await this.db.selectFrom("podcast_episodes").selectAll().where("identity_id", "=", identityId).executeTakeFirst();
    return r ? toRow(r) : null;
  }

  async linkEpisodeFile(identityId: string, fileAssetId: string): Promise<void> {
    await withPresentFileBinding(this.db, fileAssetId, async (trx) => {
      // Serialize with the conditional detach before reading its deliberate-deletion fence.
      if (isPostgresDb(trx)) {
        await trx.selectFrom("podcast_episodes").select("identity_id")
          .where("identity_id", "=", identityId).forUpdate().execute();
      } else {
        await trx.updateTable("podcast_episodes").set({ updated_at: sql.ref("updated_at") })
          .where("identity_id", "=", identityId).execute();
      }
      const tombstone = await trx.selectFrom("deletion_tombstones").select("id")
        .where("resource_ref", "=", `podcast-episode:${identityId}`)
        .where("blocks_reacquire", "=", 1).where("cleared_at", "is", null).executeTakeFirst();
      if (tombstone) throw new DeletionTargetConflict("A deliberate deletion tombstone prevents this episode binding");
      // A newly bound file is the current enclosure: any earlier revision flag no longer applies.
      await trx.updateTable("podcast_episodes").set({ file_asset_id: fileAssetId, wanted: 0, last_error: null, revision_detected_at: null, revision_previous_url: null, revision_previous_length: null, updated_at: nowIso() }).where("identity_id", "=", identityId).execute();
    });
  }

  /** A favorite episode is never removed by retention. */
  async setEpisodeFavorite(identityId: string, favorite: boolean): Promise<void> {
    await this.db.updateTable("podcast_episodes").set({ favorite: favorite ? 1 : 0, updated_at: nowIso() }).where("identity_id", "=", identityId).execute();
  }

  /** The operator keeps the downloaded version of a revised episode: the revision is dismissed. */
  async dismissEpisodeRevision(identityId: string): Promise<void> {
    await this.db
      .updateTable("podcast_episodes")
      .set({ revision_detected_at: null, revision_previous_url: null, revision_previous_length: null, updated_at: nowIso() })
      .where("identity_id", "=", identityId)
      .execute();
  }

  /** Listened state (operator-marked); listened-only retention removes only listened episodes. */
  async setEpisodeListened(identityId: string, listened: boolean): Promise<void> {
    await this.db.updateTable("podcast_episodes").set({ listened_at: listened ? nowIso() : null, updated_at: nowIso() }).where("identity_id", "=", identityId).execute();
  }

  /** Skip (unmonitor) or un-skip one episode; wanted follows from recomputeWanted. */
  async setEpisodeMonitored(identityId: string, monitored: boolean): Promise<void> {
    await this.db
      .updateTable("podcast_episodes")
      .set({ monitored: monitored ? 1 : 0, ...(monitored ? {} : { wanted: 0 }), updated_at: nowIso() })
      .where("identity_id", "=", identityId)
      .execute();
  }

  /** Durable outcome of a download attempt — the reason a retry is needed, or null on success. */
  async recordAttempt(identityId: string, error: string | null): Promise<void> {
    await this.db.updateTable("podcast_episodes").set({ last_attempt_at: nowIso(), last_error: error, updated_at: nowIso() }).where("identity_id", "=", identityId).execute();
  }

  /** Read-only effective Wanted; missing attachments still require an explicit reviewed flag. */
  async listWanted(showIdentityId?: string): Promise<EpisodeRow[]> {
    let query = this.db.selectFrom("podcast_episodes").selectAll()
      .where("monitored", "=", 1)
      .where("enclosure_url", "is not", null)
      .where((eb) => eb.exists(eb.selectFrom("podcast_shows as show").select("show.identity_id")
        .whereRef("show.identity_id", "=", "podcast_episodes.show_identity_id")
        .where("show.monitored", "=", 1)))
      .where((eb) => eb.or([
        eb("file_asset_id", "is", null),
        eb.and([eb("wanted", "=", 1), eb.exists(eb.selectFrom("file_assets as asset").select("asset.id")
          .whereRef("asset.id", "=", "podcast_episodes.file_asset_id").where("asset.missing_since", "is not", null))]),
      ]));
    if (showIdentityId !== undefined) query = query.where("show_identity_id", "=", showIdentityId);
    return (await query.orderBy("published_at", "desc").execute()).map((row) => toRow({ ...row, wanted: 1 }));
  }

  /** Explicitly recomputes stored Wanted, retaining reviewed missing-attachment transitions. */
  async recomputeWanted(showIdentityId?: string): Promise<EpisodeRow[]> {
    let update = this.db
      .updateTable("podcast_episodes")
      .set({ wanted: 1, updated_at: nowIso() })
      .where("wanted", "!=", 1)
      .where("monitored", "=", 1)
      .where((eb) =>
        eb.exists(
          eb.selectFrom("podcast_shows as show")
            .select("show.identity_id")
            .whereRef("show.identity_id", "=", "podcast_episodes.show_identity_id")
            .where("show.monitored", "=", 1)
        )
      )
      .where("file_asset_id", "is", null)
      .where("enclosure_url", "is not", null);
    if (showIdentityId !== undefined) update = update.where("show_identity_id", "=", showIdentityId);
    await update.execute();
    let clear = this.db
      .updateTable("podcast_episodes")
      .set({ wanted: 0 })
      .where("wanted", "!=", 0)
      .where((eb) =>
        eb.or([
          eb("monitored", "=", 0),
          eb("enclosure_url", "is", null),
          eb.not(
            eb.exists(
              eb.selectFrom("podcast_shows as show")
                .select("show.identity_id")
                .whereRef("show.identity_id", "=", "podcast_episodes.show_identity_id")
                .where("show.monitored", "=", 1)
            )
          ),
          eb.and([
            eb("file_asset_id", "is not", null),
            eb.not(
              eb.exists(
                eb.selectFrom("file_assets as asset")
                  .select("asset.id")
                  .whereRef("asset.id", "=", "podcast_episodes.file_asset_id")
                  .where("asset.missing_since", "is not", null)
              )
            ),
          ]),
        ])
      );
    if (showIdentityId !== undefined) clear = clear.where("show_identity_id", "=", showIdentityId);
    await clear.execute();
    let q = this.db.selectFrom("podcast_episodes").selectAll().where("wanted", "=", 1);
    if (showIdentityId !== undefined) q = q.where("show_identity_id", "=", showIdentityId);
    return (await q.orderBy("published_at", "desc").execute()).map(toRow);
  }
}

export function parseCategories(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === "string") : [];
  } catch {
    return [];
  }
}

function toRow(r: {
  identity_id: string;
  show_identity_id: string;
  guid: string;
  title: string;
  enclosure_url: string | null;
  enclosure_type: string | null;
  enclosure_length: number | null;
  published_at: string | null;
  duration_seconds: number | null;
  season: number | null;
  episode: number | null;
  episode_type: string | null;
  description: string | null;
  image_url: string | null;
  link: string | null;
  chapters_url: string | null;
  transcript_url: string | null;
  monitored: number;
  wanted: number;
  file_asset_id: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
  extras?: string | null;
  favorite?: number | null;
  listened_at?: string | null;
  revision_detected_at?: string | null;
  revision_previous_url?: string | null;
  revision_previous_length?: number | null;
}): EpisodeRow {
  return {
    identityId: r.identity_id,
    showIdentityId: r.show_identity_id,
    guid: r.guid,
    title: r.title,
    enclosureUrl: r.enclosure_url,
    enclosureType: r.enclosure_type,
    enclosureLength: r.enclosure_length == null ? null : Number(r.enclosure_length),
    publishedAt: r.published_at,
    durationSeconds: r.duration_seconds,
    season: r.season,
    episode: r.episode,
    episodeType: r.episode_type,
    description: r.description,
    imageUrl: r.image_url,
    link: r.link,
    chaptersUrl: r.chapters_url,
    transcriptUrl: r.transcript_url,
    monitored: r.monitored === 1,
    wanted: r.wanted === 1,
    fileAssetId: r.file_asset_id,
    lastAttemptAt: r.last_attempt_at,
    lastError: r.last_error,
    extras: parseJson<PodcastEpisodeExtras>(r.extras ?? null),
    favorite: Number(r.favorite ?? 0) === 1,
    listenedAt: r.listened_at ?? null,
    revision: r.revision_detected_at
      ? {
          detectedAt: r.revision_detected_at,
          previousUrl: r.revision_previous_url ?? null,
          previousLength: r.revision_previous_length == null ? null : Number(r.revision_previous_length),
        }
      : null,
  };
}

export function parseShowExtras(raw: string | null | undefined): PodcastShowExtras {
  return parseJson<PodcastShowExtras>(raw ?? null) ?? { persons: [], funding: [], liveItems: [] };
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

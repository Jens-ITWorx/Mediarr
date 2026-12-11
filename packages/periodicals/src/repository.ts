import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import {
  PERIODICAL_FORMATS,
  chooseEnclosure,
  volumeLabelFor,
  type PeriodicalFeedItem,
  type PeriodicalFeedMeta,
  type PeriodicalFormat,
} from "./feed.js";

export interface PublicationRow {
  identityId: string;
  title: string;
  publisher: string | null;
  description: string | null;
  language: string | null;
  feedUrl: string;
  rootFolder: string | null;
  monitored: boolean;
  formats: PeriodicalFormat[];
  retentionKeepLatest: number | null;
  retentionAction: "recycle" | "archive";
  archiveRootFolderId: string | null;
  archiveActorId: string | null;
  retentionRevision: string | null;
  createdAt: string;
}

export interface IssueRow {
  identityId: string;
  publicationIdentityId: string;
  volume: string;
  guid: string;
  title: string;
  publishedAt: string | null;
  enclosureUrl: string | null;
  enclosureType: string | null;
  enclosureLength: number | null;
  format: PeriodicalFormat | null;
  monitored: boolean;
  wanted: boolean;
  fileAssetId: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
}

function parseFormats(raw: string): PeriodicalFormat[] {
  try {
    const value = JSON.parse(raw) as unknown;
    // OM110: the stored order is the preference order (first = most preferred).
    return Array.isArray(value)
      ? [
          ...new Set(
            value.filter((format): format is PeriodicalFormat =>
              PERIODICAL_FORMATS.includes(format as PeriodicalFormat)
            )
          ),
        ]
      : [...PERIODICAL_FORMATS];
  } catch {
    return [...PERIODICAL_FORMATS];
  }
}

/**
 * Periodical publications, volumes and issues on the identity graph (master TODO 358). Issues are
 * keyed by (publication, guid), so rediscovering a feed item is an idempotent update; an issue is
 * "wanted" while it is monitored, in an accepted format and has no file.
 */
export class PeriodicalRepository {
  constructor(private readonly db: Db) {}

  async createPublication(input: {
    feedUrl: string;
    meta: PeriodicalFeedMeta;
    monitored: boolean;
    formats?: PeriodicalFormat[];
    retentionKeepLatest?: number | null;
    rootFolder?: string | null;
  }): Promise<string> {
    const identityId = await new IdentityRepository(this.db).create("periodical");
    const now = nowIso();
    await this.db
      .insertInto("periodical_publications")
      .values({
        identity_id: identityId,
        title: input.meta.title,
        publisher: input.meta.publisher,
        description: input.meta.description,
        language: input.meta.language,
        feed_url: input.feedUrl,
        feed_etag: null,
        feed_last_modified: null,
        root_folder: input.rootFolder ?? null,
        monitored: input.monitored ? 1 : 0,
        formats: JSON.stringify(input.formats ?? PERIODICAL_FORMATS),
        retention_keep_latest: input.retentionKeepLatest ?? null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return identityId;
  }

  async findByFeed(feedUrl: string): Promise<PublicationRow | null> {
    const row = await this.db
      .selectFrom("periodical_publications")
      .select("identity_id")
      .where("feed_url", "=", feedUrl)
      .executeTakeFirst();
    return row ? this.getPublication(row.identity_id) : null;
  }

  async getPublication(identityId: string): Promise<PublicationRow | null> {
    const row = await this.db
      .selectFrom("periodical_publications")
      .selectAll()
      .where("identity_id", "=", identityId)
      .executeTakeFirst();
    if (!row) return null;
    return {
      identityId: row.identity_id,
      title: row.title,
      publisher: row.publisher,
      description: row.description,
      language: row.language,
      feedUrl: row.feed_url,
      rootFolder: row.root_folder,
      monitored: Number(row.monitored) === 1,
      formats: parseFormats(row.formats),
      retentionKeepLatest: row.retention_keep_latest,
      retentionAction: row.retention_action,
      archiveRootFolderId: row.archive_root_folder_id,
      archiveActorId: row.archive_actor_id,
      retentionRevision: row.retention_revision,
      createdAt: row.created_at,
    };
  }

  async listPublications(): Promise<
    (PublicationRow & {
      issues: number;
      downloaded: number;
      wanted: number;
      /** OM107 — the newest issue in the catalogue, by publication date. */
      latestIssue: { title: string; publishedAt: string | null; downloaded: boolean } | null;
      /** OM112 — publication dates of the newest (up to 12) dated issues, newest first. */
      recentIssueDates: string[];
    })[]
  > {
    const rows = await this.db
      .selectFrom("periodical_publications")
      .select("identity_id")
      .orderBy("title")
      .execute();
    const out = [];
    for (const row of rows) {
      const publication = await this.getPublication(row.identity_id);
      if (!publication) continue;
      const counts = await this.db
        .selectFrom("periodical_issues")
        .select((eb) => [
          eb.fn.countAll<number>().as("issues"),
          eb.fn.count<number>("file_asset_id").as("downloaded"),
          eb.fn.sum<number>("wanted").as("wanted"),
        ])
        .where("publication_identity_id", "=", row.identity_id)
        .executeTakeFirst();
      const latest = await this.db
        .selectFrom("periodical_issues")
        .select(["title", "published_at", "file_asset_id"])
        .where("publication_identity_id", "=", row.identity_id)
        .where("published_at", "is not", null)
        .orderBy("published_at", "desc")
        .limit(1)
        .executeTakeFirst();
      const recent = await this.db
        .selectFrom("periodical_issues")
        .select("published_at")
        .where("publication_identity_id", "=", row.identity_id)
        .where("published_at", "is not", null)
        .orderBy("published_at", "desc")
        .limit(12)
        .execute();
      out.push({
        ...publication,
        issues: Number(counts?.issues ?? 0),
        downloaded: Number(counts?.downloaded ?? 0),
        wanted: Number(counts?.wanted ?? 0),
        latestIssue: latest
          ? {
              title: latest.title,
              publishedAt: latest.published_at,
              downloaded: latest.file_asset_id !== null,
            }
          : null,
        recentIssueDates: recent
          .map((issue) => issue.published_at)
          .filter((at): at is string => typeof at === "string"),
      });
    }
    return out;
  }

  async updatePublication(
    identityId: string,
    patch: {
      monitored?: boolean;
      retentionKeepLatest?: number | null;
      retentionAction?: "recycle" | "archive";
      archiveRootFolderId?: string | null;
      archiveActorId?: string | null;
      retentionRevision?: string | null;
      formats?: PeriodicalFormat[];
    }
  ): Promise<void> {
    await this.db
      .updateTable("periodical_publications")
      .set({
        ...(patch.monitored !== undefined ? { monitored: patch.monitored ? 1 : 0 } : {}),
        ...(patch.retentionKeepLatest !== undefined
          ? { retention_keep_latest: patch.retentionKeepLatest }
          : {}),
        ...(patch.formats !== undefined ? { formats: JSON.stringify(patch.formats) } : {}),
        ...(patch.retentionAction !== undefined ? { retention_action: patch.retentionAction } : {}),
        ...(patch.archiveRootFolderId !== undefined
          ? { archive_root_folder_id: patch.archiveRootFolderId }
          : {}),
        ...(patch.archiveActorId !== undefined ? { archive_actor_id: patch.archiveActorId } : {}),
        ...(patch.retentionRevision !== undefined
          ? { retention_revision: patch.retentionRevision }
          : {}),
        updated_at: nowIso(),
      })
      .where("identity_id", "=", identityId)
      .execute();
    await this.recomputeWanted(identityId);
  }

  async #volume(publicationId: string, label: string): Promise<string> {
    const existing = await this.db
      .selectFrom("periodical_volumes")
      .select("id")
      .where("publication_identity_id", "=", publicationId)
      .where("label", "=", label)
      .executeTakeFirst();
    if (existing) return existing.id;
    const id = randomUUID();
    await this.db
      .insertInto("periodical_volumes")
      .values({ id, publication_identity_id: publicationId, label, created_at: nowIso() })
      .onConflict((conflict) => conflict.columns(["publication_identity_id", "label"]).doNothing())
      .execute();
    const row = await this.db
      .selectFrom("periodical_volumes")
      .select("id")
      .where("publication_identity_id", "=", publicationId)
      .where("label", "=", label)
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** Insert or refresh one feed item; returns the issue identity. */
  async upsertIssue(publicationId: string, offered: PeriodicalFeedItem): Promise<string> {
    // one transaction, so a concurrent discovery of the same guid never orphans an identity
    if (!this.db.isTransaction)
      return this.db
        .transaction()
        .execute((trx) => new PeriodicalRepository(trx).upsertIssue(publicationId, offered));
    const now = nowIso();
    const existing = await this.db
      .selectFrom("periodical_issues")
      .select(["identity_id", "file_asset_id", "format"])
      .where("publication_identity_id", "=", publicationId)
      .where("guid", "=", offered.guid)
      .executeTakeFirst();
    // OM110: pick the enclosure by the publication's format preference; a downloaded issue keeps
    // the edition it was downloaded in, so its link and format never disagree.
    const publication = await this.db
      .selectFrom("periodical_publications")
      .select("formats")
      .where("identity_id", "=", publicationId)
      .executeTakeFirst();
    const preference =
      existing?.file_asset_id && existing.format
        ? [existing.format as PeriodicalFormat]
        : parseFormats(publication?.formats ?? "[]");
    const item = chooseEnclosure(offered, preference);
    if (existing) {
      await this.db
        .updateTable("periodical_issues")
        .set({
          title: item.title,
          published_at: item.publishedAt,
          enclosure_url: item.enclosureUrl,
          enclosure_type: item.enclosureType,
          enclosure_length: item.enclosureLength,
          // the edition of a downloaded issue is what was downloaded, not what the feed now says
          ...(existing.file_asset_id ? {} : { format: item.format }),
          updated_at: now,
        })
        .where("identity_id", "=", existing.identity_id)
        .execute();
      return existing.identity_id;
    }
    const identityId = await new IdentityRepository(this.db).create("periodical-issue");
    const inserted = await this.db
      .insertInto("periodical_issues")
      .values({
        identity_id: identityId,
        publication_identity_id: publicationId,
        volume_id: await this.#volume(publicationId, volumeLabelFor(item.publishedAt)),
        guid: item.guid,
        title: item.title,
        published_at: item.publishedAt,
        enclosure_url: item.enclosureUrl,
        enclosure_type: item.enclosureType,
        enclosure_length: item.enclosureLength,
        format: item.format,
        monitored: 1,
        wanted: 0,
        file_asset_id: null,
        last_attempt_at: null,
        last_error: null,
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) => conflict.columns(["publication_identity_id", "guid"]).doNothing())
      .executeTakeFirst();
    if (Number(inserted.numInsertedOrUpdatedRows ?? 0n) === 1) return identityId;
    // another discovery inserted it first: drop our identity and refresh theirs
    await this.db.deleteFrom("media_identities").where("id", "=", identityId).execute();
    return this.upsertIssue(publicationId, item);
  }

  async getIssue(identityId: string): Promise<IssueRow | null> {
    const row = await this.db
      .selectFrom("periodical_issues as i")
      .innerJoin("periodical_volumes as v", "v.id", "i.volume_id")
      .selectAll("i")
      .select("v.label as volume")
      .where("i.identity_id", "=", identityId)
      .executeTakeFirst();
    return row ? toIssue(row) : null;
  }

  async listIssues(
    publicationId: string,
    page: { limit: number; offset: number }
  ): Promise<{ issues: IssueRow[]; total: number }> {
    const rows = await this.db
      .selectFrom("periodical_issues as i")
      .innerJoin("periodical_volumes as v", "v.id", "i.volume_id")
      .selectAll("i")
      .select("v.label as volume")
      .where("i.publication_identity_id", "=", publicationId)
      .orderBy(sql`coalesce(i.published_at, i.created_at)`, "desc")
      .orderBy("i.identity_id")
      .limit(page.limit)
      .offset(page.offset)
      .execute();
    const total = await this.db
      .selectFrom("periodical_issues")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .where("publication_identity_id", "=", publicationId)
      .executeTakeFirst();
    return { issues: rows.map(toIssue), total: Number(total?.n ?? 0) };
  }

  async linkIssueFile(
    issueId: string,
    fileAssetId: string,
    format: PeriodicalFormat
  ): Promise<void> {
    await this.db
      .updateTable("periodical_issues")
      .set({
        file_asset_id: fileAssetId,
        format,
        wanted: 0,
        last_error: null,
        last_attempt_at: nowIso(),
        updated_at: nowIso(),
      })
      .where("identity_id", "=", issueId)
      .execute();
  }

  async recordAttempt(issueId: string, error: string | null): Promise<void> {
    await this.db
      .updateTable("periodical_issues")
      .set({
        last_attempt_at: nowIso(),
        last_error: error?.slice(0, 500) ?? null,
        updated_at: nowIso(),
      })
      .where("identity_id", "=", issueId)
      .execute();
  }

  async setIssueMonitored(issueId: string, monitored: boolean): Promise<void> {
    const issue = await this.getIssue(issueId);
    await this.db
      .updateTable("periodical_issues")
      .set({ monitored: monitored ? 1 : 0, updated_at: nowIso() })
      .where("identity_id", "=", issueId)
      .execute();
    if (issue) await this.recomputeWanted(issue.publicationIdentityId);
  }

  /** Mark every catalogued issue skipped (not monitored, not wanted). */
  async skipAllIssues(publicationId: string): Promise<void> {
    await this.db
      .updateTable("periodical_issues")
      .set({ monitored: 0, wanted: 0, updated_at: nowIso() })
      .where("publication_identity_id", "=", publicationId)
      .execute();
  }

  /** wanted = publication monitored AND issue monitored AND accepted format AND no file. */
  async recomputeWanted(publicationId: string): Promise<void> {
    const publication = await this.getPublication(publicationId);
    if (!publication) return;
    // one statement: a concurrent reader never sees the publication's issues all unwanted
    const accepting = publication.monitored && publication.formats.length > 0;
    const wanted = accepting
      ? sql<number>`case when monitored = 1 and file_asset_id is null and format in (${sql.join(
          publication.formats
        )}) then 1 else 0 end`
      : sql<number>`0`;
    await this.db
      .updateTable("periodical_issues")
      .set({ wanted, updated_at: nowIso() })
      .where("publication_identity_id", "=", publicationId)
      .where(sql<boolean>`wanted <> ${wanted}`)
      .execute();
  }

  /** Wanted issues with a fetchable file, newest first (the sweep's work list). */
  async wantedIssues(publicationId: string, limit: number): Promise<string[]> {
    const rows = await this.db
      .selectFrom("periodical_issues")
      .select("identity_id")
      .where("publication_identity_id", "=", publicationId)
      .where("wanted", "=", 1)
      .where("enclosure_url", "is not", null)
      .orderBy(sql`coalesce(published_at, created_at)`, "desc")
      .limit(limit)
      .execute();
    return rows.map((row) => row.identity_id);
  }

  async monitoredPublicationIds(): Promise<string[]> {
    const rows = await this.db
      .selectFrom("periodical_publications")
      .select("identity_id")
      .where("monitored", "=", 1)
      .execute();
    return rows.map((row) => row.identity_id);
  }

  /** Downloaded issues, newest first — the retention window is the head of this list. */
  async downloadedIssues(
    publicationId: string
  ): Promise<{ identityId: string; title: string; fileAssetId: string; path: string }[]> {
    return (
      this.db
        .selectFrom("periodical_issues as i")
        .innerJoin("file_assets as f", "f.id", "i.file_asset_id")
        .select(["i.identity_id as identityId", "i.title", "f.id as fileAssetId", "f.path"])
        .where("i.publication_identity_id", "=", publicationId)
        .where("f.missing_since", "is", null)
        // undated issues sort by when they were catalogued, identically on SQLite and PostgreSQL
        .orderBy(sql`coalesce(i.published_at, i.created_at)`, "desc")
        .orderBy("i.identity_id", "desc")
        .execute()
    );
  }
}

function toIssue(row: {
  identity_id: string;
  publication_identity_id: string;
  volume: string;
  guid: string;
  title: string;
  published_at: string | null;
  enclosure_url: string | null;
  enclosure_type: string | null;
  enclosure_length: number | null;
  format: string | null;
  monitored: number;
  wanted: number;
  file_asset_id: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
}): IssueRow {
  return {
    identityId: row.identity_id,
    publicationIdentityId: row.publication_identity_id,
    volume: row.volume,
    guid: row.guid,
    title: row.title,
    publishedAt: row.published_at,
    enclosureUrl: row.enclosure_url,
    enclosureType: row.enclosure_type,
    enclosureLength: row.enclosure_length === null ? null : Number(row.enclosure_length),
    format: PERIODICAL_FORMATS.includes(row.format as PeriodicalFormat)
      ? (row.format as PeriodicalFormat)
      : null,
    monitored: Number(row.monitored) === 1,
    wanted: Number(row.wanted) === 1,
    fileAssetId: row.file_asset_id,
    lastAttemptAt: row.last_attempt_at,
    lastError: row.last_error,
  };
}

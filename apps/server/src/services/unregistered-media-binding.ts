import { randomUUID } from "node:crypto";
import { ComicRepository } from "@mediarr/comics";
import { nowIso, sql, type Db } from "@mediarr/database";
import {
  lstatSourceIdentity,
  OwnershipGraph,
  OwnershipIdentityChangedError,
  statIdentity,
  type StatIdentity,
} from "@mediarr/storage";
import {
  containPath,
  unregisteredMediaDomainForRoot,
  type RegisteredRoot,
  type UnregisteredMediaCandidate,
} from "@mediarr/workbench";
import { registerPrivacyCorrelation } from "@mediarr/jobs";

/**
 * An Integrity discovery is intentionally weaker evidence than a normal Workbench match. These are
 * the only domains where an operator may close that gap by choosing an already-known target. The
 * service never infers or creates a feed, creator, game, comic issue, music track, audiobook part,
 * Book edition or Book format target from a filename.
 */
export type UnregisteredMediaBindingDomain =
  "podcast" | "creator" | "comic" | "book" | "audiobook" | "music" | "rom" | "adult";

export interface UnregisteredMediaBindingTarget {
  id: string;
  label: string;
  detail: string;
  /** The target has an inventory attachment, but the last Integrity scan proved it missing. */
  replacesMissingAsset: boolean;
}

export interface UnregisteredMediaBindingResult {
  status: "bound" | "already-bound";
  domain: UnregisteredMediaBindingDomain;
  target: UnregisteredMediaBindingTarget;
  fileAssetId: string;
  replacedMissingAssetId: string | null;
  mediaBytesMutated: false;
}

export interface UnregisteredMediaBindingOptions {
  actorId?: string | null;
  correlationId?: string | null;
}

export class UnregisteredMediaBindingError extends Error {
  constructor(
    readonly code:
      | "BINDING_CANDIDATE_STALE"
      | "BINDING_CANDIDATE_UNAVAILABLE"
      | "BINDING_TARGET_INVALID"
      | "BINDING_TARGET_CONFLICT"
      | "BINDING_PHYSICAL_CONFLICT",
    message: string
  ) {
    super(message);
    this.name = "UnregisteredMediaBindingError";
  }
}

type ReadDb = Pick<Db, "selectFrom">;

interface BindingTargetState extends UnregisteredMediaBindingTarget {
  domain: UnregisteredMediaBindingDomain;
  fileAssetId: string | null;
  missingSince: string | null;
  /** ROM directory editions deliberately cannot be attached to one recovery file. */
  directoryPath: string | null;
  /** Audiobook aggregate that must be serialized and recomputed after a part attachment. */
  representationId: string | null;
  /** Book-only CAS evidence. Undefined for every direct-attachment domain. */
  book?: {
    workIdentityId: string;
    editionId: string;
    format: string;
    state: "wanted" | "fulfilled";
    fulfilledAssetId: string | null;
    eligible: boolean;
  };
  /** Adult-only content kind; it names the private `adult-scene:` / `adult-movie:` audit ref. */
  adultKind?: "scene" | "movie";
  /** Music-only many-to-many mapping evidence. Undefined for direct-attachment domains. */
  music?: {
    mappingCount: number;
    eligible: boolean;
  };
}

interface LiveBindingSource {
  /** Fully resolved path, re-proven to remain in the candidate's registered root. */
  path: string;
  identity: StatIdentity;
}

function isBindingDomain(
  domain: UnregisteredMediaCandidate["domain"]
): domain is UnregisteredMediaBindingDomain {
  return (
    domain === "podcast" ||
    domain === "creator" ||
    domain === "comic" ||
    domain === "book" ||
    domain === "audiobook" ||
    domain === "music" ||
    domain === "rom" ||
    domain === "adult"
  );
}

function escapedContainsQuery(query: string): string {
  return `%${query.toLocaleLowerCase("en-US").replace(/[\\%_]/g, "\\$&")}%`;
}

function canReplace(target: Pick<BindingTargetState, "fileAssetId" | "missingSince">): boolean {
  return target.fileAssetId === null || target.missingSince !== null;
}

function matchesCandidateRoot(
  candidate: UnregisteredMediaCandidate,
  root: RegisteredRoot,
  relativePath: string
): boolean {
  return (
    root.id === candidate.rootId &&
    unregisteredMediaDomainForRoot(root) === candidate.domain &&
    relativePath === candidate.relativePath
  );
}

function targetDetail(parts: Array<string | null | undefined>, fallback: string): string {
  return (
    parts.filter((part): part is string => Boolean(part && part.trim())).join(" · ") || fallback
  );
}

/**
 * Database-only attachment for an Integrity finding that needs an explicit existing identity. Every
 * mutation is fenced by a current candidate, a repeated source-object check and a target CAS. It
 * records the same physical ownership claim used by ordinary library reconciliation, without moving,
 * renaming, copying, deleting or opening media bytes.
 */
export class UnregisteredMediaBindingService {
  constructor(
    private readonly db: Db,
    /** Resolve roots at each source check so a binding cannot rely on stale route-time containment. */
    private readonly registeredRoots: () => RegisteredRoot[],
    private readonly databaseDriver: "sqlite" | "postgres" = "sqlite"
  ) {}

  async listTargets(
    candidate: UnregisteredMediaCandidate,
    query = ""
  ): Promise<UnregisteredMediaBindingTarget[]> {
    const domain = this.#availableDomain(candidate);
    const search = query.trim();
    if (search.length > 160)
      throw new UnregisteredMediaBindingError(
        "BINDING_TARGET_INVALID",
        "Target search is too long; use at most 160 characters."
      );
    return this.#targets(domain, search);
  }

  /**
   * A retry after a network interruption sees the candidate as registered. It is idempotent only if
   * that exact physical object is already attached to the selected target; another target is never
   * silently adopted.
   */
  async alreadyBound(
    candidate: UnregisteredMediaCandidate,
    targetId: string
  ): Promise<UnregisteredMediaBindingResult | null> {
    if (!isBindingDomain(candidate.domain) || candidate.status !== "registered") return null;
    if (!candidate.deviceId || !candidate.inode) return null;
    const target = await this.#target(candidate.domain, targetId);
    if (
      !target?.fileAssetId ||
      !target.assetDeviceId ||
      !target.assetInode ||
      target.assetDeviceId !== candidate.deviceId ||
      target.assetInode !== candidate.inode
    )
      return null;
    return {
      status: "already-bound",
      domain: candidate.domain,
      target: this.#publicTarget(target),
      fileAssetId: target.fileAssetId,
      replacedMissingAssetId: null,
      mediaBytesMutated: false,
    };
  }

  async bind(
    candidate: UnregisteredMediaCandidate,
    targetId: string,
    options: UnregisteredMediaBindingOptions = {}
  ): Promise<UnregisteredMediaBindingResult> {
    const domain = this.#availableDomain(candidate);
    // Reject a changed source before entering the transaction. The same check is repeated inside
    // it, immediately before inventory and target mutation, to close the selection-to-commit race.
    await this.#liveSource(candidate);

    const transaction = this.db.transaction();
    // PostgreSQL needs an explicit serializable snapshot for the target-mapping CAS. SQLite write
    // transactions already serialize writers and reject stale snapshot upgrades.
    const serialized =
      this.databaseDriver === "postgres"
        ? transaction.setIsolationLevel("serializable")
        : transaction;
    return serialized.execute(async (trx) => {
      const target = await this.#target(domain, targetId, trx);
      if (!target)
        throw new UnregisteredMediaBindingError(
          "BINDING_TARGET_INVALID",
          "Choose an existing target in the same media domain."
        );
      if (target.directoryPath !== null)
        throw new UnregisteredMediaBindingError(
          "BINDING_TARGET_INVALID",
          "A directory-based game edition cannot be attached to one recovery file."
        );
      if (target.book && !target.book.eligible)
        throw new UnregisteredMediaBindingError(
          "BINDING_TARGET_CONFLICT",
          "This Book format target is not currently unfulfilled or verified missing."
        );
      if (target.music && !target.music.eligible)
        throw new UnregisteredMediaBindingError(
          "BINDING_TARGET_CONFLICT",
          "This Music track does not have exactly zero mappings or one verified-missing mapping."
        );

      // Re-contain and re-stat immediately before the inventory and target writes. A route-level
      // candidate is intentionally not durable authority over a mutable library tree.
      const live = await this.#liveSource(candidate);

      // A current attachment may never be overwritten. A target with a durable `missing_since`
      // marker is different: it has no current bytes, so the old inventory/ownership evidence is
      // retained as history while the new, independently verified file becomes the attachment.
      if (!canReplace(target)) {
        if (
          target.assetDeviceId === live.identity.deviceId &&
          target.assetInode === live.identity.inode &&
          target.fileAssetId
        ) {
          return {
            status: "already-bound" as const,
            domain,
            target: this.#publicTarget(target),
            fileAssetId: target.fileAssetId,
            replacedMissingAssetId: null,
            mediaBytesMutated: false,
          };
        }
        throw new UnregisteredMediaBindingError(
          "BINDING_TARGET_CONFLICT",
          "This target already has a current file; choose an unbound or verified-missing target."
        );
      }

      const conflicting = await trx
        .selectFrom("file_assets")
        .select(["id", "device_id", "inode"])
        .where((eb) =>
          eb.or([
            eb("path", "=", live.path),
            eb.and([
              eb("device_id", "=", live.identity.deviceId),
              eb("inode", "=", live.identity.inode),
            ]),
          ])
        )
        .executeTakeFirst();
      if (conflicting) {
        if (
          target.fileAssetId === conflicting.id &&
          conflicting.device_id === live.identity.deviceId &&
          conflicting.inode === live.identity.inode
        ) {
          return {
            status: "already-bound" as const,
            domain,
            target: this.#publicTarget(target),
            fileAssetId: conflicting.id,
            replacedMissingAssetId: null,
            mediaBytesMutated: false,
          };
        }
        throw new UnregisteredMediaBindingError(
          "BINDING_PHYSICAL_CONFLICT",
          "The selected file already has inventory or physical ownership evidence; refresh Integrity."
        );
      }

      const now = nowIso();
      const fileAssetId = randomUUID();
      await trx
        .insertInto("file_assets")
        .values({
          id: fileAssetId,
          path: live.path,
          size_bytes: live.identity.sizeBytes,
          mtime: live.identity.mtime,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: null,
          created_at: now,
          updated_at: now,
          device_id: live.identity.deviceId,
          inode: live.identity.inode,
          link_count: live.identity.linkCount,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();

      const attached = await this.#attachTarget(trx, target, fileAssetId, now);
      if (Number(attached.numUpdatedRows) !== 1)
        throw new UnregisteredMediaBindingError(
          "BINDING_TARGET_CONFLICT",
          "The target changed while it was being bound; refresh it before retrying."
        );

      try {
        // A second recheck makes a source change after the target CAS roll the whole transaction
        // back before the ownership graph can observe or claim it.
        const ownershipSource = await this.#liveSource(candidate);
        await new OwnershipGraph(trx).ingestLibraryFile(
          fileAssetId,
          ownershipSource.path,
          ownershipSource.identity
        );
      } catch (error) {
        if (error instanceof OwnershipIdentityChangedError)
          throw new UnregisteredMediaBindingError(
            "BINDING_CANDIDATE_STALE",
            "Source evidence changed while binding; no attachment was applied."
          );
        throw error;
      }
      if (target.fileAssetId) {
        const stillReferenced =
          target.domain === "music"
            ? await trx
                .selectFrom("track_file_mappings")
                .select("track_id")
                .where("file_asset_id", "=", target.fileAssetId)
                .executeTakeFirst()
            : null;
        if (!stillReferenced)
          await new OwnershipGraph(trx).deactivateOwner({
            ownerKind: "library",
            ownerRef: target.fileAssetId,
          });
      }

      // Keep the audit in the same transaction as the target CAS and ownership claim. It preserves
      // opaque evidence and the registered-root-relative path, never a raw host path. An adult
      // binding uses the `adult-<kind>:` ref and a registered private correlation, so the event
      // (and anything else sharing the correlation) stays hidden outside the adult privacy scope.
      const correlationId =
        options.correlationId ?? (target.domain === "adult" ? randomUUID() : null);
      if (target.domain === "adult" && correlationId)
        await registerPrivacyCorrelation(trx, correlationId, "adult");
      await trx
        .insertInto("events")
        .values({
          id: randomUUID(),
          type: "workbench.unregistered_media.bound",
          occurred_at: now,
          correlation_id: correlationId,
          resource_ref:
            target.domain === "adult"
              ? `adult-${target.adultKind ?? "scene"}:${target.id}`
              : `${domain}:${target.id}`,
          job_id: null,
          payload: JSON.stringify({
            actorUserId: options.actorId ?? null,
            candidateId: candidate.id,
            targetId: target.id,
            domain,
            fileAssetId,
            replacedMissingAssetId: target.fileAssetId,
            root: {
              id: candidate.rootId,
              domain: candidate.domain,
              relativePath: candidate.relativePath,
            },
            evidence: {
              deviceId: live.identity.deviceId,
              inode: live.identity.inode,
              sizeBytes: live.identity.sizeBytes,
              mtime: live.identity.mtime,
            },
            mediaBytesMutated: false,
          }),
        })
        .execute();

      return {
        status: "bound" as const,
        domain,
        target: this.#publicTarget(target),
        fileAssetId,
        replacedMissingAssetId: target.fileAssetId,
        mediaBytesMutated: false,
      };
    });
  }

  #availableDomain(candidate: UnregisteredMediaCandidate): UnregisteredMediaBindingDomain {
    if (
      candidate.status !== "available" ||
      !candidate.path ||
      !candidate.rootId ||
      !candidate.relativePath ||
      !candidate.deviceId ||
      !candidate.inode ||
      candidate.sizeBytes === null ||
      !candidate.mtime ||
      !isBindingDomain(candidate.domain)
    )
      throw new UnregisteredMediaBindingError(
        "BINDING_CANDIDATE_UNAVAILABLE",
        "Recovery evidence changed; refresh Library Integrity before choosing a target."
      );
    return candidate.domain;
  }

  async #liveSource(candidate: UnregisteredMediaCandidate): Promise<LiveBindingSource> {
    try {
      const libraryRoots = this.registeredRoots().filter(
        (root) => unregisteredMediaDomainForRoot(root) !== null
      );
      const contained = await containPath(candidate.path!, libraryRoots);
      if (!matchesCandidateRoot(candidate, contained.root, contained.relativePath))
        throw new UnregisteredMediaBindingError(
          "BINDING_CANDIDATE_STALE",
          "Source root evidence changed; refresh Library Integrity before binding it."
        );
      const [object, physical] = await Promise.all([
        lstatSourceIdentity(contained.realPath),
        statIdentity(contained.realPath),
      ]);
      if (
        object.type !== "file" ||
        object.deviceId !== physical.deviceId ||
        object.inode !== physical.inode ||
        object.sizeBytes !== physical.sizeBytes ||
        physical.deviceId !== candidate.deviceId ||
        physical.inode !== candidate.inode ||
        physical.sizeBytes !== candidate.sizeBytes ||
        physical.mtime !== candidate.mtime
      )
        throw new UnregisteredMediaBindingError(
          "BINDING_CANDIDATE_STALE",
          "Source evidence changed; refresh Library Integrity before binding it."
        );
      // Resolve a second time after the identity read: a directory swap between containment and
      // stat must not leave a now-external path eligible for the canonical state transition.
      const confirmed = await containPath(contained.realPath, libraryRoots);
      if (!matchesCandidateRoot(candidate, confirmed.root, confirmed.relativePath))
        throw new UnregisteredMediaBindingError(
          "BINDING_CANDIDATE_STALE",
          "Source root evidence changed; refresh Library Integrity before binding it."
        );
      return { path: confirmed.realPath, identity: physical };
    } catch (error) {
      if (error instanceof UnregisteredMediaBindingError) throw error;
      throw new UnregisteredMediaBindingError(
        "BINDING_CANDIDATE_STALE",
        "Source evidence cannot be revalidated safely; no attachment was applied."
      );
    }
  }

  async #targets(
    domain: UnregisteredMediaBindingDomain,
    query: string
  ): Promise<UnregisteredMediaBindingTarget[]> {
    const pattern = escapedContainsQuery(query);
    switch (domain) {
      case "podcast": {
        let statement = this.db
          .selectFrom("podcast_episodes as episode")
          .innerJoin("podcast_shows as show", "show.identity_id", "episode.show_identity_id")
          .leftJoin("file_assets as asset", "asset.id", "episode.file_asset_id")
          .select([
            "episode.identity_id as id",
            "episode.title as title",
            "episode.published_at as publishedAt",
            "episode.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "show.title as showTitle",
          ])
          .where((eb) =>
            eb.or([
              eb("episode.file_asset_id", "is", null),
              eb("asset.missing_since", "is not", null),
            ])
          );
        if (query)
          statement = statement.where((eb) =>
            eb.or([
              sql<boolean>`lower(episode.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(show.title) like ${pattern} escape ${"\\"}`,
            ])
          );
        const rows = await statement
          .orderBy("show.title")
          .orderBy("episode.published_at", "desc")
          .orderBy("episode.identity_id")
          .limit(50)
          .execute();
        return rows.map((row) => ({
          id: row.id,
          label: `${row.showTitle} — ${row.title}`,
          detail: targetDetail([row.publishedAt], "Podcast episode"),
          replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
        }));
      }
      case "creator": {
        let statement = this.db
          .selectFrom("creator_media as media")
          .leftJoin("creators as creator", "creator.identity_id", "media.creator_identity_id")
          .leftJoin("file_assets as asset", "asset.id", "media.file_asset_id")
          .select([
            "media.identity_id as id",
            "media.title as title",
            "media.provider as provider",
            "media.provider_media_id as providerMediaId",
            "media.published_at as publishedAt",
            "media.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "creator.name as creatorName",
          ])
          .where((eb) =>
            eb.or([
              eb("media.file_asset_id", "is", null),
              eb("asset.missing_since", "is not", null),
            ])
          );
        if (query)
          statement = statement.where((eb) =>
            eb.or([
              sql<boolean>`lower(media.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(media.provider_media_id) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(creator.name) like ${pattern} escape ${"\\"}`,
            ])
          );
        const rows = await statement
          .orderBy("media.published_at", "desc")
          .orderBy("media.identity_id")
          .limit(50)
          .execute();
        return rows.map((row) => ({
          id: row.id,
          label: `${row.creatorName ?? "Unknown creator"} — ${row.title}`,
          detail: targetDetail(
            [row.provider, row.providerMediaId, row.publishedAt],
            "Creator media"
          ),
          replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
        }));
      }
      case "adult": {
        let statement = this.db
          .selectFrom("adult_scenes as item")
          .leftJoin("file_assets as asset", "asset.id", "item.file_asset_id")
          .select([
            "item.identity_id as id",
            "item.title as title",
            "item.content_kind as kind",
            "item.studio as studio",
            "item.code as code",
            "item.release_date as releaseDate",
            "item.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
          ])
          .where((eb) =>
            eb.or([eb("item.file_asset_id", "is", null), eb("asset.missing_since", "is not", null)])
          );
        if (query)
          statement = statement.where((eb) =>
            eb.or([
              sql<boolean>`lower(item.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(item.studio) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(item.code) like ${pattern} escape ${"\\"}`,
            ])
          );
        const rows = await statement
          .orderBy("item.release_date", "desc")
          .orderBy("item.identity_id")
          .limit(50)
          .execute();
        return rows.map((row) => ({
          id: row.id,
          label: row.studio ? `${row.studio} — ${row.title}` : row.title,
          detail: targetDetail(
            [row.kind === "movie" ? "Movie" : "Scene", row.code, row.releaseDate],
            "Adult item"
          ),
          replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
        }));
      }
      case "comic": {
        let statement = this.db
          .selectFrom("comic_issues as issue")
          .innerJoin("comic_series as series", "series.identity_id", "issue.series_identity_id")
          .leftJoin("file_assets as asset", "asset.id", "issue.file_asset_id")
          .select([
            "issue.identity_id as id",
            "issue.issue_identifier as issueIdentifier",
            "issue.title as issueTitle",
            "issue.edition_type as editionType",
            "issue.cover_date as coverDate",
            "issue.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "series.title as seriesTitle",
          ])
          .where((eb) =>
            eb.or([
              eb("issue.file_asset_id", "is", null),
              eb("asset.missing_since", "is not", null),
            ])
          );
        if (query)
          statement = statement.where((eb) =>
            eb.or([
              sql<boolean>`lower(series.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(issue.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(issue.issue_identifier) like ${pattern} escape ${"\\"}`,
            ])
          );
        const rows = await statement
          .orderBy("series.title")
          .orderBy("issue.issue_sort_key")
          .orderBy("issue.identity_id")
          .limit(50)
          .execute();
        return rows.map((row) => ({
          id: row.id,
          label: `${row.seriesTitle} — #${row.issueIdentifier}${row.issueTitle ? `: ${row.issueTitle}` : ""}`,
          detail: targetDetail([row.editionType, row.coverDate], "Comic issue"),
          replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
        }));
      }
      case "book": {
        let statement = this.db
          .selectFrom("book_format_targets as target")
          .innerJoin("book_editions as edition", (join) =>
            join
              .onRef("edition.id", "=", "target.edition_id")
              .onRef("edition.work_identity_id", "=", "target.work_identity_id")
          )
          .innerJoin("works as work", "work.identity_id", "target.work_identity_id")
          .leftJoin("authors as author", "author.identity_id", "work.author_identity_id")
          .leftJoin("file_assets as fulfilled", "fulfilled.id", "target.fulfilled_asset_id")
          .select([
            "target.id as id",
            "target.format as format",
            "target.requirement as requirement",
            "target.state as state",
            "target.fulfilled_asset_id as fulfilledAssetId",
            "fulfilled.missing_since as missingSince",
            "edition.edition_name as editionName",
            "edition.isbn as isbn",
            "edition.language as language",
            "work.title as workTitle",
            "author.name as authorName",
          ])
          // An any-edition target proves no specific Edition and is therefore never recoverable by
          // selecting one opaque Integrity file.
          .where("target.edition_id", "is not", null)
          .where(
            sql<boolean>`not exists (
              select 1
              from edition_format_assets as current_mapping
              join file_assets as current_asset on current_asset.id = current_mapping.file_asset_id
              where current_mapping.edition_id = target.edition_id
                and lower(current_mapping.format) = lower(target.format)
                and current_asset.missing_since is null
            )`
          )
          .where((eb) =>
            eb.or([
              eb("target.state", "=", "wanted"),
              eb.and([
                eb("target.state", "=", "fulfilled"),
                eb("fulfilled.missing_since", "is not", null),
                sql<boolean>`exists (
                  select 1
                  from edition_format_assets as fulfilled_mapping
                  where fulfilled_mapping.edition_id = target.edition_id
                    and fulfilled_mapping.file_asset_id = target.fulfilled_asset_id
                    and lower(fulfilled_mapping.format) = lower(target.format)
                )`,
              ]),
            ])
          );
        if (query)
          statement = statement.where((eb) =>
            eb.or([
              sql<boolean>`lower(work.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(author.name) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(edition.edition_name) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(edition.isbn) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(target.format) like ${pattern} escape ${"\\"}`,
            ])
          );
        const rows = await statement
          .orderBy("author.name")
          .orderBy("work.title")
          .orderBy("edition.edition_name")
          .orderBy("target.format")
          .orderBy("target.id")
          .limit(50)
          .execute();
        return rows.map((row) => ({
          id: row.id,
          label: `${row.authorName ?? "Unknown author"} — ${row.workTitle}`,
          detail: targetDetail(
            [
              row.editionName,
              row.isbn ? `ISBN ${row.isbn}` : null,
              row.language,
              row.format.toUpperCase(),
              row.requirement === "required" ? "Required format" : "Optional format",
            ],
            "Edition-pinned Book format"
          ),
          replacesMissingAsset: Boolean(row.fulfilledAssetId && row.missingSince),
        }));
      }
      case "audiobook": {
        let statement = this.db
          .selectFrom("audiobook_parts as part")
          .innerJoin(
            "audiobook_representations as representation",
            "representation.id",
            "part.representation_id"
          )
          .innerJoin(
            "audiobook_editions as edition",
            "edition.identity_id",
            "representation.edition_identity_id"
          )
          .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
          .leftJoin("authors as author", "author.identity_id", "work.author_identity_id")
          .leftJoin("file_assets as asset", "asset.id", "part.file_asset_id")
          .select([
            "part.id as id",
            "part.disc_number as discNumber",
            "part.part_number as partNumber",
            "part.title as partTitle",
            "part.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "representation.kind as representationKind",
            "representation.container as container",
            "edition.subtitle as subtitle",
            "edition.language as language",
            "work.title as workTitle",
            "author.name as authorName",
          ])
          .where((eb) =>
            eb.or([eb("part.file_asset_id", "is", null), eb("asset.missing_since", "is not", null)])
          );
        if (query)
          statement = statement.where((eb) =>
            eb.or([
              sql<boolean>`lower(work.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(author.name) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(edition.subtitle) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(part.title) like ${pattern} escape ${"\\"}`,
            ])
          );
        const rows = await statement
          .orderBy("author.name")
          .orderBy("work.title")
          .orderBy("representation.created_at")
          .orderBy("part.disc_number")
          .orderBy("part.part_number")
          .orderBy("part.id")
          .limit(50)
          .execute();
        return rows.map((row) => ({
          id: row.id,
          label: `${row.authorName ?? "Unknown author"} — ${row.workTitle}`,
          detail: targetDetail(
            [
              row.subtitle,
              row.language,
              row.representationKind === "single-file"
                ? "Single-file representation"
                : "Multi-file representation",
              row.container,
              row.discNumber === null ? null : `Disc ${row.discNumber}`,
              `Part ${row.partNumber}`,
              row.partTitle,
            ],
            "Audiobook part"
          ),
          replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
        }));
      }
      case "music": {
        let statement = this.db
          .selectFrom("tracks as track")
          .innerJoin("album_editions as edition", "edition.id", "track.album_edition_id")
          .innerJoin(
            "album_groups as album",
            "album.identity_id",
            "edition.album_group_identity_id"
          )
          .innerJoin("artists as artist", "artist.identity_id", "album.artist_identity_id")
          .leftJoin("track_file_mappings as mapping", "mapping.track_id", "track.id")
          .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
          .select([
            "track.id as id",
            "track.disc_number as discNumber",
            "track.track_number as trackNumber",
            "track.title as trackTitle",
            "track.duration_seconds as durationSeconds",
            "mapping.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "edition.name as editionName",
            "album.title as albumTitle",
            "album.release_year as releaseYear",
            "artist.name as artistName",
          ])
          .where(
            sql<boolean>`(
              not exists (
                select 1 from track_file_mappings as target_mapping
                where target_mapping.track_id = track.id
              )
              or (
                (select count(*) from track_file_mappings as target_mapping
                  where target_mapping.track_id = track.id) = 1
                and exists (
                  select 1
                  from track_file_mappings as missing_mapping
                  join file_assets as missing_asset on missing_asset.id = missing_mapping.file_asset_id
                  where missing_mapping.track_id = track.id
                    and missing_asset.missing_since is not null
                )
              )
            )`
          );
        if (query)
          statement = statement.where((eb) =>
            eb.or([
              sql<boolean>`lower(artist.name) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(album.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(edition.name) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(track.title) like ${pattern} escape ${"\\"}`,
            ])
          );
        const rows = await statement
          .orderBy("artist.name")
          .orderBy("album.title")
          .orderBy("edition.name")
          .orderBy("track.disc_number")
          .orderBy("track.track_number")
          .orderBy("track.id")
          .limit(50)
          .execute();
        return rows.map((row) => ({
          id: row.id,
          label: `${row.artistName} — ${row.albumTitle}`,
          detail: targetDetail(
            [
              row.editionName,
              row.releaseYear === null ? null : String(row.releaseYear),
              `Disc ${row.discNumber}`,
              `Track ${row.trackNumber}`,
              row.trackTitle,
              row.durationSeconds === null ? null : `${row.durationSeconds}s`,
            ],
            "Music track"
          ),
          replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
        }));
      }
      case "rom": {
        let statement = this.db
          .selectFrom("game_editions as edition")
          .innerJoin("games as game", "game.identity_id", "edition.game_identity_id")
          .innerJoin("game_platforms as platform", "platform.id", "game.platform_id")
          .leftJoin("file_assets as asset", "asset.id", "edition.file_asset_id")
          .select([
            "edition.id as id",
            "edition.region as region",
            "edition.revision as revision",
            "edition.disc_number as discNumber",
            "edition.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "game.title as gameTitle",
            "platform.name as platformName",
          ])
          .where("edition.directory_path", "is", null)
          .where((eb) =>
            eb.or([
              eb("edition.file_asset_id", "is", null),
              eb("asset.missing_since", "is not", null),
            ])
          );
        if (query)
          statement = statement.where((eb) =>
            eb.or([
              sql<boolean>`lower(game.title) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(platform.name) like ${pattern} escape ${"\\"}`,
              sql<boolean>`lower(edition.region) like ${pattern} escape ${"\\"}`,
            ])
          );
        const rows = await statement
          .orderBy("game.title")
          .orderBy("platform.name")
          .orderBy("edition.id")
          .limit(50)
          .execute();
        return rows.map((row) => ({
          id: row.id,
          label: `${row.gameTitle} — ${row.platformName}`,
          detail: targetDetail(
            [
              row.region,
              row.revision ? `Revision ${row.revision}` : null,
              row.discNumber === null ? null : `Disc ${row.discNumber}`,
            ],
            "Single-file game edition"
          ),
          replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
        }));
      }
    }
  }

  async #target(
    domain: UnregisteredMediaBindingDomain,
    id: string,
    reader: ReadDb = this.db
  ): Promise<
    (BindingTargetState & { assetDeviceId: string | null; assetInode: string | null }) | null
  > {
    switch (domain) {
      case "podcast": {
        const row = await reader
          .selectFrom("podcast_episodes as episode")
          .innerJoin("podcast_shows as show", "show.identity_id", "episode.show_identity_id")
          .leftJoin("file_assets as asset", "asset.id", "episode.file_asset_id")
          .select([
            "episode.identity_id as id",
            "episode.title as title",
            "episode.published_at as publishedAt",
            "episode.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "asset.device_id as assetDeviceId",
            "asset.inode as assetInode",
            "show.title as showTitle",
          ])
          .where("episode.identity_id", "=", id)
          .executeTakeFirst();
        return row
          ? {
              id: row.id,
              domain,
              label: `${row.showTitle} — ${row.title}`,
              detail: targetDetail([row.publishedAt], "Podcast episode"),
              replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
              fileAssetId: row.fileAssetId,
              missingSince: row.missingSince,
              directoryPath: null,
              representationId: null,
              assetDeviceId: row.assetDeviceId,
              assetInode: row.assetInode,
            }
          : null;
      }
      case "creator": {
        const row = await reader
          .selectFrom("creator_media as media")
          .leftJoin("creators as creator", "creator.identity_id", "media.creator_identity_id")
          .leftJoin("file_assets as asset", "asset.id", "media.file_asset_id")
          .select([
            "media.identity_id as id",
            "media.title as title",
            "media.provider as provider",
            "media.provider_media_id as providerMediaId",
            "media.published_at as publishedAt",
            "media.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "asset.device_id as assetDeviceId",
            "asset.inode as assetInode",
            "creator.name as creatorName",
          ])
          .where("media.identity_id", "=", id)
          .executeTakeFirst();
        return row
          ? {
              id: row.id,
              domain,
              label: `${row.creatorName ?? "Unknown creator"} — ${row.title}`,
              detail: targetDetail(
                [row.provider, row.providerMediaId, row.publishedAt],
                "Creator media"
              ),
              replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
              fileAssetId: row.fileAssetId,
              missingSince: row.missingSince,
              directoryPath: null,
              representationId: null,
              assetDeviceId: row.assetDeviceId,
              assetInode: row.assetInode,
            }
          : null;
      }
      case "adult": {
        const row = await reader
          .selectFrom("adult_scenes as item")
          .leftJoin("file_assets as asset", "asset.id", "item.file_asset_id")
          .select([
            "item.identity_id as id",
            "item.title as title",
            "item.content_kind as kind",
            "item.studio as studio",
            "item.code as code",
            "item.release_date as releaseDate",
            "item.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "asset.device_id as assetDeviceId",
            "asset.inode as assetInode",
          ])
          .where("item.identity_id", "=", id)
          .executeTakeFirst();
        return row
          ? {
              id: row.id,
              domain,
              label: row.studio ? `${row.studio} — ${row.title}` : row.title,
              detail: targetDetail(
                [row.kind === "movie" ? "Movie" : "Scene", row.code, row.releaseDate],
                "Adult item"
              ),
              replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
              fileAssetId: row.fileAssetId,
              missingSince: row.missingSince,
              directoryPath: null,
              representationId: null,
              adultKind: row.kind,
              assetDeviceId: row.assetDeviceId,
              assetInode: row.assetInode,
            }
          : null;
      }
      case "comic": {
        const row = await reader
          .selectFrom("comic_issues as issue")
          .innerJoin("comic_series as series", "series.identity_id", "issue.series_identity_id")
          .leftJoin("file_assets as asset", "asset.id", "issue.file_asset_id")
          .select([
            "issue.identity_id as id",
            "issue.issue_identifier as issueIdentifier",
            "issue.title as issueTitle",
            "issue.edition_type as editionType",
            "issue.cover_date as coverDate",
            "issue.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "asset.device_id as assetDeviceId",
            "asset.inode as assetInode",
            "series.title as seriesTitle",
          ])
          .where("issue.identity_id", "=", id)
          .executeTakeFirst();
        return row
          ? {
              id: row.id,
              domain,
              label: `${row.seriesTitle} — #${row.issueIdentifier}${row.issueTitle ? `: ${row.issueTitle}` : ""}`,
              detail: targetDetail([row.editionType, row.coverDate], "Comic issue"),
              replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
              fileAssetId: row.fileAssetId,
              missingSince: row.missingSince,
              directoryPath: null,
              representationId: null,
              assetDeviceId: row.assetDeviceId,
              assetInode: row.assetInode,
            }
          : null;
      }
      case "book": {
        const row = await reader
          .selectFrom("book_format_targets as target")
          .innerJoin("book_editions as edition", (join) =>
            join
              .onRef("edition.id", "=", "target.edition_id")
              .onRef("edition.work_identity_id", "=", "target.work_identity_id")
          )
          .innerJoin("works as work", "work.identity_id", "target.work_identity_id")
          .leftJoin("authors as author", "author.identity_id", "work.author_identity_id")
          .select([
            "target.id as id",
            "target.work_identity_id as workIdentityId",
            "target.edition_id as editionId",
            "target.format as format",
            "target.requirement as requirement",
            "target.state as state",
            "target.fulfilled_asset_id as fulfilledAssetId",
            "edition.edition_name as editionName",
            "edition.isbn as isbn",
            "edition.language as language",
            "work.title as workTitle",
            "author.name as authorName",
          ])
          .where("target.id", "=", id)
          .where("target.edition_id", "is not", null)
          .executeTakeFirst();
        if (!row || !row.editionId) return null;

        const current = await reader
          .selectFrom("edition_format_assets as mapping")
          .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
          .select([
            "asset.id as fileAssetId",
            "asset.missing_since as missingSince",
            "asset.device_id as assetDeviceId",
            "asset.inode as assetInode",
          ])
          .where("mapping.edition_id", "=", row.editionId)
          .where(sql<boolean>`lower(mapping.format) = lower(${row.format})`)
          .where("asset.missing_since", "is", null)
          .orderBy("asset.id")
          .executeTakeFirst();
        const fulfilled = row.fulfilledAssetId
          ? await reader
              .selectFrom("edition_format_assets as mapping")
              .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
              .select([
                "asset.id as fileAssetId",
                "asset.missing_since as missingSince",
                "asset.device_id as assetDeviceId",
                "asset.inode as assetInode",
              ])
              .where("mapping.edition_id", "=", row.editionId)
              .where("mapping.file_asset_id", "=", row.fulfilledAssetId)
              .where(sql<boolean>`lower(mapping.format) = lower(${row.format})`)
              .executeTakeFirst()
          : undefined;
        const attachment = current ?? fulfilled;
        const replacesMissingAsset = Boolean(
          !current && fulfilled?.fileAssetId && fulfilled.missingSince
        );
        return {
          id: row.id,
          domain,
          label: `${row.authorName ?? "Unknown author"} — ${row.workTitle}`,
          detail: targetDetail(
            [
              row.editionName,
              row.isbn ? `ISBN ${row.isbn}` : null,
              row.language,
              row.format.toUpperCase(),
              row.requirement === "required" ? "Required format" : "Optional format",
            ],
            "Edition-pinned Book format"
          ),
          replacesMissingAsset,
          fileAssetId: attachment?.fileAssetId ?? null,
          missingSince: attachment?.missingSince ?? null,
          directoryPath: null,
          representationId: null,
          assetDeviceId: attachment?.assetDeviceId ?? null,
          assetInode: attachment?.assetInode ?? null,
          book: {
            workIdentityId: row.workIdentityId,
            editionId: row.editionId,
            format: row.format,
            state: row.state,
            fulfilledAssetId: row.fulfilledAssetId,
            eligible: !current && (row.state === "wanted" || replacesMissingAsset),
          },
        };
      }
      case "audiobook": {
        const row = await reader
          .selectFrom("audiobook_parts as part")
          .innerJoin(
            "audiobook_representations as representation",
            "representation.id",
            "part.representation_id"
          )
          .innerJoin(
            "audiobook_editions as edition",
            "edition.identity_id",
            "representation.edition_identity_id"
          )
          .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
          .leftJoin("authors as author", "author.identity_id", "work.author_identity_id")
          .leftJoin("file_assets as asset", "asset.id", "part.file_asset_id")
          .select([
            "part.id as id",
            "part.representation_id as representationId",
            "part.disc_number as discNumber",
            "part.part_number as partNumber",
            "part.title as partTitle",
            "part.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "asset.device_id as assetDeviceId",
            "asset.inode as assetInode",
            "representation.kind as representationKind",
            "representation.container as container",
            "edition.subtitle as subtitle",
            "edition.language as language",
            "work.title as workTitle",
            "author.name as authorName",
          ])
          .where("part.id", "=", id)
          .executeTakeFirst();
        return row
          ? {
              id: row.id,
              domain,
              label: `${row.authorName ?? "Unknown author"} — ${row.workTitle}`,
              detail: targetDetail(
                [
                  row.subtitle,
                  row.language,
                  row.representationKind === "single-file"
                    ? "Single-file representation"
                    : "Multi-file representation",
                  row.container,
                  row.discNumber === null ? null : `Disc ${row.discNumber}`,
                  `Part ${row.partNumber}`,
                  row.partTitle,
                ],
                "Audiobook part"
              ),
              replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
              fileAssetId: row.fileAssetId,
              missingSince: row.missingSince,
              directoryPath: null,
              representationId: row.representationId,
              assetDeviceId: row.assetDeviceId,
              assetInode: row.assetInode,
            }
          : null;
      }
      case "music": {
        const row = await reader
          .selectFrom("tracks as track")
          .innerJoin("album_editions as edition", "edition.id", "track.album_edition_id")
          .innerJoin(
            "album_groups as album",
            "album.identity_id",
            "edition.album_group_identity_id"
          )
          .innerJoin("artists as artist", "artist.identity_id", "album.artist_identity_id")
          .select([
            "track.id as id",
            "track.disc_number as discNumber",
            "track.track_number as trackNumber",
            "track.title as trackTitle",
            "track.duration_seconds as durationSeconds",
            "edition.name as editionName",
            "album.title as albumTitle",
            "album.release_year as releaseYear",
            "artist.name as artistName",
          ])
          .where("track.id", "=", id)
          .executeTakeFirst();
        if (!row) return null;

        const mappings = await reader
          .selectFrom("track_file_mappings as mapping")
          .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
          .select([
            "mapping.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "asset.device_id as assetDeviceId",
            "asset.inode as assetInode",
          ])
          .where("mapping.track_id", "=", row.id)
          .orderBy("mapping.file_asset_id")
          .execute();
        const attachment = mappings.length === 1 ? mappings[0]! : null;
        const eligible =
          mappings.length === 0 || (mappings.length === 1 && attachment!.missingSince !== null);
        return {
          id: row.id,
          domain,
          label: `${row.artistName} — ${row.albumTitle}`,
          detail: targetDetail(
            [
              row.editionName,
              row.releaseYear === null ? null : String(row.releaseYear),
              `Disc ${row.discNumber}`,
              `Track ${row.trackNumber}`,
              row.trackTitle,
              row.durationSeconds === null ? null : `${row.durationSeconds}s`,
            ],
            "Music track"
          ),
          replacesMissingAsset: Boolean(attachment?.fileAssetId && attachment.missingSince),
          fileAssetId: attachment?.fileAssetId ?? null,
          missingSince: attachment?.missingSince ?? null,
          directoryPath: null,
          representationId: null,
          assetDeviceId: attachment?.assetDeviceId ?? null,
          assetInode: attachment?.assetInode ?? null,
          music: { mappingCount: mappings.length, eligible },
        };
      }
      case "rom": {
        const row = await reader
          .selectFrom("game_editions as edition")
          .innerJoin("games as game", "game.identity_id", "edition.game_identity_id")
          .innerJoin("game_platforms as platform", "platform.id", "game.platform_id")
          .leftJoin("file_assets as asset", "asset.id", "edition.file_asset_id")
          .select([
            "edition.id as id",
            "edition.region as region",
            "edition.revision as revision",
            "edition.disc_number as discNumber",
            "edition.directory_path as directoryPath",
            "edition.file_asset_id as fileAssetId",
            "asset.missing_since as missingSince",
            "asset.device_id as assetDeviceId",
            "asset.inode as assetInode",
            "game.title as gameTitle",
            "platform.name as platformName",
          ])
          .where("edition.id", "=", id)
          .executeTakeFirst();
        return row
          ? {
              id: row.id,
              domain,
              label: `${row.gameTitle} — ${row.platformName}`,
              detail: targetDetail(
                [
                  row.region,
                  row.revision ? `Revision ${row.revision}` : null,
                  row.discNumber === null ? null : `Disc ${row.discNumber}`,
                ],
                "Single-file game edition"
              ),
              replacesMissingAsset: Boolean(row.fileAssetId && row.missingSince),
              fileAssetId: row.fileAssetId,
              missingSince: row.missingSince,
              directoryPath: row.directoryPath,
              representationId: null,
              assetDeviceId: row.assetDeviceId,
              assetInode: row.assetInode,
            }
          : null;
      }
    }
  }

  #publicTarget(target: BindingTargetState): UnregisteredMediaBindingTarget {
    return {
      id: target.id,
      label: target.label,
      detail: target.detail,
      replacesMissingAsset: target.replacesMissingAsset,
    };
  }

  async #attachTarget(trx: Db, target: BindingTargetState, fileAssetId: string, now: string) {
    const previous = target.fileAssetId;
    // When replacing a missing attachment, retain the exact predicate that made it eligible. A
    // concurrent Integrity repair can restore the old asset without changing the target foreign
    // key; a foreign-key-only CAS would otherwise overwrite a now-current target.
    const attachmentStillEligible =
      previous === null
        ? sql<boolean>`1 = 1`
        : sql<boolean>`exists (
            select 1
            from file_assets as previous_asset
            where previous_asset.id = ${previous}
              and previous_asset.missing_since is not null
          )`;
    switch (target.domain) {
      case "podcast":
        return trx
          .updateTable("podcast_episodes")
          .set({ file_asset_id: fileAssetId, wanted: 0, last_error: null, updated_at: now })
          .where("identity_id", "=", target.id)
          .where("file_asset_id", previous === null ? "is" : "=", previous)
          .where(attachmentStillEligible)
          .executeTakeFirst();
      case "creator":
        return trx
          .updateTable("creator_media")
          .set({ file_asset_id: fileAssetId, wanted: 0, updated_at: now })
          .where("identity_id", "=", target.id)
          .where("file_asset_id", previous === null ? "is" : "=", previous)
          .where(attachmentStillEligible)
          .executeTakeFirst();
      case "adult":
        return trx
          .updateTable("adult_scenes")
          .set({ file_asset_id: fileAssetId, wanted: 0, last_error: null, updated_at: now })
          .where("identity_id", "=", target.id)
          .where("file_asset_id", previous === null ? "is" : "=", previous)
          .where(attachmentStillEligible)
          .executeTakeFirst();
      case "comic": {
        const linked = await trx
          .updateTable("comic_issues")
          .set({ file_asset_id: fileAssetId, wanted: 0, updated_at: now })
          .where("identity_id", "=", target.id)
          .where("file_asset_id", previous === null ? "is" : "=", previous)
          .where(attachmentStillEligible)
          .executeTakeFirst();
        if (Number(linked.numUpdatedRows) === 1) await new ComicRepository(trx).releaseMylarHold(target.id);
        return linked;
      }
      case "book":
        return this.#attachBookFormat(trx, target, fileAssetId, now);
      case "audiobook":
        return this.#attachAudiobookPart(trx, target, fileAssetId, now);
      case "music":
        return this.#attachMusicTrack(trx, target, fileAssetId);
      case "rom":
        return trx
          .updateTable("game_editions")
          .set({ file_asset_id: fileAssetId })
          .where("id", "=", target.id)
          .where("directory_path", "is", null)
          .where("file_asset_id", previous === null ? "is" : "=", previous)
          .where(attachmentStillEligible)
          .executeTakeFirst();
    }
  }

  async #attachBookFormat(trx: Db, target: BindingTargetState, fileAssetId: string, now: string) {
    const book = target.book;
    if (!book)
      throw new UnregisteredMediaBindingError(
        "BINDING_TARGET_INVALID",
        "Choose an existing edition-pinned Book format target."
      );

    // The target row is the serialization/CAS boundary. Besides its durable selection fields, the
    // predicate re-proves that no current asset now satisfies the same Edition + format. A restored
    // missing asset therefore wins the race and rolls this recovery transaction back.
    const fulfilledAssetStillEligible =
      book.state === "wanted"
        ? sql<boolean>`1 = 1`
        : sql<boolean>`exists (
            select 1
            from edition_format_assets as previous_mapping
            join file_assets as previous_asset on previous_asset.id = previous_mapping.file_asset_id
            where previous_mapping.edition_id = ${book.editionId}
              and previous_mapping.file_asset_id = ${book.fulfilledAssetId}
              and lower(previous_mapping.format) = lower(${book.format})
              and previous_asset.missing_since is not null
          )`;
    const attached = await trx
      .updateTable("book_format_targets")
      .set({
        state: "fulfilled",
        fulfilled_asset_id: fileAssetId,
        last_evaluated_at: now,
        updated_at: now,
      })
      .where("id", "=", target.id)
      .where("work_identity_id", "=", book.workIdentityId)
      .where("edition_id", "=", book.editionId)
      .where("format", "=", book.format)
      .where("state", "=", book.state)
      .where(
        "fulfilled_asset_id",
        book.fulfilledAssetId === null ? "is" : "=",
        book.fulfilledAssetId
      )
      .where(fulfilledAssetStillEligible)
      .where(
        sql<boolean>`not exists (
          select 1
          from edition_format_assets as current_mapping
          join file_assets as current_asset on current_asset.id = current_mapping.file_asset_id
          where current_mapping.edition_id = ${book.editionId}
            and lower(current_mapping.format) = lower(${book.format})
            and current_asset.missing_since is null
        )`
      )
      .executeTakeFirst();
    if (Number(attached.numUpdatedRows) !== 1) return attached;

    await trx
      .insertInto("edition_format_assets")
      .values({
        edition_id: book.editionId,
        file_asset_id: fileAssetId,
        format: book.format,
        part_number: null,
      })
      .execute();
    return attached;
  }

  async #attachAudiobookPart(
    trx: Db,
    target: BindingTargetState,
    fileAssetId: string,
    now: string
  ) {
    const representationId = target.representationId;
    if (!representationId)
      throw new UnregisteredMediaBindingError(
        "BINDING_TARGET_INVALID",
        "Choose an existing audiobook part in an existing representation."
      );

    // Serialize sibling-part recovery through the representation row. On PostgreSQL a concurrent
    // binder waits here; its subsequent aggregate read therefore sees the preceding committed part.
    // SQLite already serializes the write transaction, and uses the same portable update contract.
    const representation = await trx
      .updateTable("audiobook_representations")
      .set({ updated_at: now })
      .where("id", "=", representationId)
      .executeTakeFirst();
    if (Number(representation.numUpdatedRows) !== 1)
      throw new UnregisteredMediaBindingError(
        "BINDING_TARGET_CONFLICT",
        "The audiobook representation changed while it was being bound; refresh it before retrying."
      );

    const attachmentStillEligible =
      target.fileAssetId === null
        ? sql<boolean>`1 = 1`
        : sql<boolean>`exists (
            select 1
            from file_assets as previous_asset
            where previous_asset.id = ${target.fileAssetId}
              and previous_asset.missing_since is not null
          )`;
    const attached = await trx
      .updateTable("audiobook_parts")
      .set({ file_asset_id: fileAssetId, status: "present" })
      .where("id", "=", target.id)
      .where("representation_id", "=", representationId)
      .where("file_asset_id", target.fileAssetId === null ? "is" : "=", target.fileAssetId)
      .where(attachmentStillEligible)
      .executeTakeFirst();
    if (Number(attached.numUpdatedRows) !== 1) return attached;

    const parts = await trx
      .selectFrom("audiobook_parts as part")
      .leftJoin("file_assets as asset", "asset.id", "part.file_asset_id")
      .select([
        "part.file_asset_id as fileAssetId",
        "part.status as status",
        "asset.missing_since as missingSince",
      ])
      .where("part.representation_id", "=", representationId)
      .execute();
    const presentCount = parts.filter(
      (part) => part.fileAssetId !== null && part.status === "present" && part.missingSince === null
    ).length;
    const expectedParts = parts.filter((part) => part.status !== "duplicate");
    const complete = expectedParts.length > 0 && presentCount === expectedParts.length;
    await trx
      .updateTable("audiobook_representations")
      .set({
        part_count: presentCount,
        status: complete ? "filled" : "incomplete",
        updated_at: now,
      })
      .where("id", "=", representationId)
      .executeTakeFirst();
    return attached;
  }

  async #attachMusicTrack(trx: Db, target: BindingTargetState, fileAssetId: string) {
    const music = target.music;
    if (!music)
      throw new UnregisteredMediaBindingError(
        "BINDING_TARGET_INVALID",
        "Choose an existing Music track."
      );

    // Serialize mutation through the selected track row. PostgreSQL then combines this row lock
    // with the surrounding serializable transaction; SQLite already serializes write transactions.
    const locked = await trx
      .updateTable("tracks")
      .set({ monitored: sql<number>`monitored` })
      .where("id", "=", target.id)
      .executeTakeFirst();
    if (Number(locked.numUpdatedRows) !== 1) return { numUpdatedRows: 0n };

    const current = await trx
      .selectFrom("track_file_mappings as mapping")
      .innerJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
      .select(["mapping.file_asset_id as fileAssetId", "asset.missing_since as missingSince"])
      .where("mapping.track_id", "=", target.id)
      .orderBy("mapping.file_asset_id")
      .execute();
    const expectedStillEligible =
      target.fileAssetId === null
        ? music.mappingCount === 0 && current.length === 0
        : music.mappingCount === 1 &&
          current.length === 1 &&
          current[0]!.fileAssetId === target.fileAssetId &&
          current[0]!.missingSince !== null;
    if (!expectedStillEligible) return { numUpdatedRows: 0n };

    if (target.fileAssetId !== null)
      await trx
        .deleteFrom("track_file_mappings")
        .where("track_id", "=", target.id)
        .where("file_asset_id", "=", target.fileAssetId)
        .execute();
    await trx
      .insertInto("track_file_mappings")
      .values({ track_id: target.id, file_asset_id: fileAssetId })
      .execute();
    return { numUpdatedRows: 1n };
  }
}

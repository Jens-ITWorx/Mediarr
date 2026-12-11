import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { lockQualityProfileReferences, nowIso, sql, type Db } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  defaultVideoRoots,
  resolveVideoRoots,
  withRepresentationWrite,
  type RepresentationSlot,
} from "@mediarr/domain";
import {
  lstatSourceIdentity,
  OwnershipGraph,
  sourceContentSnapshot,
  statIdentity,
  type SourceObjectIdentity,
  type StatIdentity,
} from "@mediarr/storage";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";

const VIDEO_EXTENSIONS = new Set([".mkv", ".mp4", ".avi", ".m4v", ".ts", ".webm", ".wmv", ".mov"]);
const MAX_NFO_BYTES = 256 * 1024;
const POSTGRES_SERIES_RECONSTRUCTION_LOCK = 0x53524543;

export interface SeriesReconstructionSelection {
  rootId: string;
  relativePath: string;
  candidateId: string;
  representationProfileId: string;
  slotKey: string;
}

export interface SeriesReconstructionAlias {
  provider: "tvdb" | "tmdb" | "imdb";
  namespace: "series";
  value: string;
}

export interface SeriesReconstructionPreview {
  status: "ready";
  identity: {
    title: string;
    year: number | null;
    aliases: SeriesReconstructionAlias[];
  };
  episode: {
    title: string;
    seasonNumber: number;
    episodeNumber: number;
  };
  selection: {
    representationProfileId: string;
    slotKey: string;
    rootFolderId: string;
    qualityProfileId: string | null;
  };
  source: {
    rootId: string;
    relativePath: string;
    episodeNfoRelativePath: string;
    seriesNfoRelativePath: string;
  };
  mediaSha256: string;
  episodeNfoSha256: string;
  seriesNfoSha256: string;
  previewToken: string;
  mediaBytesMutated: false;
}

export interface SeriesReconstructionResult {
  status: "reconstructed" | "already-reconstructed";
  identity: { title: string; year: number | null };
  episode: SeriesReconstructionPreview["episode"];
  selection: SeriesReconstructionPreview["selection"];
  source: SeriesReconstructionPreview["source"];
  mediaSha256: string;
  episodeNfoSha256: string;
  seriesNfoSha256: string;
  mediaBytesMutated: false;
}

export interface SeriesPackReconstructionSelection {
  rootId: string;
  candidates: Array<{
    relativePath: string;
    candidateId: string;
  }>;
  representationProfileId: string;
  slotKey: string;
}

export interface SeriesPackReconstructionItemPreview {
  episode: SeriesReconstructionPreview["episode"];
  source: {
    relativePath: string;
    episodeNfoRelativePath: string;
  };
  mediaSha256: string;
  episodeNfoSha256: string;
}

export interface SeriesPackReconstructionPreview {
  status: "ready";
  identity: SeriesReconstructionPreview["identity"];
  /** Single-season compatibility field; null when the reviewed pack spans seasons. */
  seasonNumber: number | null;
  /** Sorted, unique seasons proven by the reviewed episode NFO evidence. */
  seasonNumbers: number[];
  selection: SeriesReconstructionPreview["selection"];
  source: {
    rootId: string;
    seriesNfoRelativePath: string;
  };
  items: SeriesPackReconstructionItemPreview[];
  seriesNfoSha256: string;
  previewToken: string;
  mediaBytesMutated: false;
}

export interface SeriesPackReconstructionResult {
  status: "reconstructed" | "already-reconstructed";
  identity: { title: string; year: number | null };
  seasonNumber: number | null;
  seasonNumbers: number[];
  selection: SeriesPackReconstructionPreview["selection"];
  source: SeriesPackReconstructionPreview["source"];
  items: SeriesPackReconstructionItemPreview[];
  seriesNfoSha256: string;
  mediaBytesMutated: false;
}

interface LiveEvidence {
  root: RegisteredRoot;
  mediaPath: string;
  mediaIdentity: StatIdentity;
  episodeNfoIdentity: StatIdentity;
  seriesNfoIdentity: StatIdentity;
  episodeNfoRelativePath: string;
  seriesNfoRelativePath: string;
  existingFileAssetIds: string[];
  identity: SeriesReconstructionPreview["identity"];
  episode: SeriesReconstructionPreview["episode"];
  slot: RepresentationSlot;
  rootFolderId: string;
  mediaSha256: string;
  episodeNfoSha256: string;
  seriesNfoSha256: string;
}

interface PackItemEvidence {
  candidate: SeriesPackReconstructionSelection["candidates"][number];
  evidence: LiveEvidence;
}

export class SeriesReconstructionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeriesReconstructionError";
  }
}

export class SeriesReconstructionService {
  private writerTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly roots: () => RegisteredRoot[],
    private readonly databaseDriver: "sqlite" | "postgres" = "sqlite"
  ) {}

  async preview(input: SeriesReconstructionSelection): Promise<SeriesReconstructionPreview> {
    const evidence = await this.#evidence(input);
    return this.#publicPreview(input, evidence);
  }

  async previewPack(
    input: SeriesPackReconstructionSelection
  ): Promise<SeriesPackReconstructionPreview> {
    const items = await this.#packEvidences(input);
    return this.#publicPackPreview(input, items);
  }

  async applyPack(
    input: SeriesPackReconstructionSelection & {
      previewToken: string;
      actorId?: string | null;
      correlationId?: string | null;
    }
  ): Promise<SeriesPackReconstructionResult> {
    return this.#serializeWriter(async () => {
      const execute = async (db: Db): Promise<SeriesPackReconstructionResult> => {
        const transaction = db.transaction();
        const serialized =
          this.databaseDriver === "postgres"
            ? transaction.setIsolationLevel("serializable")
            : transaction;
        return serialized.execute(async (trx) => {
          await withRepresentationWrite(trx, async () => undefined);
          if (this.databaseDriver === "postgres") {
            await trx
              .selectFrom("root_folders")
              .select("id")
              .where("domain", "=", "series")
              .where("path", "=", this.#rootPath(input.rootId))
              .forUpdate()
              .execute();
          }

          const items = await this.#packEvidences(input, true, trx);
          const reviewed = this.#publicPackPreview(input, items);
          if (reviewed.previewToken !== input.previewToken)
            throw new SeriesReconstructionError(
              "The reviewed Series pack, NFO, media, profile or slot evidence changed; preview again."
            );

          const first = items[0]!.evidence;
          const aliasRows = await trx
            .selectFrom("external_aliases")
            .select(["identity_id", "provider", "namespace", "value"])
            .where((eb) =>
              eb.or(
                first.identity.aliases.map((alias) =>
                  eb.and([
                    eb("provider", "=", alias.provider),
                    eb("namespace", "=", alias.namespace),
                    eb("value", "=", alias.value),
                  ])
                )
              )
            )
            .execute();

          if (aliasRows.length > 0) {
            const prior = await this.#idempotentPackResult(trx, reviewed, items, aliasRows);
            if (prior) return prior;
            throw new SeriesReconstructionError(
              "An authoritative tvshow.nfo provider identity is already registered to different evidence."
            );
          }
          if (items.some((item) => item.evidence.existingFileAssetIds.length > 0))
            throw new SeriesReconstructionError(
              "One or more selected episodes already have file inventory or physical-file evidence; use normal recovery."
            );

          await lockQualityProfileReferences(
            trx,
            items.map((item) => item.evidence.slot.qualityProfileId)
          );
          const now = nowIso();
          const seriesIdentityId = randomUUID();
          const seasonRows = reviewed.seasonNumbers.map((seasonNumber) => ({
            id: randomUUID(),
            series_identity_id: seriesIdentityId,
            season_number: seasonNumber,
            monitored: 1 as const,
          }));

          await trx
            .insertInto("media_identities")
            .values({ id: seriesIdentityId, kind: "series", created_at: now, updated_at: now })
            .execute();
          await trx
            .insertInto("series")
            .values({
              identity_id: seriesIdentityId,
              title: first.identity.title,
              sort_title: first.identity.title.toLowerCase(),
              year: first.identity.year,
              status: "unknown",
              monitored: 1,
              monitor_policy: null,
              representation_profile_id: input.representationProfileId,
              added_at: now,
              updated_at: now,
            })
            .execute();
          await trx
            .insertInto("external_aliases")
            .values(
              first.identity.aliases.map((alias) => ({
                id: randomUUID(),
                identity_id: seriesIdentityId,
                provider: alias.provider,
                namespace: alias.namespace,
                value: alias.value,
                confidence: 1,
                verified_at: now,
                created_at: now,
              }))
            )
            .execute();
          await trx.insertInto("seasons").values(seasonRows).execute();

          const auditItems: Array<Record<string, unknown>> = [];
          for (const item of items) {
            const evidence = item.evidence;
            const episodeIdentityId = randomUUID();
            const representationId = randomUUID();
            const fileAssetId = randomUUID();

            await trx
              .insertInto("media_identities")
              .values({
                id: episodeIdentityId,
                kind: "episode",
                created_at: now,
                updated_at: now,
              })
              .execute();
            await trx
              .insertInto("episodes")
              .values({
                identity_id: episodeIdentityId,
                series_identity_id: seriesIdentityId,
                season_number: evidence.episode.seasonNumber,
                episode_number: evidence.episode.episodeNumber,
                absolute_number: null,
                title: evidence.episode.title,
                air_date: null,
                monitored: 1,
                updated_at: now,
              })
              .execute();
            await trx
              .insertInto("episode_representations")
              .values({
                id: representationId,
                episode_identity_id: episodeIdentityId,
                slot_key: input.slotKey,
                quality_profile_id: evidence.slot.qualityProfileId,
                root_folder_id: evidence.slot.rootFolderId,
                monitored: 1,
                status: "filled",
                created_at: now,
                updated_at: now,
              })
              .execute();
            await trx
              .insertInto("file_assets")
              .values({
                id: fileAssetId,
                path: evidence.mediaPath,
                size_bytes: evidence.mediaIdentity.sizeBytes,
                mtime: evidence.mediaIdentity.mtime,
                media_info: null,
                discovered_at: now,
                verified_at: now,
                missing_since: null,
                created_at: now,
                updated_at: now,
                device_id: evidence.mediaIdentity.deviceId,
                inode: evidence.mediaIdentity.inode,
                link_count: evidence.mediaIdentity.linkCount,
                quick_hash: null,
                import_quality: null,
                post_processing_until: null,
              })
              .execute();
            await trx
              .insertInto("episode_representation_files")
              .values({ representation_id: representationId, file_asset_id: fileAssetId })
              .execute();
            await trx
              .insertInto("episode_file_mappings")
              .values({ episode_identity_id: episodeIdentityId, file_asset_id: fileAssetId })
              .execute();

            const ownership = await new OwnershipGraph(trx).ingestLibraryFile(
              fileAssetId,
              evidence.mediaPath,
              evidence.mediaIdentity
            );
            if (!ownership.physicalFileId)
              throw new SeriesReconstructionError(
                "Series pack ownership could not be fenced to every selected physical file."
              );

            const publicItem = reviewed.items.find(
              (candidate) => candidate.source.relativePath === item.candidate.relativePath
            );
            if (!publicItem)
              throw new SeriesReconstructionError(
                "Series pack evidence ordering became inconsistent."
              );

            auditItems.push({
              episodeIdentityId,
              representationId,
              fileAssetId,
              physicalFileId: ownership.physicalFileId,
              publicItem,
              mediaEvidence: identityFence(evidence.mediaIdentity),
              episodeNfoEvidence: identityFence(evidence.episodeNfoIdentity),
            });
          }

          const eventId = randomUUID();
          const singleSeason = reviewed.seasonNumbers.length === 1;
          const auditPayload = {
            version: singleSeason ? 1 : 2,
            eventId,
            previewToken: reviewed.previewToken,
            actorUserId: input.actorId ?? null,
            seriesIdentityId,
            ...(singleSeason
              ? {
                  // Preserve the original v1 payload shape for same-season idempotent retries.
                  seasonId: seasonRows[0]!.id,
                  seasonNumber: seasonRows[0]!.season_number,
                }
              : {
                  seasonNumber: null,
                  seasonNumbers: reviewed.seasonNumbers,
                  seasons: seasonRows.map((season) => ({
                    seasonId: season.id,
                    seasonNumber: season.season_number,
                  })),
                }),
            identity: reviewed.identity,
            selection: reviewed.selection,
            source: reviewed.source,
            items: auditItems,
            seriesNfoSha256: reviewed.seriesNfoSha256,
            seriesNfoEvidence: identityFence(first.seriesNfoIdentity),
            mediaBytesMutated: false,
          };
          await trx
            .insertInto("events")
            .values({
              id: eventId,
              type: "recovery.series.pack.reconstructed",
              occurred_at: now,
              correlation_id: input.correlationId ?? null,
              resource_ref: "series:" + seriesIdentityId,
              job_id: null,
              payload: JSON.stringify(auditPayload),
            })
            .execute();

          return this.#packResult("reconstructed", reviewed);
        });
      };

      if (this.databaseDriver !== "postgres") return execute(this.db);
      return this.db.connection().execute(async (connection) => {
        await sql`select pg_advisory_lock(${POSTGRES_SERIES_RECONSTRUCTION_LOCK})`.execute(
          connection
        );
        try {
          return await execute(connection);
        } finally {
          await sql`select pg_advisory_unlock(${POSTGRES_SERIES_RECONSTRUCTION_LOCK})`.execute(
            connection
          );
        }
      });
    });
  }

  async apply(
    input: SeriesReconstructionSelection & {
      previewToken: string;
      actorId?: string | null;
      correlationId?: string | null;
    }
  ): Promise<SeriesReconstructionResult> {
    return this.#serializeWriter(async () => {
      const execute = async (db: Db): Promise<SeriesReconstructionResult> => {
        const transaction = db.transaction();
        const serialized =
          this.databaseDriver === "postgres"
            ? transaction.setIsolationLevel("serializable")
            : transaction;
        return serialized.execute(async (trx) => {
          await withRepresentationWrite(trx, async () => undefined);
          if (this.databaseDriver === "postgres") {
            await trx
              .selectFrom("root_folders")
              .select("id")
              .where("domain", "=", "series")
              .where("path", "=", this.#rootPath(input.rootId))
              .forUpdate()
              .execute();
          }

          const evidence = await this.#evidence(input, true, trx);
          const reviewed = this.#publicPreview(input, evidence);
          if (reviewed.previewToken !== input.previewToken)
            throw new SeriesReconstructionError(
              "The reviewed Series, episode NFO, tvshow.nfo, profile or slot evidence changed; preview again."
            );

          const aliasRows = await trx
            .selectFrom("external_aliases")
            .select(["identity_id", "provider", "namespace", "value"])
            .where((eb) =>
              eb.or(
                evidence.identity.aliases.map((alias) =>
                  eb.and([
                    eb("provider", "=", alias.provider),
                    eb("namespace", "=", alias.namespace),
                    eb("value", "=", alias.value),
                  ])
                )
              )
            )
            .execute();

          if (aliasRows.length > 0) {
            const prior = await this.#idempotentResult(trx, reviewed, evidence, aliasRows);
            if (prior) return prior;
            throw new SeriesReconstructionError(
              "An authoritative tvshow.nfo provider identity is already registered to different evidence."
            );
          }
          if (evidence.existingFileAssetIds.length > 0)
            throw new SeriesReconstructionError(
              "The selected episode already has file inventory or physical-file evidence; use normal recovery."
            );

          await lockQualityProfileReferences(trx, [evidence.slot.qualityProfileId]);
          const now = nowIso();
          const seriesIdentityId = randomUUID();
          const seasonId = randomUUID();
          const episodeIdentityId = randomUUID();
          const representationId = randomUUID();
          const fileAssetId = randomUUID();

          await trx
            .insertInto("media_identities")
            .values({ id: seriesIdentityId, kind: "series", created_at: now, updated_at: now })
            .execute();
          await trx
            .insertInto("series")
            .values({
              identity_id: seriesIdentityId,
              title: evidence.identity.title,
              sort_title: evidence.identity.title.toLowerCase(),
              year: evidence.identity.year,
              status: "unknown",
              monitored: 1,
              monitor_policy: null,
              representation_profile_id: input.representationProfileId,
              added_at: now,
              updated_at: now,
            })
            .execute();
          await trx
            .insertInto("external_aliases")
            .values(
              evidence.identity.aliases.map((alias) => ({
                id: randomUUID(),
                identity_id: seriesIdentityId,
                provider: alias.provider,
                namespace: alias.namespace,
                value: alias.value,
                confidence: 1,
                verified_at: now,
                created_at: now,
              }))
            )
            .execute();
          await trx
            .insertInto("seasons")
            .values({
              id: seasonId,
              series_identity_id: seriesIdentityId,
              season_number: evidence.episode.seasonNumber,
              monitored: 1,
            })
            .execute();
          await trx
            .insertInto("media_identities")
            .values({ id: episodeIdentityId, kind: "episode", created_at: now, updated_at: now })
            .execute();
          await trx
            .insertInto("episodes")
            .values({
              identity_id: episodeIdentityId,
              series_identity_id: seriesIdentityId,
              season_number: evidence.episode.seasonNumber,
              episode_number: evidence.episode.episodeNumber,
              absolute_number: null,
              title: evidence.episode.title,
              air_date: null,
              monitored: 1,
              updated_at: now,
            })
            .execute();
          await trx
            .insertInto("episode_representations")
            .values({
              id: representationId,
              episode_identity_id: episodeIdentityId,
              slot_key: input.slotKey,
              quality_profile_id: evidence.slot.qualityProfileId,
              root_folder_id: evidence.slot.rootFolderId,
              monitored: 1,
              status: "filled",
              created_at: now,
              updated_at: now,
            })
            .execute();
          await trx
            .insertInto("file_assets")
            .values({
              id: fileAssetId,
              path: evidence.mediaPath,
              size_bytes: evidence.mediaIdentity.sizeBytes,
              mtime: evidence.mediaIdentity.mtime,
              media_info: null,
              discovered_at: now,
              verified_at: now,
              missing_since: null,
              created_at: now,
              updated_at: now,
              device_id: evidence.mediaIdentity.deviceId,
              inode: evidence.mediaIdentity.inode,
              link_count: evidence.mediaIdentity.linkCount,
              quick_hash: null,
              import_quality: null,
              post_processing_until: null,
            })
            .execute();
          await trx
            .insertInto("episode_representation_files")
            .values({ representation_id: representationId, file_asset_id: fileAssetId })
            .execute();
          await trx
            .insertInto("episode_file_mappings")
            .values({ episode_identity_id: episodeIdentityId, file_asset_id: fileAssetId })
            .execute();

          const ownership = await new OwnershipGraph(trx).ingestLibraryFile(
            fileAssetId,
            evidence.mediaPath,
            evidence.mediaIdentity
          );
          if (!ownership.physicalFileId)
            throw new SeriesReconstructionError(
              "Series ownership could not be fenced to the selected physical file."
            );

          const eventId = randomUUID();
          const auditPayload = {
            version: 1,
            eventId,
            previewToken: reviewed.previewToken,
            actorUserId: input.actorId ?? null,
            seriesIdentityId,
            seasonId,
            episodeIdentityId,
            representationId,
            fileAssetId,
            physicalFileId: ownership.physicalFileId,
            identity: reviewed.identity,
            episode: reviewed.episode,
            selection: reviewed.selection,
            source: reviewed.source,
            mediaSha256: reviewed.mediaSha256,
            episodeNfoSha256: reviewed.episodeNfoSha256,
            seriesNfoSha256: reviewed.seriesNfoSha256,
            mediaEvidence: identityFence(evidence.mediaIdentity),
            episodeNfoEvidence: identityFence(evidence.episodeNfoIdentity),
            seriesNfoEvidence: identityFence(evidence.seriesNfoIdentity),
            mediaBytesMutated: false,
          };
          await trx
            .insertInto("events")
            .values({
              id: eventId,
              type: "recovery.series.reconstructed",
              occurred_at: now,
              correlation_id: input.correlationId ?? null,
              resource_ref: "series:" + seriesIdentityId,
              job_id: null,
              payload: JSON.stringify(auditPayload),
            })
            .execute();

          return this.#result("reconstructed", reviewed);
        });
      };

      if (this.databaseDriver !== "postgres") return execute(this.db);
      return this.db.connection().execute(async (connection) => {
        await sql`select pg_advisory_lock(${POSTGRES_SERIES_RECONSTRUCTION_LOCK})`.execute(
          connection
        );
        try {
          return await execute(connection);
        } finally {
          await sql`select pg_advisory_unlock(${POSTGRES_SERIES_RECONSTRUCTION_LOCK})`.execute(
            connection
          );
        }
      });
    });
  }

  async #packEvidences(
    input: SeriesPackReconstructionSelection,
    allowExistingAliases = false,
    db: Db = this.db
  ): Promise<PackItemEvidence[]> {
    if (input.candidates.length < 2 || input.candidates.length > 20)
      throw new SeriesReconstructionError(
        "Series pack reconstruction requires between 2 and 20 selected episode files."
      );

    const candidateKeys = new Set<string>();
    const items: PackItemEvidence[] = [];
    for (const candidate of input.candidates) {
      const key = candidate.relativePath + "\u0000" + candidate.candidateId;
      if (candidateKeys.has(key))
        throw new SeriesReconstructionError("Series pack candidates must be unique.");
      candidateKeys.add(key);
      const evidence = await this.#evidence(
        {
          rootId: input.rootId,
          relativePath: candidate.relativePath,
          candidateId: candidate.candidateId,
          representationProfileId: input.representationProfileId,
          slotKey: input.slotKey,
        },
        allowExistingAliases,
        db
      );
      items.push({ candidate, evidence });
    }

    const first = items[0]!.evidence;
    const episodes = new Set<string>();
    const physicalFiles = new Set<string>();
    for (const item of items) {
      const evidence = item.evidence;
      if (
        !sameJson(evidence.identity, first.identity) ||
        evidence.seriesNfoRelativePath !== first.seriesNfoRelativePath ||
        evidence.seriesNfoSha256 !== first.seriesNfoSha256 ||
        !sameIdentity(evidence.seriesNfoIdentity, first.seriesNfoIdentity)
      )
        throw new SeriesReconstructionError(
          "Every selected pack item must share the same authoritative tvshow.nfo and Series identity."
        );
      if (evidence.rootFolderId !== first.rootFolderId || !sameJson(evidence.slot, first.slot))
        throw new SeriesReconstructionError(
          "Every selected pack item must share the same Series profile, slot and root."
        );
      const episodeCoordinate =
        evidence.episode.seasonNumber + ":" + evidence.episode.episodeNumber;
      if (episodes.has(episodeCoordinate))
        throw new SeriesReconstructionError(
          "Series pack episode coordinates must be unique across the selected seasons."
        );
      episodes.add(episodeCoordinate);
      const physicalKey = evidence.mediaIdentity.deviceId + ":" + evidence.mediaIdentity.inode;
      if (physicalFiles.has(physicalKey))
        throw new SeriesReconstructionError(
          "Series pack candidates must resolve to distinct physical media files."
        );
      physicalFiles.add(physicalKey);
    }

    return items.sort(
      (left, right) =>
        left.evidence.episode.seasonNumber - right.evidence.episode.seasonNumber ||
        left.evidence.episode.episodeNumber - right.evidence.episode.episodeNumber ||
        left.candidate.relativePath.localeCompare(right.candidate.relativePath)
    );
  }

  #publicPackPreview(
    input: SeriesPackReconstructionSelection,
    items: PackItemEvidence[]
  ): SeriesPackReconstructionPreview {
    const first = items[0]!.evidence;
    const publicItems = items.map(({ candidate, evidence }) => ({
      episode: evidence.episode,
      source: {
        relativePath: candidate.relativePath,
        episodeNfoRelativePath: evidence.episodeNfoRelativePath,
      },
      mediaSha256: evidence.mediaSha256,
      episodeNfoSha256: evidence.episodeNfoSha256,
    }));
    const fencedItems = items.map(({ candidate, evidence }) => ({
      candidateId: candidate.candidateId,
      relativePath: candidate.relativePath,
      episode: evidence.episode,
      episodeNfoRelativePath: evidence.episodeNfoRelativePath,
      media: {
        sha256: evidence.mediaSha256,
        ...identityFence(evidence.mediaIdentity),
      },
      episodeNfo: {
        sha256: evidence.episodeNfoSha256,
        ...identityFence(evidence.episodeNfoIdentity),
      },
    }));
    const seasonNumbers = [
      ...new Set(items.map(({ evidence }) => evidence.episode.seasonNumber)),
    ].sort((left, right) => left - right);
    const seasonNumber = seasonNumbers.length === 1 ? seasonNumbers[0]! : null;
    const fenced = {
      // Keep the exact v1 fence for single-season packs so pre-existing reviewed tokens and
      // idempotent retries remain compatible. Multi-season evidence gets an explicit v2 fence.
      version: seasonNumber === null ? 2 : 1,
      rootId: input.rootId,
      representationProfileId: input.representationProfileId,
      slotKey: input.slotKey,
      rootFolderId: first.rootFolderId,
      qualityProfileId: first.slot.qualityProfileId,
      identity: first.identity,
      ...(seasonNumber === null ? { seasonNumbers } : { seasonNumber }),
      seriesNfoRelativePath: first.seriesNfoRelativePath,
      seriesNfo: {
        sha256: first.seriesNfoSha256,
        ...identityFence(first.seriesNfoIdentity),
      },
      items: fencedItems,
    };
    const previewToken = createHash("sha256").update(JSON.stringify(fenced)).digest("base64url");
    return {
      status: "ready",
      identity: first.identity,
      seasonNumber,
      seasonNumbers,
      selection: {
        representationProfileId: input.representationProfileId,
        slotKey: input.slotKey,
        rootFolderId: first.rootFolderId,
        qualityProfileId: first.slot.qualityProfileId,
      },
      source: {
        rootId: input.rootId,
        seriesNfoRelativePath: first.seriesNfoRelativePath,
      },
      items: publicItems,
      seriesNfoSha256: first.seriesNfoSha256,
      previewToken,
      mediaBytesMutated: false,
    };
  }

  async #evidence(
    input: SeriesReconstructionSelection,
    allowExistingAliases = false,
    db: Db = this.db
  ): Promise<LiveEvidence> {
    const root = this.roots().find(
      (candidate) =>
        candidate.id === input.rootId &&
        candidate.kind === "library" &&
        candidate.domain === "series"
    );
    if (!root) throw new SeriesReconstructionError("Select a registered Series library root.");

    const requested = path.join(root.path, input.relativePath);
    const contained = await containPath(requested, [root]).catch(() => null);
    if (!contained || contained.root.id !== root.id)
      throw new SeriesReconstructionError("Episode source containment changed; rescan the root.");

    // containPath intentionally resolves links to prove they remain inside the registered root.
    // Reconstruction is stricter: the operator-reviewed lexical leaf itself must still be one
    // ordinary file, so a same-root symlink cannot silently change which object the selection names.
    const mediaIdentity = await regularFileIdentity(contained.absolutePath, "Episode source");
    if (normalizeRelative(contained.relativePath) !== input.relativePath)
      throw new SeriesReconstructionError("Episode source containment changed; rescan the root.");
    if (!VIDEO_EXTENSIONS.has(path.extname(contained.absolutePath).toLowerCase()))
      throw new SeriesReconstructionError("The selected source is not a supported Series video.");

    if (candidateId(root.id, input.relativePath, mediaIdentity) !== input.candidateId)
      throw new SeriesReconstructionError("Episode source evidence changed; rescan the root.");

    const existingFileAssetIds = (
      await db
        .selectFrom("file_assets")
        .select("id")
        .where((eb) =>
          eb.or([
            eb("path", "=", contained.realPath),
            eb.and([
              eb("device_id", "=", mediaIdentity.deviceId),
              eb("inode", "=", mediaIdentity.inode),
            ]),
          ])
        )
        .orderBy("id")
        .execute()
    ).map((row) => row.id);
    if (!allowExistingAliases && existingFileAssetIds.length > 0)
      throw new SeriesReconstructionError(
        "The selected episode already has file inventory or physical-file evidence; use normal recovery."
      );

    const basename = path.basename(contained.realPath, path.extname(contained.realPath));
    const episodeNfoPath = path.join(path.dirname(contained.realPath), basename + ".nfo");
    const episodeNfoContained = await containPath(episodeNfoPath, [root]).catch(() => null);
    if (!episodeNfoContained || episodeNfoContained.root.id !== root.id)
      throw new SeriesReconstructionError(
        "Reconstruction requires a basename-matched episode NFO beside the selected video."
      );
    const episodeNfoIdentity = await regularFileIdentity(
      episodeNfoContained.absolutePath,
      "Episode NFO"
    );
    if (episodeNfoIdentity.sizeBytes > MAX_NFO_BYTES)
      throw new SeriesReconstructionError("Episode NFO exceeds the 256 KiB safety limit.");

    const seriesNfoPath = await findSeriesNfo(contained.realPath, root);
    const seriesNfoContained = await containPath(seriesNfoPath, [root]).catch(() => null);
    if (!seriesNfoContained || seriesNfoContained.root.id !== root.id)
      throw new SeriesReconstructionError("tvshow.nfo containment changed; rescan the root.");
    const seriesNfoIdentity = await regularFileIdentity(
      seriesNfoContained.absolutePath,
      "tvshow.nfo"
    );
    if (seriesNfoIdentity.sizeBytes > MAX_NFO_BYTES)
      throw new SeriesReconstructionError("tvshow.nfo exceeds the 256 KiB safety limit.");

    const [episodeNfoSnapshot, seriesNfoSnapshot] = await Promise.all([
      boundedNfoSnapshot(episodeNfoContained.realPath, episodeNfoIdentity, "Episode NFO"),
      boundedNfoSnapshot(seriesNfoContained.realPath, seriesNfoIdentity, "tvshow.nfo"),
    ]);
    const identity = parseSeriesNfo(seriesNfoSnapshot.text);
    const episode = parseEpisodeNfo(episodeNfoSnapshot.text, identity.title);

    const profile = await new RepresentationProfileRepository(db).get(
      input.representationProfileId
    );
    if (!profile || profile.domain !== "series")
      throw new SeriesReconstructionError("Choose an explicit Series representation profile.");
    let slot = parseSlots(JSON.stringify(profile.slots)).find(
      (candidate) => candidate.key === input.slotKey
    );
    if (!slot)
      throw new SeriesReconstructionError("Choose a slot from the selected Series profile.");
    const ownerIds = new Set<string>();
    for (const alias of identity.aliases) {
      const rows = await db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", alias.provider)
        .where("namespace", "=", alias.namespace)
        .where("value", "=", alias.value)
        .limit(2)
        .execute();
      for (const row of rows) ownerIds.add(row.identity_id);
    }
    if (ownerIds.size > 1) throw new SeriesReconstructionError("VIDEO_ROOT_OWNER_AMBIGUOUS");
    const placement =
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "representation.placement")
          .executeTakeFirst()
      )?.value === "merged"
        ? "merged"
        : "split";
    const ownerId = [...ownerIds][0];
    const rootPolicy = ownerId
      ? await resolveVideoRoots(db, { domain: "series", id: ownerId }, profile, slot.key, placement)
      : defaultVideoRoots(profile, slot.key, placement);
    slot = { ...slot, rootFolderId: rootPolicy.configuredRootFolderId };
    if (!rootPolicy.placementRootFolderId)
      throw new SeriesReconstructionError(
        "The selected Series slot needs an explicit root folder."
      );
    const rootFolder = await db
      .selectFrom("root_folders")
      .select(["id", "domain", "path"])
      .where("id", "=", rootPolicy.placementRootFolderId)
      .executeTakeFirst();
    if (
      !rootFolder ||
      rootFolder.domain !== "series" ||
      path.resolve(rootFolder.path) !== path.resolve(root.path)
    )
      throw new SeriesReconstructionError(
        "The selected slot root does not match the registered Series root."
      );

    for (const alias of identity.aliases) {
      const existing = await db
        .selectFrom("external_aliases")
        .select("identity_id")
        .where("provider", "=", alias.provider)
        .where("namespace", "=", alias.namespace)
        .where("value", "=", alias.value)
        .limit(2)
        .execute();
      if (!allowExistingAliases && existing.length > 0)
        throw new SeriesReconstructionError(
          "An authoritative tvshow.nfo provider identity is already registered; use normal recovery."
        );
    }

    const mediaSnapshot = await sourceContentSnapshot(
      contained.realPath,
      sourceIdentity(mediaIdentity)
    ).catch(() => {
      throw new SeriesReconstructionError(
        "Episode source changed while its complete hash was being calculated; retry preview."
      );
    });
    const confirmedSeriesNfoPath = await findSeriesNfo(contained.realPath, root).catch(() => {
      throw new SeriesReconstructionError(
        "tvshow.nfo evidence changed while hashing; retry preview."
      );
    });
    const [confirmedMedia, confirmedEpisodeNfo, confirmedSeriesNfo] = await Promise.all([
      regularFileIdentity(contained.absolutePath, "Episode source"),
      regularFileIdentity(episodeNfoContained.absolutePath, "Episode NFO"),
      regularFileIdentity(seriesNfoContained.absolutePath, "tvshow.nfo"),
    ]);
    if (
      path.resolve(confirmedSeriesNfoPath) !== path.resolve(seriesNfoPath) ||
      !sameIdentity(mediaIdentity, confirmedMedia) ||
      !sameIdentity(episodeNfoIdentity, confirmedEpisodeNfo) ||
      !sameIdentity(seriesNfoIdentity, confirmedSeriesNfo)
    )
      throw new SeriesReconstructionError(
        "Episode or NFO evidence changed while hashing; retry preview."
      );

    return {
      root,
      mediaPath: contained.realPath,
      mediaIdentity,
      episodeNfoIdentity,
      seriesNfoIdentity,
      episodeNfoRelativePath: normalizeRelative(episodeNfoContained.relativePath),
      seriesNfoRelativePath: normalizeRelative(seriesNfoContained.relativePath),
      existingFileAssetIds,
      identity,
      episode,
      slot,
      rootFolderId: rootFolder.id,
      mediaSha256: mediaSnapshot.sha256,
      episodeNfoSha256: episodeNfoSnapshot.sha256,
      seriesNfoSha256: seriesNfoSnapshot.sha256,
    };
  }

  #publicPreview(
    input: SeriesReconstructionSelection,
    evidence: LiveEvidence
  ): SeriesReconstructionPreview {
    const fenced = {
      version: 1,
      rootId: input.rootId,
      relativePath: input.relativePath,
      candidateId: input.candidateId,
      representationProfileId: input.representationProfileId,
      slotKey: input.slotKey,
      rootFolderId: evidence.rootFolderId,
      qualityProfileId: evidence.slot.qualityProfileId,
      identity: evidence.identity,
      episode: evidence.episode,
      source: {
        episodeNfoRelativePath: evidence.episodeNfoRelativePath,
        seriesNfoRelativePath: evidence.seriesNfoRelativePath,
      },
      media: { sha256: evidence.mediaSha256, ...identityFence(evidence.mediaIdentity) },
      episodeNfo: {
        sha256: evidence.episodeNfoSha256,
        ...identityFence(evidence.episodeNfoIdentity),
      },
      seriesNfo: {
        sha256: evidence.seriesNfoSha256,
        ...identityFence(evidence.seriesNfoIdentity),
      },
    };
    const previewToken = createHash("sha256").update(JSON.stringify(fenced)).digest("base64url");
    return {
      status: "ready",
      identity: evidence.identity,
      episode: evidence.episode,
      selection: {
        representationProfileId: input.representationProfileId,
        slotKey: input.slotKey,
        rootFolderId: evidence.rootFolderId,
        qualityProfileId: evidence.slot.qualityProfileId,
      },
      source: {
        rootId: input.rootId,
        relativePath: input.relativePath,
        episodeNfoRelativePath: evidence.episodeNfoRelativePath,
        seriesNfoRelativePath: evidence.seriesNfoRelativePath,
      },
      mediaSha256: evidence.mediaSha256,
      episodeNfoSha256: evidence.episodeNfoSha256,
      seriesNfoSha256: evidence.seriesNfoSha256,
      previewToken,
      mediaBytesMutated: false,
    };
  }

  async #idempotentPackResult(
    db: Db,
    reviewed: SeriesPackReconstructionPreview,
    items: PackItemEvidence[],
    aliasRows: Array<{ identity_id: string; provider: string; namespace: string; value: string }>
  ): Promise<SeriesPackReconstructionResult | null> {
    const identityIds = new Set(aliasRows.map((row) => row.identity_id));
    if (aliasRows.length !== reviewed.identity.aliases.length || identityIds.size !== 1)
      return null;
    const seriesIdentityId = [...identityIds][0]!;
    const events = await db
      .selectFrom("events")
      .select(["id", "resource_ref", "payload"])
      .where("type", "=", "recovery.series.pack.reconstructed")
      .where("resource_ref", "=", "series:" + seriesIdentityId)
      .orderBy("occurred_at", "desc")
      .execute();
    if (events.length !== 1) return null;
    const event = events[0]!;

    let payload: Record<string, unknown>;
    let payloadItems: Record<string, unknown>[];
    const expectedSeasonIds = new Map<number, string>();
    try {
      const parsed: unknown = JSON.parse(event.payload);
      if (!isRecord(parsed) || !Array.isArray(parsed.items)) return null;
      payload = parsed;
      payloadItems = parsed.items.filter(isRecord);
      if (
        payloadItems.length !== reviewed.items.length ||
        (payload.version !== 1 && payload.version !== 2) ||
        payload.eventId !== event.id ||
        event.resource_ref !== "series:" + seriesIdentityId ||
        payload.seriesIdentityId !== seriesIdentityId ||
        !(payload.actorUserId === null || typeof payload.actorUserId === "string") ||
        payload.previewToken !== reviewed.previewToken ||
        payload.seriesNfoSha256 !== reviewed.seriesNfoSha256 ||
        payload.mediaBytesMutated !== false ||
        !sameJson(payload.identity, reviewed.identity) ||
        !sameJson(payload.selection, reviewed.selection) ||
        !sameJson(payload.source, reviewed.source) ||
        !sameJson(payload.seriesNfoEvidence, identityFence(items[0]!.evidence.seriesNfoIdentity))
      )
        return null;

      if (payload.version === 1) {
        if (
          reviewed.seasonNumbers.length !== 1 ||
          reviewed.seasonNumber === null ||
          typeof payload.seasonId !== "string" ||
          payload.seasonNumber !== reviewed.seasonNumber
        )
          return null;
        expectedSeasonIds.set(reviewed.seasonNumber, payload.seasonId);
      } else {
        if (
          reviewed.seasonNumber !== null ||
          payload.seasonNumber !== null ||
          !sameJson(payload.seasonNumbers, reviewed.seasonNumbers) ||
          !Array.isArray(payload.seasons)
        )
          return null;
        const payloadSeasons = payload.seasons.filter(isRecord);
        if (payloadSeasons.length !== reviewed.seasonNumbers.length) return null;
        for (const season of payloadSeasons) {
          if (
            typeof season.seasonId !== "string" ||
            typeof season.seasonNumber !== "number" ||
            !Number.isInteger(season.seasonNumber) ||
            !reviewed.seasonNumbers.includes(season.seasonNumber) ||
            expectedSeasonIds.has(season.seasonNumber)
          )
            return null;
          expectedSeasonIds.set(season.seasonNumber, season.seasonId);
        }
      }
    } catch {
      return null;
    }

    const root = this.roots().find(
      (candidate) =>
        candidate.id === reviewed.source.rootId &&
        candidate.kind === "library" &&
        candidate.domain === "series"
    );
    if (!root) return null;

    const [seriesIdentity, series, aliases, seasons, episodes] = await Promise.all([
      db
        .selectFrom("media_identities")
        .select(["id", "kind"])
        .where("id", "=", seriesIdentityId)
        .executeTakeFirst(),
      db
        .selectFrom("series")
        .selectAll()
        .where("identity_id", "=", seriesIdentityId)
        .executeTakeFirst(),
      db
        .selectFrom("external_aliases")
        .select(["provider", "namespace", "value", "confidence", "verified_at"])
        .where("identity_id", "=", seriesIdentityId)
        .execute(),
      db
        .selectFrom("seasons")
        .selectAll()
        .where("series_identity_id", "=", seriesIdentityId)
        .execute(),
      db
        .selectFrom("episodes")
        .selectAll()
        .where("series_identity_id", "=", seriesIdentityId)
        .execute(),
    ]);

    const expectedAliases = reviewed.identity.aliases
      .map(({ provider, namespace, value }) => ({ provider, namespace, value }))
      .sort(compareAliases);
    const actualAliases = aliases
      .map(({ provider, namespace, value }) => ({ provider, namespace, value }))
      .sort(compareAliases);

    if (
      !seriesIdentity ||
      seriesIdentity.kind !== "series" ||
      !series ||
      series.title !== reviewed.identity.title ||
      series.sort_title !== reviewed.identity.title.toLowerCase() ||
      series.year !== reviewed.identity.year ||
      series.status !== "unknown" ||
      series.monitored !== 1 ||
      series.monitor_policy !== null ||
      series.representation_profile_id !== reviewed.selection.representationProfileId ||
      aliases.some((alias) => alias.confidence !== 1 || alias.verified_at === null) ||
      !sameJson(actualAliases, expectedAliases) ||
      seasons.length !== reviewed.seasonNumbers.length ||
      reviewed.seasonNumbers.some((seasonNumber) => {
        const season = seasons.find((candidate) => candidate.season_number === seasonNumber);
        return (
          !season ||
          season.id !== expectedSeasonIds.get(seasonNumber) ||
          season.series_identity_id !== seriesIdentityId ||
          season.monitored !== 1
        );
      }) ||
      episodes.length !== reviewed.items.length
    )
      return null;

    const episodeIdentityIds = new Set<string>();
    for (let index = 0; index < reviewed.items.length; index += 1) {
      const publicItem = reviewed.items[index]!;
      const packItem = items[index]!;
      const evidence = packItem.evidence;
      const auditItem = payloadItems[index]!;
      if (
        typeof auditItem.episodeIdentityId !== "string" ||
        typeof auditItem.representationId !== "string" ||
        typeof auditItem.fileAssetId !== "string" ||
        typeof auditItem.physicalFileId !== "string" ||
        !sameJson(auditItem.publicItem, publicItem) ||
        !sameJson(auditItem.mediaEvidence, identityFence(evidence.mediaIdentity)) ||
        !sameJson(auditItem.episodeNfoEvidence, identityFence(evidence.episodeNfoIdentity))
      )
        return null;

      const episodeIdentityId = auditItem.episodeIdentityId;
      const representationId = auditItem.representationId;
      const fileAssetId = auditItem.fileAssetId;
      const physicalFileId = auditItem.physicalFileId;
      if (episodeIdentityIds.has(episodeIdentityId)) return null;
      episodeIdentityIds.add(episodeIdentityId);

      const expectedMediaPath = path.resolve(
        root.path,
        ...publicItem.source.relativePath.split("/")
      );
      if (
        path.resolve(evidence.mediaPath) !== expectedMediaPath ||
        path.resolve(evidence.root.path) !== path.resolve(root.path)
      )
        return null;

      const episode = episodes.find((candidate) => candidate.identity_id === episodeIdentityId);
      const [episodeIdentity, representations, asset, representationFiles, episodeFiles, claims] =
        await Promise.all([
          db
            .selectFrom("media_identities")
            .select(["id", "kind"])
            .where("id", "=", episodeIdentityId)
            .executeTakeFirst(),
          db
            .selectFrom("episode_representations")
            .selectAll()
            .where("episode_identity_id", "=", episodeIdentityId)
            .execute(),
          db.selectFrom("file_assets").selectAll().where("id", "=", fileAssetId).executeTakeFirst(),
          db
            .selectFrom("episode_representation_files")
            .selectAll()
            .where("representation_id", "=", representationId)
            .execute(),
          db
            .selectFrom("episode_file_mappings")
            .selectAll()
            .where("episode_identity_id", "=", episodeIdentityId)
            .execute(),
          db
            .selectFrom("ownership_claims as claim")
            .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
            .select([
              "claim.physical_file_id as physicalFileId",
              "claim.owner_kind as ownerKind",
              "claim.owner_ref as ownerRef",
              "claim.path as claimPath",
              "claim.active as active",
              "claim.removed_at as removedAt",
              "physical.device_id as deviceId",
              "physical.inode as inode",
              "physical.size_bytes as sizeBytes",
              "physical.link_count as linkCount",
            ])
            .where("claim.owner_kind", "=", "library")
            .where("claim.owner_ref", "=", fileAssetId)
            .execute(),
        ]);
      const representation = representations[0];

      if (
        !episodeIdentity ||
        episodeIdentity.kind !== "episode" ||
        !episode ||
        episode.series_identity_id !== seriesIdentityId ||
        episode.season_number !== publicItem.episode.seasonNumber ||
        episode.episode_number !== publicItem.episode.episodeNumber ||
        episode.title !== publicItem.episode.title ||
        episode.monitored !== 1 ||
        representations.length !== 1 ||
        !representation ||
        representation.id !== representationId ||
        representation.slot_key !== reviewed.selection.slotKey ||
        representation.quality_profile_id !== reviewed.selection.qualityProfileId ||
        representation.root_folder_id !== evidence.slot.rootFolderId ||
        representation.monitored !== 1 ||
        representation.status !== "filled" ||
        evidence.existingFileAssetIds.length !== 1 ||
        evidence.existingFileAssetIds[0] !== fileAssetId ||
        !asset ||
        path.resolve(asset.path) !== expectedMediaPath ||
        asset.size_bytes !== evidence.mediaIdentity.sizeBytes ||
        asset.mtime !== evidence.mediaIdentity.mtime ||
        asset.device_id !== evidence.mediaIdentity.deviceId ||
        asset.inode !== evidence.mediaIdentity.inode ||
        asset.link_count !== evidence.mediaIdentity.linkCount ||
        asset.missing_since !== null ||
        representationFiles.length !== 1 ||
        representationFiles[0]!.file_asset_id !== fileAssetId ||
        episodeFiles.length !== 1 ||
        episodeFiles[0]!.file_asset_id !== fileAssetId ||
        claims.length !== 1 ||
        claims[0]!.physicalFileId !== physicalFileId ||
        claims[0]!.ownerKind !== "library" ||
        claims[0]!.ownerRef !== fileAssetId ||
        path.resolve(claims[0]!.claimPath) !== expectedMediaPath ||
        claims[0]!.active !== 1 ||
        claims[0]!.removedAt !== null ||
        claims[0]!.deviceId !== evidence.mediaIdentity.deviceId ||
        claims[0]!.inode !== evidence.mediaIdentity.inode ||
        claims[0]!.sizeBytes !== evidence.mediaIdentity.sizeBytes ||
        claims[0]!.linkCount !== evidence.mediaIdentity.linkCount
      )
        return null;
    }

    if (episodeIdentityIds.size !== episodes.length) return null;
    return this.#packResult("already-reconstructed", reviewed);
  }

  async #idempotentResult(
    db: Db,
    reviewed: SeriesReconstructionPreview,
    evidence: LiveEvidence,
    aliasRows: Array<{ identity_id: string; provider: string; namespace: string; value: string }>
  ): Promise<SeriesReconstructionResult | null> {
    const identityIds = new Set(aliasRows.map((row) => row.identity_id));
    if (aliasRows.length !== reviewed.identity.aliases.length || identityIds.size !== 1)
      return null;
    const seriesIdentityId = [...identityIds][0]!;
    const events = await db
      .selectFrom("events")
      .select(["id", "resource_ref", "payload"])
      .where("type", "=", "recovery.series.reconstructed")
      .where("resource_ref", "=", "series:" + seriesIdentityId)
      .orderBy("occurred_at", "desc")
      .execute();
    if (events.length !== 1) return null;
    const event = events[0]!;

    let payload: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(event.payload);
      if (!isRecord(parsed)) return null;
      payload = parsed;
      if (
        payload.version !== 1 ||
        payload.eventId !== event.id ||
        event.resource_ref !== "series:" + seriesIdentityId ||
        payload.seriesIdentityId !== seriesIdentityId ||
        typeof payload.seasonId !== "string" ||
        typeof payload.episodeIdentityId !== "string" ||
        typeof payload.representationId !== "string" ||
        typeof payload.fileAssetId !== "string" ||
        typeof payload.physicalFileId !== "string" ||
        !(payload.actorUserId === null || typeof payload.actorUserId === "string") ||
        payload.previewToken !== reviewed.previewToken ||
        payload.mediaSha256 !== reviewed.mediaSha256 ||
        payload.episodeNfoSha256 !== reviewed.episodeNfoSha256 ||
        payload.seriesNfoSha256 !== reviewed.seriesNfoSha256 ||
        payload.mediaBytesMutated !== false ||
        !sameJson(payload.identity, reviewed.identity) ||
        !sameJson(payload.episode, reviewed.episode) ||
        !sameJson(payload.selection, reviewed.selection) ||
        !sameJson(payload.source, reviewed.source) ||
        !sameJson(payload.mediaEvidence, identityFence(evidence.mediaIdentity)) ||
        !sameJson(payload.episodeNfoEvidence, identityFence(evidence.episodeNfoIdentity)) ||
        !sameJson(payload.seriesNfoEvidence, identityFence(evidence.seriesNfoIdentity))
      )
        return null;
    } catch {
      return null;
    }

    const root = this.roots().find(
      (candidate) =>
        candidate.id === reviewed.source.rootId &&
        candidate.kind === "library" &&
        candidate.domain === "series"
    );
    if (!root) return null;
    const expectedMediaPath = path.resolve(root.path, ...reviewed.source.relativePath.split("/"));
    if (
      path.resolve(evidence.mediaPath) !== expectedMediaPath ||
      path.resolve(evidence.root.path) !== path.resolve(root.path)
    )
      return null;

    const seasonId = payload.seasonId as string;
    const episodeIdentityId = payload.episodeIdentityId as string;
    const representationId = payload.representationId as string;
    const fileAssetId = payload.fileAssetId as string;
    const physicalFileId = payload.physicalFileId as string;

    const [
      seriesIdentity,
      episodeIdentity,
      series,
      aliases,
      season,
      episode,
      representation,
      asset,
      representationFiles,
      episodeFiles,
      claims,
    ] = await Promise.all([
      db
        .selectFrom("media_identities")
        .select(["id", "kind"])
        .where("id", "=", seriesIdentityId)
        .executeTakeFirst(),
      db
        .selectFrom("media_identities")
        .select(["id", "kind"])
        .where("id", "=", episodeIdentityId)
        .executeTakeFirst(),
      db
        .selectFrom("series")
        .selectAll()
        .where("identity_id", "=", seriesIdentityId)
        .executeTakeFirst(),
      db
        .selectFrom("external_aliases")
        .select(["provider", "namespace", "value", "confidence", "verified_at"])
        .where("identity_id", "=", seriesIdentityId)
        .execute(),
      db.selectFrom("seasons").selectAll().where("id", "=", seasonId).executeTakeFirst(),
      db
        .selectFrom("episodes")
        .selectAll()
        .where("identity_id", "=", episodeIdentityId)
        .executeTakeFirst(),
      db
        .selectFrom("episode_representations")
        .selectAll()
        .where("id", "=", representationId)
        .executeTakeFirst(),
      db.selectFrom("file_assets").selectAll().where("id", "=", fileAssetId).executeTakeFirst(),
      db
        .selectFrom("episode_representation_files")
        .selectAll()
        .where("representation_id", "=", representationId)
        .execute(),
      db
        .selectFrom("episode_file_mappings")
        .selectAll()
        .where("episode_identity_id", "=", episodeIdentityId)
        .execute(),
      db
        .selectFrom("ownership_claims as claim")
        .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
        .select([
          "claim.physical_file_id as physicalFileId",
          "claim.owner_kind as ownerKind",
          "claim.owner_ref as ownerRef",
          "claim.path as claimPath",
          "claim.active as active",
          "claim.removed_at as removedAt",
          "physical.device_id as deviceId",
          "physical.inode as inode",
          "physical.size_bytes as sizeBytes",
          "physical.link_count as linkCount",
        ])
        .where("claim.owner_kind", "=", "library")
        .where("claim.owner_ref", "=", fileAssetId)
        .execute(),
    ]);

    const expectedAliases = reviewed.identity.aliases
      .map(({ provider, namespace, value }) => ({ provider, namespace, value }))
      .sort(compareAliases);
    const actualAliases = aliases
      .map(({ provider, namespace, value }) => ({ provider, namespace, value }))
      .sort(compareAliases);

    if (
      !seriesIdentity ||
      seriesIdentity.kind !== "series" ||
      !episodeIdentity ||
      episodeIdentity.kind !== "episode" ||
      evidence.existingFileAssetIds.length !== 1 ||
      evidence.existingFileAssetIds[0] !== fileAssetId ||
      !series ||
      series.title !== reviewed.identity.title ||
      series.sort_title !== reviewed.identity.title.toLowerCase() ||
      series.year !== reviewed.identity.year ||
      series.status !== "unknown" ||
      series.monitored !== 1 ||
      series.monitor_policy !== null ||
      series.representation_profile_id !== reviewed.selection.representationProfileId ||
      aliases.some((alias) => alias.confidence !== 1 || alias.verified_at === null) ||
      !sameJson(actualAliases, expectedAliases) ||
      !season ||
      season.series_identity_id !== seriesIdentityId ||
      season.season_number !== reviewed.episode.seasonNumber ||
      season.monitored !== 1 ||
      !episode ||
      episode.series_identity_id !== seriesIdentityId ||
      episode.season_number !== reviewed.episode.seasonNumber ||
      episode.episode_number !== reviewed.episode.episodeNumber ||
      episode.title !== reviewed.episode.title ||
      episode.monitored !== 1 ||
      !representation ||
      representation.episode_identity_id !== episodeIdentityId ||
      representation.slot_key !== reviewed.selection.slotKey ||
      representation.quality_profile_id !== reviewed.selection.qualityProfileId ||
      representation.root_folder_id !== evidence.slot.rootFolderId ||
      representation.monitored !== 1 ||
      representation.status !== "filled" ||
      !asset ||
      path.resolve(asset.path) !== expectedMediaPath ||
      asset.size_bytes !== evidence.mediaIdentity.sizeBytes ||
      asset.mtime !== evidence.mediaIdentity.mtime ||
      asset.device_id !== evidence.mediaIdentity.deviceId ||
      asset.inode !== evidence.mediaIdentity.inode ||
      asset.link_count !== evidence.mediaIdentity.linkCount ||
      asset.missing_since !== null ||
      representationFiles.length !== 1 ||
      representationFiles[0]!.file_asset_id !== fileAssetId ||
      episodeFiles.length !== 1 ||
      episodeFiles[0]!.file_asset_id !== fileAssetId ||
      claims.length !== 1 ||
      claims[0]!.physicalFileId !== physicalFileId ||
      claims[0]!.ownerKind !== "library" ||
      claims[0]!.ownerRef !== fileAssetId ||
      path.resolve(claims[0]!.claimPath) !== expectedMediaPath ||
      claims[0]!.active !== 1 ||
      claims[0]!.removedAt !== null ||
      claims[0]!.deviceId !== evidence.mediaIdentity.deviceId ||
      claims[0]!.inode !== evidence.mediaIdentity.inode ||
      claims[0]!.sizeBytes !== evidence.mediaIdentity.sizeBytes ||
      claims[0]!.linkCount !== evidence.mediaIdentity.linkCount
    )
      return null;

    return this.#result("already-reconstructed", reviewed);
  }

  #packResult(
    status: SeriesPackReconstructionResult["status"],
    reviewed: SeriesPackReconstructionPreview
  ): SeriesPackReconstructionResult {
    return {
      status,
      identity: { title: reviewed.identity.title, year: reviewed.identity.year },
      seasonNumber: reviewed.seasonNumber,
      seasonNumbers: reviewed.seasonNumbers,
      selection: reviewed.selection,
      source: reviewed.source,
      items: reviewed.items,
      seriesNfoSha256: reviewed.seriesNfoSha256,
      mediaBytesMutated: false,
    };
  }

  #result(
    status: SeriesReconstructionResult["status"],
    reviewed: SeriesReconstructionPreview
  ): SeriesReconstructionResult {
    return {
      status,
      identity: { title: reviewed.identity.title, year: reviewed.identity.year },
      episode: reviewed.episode,
      selection: reviewed.selection,
      source: reviewed.source,
      mediaSha256: reviewed.mediaSha256,
      episodeNfoSha256: reviewed.episodeNfoSha256,
      seriesNfoSha256: reviewed.seriesNfoSha256,
      mediaBytesMutated: false,
    };
  }

  #rootPath(rootId: string): string {
    const root = this.roots().find(
      (candidate) =>
        candidate.id === rootId && candidate.kind === "library" && candidate.domain === "series"
    );
    if (!root) throw new SeriesReconstructionError("Select a registered Series library root.");
    return root.path;
  }

  async #serializeWriter<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.writerTail;
    let release!: () => void;
    this.writerTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }
}

function parseSlots(serialized: string): RepresentationSlot[] {
  try {
    const value: unknown = JSON.parse(serialized);
    if (!Array.isArray(value)) throw new Error("not an array");
    return value.filter(
      (slot): slot is RepresentationSlot =>
        Boolean(slot) &&
        typeof slot === "object" &&
        typeof (slot as { key?: unknown }).key === "string"
    );
  } catch {
    throw new SeriesReconstructionError("The selected Series profile has invalid slot data.");
  }
}

function parseSeriesNfo(xml: string): SeriesReconstructionPreview["identity"] {
  const body = xmlRoot(xml, "tvshow", "tvshow.nfo");
  const title = oneTag(body, "title", "tvshow.nfo").trim();
  if (!title) throw new SeriesReconstructionError("tvshow.nfo needs a non-empty title.");

  const yearText = optionalTag(body, "year", "tvshow.nfo")?.trim() ?? "";
  let year: number | null = null;
  if (yearText) {
    if (!/^\d{4}$/.test(yearText))
      throw new SeriesReconstructionError("tvshow.nfo contains an invalid year.");
    year = Number(yearText);
    if (year < 1900 || year > 2100)
      throw new SeriesReconstructionError("tvshow.nfo year is outside the supported range.");
  }

  const aliases: SeriesReconstructionAlias[] = [];
  const seen = new Map<string, string>();
  const uniqueIds = /<uniqueid\b([^>]*)>([\s\S]*?)<\/uniqueid>/gi;
  let match: RegExpExecArray | null;
  while ((match = uniqueIds.exec(body))) {
    const type = /\btype\s*=\s*["']([^"']+)["']/i.exec(match[1]!)?.[1]?.toLowerCase();
    if (type !== "tvdb" && type !== "tmdb" && type !== "imdb") continue;
    const value = decodeXmlText(match[2]!, "tvshow.nfo").trim();
    if ((type === "tvdb" || type === "tmdb") && !/^[1-9]\d{0,11}$/.test(value))
      throw new SeriesReconstructionError(
        "tvshow.nfo contains an invalid " + type.toUpperCase() + " identity."
      );
    if (type === "imdb" && !/^tt\d{5,12}$/.test(value))
      throw new SeriesReconstructionError("tvshow.nfo contains an invalid IMDb identity.");
    const prior = seen.get(type);
    if (prior && prior !== value)
      throw new SeriesReconstructionError("tvshow.nfo contains conflicting provider identities.");
    if (!prior) {
      seen.set(type, value);
      aliases.push({ provider: type, namespace: "series", value });
    }
  }
  if (aliases.length === 0)
    throw new SeriesReconstructionError(
      "tvshow.nfo needs an explicit TVDB, TMDB or IMDb series identity."
    );
  const order = { tvdb: 0, tmdb: 1, imdb: 2 } as const;
  aliases.sort((left, right) => order[left.provider] - order[right.provider]);
  return { title, year, aliases };
}

function parseEpisodeNfo(xml: string, seriesTitle: string): SeriesReconstructionPreview["episode"] {
  const body = xmlRoot(xml, "episodedetails", "Episode NFO");
  const showTitle = oneTag(body, "showtitle", "Episode NFO").trim();
  const title = oneTag(body, "title", "Episode NFO").trim();
  const seasonText = oneTag(body, "season", "Episode NFO").trim();
  const episodeText = oneTag(body, "episode", "Episode NFO").trim();
  if (!showTitle || normalizeTitle(showTitle) !== normalizeTitle(seriesTitle))
    throw new SeriesReconstructionError(
      "Episode NFO showtitle does not match the authoritative tvshow.nfo title."
    );
  if (!title) throw new SeriesReconstructionError("Episode NFO needs a non-empty title.");
  if (!/^\d{1,3}$/.test(seasonText))
    throw new SeriesReconstructionError("Episode NFO needs a valid season number.");
  if (!/^[1-9]\d{0,3}$/.test(episodeText))
    throw new SeriesReconstructionError("Episode NFO needs a valid episode number.");
  const seasonNumber = Number(seasonText);
  const episodeNumber = Number(episodeText);
  if (seasonNumber > 999 || episodeNumber > 9999)
    throw new SeriesReconstructionError("Episode coordinates are outside the supported range.");
  return { title, seasonNumber, episodeNumber };
}

function xmlRoot(xml: string, tag: string, label: string): string {
  const source = xml.replace(/^\uFEFF/, "");
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(source))
    throw new SeriesReconstructionError(label + " declarations and entities are not allowed.");
  const withoutDeclaration = source.replace(/^\s*<\?xml\s[^?]*\?>/i, "");
  const expression = new RegExp(
    "^\\s*<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*)<\\/" + tag + ">\\s*$",
    "i"
  );
  const root = expression.exec(withoutDeclaration);
  const nested = new RegExp("<\\/?" + tag + "(?:\\s|>)", "i");
  if (!root || nested.test(root[1]!))
    throw new SeriesReconstructionError(label + " must contain exactly one <" + tag + "> root.");
  return root[1]!;
}

function oneTag(source: string, tag: string, label: string): string {
  const expression = new RegExp("<" + tag + "\\b[^>]*>([\\s\\S]*?)<\\/" + tag + ">", "gi");
  const matches = [...source.matchAll(expression)];
  if (matches.length !== 1)
    throw new SeriesReconstructionError(label + " needs exactly one <" + tag + "> value.");
  return decodeXmlText(matches[0]![1]!, label);
}

function optionalTag(source: string, tag: string, label: string): string | null {
  const expression = new RegExp("<" + tag + "\\b[^>]*>([\\s\\S]*?)<\\/" + tag + ">", "gi");
  const matches = [...source.matchAll(expression)];
  if (matches.length > 1)
    throw new SeriesReconstructionError(label + " may contain at most one <" + tag + "> value.");
  return matches.length === 0 ? null : decodeXmlText(matches[0]![1]!, label);
}

function decodeXmlText(value: string, label: string): string {
  if (/<[^>]+>/.test(value))
    throw new SeriesReconstructionError(label + " identity fields must contain plain text only.");
  if (/&(?!(?:amp|lt|gt|quot|apos);)/i.test(value))
    throw new SeriesReconstructionError(label + " contains an unsupported XML entity.");
  return value.replace(/&(amp|lt|gt|quot|apos);/gi, (_, entity: string) => {
    const decoded: Record<string, string> = {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
    };
    return decoded[entity.toLowerCase()]!;
  });
}

async function findSeriesNfo(mediaPath: string, root: RegisteredRoot): Promise<string> {
  const rootPath = path.resolve(root.path);
  const relative = path.relative(rootPath, path.resolve(mediaPath));
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  )
    throw new SeriesReconstructionError("Episode source is outside the registered Series root.");
  const segments = relative.split(path.sep).filter(Boolean);
  if (segments.length < 2)
    throw new SeriesReconstructionError(
      "Series reconstruction requires a dedicated show directory below the registered root."
    );
  const showDirectory = path.join(rootPath, segments[0]!);
  const candidate = path.join(showDirectory, "tvshow.nfo");
  const stat = await fs.lstat(candidate).catch(() => null);
  if (!stat)
    throw new SeriesReconstructionError(
      "Reconstruction requires tvshow.nfo in the show directory directly below the Series root."
    );

  const candidates: string[] = [];
  let cursor = path.dirname(path.resolve(mediaPath));
  for (;;) {
    const ancestorCandidate = path.join(cursor, "tvshow.nfo");
    try {
      await fs.lstat(ancestorCandidate);
      candidates.push(ancestorCandidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new SeriesReconstructionError(
          "Series NFO candidate chain cannot be revalidated safely."
        );
    }
    if (cursor === rootPath) break;
    const parent = path.dirname(cursor);
    if (parent === cursor || !isWithinRoot(rootPath, parent)) break;
    cursor = parent;
  }
  if (candidates.length !== 1 || path.resolve(candidates[0]!) !== path.resolve(candidate))
    throw new SeriesReconstructionError(
      "Series reconstruction requires exactly one authoritative tvshow.nfo between the episode directory and registered root."
    );
  return candidate;
}

function isWithinRoot(rootPath: string, candidate: string): boolean {
  const relative = path.relative(rootPath, candidate);
  return relative === "" || (!relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

async function regularFileIdentity(filePath: string, label: string): Promise<StatIdentity> {
  const [object, identity] = await Promise.all([
    lstatSourceIdentity(filePath),
    statIdentity(filePath),
  ]).catch(() => {
    throw new SeriesReconstructionError(label + " cannot be revalidated safely.");
  });
  if (
    object.type !== "file" ||
    object.deviceId !== identity.deviceId ||
    object.inode !== identity.inode ||
    object.sizeBytes !== identity.sizeBytes
  )
    throw new SeriesReconstructionError(label + " must be one ordinary, non-symlink file.");
  return identity;
}

async function boundedNfoSnapshot(
  filePath: string,
  expected: StatIdentity,
  label: string
): Promise<{ text: string; sha256: string }> {
  const expectedSource = sourceIdentity(expected);
  const pathObject = await lstatSourceIdentity(filePath).catch(() => null);
  if (!pathObject || !sameSourceIdentity(pathObject, expectedSource))
    throw new SeriesReconstructionError(label + " changed before it could be read; retry preview.");

  const handle = await fs.open(filePath, "r").catch(() => null);
  if (!handle) throw new SeriesReconstructionError(label + " cannot be revalidated safely.");
  try {
    const before = await handle.stat({ bigint: true });
    const opened: SourceObjectIdentity = {
      deviceId: String(before.dev),
      inode: String(before.ino),
      type: before.isFile() ? "file" : before.isDirectory() ? "dir" : "other",
      sizeBytes: Number(before.size),
    };
    if (
      !sameSourceIdentity(opened, expectedSource) ||
      new Date(Number(before.mtimeMs)).toISOString() !== expected.mtime ||
      Number(before.nlink) !== expected.linkCount
    )
      throw new SeriesReconstructionError(
        label + " changed before it could be read; retry preview."
      );
    if (opened.sizeBytes > MAX_NFO_BYTES)
      throw new SeriesReconstructionError(label + " exceeds the 256 KiB safety limit.");

    const bytes = Buffer.alloc(opened.sizeBytes);
    let position = 0;
    while (position < bytes.length) {
      const result = await handle.read(bytes, position, bytes.length - position, position);
      if (result.bytesRead === 0) break;
      position += result.bytesRead;
    }
    const overflow = Buffer.alloc(1);
    const overflowRead = await handle.read(overflow, 0, 1, position);
    const after = await handle.stat({ bigint: true });
    if (
      position !== bytes.length ||
      overflowRead.bytesRead !== 0 ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.nlink !== after.nlink ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    )
      throw new SeriesReconstructionError(
        label + " changed while it was being read; retry preview."
      );

    const finalPathObject = await lstatSourceIdentity(filePath).catch(() => null);
    if (!finalPathObject || !sameSourceIdentity(finalPathObject, expectedSource))
      throw new SeriesReconstructionError(
        label + " path changed while it was being read; retry preview."
      );

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new SeriesReconstructionError(label + " must be valid UTF-8 text.");
    }
    return { text, sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    await handle.close();
  }
}

function sourceIdentity(identity: StatIdentity): SourceObjectIdentity {
  return {
    deviceId: identity.deviceId,
    inode: identity.inode,
    type: "file",
    sizeBytes: identity.sizeBytes,
  };
}

function sameSourceIdentity(left: SourceObjectIdentity, right: SourceObjectIdentity): boolean {
  return (
    left.type === "file" &&
    right.type === "file" &&
    left.deviceId === right.deviceId &&
    left.inode === right.inode &&
    left.sizeBytes === right.sizeBytes
  );
}

function candidateId(rootId: string, relativePath: string, identity: StatIdentity): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        rootId,
        relativePath,
        deviceId: identity.deviceId,
        inode: identity.inode,
        sizeBytes: identity.sizeBytes,
        mtime: identity.mtime,
      })
    )
    .digest("base64url");
}

function identityFence(identity: StatIdentity) {
  return {
    deviceId: identity.deviceId,
    inode: identity.inode,
    sizeBytes: identity.sizeBytes,
    linkCount: identity.linkCount,
    mtime: identity.mtime,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function compareAliases(
  left: { provider: string; namespace: string; value: string },
  right: { provider: string; namespace: string; value: string }
): number {
  return (left.provider + "\u0000" + left.namespace + "\u0000" + left.value).localeCompare(
    right.provider + "\u0000" + right.namespace + "\u0000" + right.value
  );
}

function sameIdentity(left: StatIdentity, right: StatIdentity): boolean {
  return (
    left.deviceId === right.deviceId &&
    left.inode === right.inode &&
    left.sizeBytes === right.sizeBytes &&
    left.linkCount === right.linkCount &&
    left.mtime === right.mtime
  );
}

function normalizeTitle(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase("en-US");
}

function normalizeRelative(value: string): string {
  return value.split(path.sep).join("/");
}

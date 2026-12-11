import { createHash, randomUUID } from "node:crypto";
import { nowIso, sql, type Db, type RepresentationStatus } from "@mediarr/database";
import { WorkbenchRepairService, type RegisteredRoot } from "@mediarr/workbench";

const POSTGRES_REPRESENTATION_GAP_REPAIR_LOCK = 0x52475052; // "RGPR"

export type RepairableRepresentationGapDomain = "movie" | "series";
export type RepairableRepresentationGapKind = "missing_mapping" | "missing_asset" | "stale_asset";

export interface RepresentationGapRepairPreview {
  status: "ready";
  domain: RepairableRepresentationGapDomain;
  kind: RepairableRepresentationGapKind;
  resourceRef: string;
  targetRef: string;
  label: string;
  slotKey: string;
  representationStatus: "filled" | "upgradable";
  fileAssetId: string | null;
  mappingCount: number;
  holderCount: number;
  evidenceToken: string;
  mediaBytesMutated: false;
}

export interface RepresentationGapRepairResult {
  status: "reconciled";
  domain: RepairableRepresentationGapDomain;
  kind: RepairableRepresentationGapKind;
  resourceRef: string;
  targetRef: string;
  label: string;
  slotKey: string;
  beforeStatus: "filled" | "upgradable";
  afterStatus: "wanted";
  mappingsPreserved: number;
  mediaBytesMutated: false;
}

export class RepresentationGapRepairError extends Error {
  constructor(
    readonly code:
      | "REPRESENTATION_GAP_INVALID_TARGET"
      | "REPRESENTATION_GAP_INELIGIBLE"
      | "REPRESENTATION_GAP_AMBIGUOUS"
      | "REPRESENTATION_GAP_EXISTING_REPAIR"
      | "REPRESENTATION_GAP_STALE",
    message: string
  ) {
    super(message);
    this.name = "RepresentationGapRepairError";
  }
}

interface MappingEvidence {
  fileAssetId: string;
  resolvedAssetId: string | null;
  missingSince: string | null;
  assetUpdatedAt: string | null;
}

interface HolderEvidence {
  claimId: string;
  physicalFileId: string;
  ownerKind: string;
  ownerRef: string;
  active: number;
  removedAt: string | null;
  deviceId: string | null;
  inode: string | null;
  sizeBytes: number | null;
  linkCount: number | null;
  sampleHash: string | null;
  lastSeenAt: string | null;
}

interface RepairEvidence {
  domain: RepairableRepresentationGapDomain;
  representationId: string;
  resourceRef: string;
  targetRef: string;
  label: string;
  slotKey: string;
  monitored: number;
  representationStatus: RepresentationStatus;
  representationUpdatedAt: string;
  mappings: MappingEvidence[];
  holders: HolderEvidence[];
}

function parseTarget(targetRef: string): {
  domain: RepairableRepresentationGapDomain;
  representationId: string;
} {
  const movie = targetRef.match(/^movie-representation:([^\s:]{1,200})$/);
  if (movie) return { domain: "movie", representationId: movie[1]! };
  const episode = targetRef.match(/^episode-representation:([^\s:]{1,200})$/);
  if (episode) return { domain: "series", representationId: episode[1]! };
  throw new RepresentationGapRepairError(
    "REPRESENTATION_GAP_INVALID_TARGET",
    "Choose an exact Movie or Episode representation from the current Integrity report."
  );
}

function representationStatus(value: RepresentationStatus): "filled" | "upgradable" | null {
  return value === "filled" || value === "upgradable" ? value : null;
}

function gapKind(mapping: MappingEvidence | undefined): RepairableRepresentationGapKind {
  if (!mapping) return "missing_mapping";
  if (mapping.resolvedAssetId === null) return "missing_asset";
  return "stale_asset";
}

/**
 * Reconciles one exact, already-identified Movie/Episode representation contradiction back to
 * truthful Wanted state. This is deliberately a database-only integrity repair: it never infers an
 * identity, drops historical mappings/ownership evidence or reads/writes media bytes.
 */
export class RepresentationGapRepairService {
  private writerTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly databaseDriver: "sqlite" | "postgres" = "sqlite",
    private readonly registeredRoots: RegisteredRoot[] = []
  ) {}

  async preview(targetRef: string): Promise<RepresentationGapRepairPreview> {
    const evidence = await this.#evidence(targetRef, this.db, false);
    return this.#preview(evidence);
  }

  async apply(input: {
    targetRef: string;
    evidenceToken: string;
    actorId?: string | null;
    correlationId?: string | null;
  }): Promise<RepresentationGapRepairResult> {
    return this.#serializeWriter(async () => {
      const execute = async (db: Db): Promise<RepresentationGapRepairResult> => {
        const transaction = db.transaction();
        const serialized =
          this.databaseDriver === "postgres"
            ? transaction.setIsolationLevel("serializable")
            : transaction;
        return serialized.execute(async (trx) => {
          const evidence = await this.#evidence(
            input.targetRef,
            trx,
            this.databaseDriver === "postgres"
          );
          const reviewed = this.#preview(evidence);
          if (reviewed.evidenceToken !== input.evidenceToken)
            throw new RepresentationGapRepairError(
              "REPRESENTATION_GAP_STALE",
              "Representation, mapping, FileAsset or holder evidence changed; review the gap again."
            );

          const now = nowIso();
          const updated =
            evidence.domain === "movie"
              ? await trx
                  .updateTable("movie_representations")
                  .set({ status: "wanted", updated_at: now })
                  .where("id", "=", evidence.representationId)
                  .where("monitored", "=", 1)
                  .where("status", "=", reviewed.representationStatus)
                  .where("updated_at", "=", evidence.representationUpdatedAt)
                  .executeTakeFirst()
              : await trx
                  .updateTable("episode_representations")
                  .set({ status: "wanted", updated_at: now })
                  .where("id", "=", evidence.representationId)
                  .where("monitored", "=", 1)
                  .where("status", "=", reviewed.representationStatus)
                  .where("updated_at", "=", evidence.representationUpdatedAt)
                  .executeTakeFirst();
          if (Number(updated.numUpdatedRows) !== 1)
            throw new RepresentationGapRepairError(
              "REPRESENTATION_GAP_STALE",
              "The representation changed while its repair was being applied; review it again."
            );

          const eventId = randomUUID();
          await trx
            .insertInto("events")
            .values({
              id: eventId,
              type: "workbench.representation_gap.reconciled",
              occurred_at: now,
              correlation_id: input.correlationId ?? null,
              resource_ref: reviewed.resourceRef,
              job_id: null,
              payload: JSON.stringify({
                version: 1,
                eventId,
                actorUserId: input.actorId ?? null,
                evidenceToken: reviewed.evidenceToken,
                domain: reviewed.domain,
                kind: reviewed.kind,
                resourceRef: reviewed.resourceRef,
                targetRef: reviewed.targetRef,
                representationId: evidence.representationId,
                slotKey: reviewed.slotKey,
                beforeStatus: reviewed.representationStatus,
                afterStatus: "wanted",
                mappingsPreserved: reviewed.mappingCount,
                fileAssetId: reviewed.fileAssetId,
                holderCount: reviewed.holderCount,
                mediaBytesMutated: false,
              }),
            })
            .execute();

          return {
            status: "reconciled",
            domain: reviewed.domain,
            kind: reviewed.kind,
            resourceRef: reviewed.resourceRef,
            targetRef: reviewed.targetRef,
            label: reviewed.label,
            slotKey: reviewed.slotKey,
            beforeStatus: reviewed.representationStatus,
            afterStatus: "wanted",
            mappingsPreserved: reviewed.mappingCount,
            mediaBytesMutated: false,
          };
        });
      };

      if (this.databaseDriver !== "postgres") return execute(this.db);
      // A session advisory lock is taken before BEGIN. Separate service instances therefore cannot
      // establish stale SERIALIZABLE snapshots while another reconciliation is committing.
      return this.db.connection().execute(async (connection) => {
        await sql`select pg_advisory_lock(${POSTGRES_REPRESENTATION_GAP_REPAIR_LOCK})`.execute(
          connection
        );
        try {
          return await execute(connection);
        } finally {
          await sql`select pg_advisory_unlock(${POSTGRES_REPRESENTATION_GAP_REPAIR_LOCK})`.execute(
            connection
          );
        }
      });
    });
  }

  async #evidence(targetRef: string, db: Db, lock: boolean): Promise<RepairEvidence> {
    const parsed = parseTarget(targetRef);
    const evidence =
      parsed.domain === "movie"
        ? await this.#movieEvidence(parsed.representationId, db, lock)
        : await this.#episodeEvidence(parsed.representationId, db, lock);
    if (!evidence)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "The selected representation no longer exists; refresh Integrity."
      );
    if (evidence.monitored !== 1 || !representationStatus(evidence.representationStatus))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "Only a monitored filled or upgradable Movie/Episode representation can be reconciled."
      );

    const mappings = await this.#mappings(evidence.domain, evidence.representationId, db);
    if (mappings.length > 1)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "This representation has multiple historical mappings; resolve that ambiguity before changing Wanted state."
      );
    if (mappings.some((mapping) => mapping.resolvedAssetId && mapping.missingSince === null))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_STALE",
        "The selected representation now has a live mapped FileAsset and is no longer a gap."
      );
    const holders = await this.#holders(mappings, db);
    if (
      holders.some(
        (holder) =>
          (holder.active === 1 && holder.removedAt !== null) ||
          (holder.active !== 1 && holder.removedAt === null)
      )
    )
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "Ownership evidence has an inconsistent active/removal state; repair ownership first."
      );
    for (const mapping of mappings) {
      const libraryClaims = holders.filter(
        (holder) =>
          holder.active === 1 &&
          holder.ownerKind === "library" &&
          holder.ownerRef === mapping.fileAssetId
      );
      if (libraryClaims.length > 1)
        throw new RepresentationGapRepairError(
          "REPRESENTATION_GAP_AMBIGUOUS",
          "The mapped FileAsset has ambiguous active library holders; repair ownership first."
        );
    }
    if (mappings.length > 0 && this.registeredRoots.length > 0) {
      const existingRepairs = await new WorkbenchRepairService(db, {
        roots: this.registeredRoots,
      }).candidatesForAssets(mappings.map((mapping) => mapping.fileAssetId));
      if (existingRepairs.some((candidate) => candidate.actionable))
        throw new RepresentationGapRepairError(
          "REPRESENTATION_GAP_EXISTING_REPAIR",
          "A current Workbench Restore/Rebuild repair can preserve this representation; use that reviewed repair instead."
        );
    }
    return { ...evidence, mappings, holders };
  }

  async #movieEvidence(
    representationId: string,
    db: Db,
    lock: boolean
  ): Promise<Omit<RepairEvidence, "mappings" | "holders"> | null> {
    const query = db
      .selectFrom("movie_representations as rep")
      .innerJoin("movie_editions as edition", "edition.id", "rep.edition_id")
      .innerJoin("movies as movie", "movie.identity_id", "edition.movie_identity_id")
      .select([
        "rep.id as representationId",
        "rep.slot_key as slotKey",
        "rep.monitored as monitored",
        "rep.status as representationStatus",
        "rep.updated_at as representationUpdatedAt",
        "movie.identity_id as identityId",
        "movie.title as title",
        "movie.year as year",
      ])
      .where("rep.id", "=", representationId);
    const row = lock ? await query.forUpdate().executeTakeFirst() : await query.executeTakeFirst();
    if (!row) return null;
    return {
      domain: "movie",
      representationId: row.representationId,
      resourceRef: `movie:${row.identityId}`,
      targetRef: `movie-representation:${row.representationId}`,
      label: row.year === null ? row.title : `${row.title} (${row.year})`,
      slotKey: row.slotKey,
      monitored: row.monitored,
      representationStatus: row.representationStatus,
      representationUpdatedAt: row.representationUpdatedAt,
    };
  }

  async #episodeEvidence(
    representationId: string,
    db: Db,
    lock: boolean
  ): Promise<Omit<RepairEvidence, "mappings" | "holders"> | null> {
    const query = db
      .selectFrom("episode_representations as rep")
      .innerJoin("episodes as episode", "episode.identity_id", "rep.episode_identity_id")
      .innerJoin("series as series", "series.identity_id", "episode.series_identity_id")
      .select([
        "rep.id as representationId",
        "rep.slot_key as slotKey",
        "rep.monitored as monitored",
        "rep.status as representationStatus",
        "rep.updated_at as representationUpdatedAt",
        "episode.identity_id as identityId",
        "episode.season_number as seasonNumber",
        "episode.episode_number as episodeNumber",
        "episode.title as episodeTitle",
        "series.title as seriesTitle",
      ])
      .where("rep.id", "=", representationId);
    const row = lock ? await query.forUpdate().executeTakeFirst() : await query.executeTakeFirst();
    if (!row) return null;
    const episodeCode = `S${String(row.seasonNumber).padStart(2, "0")}E${String(row.episodeNumber).padStart(2, "0")}`;
    return {
      domain: "series",
      representationId: row.representationId,
      resourceRef: `episode:${row.identityId}`,
      targetRef: `episode-representation:${row.representationId}`,
      label: `${row.seriesTitle} · ${episodeCode}${row.episodeTitle ? ` · ${row.episodeTitle}` : ""}`,
      slotKey: row.slotKey,
      monitored: row.monitored,
      representationStatus: row.representationStatus,
      representationUpdatedAt: row.representationUpdatedAt,
    };
  }

  async #mappings(
    domain: RepairableRepresentationGapDomain,
    representationId: string,
    db: Db
  ): Promise<MappingEvidence[]> {
    if (domain === "movie") {
      return db
        .selectFrom("movie_representation_files as mapping")
        .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
        .select([
          "mapping.file_asset_id as fileAssetId",
          "asset.id as resolvedAssetId",
          "asset.missing_since as missingSince",
          "asset.updated_at as assetUpdatedAt",
        ])
        .where("mapping.representation_id", "=", representationId)
        .orderBy("mapping.file_asset_id")
        .execute();
    }
    return db
      .selectFrom("episode_representation_files as mapping")
      .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
      .select([
        "mapping.file_asset_id as fileAssetId",
        "asset.id as resolvedAssetId",
        "asset.missing_since as missingSince",
        "asset.updated_at as assetUpdatedAt",
      ])
      .where("mapping.representation_id", "=", representationId)
      .orderBy("mapping.file_asset_id")
      .execute();
  }

  async #holders(mappings: MappingEvidence[], db: Db): Promise<HolderEvidence[]> {
    const fileAssetIds = mappings.map((mapping) => mapping.fileAssetId);
    if (fileAssetIds.length === 0) return [];
    const directClaims = await db
      .selectFrom("ownership_claims")
      .select("physical_file_id as physicalFileId")
      .where("owner_kind", "=", "library")
      .where("owner_ref", "in", fileAssetIds)
      .execute();
    const physicalFileIds = [...new Set(directClaims.map((claim) => claim.physicalFileId))].sort();
    if (physicalFileIds.length === 0) return [];
    return db
      .selectFrom("ownership_claims as claim")
      .leftJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
      .select([
        "claim.id as claimId",
        "claim.physical_file_id as physicalFileId",
        "claim.owner_kind as ownerKind",
        "claim.owner_ref as ownerRef",
        "claim.active as active",
        "claim.removed_at as removedAt",
        "physical.device_id as deviceId",
        "physical.inode as inode",
        "physical.size_bytes as sizeBytes",
        "physical.link_count as linkCount",
        "physical.sample_hash as sampleHash",
        "physical.last_seen_at as lastSeenAt",
      ])
      .where("claim.physical_file_id", "in", physicalFileIds)
      .orderBy("claim.physical_file_id")
      .orderBy("claim.owner_kind")
      .orderBy("claim.owner_ref")
      .orderBy("claim.id")
      .execute();
  }

  #preview(evidence: RepairEvidence): RepresentationGapRepairPreview {
    const eligibleStatus = representationStatus(evidence.representationStatus);
    if (!eligibleStatus)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "The representation is no longer filled or upgradable."
      );
    const fenced = {
      version: 1,
      domain: evidence.domain,
      resourceRef: evidence.resourceRef,
      targetRef: evidence.targetRef,
      representationId: evidence.representationId,
      slotKey: evidence.slotKey,
      monitored: evidence.monitored,
      representationStatus: eligibleStatus,
      representationUpdatedAt: evidence.representationUpdatedAt,
      mappings: evidence.mappings,
      holders: evidence.holders,
    };
    const evidenceToken = createHash("sha256").update(JSON.stringify(fenced)).digest("base64url");
    return {
      status: "ready",
      domain: evidence.domain,
      kind: gapKind(evidence.mappings[0]),
      resourceRef: evidence.resourceRef,
      targetRef: evidence.targetRef,
      label: evidence.label,
      slotKey: evidence.slotKey,
      representationStatus: eligibleStatus,
      fileAssetId: evidence.mappings[0]?.fileAssetId ?? null,
      mappingCount: evidence.mappings.length,
      holderCount: evidence.holders.filter((holder) => holder.active === 1).length,
      evidenceToken,
      mediaBytesMutated: false,
    };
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

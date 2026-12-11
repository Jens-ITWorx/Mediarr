import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { nowIso, sql, type Db } from "@mediarr/database";
import { containPath, WorkbenchRepairService, type RegisteredRoot } from "@mediarr/workbench";
import { isWithinLibraryRoot, scanLibraryRoots } from "./libraryScan.js";
import { RepresentationGapRepairError } from "./representationGapRepair.js";

const POSTGRES_PODCAST_GAP_LOCK = 0x50474752; // "PGGR"

interface Evidence {
  episodeId: string;
  showId: string;
  title: string;
  episodeUpdatedAt: string;
  showUpdatedAt: string;
  fileAssetId: string;
  assetUpdatedAt: string;
  missingSince: string;
  deviceId: string;
  activeClaims: number;
  historicalClaims: Array<{ id: string; active: number; removedAt: string | null }>;
}

export interface PodcastGapPreview {
  status: "ready";
  domain: "podcast";
  kind: "stale_asset";
  resourceRef: string;
  targetRef: string;
  label: string;
  beforeStatus: "attached";
  afterStatus: "wanted";
  fileAssetId: string;
  mappingCount: 1;
  holderCount: number;
  evidenceToken: string;
  mediaBytesMutated: false;
}

export interface PodcastGapResult {
  status: "reconciled";
  domain: "podcast";
  targetRef: string;
  beforeStatus: "attached";
  afterStatus: "wanted";
  mappingsPreserved: 1;
  mediaBytesMutated: false;
}

/**
 * Narrow DB-only repair for a monitored Podcast episode whose recorded attachment was already
 * marked missing by the guarded Library Integrity scan. The historical FileAsset pointer and all
 * ownership evidence remain untouched. A current, contained absence proof is required twice.
 */
export class PodcastGapReconciliationService {
  private writerTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly databaseDriver: "sqlite" | "postgres",
    private readonly roots: RegisteredRoot[]
  ) {}

  async preview(targetRef: string): Promise<PodcastGapPreview> {
    return this.#preview(await this.#evidence(targetRef, this.db, false));
  }

  async apply(input: {
    targetRef: string;
    evidenceToken: string;
    actorId?: string | null;
    correlationId?: string | null;
    /** Internal durable-job path: authorization and CAS share the actual generation transaction. */
    withActiveTransaction?: <T>(work: (db: Db) => Promise<T>) => Promise<T>;
    authorize?: (db: Db) => Promise<void>;
  }): Promise<PodcastGapResult> {
    return this.#serializeWriter(async () => {
      const execute = async (db: Db): Promise<PodcastGapResult> => {
        const apply = async (trx: Db): Promise<PodcastGapResult> => {
          await input.authorize?.(trx);

          const evidence = await this.#evidence(
            input.targetRef,
            trx,
            this.databaseDriver === "postgres"
          );
          const reviewed = this.#preview(evidence);
          if (reviewed.evidenceToken !== input.evidenceToken)
            throw new RepresentationGapRepairError(
              "REPRESENTATION_GAP_STALE",
              "Podcast attachment, ownership or filesystem evidence changed; review again."
            );

          const now = nowIso();
          const changed = await trx
            .updateTable("podcast_episodes")
            .set({ wanted: 1, updated_at: now })
            .where("identity_id", "=", evidence.episodeId)
            .where("show_identity_id", "=", evidence.showId)
            .where("monitored", "=", 1)
            .where("wanted", "=", 0)
            .where("file_asset_id", "=", evidence.fileAssetId)
            .where("updated_at", "=", evidence.episodeUpdatedAt)
            .executeTakeFirst();
          if (Number(changed.numUpdatedRows) !== 1)
            throw new RepresentationGapRepairError(
              "REPRESENTATION_GAP_STALE",
              "Podcast episode changed while its repair was being applied; review again."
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
                domain: "podcast",
                kind: reviewed.kind,
                resourceRef: reviewed.resourceRef,
                targetRef: reviewed.targetRef,
                beforeStatus: "attached",
                afterStatus: "wanted",
                fileAssetId: reviewed.fileAssetId,
                mappingsPreserved: 1,
                holderCount: reviewed.holderCount,
                mediaBytesMutated: false,
              }),
            })
            .execute();
          return {
            status: "reconciled",
            domain: "podcast",
            targetRef: reviewed.targetRef,
            beforeStatus: "attached",
            afterStatus: "wanted",
            mappingsPreserved: 1,
            mediaBytesMutated: false,
          };
        };
        if (input.withActiveTransaction) return input.withActiveTransaction(apply);
        const transaction = db.transaction();
        return (
          this.databaseDriver === "postgres"
            ? transaction.setIsolationLevel("serializable")
            : transaction
        ).execute(apply);
      };

      if (input.withActiveTransaction) return execute(this.db);
      if (this.databaseDriver !== "postgres") return execute(this.db);
      return this.db.connection().execute(async (connection) => {
        await sql`select pg_advisory_lock(${POSTGRES_PODCAST_GAP_LOCK})`.execute(connection);
        try {
          return await execute(connection);
        } finally {
          await sql`select pg_advisory_unlock(${POSTGRES_PODCAST_GAP_LOCK})`.execute(connection);
        }
      });
    });
  }

  async #evidence(targetRef: string, db: Db, lock: boolean): Promise<Evidence> {
    const match = /^podcast-episode:([^\s:]{1,200})$/.exec(targetRef);
    if (!match)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "Choose one exact Podcast episode from the current Integrity report."
      );
    const query = db
      .selectFrom("podcast_episodes as episode")
      .innerJoin("podcast_shows as show", "show.identity_id", "episode.show_identity_id")
      .select([
        "episode.identity_id as episodeId",
        "episode.show_identity_id as showId",
        "episode.title as title",
        "episode.monitored as monitored",
        "episode.wanted as wanted",
        "episode.file_asset_id as fileAssetId",
        "episode.updated_at as episodeUpdatedAt",
        "show.monitored as showMonitored",
        "show.updated_at as showUpdatedAt",
      ])
      .where("episode.identity_id", "=", match[1]!);
    const row = lock ? await query.forUpdate().executeTakeFirst() : await query.executeTakeFirst();
    if (!row)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "The Podcast episode no longer exists; refresh Integrity."
      );
    // PostgreSQL cannot lock the nullable side of a LEFT JOIN. Lock the canonical episode/show
    // first, then read the referenced asset within the same transaction snapshot.
    const assetQuery = row.fileAssetId
      ? db
          .selectFrom("file_assets")
          .select(["id", "path", "missing_since", "device_id", "updated_at"])
          .where("id", "=", row.fileAssetId)
      : null;
    const asset = assetQuery
      ? await (lock ? assetQuery.forUpdate() : assetQuery).executeTakeFirst()
      : null;
    if (
      row.monitored !== 1 ||
      row.showMonitored !== 1 ||
      row.wanted !== 0 ||
      !row.fileAssetId ||
      !asset?.path ||
      !asset.missing_since ||
      !asset.device_id
    )
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "Only a monitored attached Podcast episode with a recorded missing FileAsset is eligible."
      );

    const claims = await db
      .selectFrom("ownership_claims")
      .select(["id", "active", "removed_at as removedAt"])
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", row.fileAssetId)
      .orderBy("id")
      .execute();
    if (claims.some((claim) => claim.active === 1 || claim.removedAt === null))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "This attachment retains a current or inconsistent library ownership claim; review ownership first."
      );

    const existingRepairs = await new WorkbenchRepairService(db, {
      roots: this.roots,
    }).candidatesForAssets([row.fileAssetId]);
    if (existingRepairs.some((candidate) => candidate.actionable))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_EXISTING_REPAIR",
        "A current Workbench repair can preserve this Podcast attachment; use it first."
      );

    await this.#proveMissing(asset.path, asset.device_id);
    return {
      episodeId: row.episodeId,
      showId: row.showId,
      title: row.title,
      episodeUpdatedAt: row.episodeUpdatedAt,
      showUpdatedAt: row.showUpdatedAt,
      fileAssetId: row.fileAssetId,
      assetUpdatedAt: asset.updated_at,
      missingSince: asset.missing_since,
      deviceId: asset.device_id,
      activeClaims: 0,
      historicalClaims: claims.map((claim) => ({
        id: claim.id,
        active: claim.active,
        removedAt: claim.removedAt,
      })),
    };
  }

  async #proveMissing(assetPath: string, deviceId: string): Promise<void> {
    if (!path.isAbsolute(assetPath))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "The recorded Podcast attachment has no absolute registered library path."
      );
    const libraryRoots = this.roots
      .filter(
        (root) =>
          root.kind === "library" &&
          root.domain === "podcast" &&
          isWithinLibraryRoot(root.path, assetPath)
      )
      .sort((a, b) => b.path.length - a.path.length);
    const root = libraryRoots[0];
    if (!root)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "The recorded attachment is outside registered library roots."
      );
    const parent = path.dirname(assetPath);
    try {
      const contained = await containPath(parent, [root]);
      if (
        contained.root.id !== root.id ||
        (!contained.relativePath && parent !== path.resolve(root.path))
      )
        throw new Error("parent containment changed");
      const scan = await scanLibraryRoots([parent]);
      if ((await scan.classify(assetPath, deviceId)) === "missing") return;
    } catch {
      // Convert filesystem detail to a path-free, fail-closed review error.
    }
    throw new RepresentationGapRepairError(
      "REPRESENTATION_GAP_STALE",
      "The registered root cannot currently prove this attachment absent; refresh Integrity."
    );
  }

  #preview(evidence: Evidence): PodcastGapPreview {
    const targetRef = `podcast-episode:${evidence.episodeId}`;
    const token = createHash("sha256")
      .update(JSON.stringify({ version: 1, ...evidence }))
      .digest("base64url");
    return {
      status: "ready",
      domain: "podcast",
      kind: "stale_asset",
      resourceRef: targetRef,
      targetRef,
      label: evidence.title.trim() || "Podcast episode",
      beforeStatus: "attached",
      afterStatus: "wanted",
      fileAssetId: evidence.fileAssetId,
      mappingCount: 1,
      holderCount: evidence.activeClaims,
      evidenceToken: token,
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

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { nowIso, sql, type Db } from "@mediarr/database";
import { containPath, WorkbenchRepairService, type RegisteredRoot } from "@mediarr/workbench";
import { isWithinLibraryRoot, scanLibraryRoots } from "./libraryScan.js";
import { RepresentationGapRepairError } from "./representationGapRepair.js";

const POSTGRES_COMIC_GAP_LOCK = 0x43474752; // "CGGR"

interface Evidence {
  issueId: string;
  seriesId: string;
  title: string | null;
  seriesTitle: string;
  issueIdentifier: string;
  issueUpdatedAt: string;
  seriesUpdatedAt: string;
  fileAssetId: string;
  assetPath: string;
  assetUpdatedAt: string;
  missingSince: string;
  deviceId: string;
  activeClaims: number;
  historicalClaims: Array<{
    id: string;
    physicalFileId: string;
    path: string;
    active: number;
    removedAt: string | null;
  }>;
}

export interface ComicGapPreview {
  status: "ready";
  domain: "comic";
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

export interface ComicGapResult {
  status: "reconciled";
  domain: "comic";
  targetRef: string;
  beforeStatus: "attached";
  afterStatus: "wanted";
  mappingsPreserved: 1;
  mediaBytesMutated: false;
}

/**
 * Narrow DB-only repair for a monitored Comic issue whose recorded attachment was already
 * marked missing by the guarded Library Integrity scan. The historical FileAsset pointer and all
 * ownership evidence remain untouched. A current, contained absence proof is required twice.
 */
export class ComicGapReconciliationService {
  private writerTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly databaseDriver: "sqlite" | "postgres",
    private readonly roots: RegisteredRoot[]
  ) {}

  async preview(targetRef: string): Promise<ComicGapPreview> {
    return this.#preview(await this.#evidence(targetRef, this.db, false));
  }

  async apply(input: {
    targetRef: string;
    evidenceToken: string;
    actorId?: string | null;
    correlationId?: string | null;
  }): Promise<ComicGapResult> {
    return this.#serializeWriter(async () => {
      const execute = async (db: Db): Promise<ComicGapResult> => {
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
              "Comic attachment, ownership or filesystem evidence changed; review again."
            );

          const now = nowIso();
          const changed = await trx
            .updateTable("comic_issues")
            .set({ wanted: 1, updated_at: now })
            .where("identity_id", "=", evidence.issueId)
            .where("series_identity_id", "=", evidence.seriesId)
            .where("monitored", "=", 1)
            .where("wanted", "=", 0)
            .where("file_asset_id", "=", evidence.fileAssetId)
            .where("updated_at", "=", evidence.issueUpdatedAt)
            .executeTakeFirst();
          if (Number(changed.numUpdatedRows) !== 1)
            throw new RepresentationGapRepairError(
              "REPRESENTATION_GAP_STALE",
              "Comic issue changed while its repair was being applied; review again."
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
                domain: "comic",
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
            domain: "comic",
            targetRef: reviewed.targetRef,
            beforeStatus: "attached",
            afterStatus: "wanted",
            mappingsPreserved: 1,
            mediaBytesMutated: false,
          };
        });
      };

      if (this.databaseDriver !== "postgres") return execute(this.db);
      return this.db.connection().execute(async (connection) => {
        await sql`select pg_advisory_lock(${POSTGRES_COMIC_GAP_LOCK})`.execute(connection);
        try {
          return await execute(connection);
        } finally {
          await sql`select pg_advisory_unlock(${POSTGRES_COMIC_GAP_LOCK})`.execute(connection);
        }
      });
    });
  }

  async #evidence(targetRef: string, db: Db, lock: boolean): Promise<Evidence> {
    const match = /^comic-issue:([^\s:]{1,200})$/.exec(targetRef);
    if (!match)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "Choose one exact Comic issue from the current Integrity report."
      );
    const query = db
      .selectFrom("comic_issues as issue")
      .innerJoin("comic_series as series", "series.identity_id", "issue.series_identity_id")
      .select([
        "issue.identity_id as issueId",
        "issue.series_identity_id as seriesId",
        "issue.title as title",
        "issue.issue_identifier as issueIdentifier",
        "issue.monitored as monitored",
        "issue.wanted as wanted",
        "issue.file_asset_id as fileAssetId",
        "issue.updated_at as issueUpdatedAt",
        "series.monitored as seriesMonitored",
        "series.title as seriesTitle",
        "series.updated_at as seriesUpdatedAt",
      ])
      .where("issue.identity_id", "=", match[1]!);
    const row = lock ? await query.forUpdate().executeTakeFirst() : await query.executeTakeFirst();
    if (!row)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "The Comic issue no longer exists; refresh Integrity."
      );
    // PostgreSQL cannot lock the nullable side of a LEFT JOIN. Lock the canonical issue/series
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
      row.seriesMonitored !== 1 ||
      row.wanted !== 0 ||
      !row.fileAssetId ||
      !asset?.path ||
      !asset.missing_since ||
      !asset.device_id
    )
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "Only a monitored attached Comic issue with a recorded missing FileAsset is eligible."
      );

    const sharedIssue = await db
      .selectFrom("comic_issues")
      .select("identity_id")
      .where("file_asset_id", "=", row.fileAssetId)
      .where("identity_id", "!=", row.issueId)
      .executeTakeFirst();
    if (sharedIssue)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "More than one Comic issue references this FileAsset; review the shared attachment first."
      );

    const claims = await db
      .selectFrom("ownership_claims")
      .select([
        "id",
        "physical_file_id as physicalFileId",
        "path",
        "active",
        "removed_at as removedAt",
      ])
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
        "A current Workbench repair can preserve this Comic attachment; use it first."
      );

    await this.#proveMissing(asset.path, asset.device_id);
    return {
      issueId: row.issueId,
      seriesId: row.seriesId,
      title: row.title,
      seriesTitle: row.seriesTitle,
      issueIdentifier: row.issueIdentifier,
      issueUpdatedAt: row.issueUpdatedAt,
      seriesUpdatedAt: row.seriesUpdatedAt,
      fileAssetId: row.fileAssetId,
      assetPath: asset.path,
      assetUpdatedAt: asset.updated_at,
      missingSince: asset.missing_since,
      deviceId: asset.device_id,
      activeClaims: 0,
      historicalClaims: claims.map((claim) => ({
        id: claim.id,
        physicalFileId: claim.physicalFileId,
        path: claim.path,
        active: claim.active,
        removedAt: claim.removedAt,
      })),
    };
  }

  async #proveMissing(assetPath: string, deviceId: string): Promise<void> {
    if (!path.isAbsolute(assetPath))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "The recorded Comic attachment has no absolute registered library path."
      );
    const libraryRoots = this.roots
      .filter(
        (root) =>
          root.kind === "library" &&
          root.domain === "comic" &&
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

  #preview(evidence: Evidence): ComicGapPreview {
    const targetRef = `comic-issue:${evidence.issueId}`;
    const token = createHash("sha256")
      .update(JSON.stringify({ version: 1, ...evidence }))
      .digest("base64url");
    return {
      status: "ready",
      domain: "comic",
      kind: "stale_asset",
      resourceRef: targetRef,
      targetRef,
      label: `${evidence.seriesTitle} #${evidence.issueIdentifier}${evidence.title ? ` · ${evidence.title}` : ""}`,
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

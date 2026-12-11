import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { nowIso, sql, type Db } from "@mediarr/database";
import { containPath, WorkbenchRepairService, type RegisteredRoot } from "@mediarr/workbench";
import { isWithinLibraryRoot, scanLibraryRoots } from "./libraryScan.js";
import { RepresentationGapRepairError } from "./representationGapRepair.js";

const POSTGRES_BOOK_GAP_LOCK = 0x42464752; // "BFGR"
const MAX_WORK_MAPPINGS = 1_000;

interface Evidence {
  targetId: string;
  workId: string;
  workTitle: string;
  format: string;
  editionId: string | null;
  targetUpdatedAt: string;
  fileAssetId: string;
  assetPath: string;
  assetUpdatedAt: string;
  missingSince: string;
  deviceId: string;
  mapping: { editionId: string; fileAssetId: string; format: string };
  otherMappings: Array<{
    editionId: string;
    fileAssetId: string;
    format: string;
    resolvedAssetId: string | null;
    missingSince: string | null;
  }>;
  claims: Array<{
    id: string;
    physicalFileId: string;
    active: number;
    removedAt: string | null;
  }>;
}

export interface BookFormatGapPreview {
  status: "ready";
  domain: "book";
  kind: "stale_asset";
  resourceRef: string;
  targetRef: string;
  label: string;
  beforeStatus: "fulfilled";
  afterStatus: "wanted";
  fileAssetId: string;
  mappingCount: 1;
  holderCount: 0;
  evidenceToken: string;
  mediaBytesMutated: false;
}

export interface BookFormatGapResult {
  status: "reconciled";
  domain: "book";
  targetRef: string;
  beforeStatus: "fulfilled";
  afterStatus: "wanted";
  mappingsPreserved: 1;
  mediaBytesMutated: false;
}

/** Repairs only one stale derived Book-format cache entry; canonical mappings and bytes stay intact. */
export class BookFormatGapReconciliationService {
  private writerTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly databaseDriver: "sqlite" | "postgres",
    private readonly roots: RegisteredRoot[]
  ) {}

  async preview(targetRef: string): Promise<BookFormatGapPreview> {
    return this.#preview(await this.#evidence(targetRef, this.db, false));
  }

  async apply(input: {
    targetRef: string;
    evidenceToken: string;
    actorId?: string | null;
    correlationId?: string | null;
  }): Promise<BookFormatGapResult> {
    return this.#serializeWriter(async () => {
      const execute = async (db: Db): Promise<BookFormatGapResult> => {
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
              "Book format, mapping, ownership or filesystem evidence changed; review again."
            );

          const now = nowIso();
          const changed = await trx
            .updateTable("book_format_targets")
            .set({
              state: "wanted",
              fulfilled_asset_id: null,
              last_evaluated_at: now,
              updated_at: now,
            })
            .where("id", "=", evidence.targetId)
            .where("work_identity_id", "=", evidence.workId)
            .where("monitored", "=", 1)
            .where("state", "=", "fulfilled")
            .where("fulfilled_asset_id", "=", evidence.fileAssetId)
            .where("updated_at", "=", evidence.targetUpdatedAt)
            .executeTakeFirst();
          if (Number(changed.numUpdatedRows) !== 1)
            throw new RepresentationGapRepairError(
              "REPRESENTATION_GAP_STALE",
              "Book format target changed while its repair was applied; review again."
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
                domain: "book",
                kind: "stale_asset",
                resourceRef: reviewed.resourceRef,
                targetRef: reviewed.targetRef,
                beforeStatus: "fulfilled",
                afterStatus: "wanted",
                fileAssetId: reviewed.fileAssetId,
                mappingsPreserved: 1,
                holderCount: 0,
                mediaBytesMutated: false,
              }),
            })
            .execute();
          return {
            status: "reconciled",
            domain: "book",
            targetRef: reviewed.targetRef,
            beforeStatus: "fulfilled",
            afterStatus: "wanted",
            mappingsPreserved: 1,
            mediaBytesMutated: false,
          };
        });
      };

      if (this.databaseDriver !== "postgres") return execute(this.db);
      return this.db.connection().execute(async (connection) => {
        await sql`select pg_advisory_lock(${POSTGRES_BOOK_GAP_LOCK})`.execute(connection);
        try {
          return await execute(connection);
        } finally {
          await sql`select pg_advisory_unlock(${POSTGRES_BOOK_GAP_LOCK})`.execute(connection);
        }
      });
    });
  }

  async #evidence(targetRef: string, db: Db, lock: boolean): Promise<Evidence> {
    const match = /^book-format-target:([^\s:]{1,200})$/.exec(targetRef);
    if (!match)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "Choose one exact Book format target from the current Integrity report."
      );
    const query = db
      .selectFrom("book_format_targets as target")
      .innerJoin("works as work", "work.identity_id", "target.work_identity_id")
      .select([
        "target.id as targetId",
        "target.work_identity_id as workId",
        "target.edition_id as editionId",
        "target.format as format",
        "target.monitored as monitored",
        "target.state as state",
        "target.fulfilled_asset_id as fileAssetId",
        "target.updated_at as targetUpdatedAt",
        "work.title as workTitle",
        "work.monitored as workMonitored",
      ])
      .where("target.id", "=", match[1]!);
    const target = lock
      ? await query.forUpdate().executeTakeFirst()
      : await query.executeTakeFirst();
    if (!target)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "The Book format target no longer exists; refresh Integrity."
      );
    if (
      target.monitored !== 1 ||
      target.workMonitored !== 1 ||
      target.state !== "fulfilled" ||
      !target.fileAssetId
    )
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "Only a monitored fulfilled Book format with a recorded FileAsset is eligible."
      );

    const assetQuery = db
      .selectFrom("file_assets")
      .select(["id", "path", "missing_since", "device_id", "updated_at"])
      .where("id", "=", target.fileAssetId);
    const asset = await (lock ? assetQuery.forUpdate() : assetQuery).executeTakeFirst();
    if (!asset?.path || !asset.missing_since || !asset.device_id)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "The fulfilled Book format has no recorded missing FileAsset with a known device."
      );

    const allMappings = await db
      .selectFrom("edition_format_assets as mapping")
      .innerJoin("book_editions as edition", "edition.id", "mapping.edition_id")
      .leftJoin("file_assets as candidate", "candidate.id", "mapping.file_asset_id")
      .select([
        "mapping.edition_id as editionId",
        "mapping.file_asset_id as fileAssetId",
        "mapping.format as format",
        "edition.monitored as editionMonitored",
        "candidate.id as resolvedAssetId",
        "candidate.missing_since as missingSince",
      ])
      .where("edition.work_identity_id", "=", target.workId)
      .orderBy("mapping.edition_id")
      .orderBy("mapping.file_asset_id")
      .limit(MAX_WORK_MAPPINGS + 1)
      .execute();
    if (allMappings.length > MAX_WORK_MAPPINGS)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "This Book has too many mappings for a bounded single-target review."
      );
    const relevant = allMappings.filter(
      (mapping) =>
        mapping.format.toLowerCase() === target.format.toLowerCase() &&
        (target.editionId === null || mapping.editionId === target.editionId)
    );
    const selected = relevant.filter((mapping) => mapping.fileAssetId === target.fileAssetId);
    if (selected.length !== 1 || (target.editionId !== null && selected[0]!.editionMonitored !== 1))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "The recorded Book format attachment has no single current matching edition mapping."
      );
    if (relevant.some((mapping) => mapping.resolvedAssetId && mapping.missingSince === null))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "Another current FileAsset fulfills this Book format; refresh its derived target."
      );

    const claims = await db
      .selectFrom("ownership_claims")
      .select(["id", "physical_file_id as physicalFileId", "active", "removed_at as removedAt"])
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", target.fileAssetId)
      .orderBy("id")
      .execute();
    if (claims.some((claim) => claim.active === 1 || claim.removedAt === null))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "This Book attachment retains current or inconsistent library ownership; review ownership first."
      );
    const repairs = await new WorkbenchRepairService(db, { roots: this.roots }).candidatesForAssets(
      [target.fileAssetId]
    );
    if (repairs.some((candidate) => candidate.actionable))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_EXISTING_REPAIR",
        "A current Workbench repair can preserve this Book attachment; use it first."
      );

    await this.#proveMissing(asset.path, asset.device_id);
    return {
      targetId: target.targetId,
      workId: target.workId,
      workTitle: target.workTitle,
      format: target.format,
      editionId: target.editionId,
      targetUpdatedAt: target.targetUpdatedAt,
      fileAssetId: target.fileAssetId,
      assetPath: asset.path,
      assetUpdatedAt: asset.updated_at,
      missingSince: asset.missing_since,
      deviceId: asset.device_id,
      mapping: {
        editionId: selected[0]!.editionId,
        fileAssetId: selected[0]!.fileAssetId,
        format: selected[0]!.format,
      },
      otherMappings: relevant.map((mapping) => ({
        editionId: mapping.editionId,
        fileAssetId: mapping.fileAssetId,
        format: mapping.format,
        resolvedAssetId: mapping.resolvedAssetId,
        missingSince: mapping.missingSince,
      })),
      claims: claims.map((claim) => ({
        id: claim.id,
        physicalFileId: claim.physicalFileId,
        active: claim.active,
        removedAt: claim.removedAt,
      })),
    };
  }

  async #proveMissing(assetPath: string, deviceId: string): Promise<void> {
    if (!path.isAbsolute(assetPath))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "The recorded Book attachment has no absolute registered library path."
      );
    const root = this.roots
      .filter(
        (candidate) =>
          candidate.kind === "library" &&
          candidate.domain === "book" &&
          isWithinLibraryRoot(candidate.path, assetPath)
      )
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!root)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "The recorded Book attachment is outside registered library roots."
      );
    try {
      const parent = path.dirname(assetPath);
      const contained = await containPath(parent, [root]);
      if (contained.root.id !== root.id) throw new Error("parent containment changed");
      const scan = await scanLibraryRoots([parent]);
      if ((await scan.classify(assetPath, deviceId)) === "missing") return;
    } catch {
      // Filesystem details stay server-side; any uncertainty fails closed.
    }
    throw new RepresentationGapRepairError(
      "REPRESENTATION_GAP_STALE",
      "The registered root cannot currently prove this Book attachment absent; refresh Integrity."
    );
  }

  #preview(evidence: Evidence): BookFormatGapPreview {
    const targetRef = `book-format-target:${evidence.targetId}`;
    return {
      status: "ready",
      domain: "book",
      kind: "stale_asset",
      resourceRef: `book:${evidence.workId}`,
      targetRef,
      label: `${evidence.workTitle} · ${evidence.format.toUpperCase()}`,
      beforeStatus: "fulfilled",
      afterStatus: "wanted",
      fileAssetId: evidence.fileAssetId,
      mappingCount: 1,
      holderCount: 0,
      evidenceToken: createHash("sha256")
        .update(JSON.stringify({ version: 1, ...evidence }))
        .digest("base64url"),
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

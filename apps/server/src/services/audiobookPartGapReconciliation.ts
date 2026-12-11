import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { nowIso, sql, type Db } from "@mediarr/database";
import { containPath, WorkbenchRepairService, type RegisteredRoot } from "@mediarr/workbench";
import { isWithinLibraryRoot, scanLibraryRoots } from "./libraryScan.js";
import { RepresentationGapRepairError } from "./representationGapRepair.js";

const POSTGRES_AUDIOBOOK_GAP_LOCK = 0x41424752; // "ABGR"
const MAX_PARTS = 1_000;

interface Evidence {
  partId: string;
  representationId: string;
  editionId: string;
  workId: string;
  title: string;
  discNumber: number | null;
  partNumber: number;
  partTitle: string | null;
  durationSeconds: number | null;
  representationStatus: "filled" | "incomplete";
  representationUpdatedAt: string;
  editionUpdatedAt: string;
  fileAssetId: string;
  assetPath: string;
  assetUpdatedAt: string;
  missingSince: string;
  deviceId: string;
  siblingParts: Array<{
    id: string;
    status: string;
    fileAssetId: string | null;
    discNumber: number | null;
    partNumber: number;
  }>;
  claims: Array<{
    id: string;
    physicalFileId: string;
    active: number;
    removedAt: string | null;
  }>;
}

export interface AudiobookPartGapPreview {
  status: "ready";
  domain: "audiobook";
  kind: "stale_asset";
  resourceRef: string;
  targetRef: string;
  label: string;
  beforeStatus: "present";
  afterStatus: "missing";
  representationBeforeStatus: "filled" | "incomplete";
  representationAfterStatus: "incomplete";
  fileAssetId: string;
  mappingCount: 1;
  holderCount: 0;
  evidenceToken: string;
  mediaBytesMutated: false;
}

export interface AudiobookPartGapResult {
  status: "reconciled";
  domain: "audiobook";
  targetRef: string;
  beforeStatus: "present";
  afterStatus: "missing";
  representationBeforeStatus: "filled" | "incomplete";
  representationAfterStatus: "incomplete";
  mappingsPreserved: 1;
  mediaBytesMutated: false;
}

/** Reconciles one proven-missing Audiobook part; all attachment and ownership evidence remains. */
export class AudiobookPartGapReconciliationService {
  private writerTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly databaseDriver: "sqlite" | "postgres",
    private readonly roots: RegisteredRoot[]
  ) {}

  async preview(targetRef: string): Promise<AudiobookPartGapPreview> {
    return this.#preview(await this.#evidence(targetRef, this.db, false));
  }

  async apply(input: {
    targetRef: string;
    evidenceToken: string;
    actorId?: string | null;
    correlationId?: string | null;
    withActiveTransaction?: <T>(work: (db: Db) => Promise<T>) => Promise<T>;
    authorize?: (db: Db) => Promise<void>;
  }): Promise<AudiobookPartGapResult> {
    return this.#serializeWriter(async () => {
      const execute = async (db: Db): Promise<AudiobookPartGapResult> => {
        const apply = async (trx: Db): Promise<AudiobookPartGapResult> => {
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
              "Audiobook part, representation, ownership or filesystem evidence changed; review again."
            );

          const now = nowIso();
          const changedPart = await trx
            .updateTable("audiobook_parts")
            .set({ status: "missing" })
            .where("id", "=", evidence.partId)
            .where("representation_id", "=", evidence.representationId)
            .where("status", "=", "present")
            .where("file_asset_id", "=", evidence.fileAssetId)
            .executeTakeFirst();
          if (Number(changedPart.numUpdatedRows) !== 1)
            throw new RepresentationGapRepairError(
              "REPRESENTATION_GAP_STALE",
              "Audiobook part changed during reconciliation; review again."
            );

          const changedRepresentation = await trx
            .updateTable("audiobook_representations")
            .set({ status: "incomplete", updated_at: now })
            .where("id", "=", evidence.representationId)
            .where("edition_identity_id", "=", evidence.editionId)
            .where("status", "=", evidence.representationStatus)
            .where("updated_at", "=", evidence.representationUpdatedAt)
            .executeTakeFirst();
          if (Number(changedRepresentation.numUpdatedRows) !== 1)
            throw new RepresentationGapRepairError(
              "REPRESENTATION_GAP_STALE",
              "Audiobook representation changed during reconciliation; review again."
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
                domain: "audiobook",
                kind: "stale_asset",
                resourceRef: reviewed.resourceRef,
                targetRef: reviewed.targetRef,
                beforeStatus: "present",
                afterStatus: "missing",
                representationBeforeStatus: reviewed.representationBeforeStatus,
                representationAfterStatus: "incomplete",
                fileAssetId: reviewed.fileAssetId,
                mappingsPreserved: 1,
                holderCount: 0,
                mediaBytesMutated: false,
              }),
            })
            .execute();
          return {
            status: "reconciled",
            domain: "audiobook",
            targetRef: reviewed.targetRef,
            beforeStatus: "present",
            afterStatus: "missing",
            representationBeforeStatus: reviewed.representationBeforeStatus,
            representationAfterStatus: "incomplete",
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
        await sql`select pg_advisory_lock(${POSTGRES_AUDIOBOOK_GAP_LOCK})`.execute(connection);
        try {
          return await execute(connection);
        } finally {
          await sql`select pg_advisory_unlock(${POSTGRES_AUDIOBOOK_GAP_LOCK})`.execute(connection);
        }
      });
    });
  }

  async #evidence(targetRef: string, db: Db, lock: boolean): Promise<Evidence> {
    const match = /^audiobook-part:([^\s:]{1,200})$/.exec(targetRef);
    if (!match)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "Choose one exact Audiobook part from the current Integrity report."
      );
    const query = db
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
      .innerJoin("authors as author", "author.identity_id", "work.author_identity_id")
      .select([
        "part.id as partId",
        "part.representation_id as representationId",
        "part.disc_number as discNumber",
        "part.part_number as partNumber",
        "part.title as partTitle",
        "part.duration_seconds as durationSeconds",
        "part.status as partStatus",
        "part.file_asset_id as fileAssetId",
        "representation.edition_identity_id as editionId",
        "representation.status as representationStatus",
        "representation.updated_at as representationUpdatedAt",
        "edition.monitored as editionMonitored",
        "edition.updated_at as editionUpdatedAt",
        "work.identity_id as workId",
        "work.title as workTitle",
        "work.monitored as workMonitored",
        "author.monitored as authorMonitored",
      ])
      .where("part.id", "=", match[1]!);
    const row = lock ? await query.forUpdate().executeTakeFirst() : await query.executeTakeFirst();
    if (!row)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INVALID_TARGET",
        "The Audiobook part no longer exists; refresh Integrity."
      );
    if (
      row.editionMonitored !== 1 ||
      row.workMonitored !== 1 ||
      row.authorMonitored !== 1 ||
      row.partStatus !== "present" ||
      (row.representationStatus !== "filled" && row.representationStatus !== "incomplete") ||
      !row.fileAssetId
    )
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "Only a monitored present Audiobook part with a recorded FileAsset is eligible."
      );

    const assetQuery = db
      .selectFrom("file_assets")
      .select(["id", "path", "missing_since", "device_id", "updated_at"])
      .where("id", "=", row.fileAssetId);
    const asset = await (lock ? assetQuery.forUpdate() : assetQuery).executeTakeFirst();
    if (!asset?.path || !asset.missing_since || !asset.device_id)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_INELIGIBLE",
        "The Audiobook part has no recorded missing FileAsset with a known device."
      );

    const partsQuery = db
      .selectFrom("audiobook_parts")
      .select(["id", "status", "file_asset_id", "disc_number", "part_number"])
      .where("representation_id", "=", row.representationId)
      .orderBy("id")
      .limit(MAX_PARTS + 1);
    const parts = await (lock ? partsQuery.forUpdate() : partsQuery).execute();
    if (parts.length > MAX_PARTS || parts.filter((part) => part.id === row.partId).length !== 1)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "This Audiobook representation is too large or changed during review."
      );
    if (
      parts.some(
        (part) =>
          part.id !== row.partId &&
          part.status === "present" &&
          part.file_asset_id === row.fileAssetId
      )
    )
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "Multiple present Audiobook parts reference the same missing FileAsset; review them together."
      );

    const claims = await db
      .selectFrom("ownership_claims")
      .select(["id", "physical_file_id as physicalFileId", "active", "removed_at as removedAt"])
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", row.fileAssetId)
      .orderBy("id")
      .execute();
    if (claims.some((claim) => claim.active === 1 || claim.removedAt === null))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "This Audiobook part retains current or inconsistent library ownership; review ownership first."
      );
    const repairs = await new WorkbenchRepairService(db, { roots: this.roots }).candidatesForAssets(
      [row.fileAssetId]
    );
    if (repairs.some((candidate) => candidate.actionable))
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_EXISTING_REPAIR",
        "A current Workbench repair can preserve this Audiobook part; use it first."
      );

    await this.#proveMissing(asset.path, asset.device_id);
    return {
      partId: row.partId,
      representationId: row.representationId,
      editionId: row.editionId,
      workId: row.workId,
      title: row.workTitle,
      discNumber: row.discNumber,
      partNumber: row.partNumber,
      partTitle: row.partTitle,
      durationSeconds: row.durationSeconds,
      representationStatus: row.representationStatus,
      representationUpdatedAt: row.representationUpdatedAt,
      editionUpdatedAt: row.editionUpdatedAt,
      fileAssetId: row.fileAssetId,
      assetPath: asset.path,
      assetUpdatedAt: asset.updated_at,
      missingSince: asset.missing_since,
      deviceId: asset.device_id,
      siblingParts: parts.map((part) => ({
        id: part.id,
        status: part.status,
        fileAssetId: part.file_asset_id,
        discNumber: part.disc_number,
        partNumber: part.part_number,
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
        "The recorded Audiobook part has no absolute registered library path."
      );
    const root = this.roots
      .filter(
        (candidate) =>
          candidate.kind === "library" &&
          candidate.domain === "audiobook" &&
          isWithinLibraryRoot(candidate.path, assetPath)
      )
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!root)
      throw new RepresentationGapRepairError(
        "REPRESENTATION_GAP_AMBIGUOUS",
        "The recorded Audiobook part is outside registered library roots."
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
      "The registered root cannot prove this Audiobook part absent; refresh Integrity."
    );
  }

  #preview(evidence: Evidence): AudiobookPartGapPreview {
    const targetRef = `audiobook-part:${evidence.partId}`;
    const token = createHash("sha256")
      .update(JSON.stringify({ version: 1, ...evidence }))
      .digest("base64url");
    return {
      status: "ready",
      domain: "audiobook",
      kind: "stale_asset",
      resourceRef: `audiobook-edition:${evidence.editionId}`,
      targetRef,
      label: `${evidence.title} · part ${evidence.partNumber}`,
      beforeStatus: "present",
      afterStatus: "missing",
      representationBeforeStatus: evidence.representationStatus,
      representationAfterStatus: "incomplete",
      fileAssetId: evidence.fileAssetId,
      mappingCount: 1,
      holderCount: 0,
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

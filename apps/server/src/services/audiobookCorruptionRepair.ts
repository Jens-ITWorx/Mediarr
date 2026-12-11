import path from "node:path";
import { lockAudiobookImportParents } from "@mediarr/audiobooks";
import { createHash } from "node:crypto";
import { z } from "zod";
import { isPostgresDb, nowIso, sql, lockBookIsbnWrite, type Db } from "@mediarr/database";
import {
  DeletionExecutor,
  OwnershipGraph,
  hasProtectedFileClaim,
  hasOtherDeletionTargetReferences,
  isVerifiedAudioIdentity,
  lockDeletionFileAsset,
  type Recycler,
} from "@mediarr/storage";
import { containPath, isWithin, type RegisteredRoot } from "@mediarr/workbench";
import { isAdultFile, isAdultIdentity } from "./adultScope.js";
import { classifyCorruptionAsset, persistedFullDecodeCorruption } from "./corruptionEvidence.js";
import {
  assertIntegrityRepairActive,
  assertIntegrityRepairActor,
  integrityRepairReviewRequired,
} from "./integrityRepairAuthority.js";
import { AudiobookPartGapReconciliationService } from "./audiobookPartGapReconciliation.js";
import {
  RepairStepBlockedError,
  RepairStepRefusedError,
  type IntegrityRepairClass,
  type RepairStepContext,
} from "./integrityRepairExecutor.js";

const schema = z.object({ partId: z.string().uuid(), fileAssetId: z.string().uuid() }).strict();
type Target = z.infer<typeof schema>;
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const refused = () =>
  new RepairStepRefusedError("The exact Audiobook attachment requires fresh corruption review");

/** Positively probed single-audio attachments only, never guessed unknown or mixed streams. */
export function audiobookCorruptionRepair(options: {
  roots: () => RegisteredRoot[];
  recycler: Recycler;
  authorize: (db: Db, op: string) => Promise<boolean>;
  allowsDestructive: () => Promise<boolean>;
}): IntegrityRepairClass<Target> {
  const canonical = async (db: Db, target: Target) => {
    if (db.isTransaction) {
      // Match fulfillment: parent authority must precede the file/part locks.
      await lockBookIsbnWrite(db);
      const parent = await db
        .selectFrom("audiobook_parts as p")
        .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
        .select("r.edition_identity_id")
        .where("p.id", "=", target.partId)
        .executeTakeFirst();
      if (!parent) throw refused();
      await lockAudiobookImportParents(db, parent.edition_identity_id);
      await lockDeletionFileAsset(db, target.fileAssetId);
      let binding = db
        .selectFrom("audiobook_parts as p")
        .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
        .innerJoin("audiobook_editions as e", "e.identity_id", "r.edition_identity_id")
        .select("p.id")
        .where("p.id", "=", target.partId)
        .where("p.file_asset_id", "=", target.fileAssetId)
        .where("e.identity_id", "=", parent.edition_identity_id);
      if (isPostgresDb(db)) binding = binding.forUpdate("p");
      if (!(await binding.executeTakeFirst())) throw refused();
    }
    let q = db.selectFrom("audiobook_parts").selectAll().where("id", "=", target.partId);
    if (db.isTransaction && isPostgresDb(db)) q = q.forUpdate();
    const part = await q.executeTakeFirst();
    const representation = part
      ? await db
          .selectFrom("audiobook_representations")
          .selectAll()
          .where("id", "=", part.representation_id)
          .executeTakeFirst()
      : undefined;
    const edition = representation
      ? await db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", representation.edition_identity_id)
          .executeTakeFirst()
      : undefined;
    const work = edition
      ? await db
          .selectFrom("works")
          .selectAll()
          .where("identity_id", "=", edition.work_identity_id)
          .executeTakeFirst()
      : undefined;
    const author = work
      ? await db
          .selectFrom("authors")
          .selectAll()
          .where("identity_id", "=", work.author_identity_id)
          .executeTakeFirst()
      : undefined;
    if (
      !part ||
      !representation ||
      !edition ||
      !work ||
      !author ||
      part.file_asset_id !== target.fileAssetId ||
      edition.monitored !== 1 ||
      work.monitored !== 1 ||
      author.monitored !== 1
    )
      throw refused();
    const siblings = await db
      .selectFrom("audiobook_parts")
      .selectAll()
      .where("representation_id", "=", representation.id)
      .where("id", "!=", part.id)
      .orderBy("id")
      .limit(1001)
      .execute();
    if (siblings.length > 1000) throw refused();
    const desired = await db
      .selectFrom("audiobook_desired_assignments")
      .selectAll()
      .where("edition_identity_id", "=", edition.identity_id)
      .executeTakeFirst();
    // Mutable gap status is reconciled separately; every identity, wish and healthy sibling stays bound.
    const { status: partStatus, ...stablePart } = part;
    const {
      status: representationStatus,
      updated_at: representationUpdatedAt,
      ...stableRepresentation
    } = representation;
    const narrators = await db
      .selectFrom("audiobook_narrators")
      .selectAll()
      .where("edition_identity_id", "=", edition.identity_id)
      .limit(1001)
      .orderBy("position")
      .execute();
    const chapters = await db
      .selectFrom("audiobook_chapters")
      .selectAll()
      .where("edition_identity_id", "=", edition.identity_id)
      .orderBy("idx")
      .limit(10001)
      .execute();
    const wishes = await db
      .selectFrom("audiobook_representation_wishes")
      .selectAll()
      .where("edition_identity_id", "=", edition.identity_id)
      .orderBy("id")
      .limit(1001)
      .execute();
    if (chapters.length > 10000 || narrators.length > 1000 || wishes.length > 1000) throw refused();
    const stable = {
      narrators,
      chapters,
      wishes,
      part: stablePart,
      representation: stableRepresentation,
      edition,
      work,
      author,
      siblings,
      desired: desired ?? null,
    };
    if (Buffer.byteLength(JSON.stringify(stable)) > 2 * 1024 * 1024) throw refused();
    return { ...stable, partStatus, representationStatus, representationUpdatedAt };
  };
  const canonicalHash = (c: Awaited<ReturnType<typeof canonical>>) => {
    const {
      partStatus: _partStatus,
      representationStatus: _representationStatus,
      representationUpdatedAt: _representationUpdatedAt,
      ...stable
    } = c;
    return digest(stable);
  };

  const lifecycleHash = (c: Awaited<ReturnType<typeof canonical>>) =>
    digest({
      partStatus: c.partStatus,
      representationStatus: c.representationStatus,
      representationUpdatedAt: c.representationUpdatedAt,
    });
  const adult = async (db: Db, target: Target) => {
    if (await isAdultFile(db, target.fileAssetId)) return true;
    const c = await canonical(db, target);
    return (
      (await isAdultIdentity(db, c.edition.identity_id)) ||
      (await isAdultIdentity(db, c.work.identity_id)) ||
      (await isAdultIdentity(db, c.author.identity_id))
    );
  };
  const evidence = async (db: Db, target: Target) => {
    const c = await canonical(db, target);
    if (c.partStatus !== "present" || !["filled", "incomplete"].includes(c.representationStatus))
      throw refused();
    const asset = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", target.fileAssetId)
      .executeTakeFirst();
    const record = persistedFullDecodeCorruption(asset?.media_info ?? null);
    if (
      !asset ||
      asset.missing_since ||
      asset.post_processing_until ||
      !record ||
      !isVerifiedAudioIdentity(record.evidence.verifiedAudio)
    )
      throw refused();
    const finding = await classifyCorruptionAsset(asset, options.roots());
    const root = options.roots().find((r) => r.id === finding?.rootId);
    if (
      !finding?.reviewable ||
      !root ||
      root.kind !== "library" ||
      root.domain !== "audiobook" ||
      !root.writable
    )
      throw refused();
    if (
      record.source.linkCount !== 1 ||
      (await hasProtectedFileClaim(db, {
        fileAssetId: target.fileAssetId,
        path: asset.path,
        identity: { deviceId: record.source.deviceId, inode: record.source.inode },
      })) ||
      (await hasOtherDeletionTargetReferences(db, {
        kind: "audiobook-part",
        partId: target.partId,
        editionId: c.edition.identity_id,
        representationId: c.representation.id,
        fileAssetId: target.fileAssetId,
      }))
    )
      throw refused();
    const foreignClaim = await db
      .selectFrom("ownership_claims as claim")
      .innerJoin("physical_files as physical", "physical.id", "claim.physical_file_id")
      .select("claim.id")
      .where("physical.device_id", "=", record.source.deviceId)
      .where("physical.inode", "=", record.source.inode)
      .where("claim.active", "=", 1)
      .where((eb) =>
        eb.or([
          eb("claim.owner_kind", "!=", "library"),
          eb("claim.owner_ref", "!=", target.fileAssetId),
        ])
      )
      .executeTakeFirst();
    if (foreignClaim) throw refused();
    return {
      canonical: c,
      asset,
      record,
      audio: record.evidence.verifiedAudio,
      root,
      revision: digest({ canonical: c, asset, record, root }),
    };
  };
  const assertCanonical = async (ctx: RepairStepContext<Target>, db: Db) => {
    const root = options.roots().find((r) => r.id === ctx.step.params.rootId);
    if (!root || !root.writable || digest(root) !== ctx.step.params.rootHash) throw refused();
    const asset = await db
      .selectFrom("file_assets")
      .select("path")
      .where("id", "=", ctx.target.fileAssetId)
      .executeTakeFirst();
    if (!asset) throw refused();
    // Re-select from the full fresh namespace: a new deeper read-only/foreign root wins.
    const deepest = options
      .roots()
      .filter((r) => isWithin(path.resolve(r.path), path.resolve(asset.path)))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (
      !deepest ||
      deepest.id !== root.id ||
      deepest.kind !== "library" ||
      deepest.domain !== "audiobook" ||
      !deepest.writable ||
      digest(deepest) !== ctx.step.params.rootHash
    )
      throw refused();
    // Recovery after a move proves the parent namespace, without inventing source presence.
    const parent = await containPath(path.dirname(asset.path), [deepest]).catch(() => null);
    if (!parent || parent.root.id !== deepest.id) throw refused();
    const current = await canonical(db, ctx.target);
    if (
      canonicalHash(current) !== ctx.step.params.canonicalHash ||
      lifecycleHash(current) !== ctx.step.params.lifecycleHash
    )
      throw refused();
    await assertIntegrityRepairActive(ctx, db, await adult(db, ctx.target));
    if (!(await options.authorize(db, "audiobook.corruption.repair"))) throw refused();
    return current;
  };
  const receipt = (db: Db, planId: string) =>
    db
      .selectFrom("integrity_audiobook_repairs")
      .selectAll()
      .where("plan_id", "=", planId)
      .executeTakeFirst();
  const matchingReceipt = async (ctx: RepairStepContext<Target>) => {
    const own = await receipt(ctx.db, ctx.planId);
    if (own) {
      if (
        own.part_id !== ctx.target.partId ||
        own.file_asset_id !== ctx.target.fileAssetId ||
        Buffer.byteLength(own.canonical_json) > 2 * 1024 * 1024
      )
        throw refused();
      let parsed: Awaited<ReturnType<typeof canonical>>;
      try {
        parsed = JSON.parse(own.canonical_json);
        if (
          canonicalHash(parsed) !== ctx.step.params.canonicalHash ||
          lifecycleHash(parsed) !== ctx.step.params.lifecycleHash
        )
          throw refused();
      } catch {
        throw refused();
      }
    }
    if (own) {
      const stored = await ctx.db
        .selectFrom("import_plans")
        .select("plan")
        .where("id", "=", own.deletion_plan_id)
        .executeTakeFirst();
      if (!stored || Buffer.byteLength(stored.plan) > 2 * 1024 * 1024) throw refused();
      const proof = z
        .object({
          kind: z.literal("deletion"),
          version: z.literal(1),
          id: z.string(),
          resourceRef: z.string(),
          correlationId: z.string(),
          targetWitness: z
            .object({
              kind: z.literal("audiobook-part"),
              partId: z.string(),
              representationId: z.string(),
              editionId: z.string(),
              fileAssetId: z.string(),
            })
            .strict(),
          files: z.array(z.object({ fileAssetId: z.string() }).passthrough()).length(1),
        })
        .passthrough()
        .safeParse(JSON.parse(stored.plan));
      const c = await canonical(ctx.db, ctx.target);
      if (
        !proof.success ||
        proof.data.id !== own.deletion_plan_id ||
        proof.data.correlationId !== ctx.correlationId ||
        proof.data.resourceRef !== `audiobook-edition:${c.edition.identity_id}` ||
        proof.data.targetWitness.partId !== ctx.target.partId ||
        proof.data.targetWitness.representationId !== c.representation.id ||
        proof.data.targetWitness.editionId !== c.edition.identity_id ||
        proof.data.targetWitness.fileAssetId !== ctx.target.fileAssetId ||
        proof.data.files[0]!.fileAssetId !== ctx.target.fileAssetId
      )
        throw refused();
    }
    return own;
  };
  const journalDone = async (db: Db, id: string) => {
    const journal = await db
      .selectFrom("import_plans")
      .select("status")
      .where("id", "=", id)
      .executeTakeFirst();
    const ops = await db
      .selectFrom("file_operations")
      .select(["state", "kind"])
      .where("plan_id", "=", id)
      .execute();
    return (
      journal?.status === "completed" &&
      ops.length === 1 &&
      ops[0]!.kind === "recycle" &&
      ops[0]!.state === "done"
    );
  };
  const metadataDone = async (db: Db, target: Target) => {
    const asset = await db
      .selectFrom("file_assets")
      .select("missing_since")
      .where("id", "=", target.fileAssetId)
      .executeTakeFirst();
    const claim = await db
      .selectFrom("ownership_claims")
      .select("id")
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", target.fileAssetId)
      .where("active", "=", 1)
      .executeTakeFirst();
    return !!asset?.missing_since && !claim;
  };
  return {
    id: "corruption.audiobook-part-recycle",
    label: "Recycle corrupt Audiobook audio",
    description:
      "Recoverably recycle a verified corrupt audio attachment and reopen the exact part while preserving healthy siblings and edition wishes.",
    effect: "recycle",
    targetSchema: schema,
    isAdult: (target, db) => adult(db, target),
    async plan(target, ctx) {
      const e = await evidence(ctx.db, target).catch(() => {
        throw integrityRepairReviewRequired();
      });
      await assertIntegrityRepairActor(ctx.db, ctx.actorUserId, await adult(ctx.db, target));
      const params = {
        canonicalHash: canonicalHash(e.canonical),
        lifecycleHash: lifecycleHash(e.canonical),
        revision: e.revision,
        rootHash: digest(e.root),
        rootId: e.root.id,
      };
      return {
        revision: e.revision,
        resourceRef: `audiobook-edition:${e.canonical.edition.identity_id}`,
        title: `Repair corrupt Audiobook part ${e.canonical.part.part_number} for ${e.canonical.work.title}`,
        summary: {
          workTitle: e.canonical.work.title,
          partNumber: e.canonical.part.part_number,
          partTitle: e.canonical.part.title ?? "",
          domain: "audiobook",
          format: e.audio.container,
          codec: e.audio.codec,
          monitoringPreserved: true,
          attachmentPreserved: true,
        },
        mutationOp: "audiobook.corruption.repair",
        blockedReason: (await options.allowsDestructive()) ? null : "Safe Mode prevents recycling",
        steps: [
          {
            kind: "recycle-audiobook-corruption",
            description: "Recycle the exact verified corrupt attachment recoverably",
            params,
            preconditions: {
              revision: e.revision,
              verifiedAudio: true,
              fullDecodeCorruption: true,
            },
          },
          {
            kind: "reopen-audiobook-part",
            description:
              "Reopen the exact part while preserving identity, timeline and edition wishes",
            params,
            preconditions: { canonicalIdentityPreserved: true, matchingRecycleRequired: true },
          },
        ],
      };
    },
    async check(ctx) {
      try {
        const own = await matchingReceipt(ctx);
        if (
          own &&
          (own.part_id !== ctx.target.partId ||
            own.file_asset_id !== ctx.target.fileAssetId ||
            Buffer.byteLength(own.canonical_json) > 2 * 1024 * 1024 ||
            canonicalHash(JSON.parse(own.canonical_json)) !== ctx.step.params.canonicalHash)
        )
          throw refused();
        if (ctx.step.kind === "reopen-audiobook-part") {
          if (
            !own ||
            !(await journalDone(ctx.db, own.deletion_plan_id)) ||
            !(await metadataDone(ctx.db, ctx.target))
          )
            throw refused();
          const current = await canonical(ctx.db, ctx.target);
          if (canonicalHash(current) !== ctx.step.params.canonicalHash) throw refused();
          if (own.gap_completed_at) {
            if (
              current.partStatus !== "missing" ||
              current.representationStatus !== "incomplete" ||
              current.representationUpdatedAt !== own.gap_representation_updated_at
            )
              throw refused();
            return {
              state: "already_done",
              result: { status: "missing", attachmentPreserved: true },
            };
          }
          if (lifecycleHash(current) !== ctx.step.params.lifecycleHash) throw refused();
          return { state: "ready" };
        }
        const current = await canonical(ctx.db, ctx.target);
        if (
          canonicalHash(current) !== ctx.step.params.canonicalHash ||
          lifecycleHash(current) !== ctx.step.params.lifecycleHash
        )
          throw refused();
        if (own) {
          if (
            (await journalDone(ctx.db, own.deletion_plan_id)) &&
            (await metadataDone(ctx.db, ctx.target))
          )
            return { state: "already_done", result: { status: "recycled", filesRecycled: 1 } };
          // The exact durable journal reconciles a crash after move without starting another intent.
          return { state: "ready" };
        }
        const e = await evidence(ctx.db, ctx.target);
        if (e.revision !== ctx.step.params.revision) throw refused();
        return { state: "ready" };
      } catch {
        return { state: "refused", reason: refused().message };
      }
    },
    async findings(scope, db) {
      // Discovery is a bounded shortlist, never fresh byte authority. Qualify cached evidence
      // before the bound so healthy/unscanned mappings cannot starve known corrupt tracks.
      // CASE guards malformed legacy text before either dialect evaluates JSON accessors.
      // PostgreSQL 17 is the supported/tested server; pg_input_is_valid is available there.
      const metadata = isPostgresDb(db)
        ? sql`case when pg_input_is_valid(a.media_info, 'jsonb') then a.media_info::jsonb else '{}'::jsonb end`
        : sql`case when json_valid(a.media_info) then a.media_info else '{}' end`;
      const cachedCorrupt = isPostgresDb(db)
        ? sql<boolean>`(${metadata} #>> '{integrity,evidence,status}') = 'corrupt'
            and (${metadata} #> '{integrity,evidence,corruptionChecked}') = 'true'::jsonb
            and (${metadata} #>> '{integrity,evidence,corruptionOutcome}') = 'ffmpeg-frame-errors-v1'
            and (${metadata} #>> '{integrity,evidence,contentProtection}') = 'clear'`
        : sql<boolean>`json_extract(${metadata}, '$.integrity.evidence.status') = 'corrupt'
            and json_type(${metadata}, '$.integrity.evidence.corruptionChecked') = 'true'
            and json_extract(${metadata}, '$.integrity.evidence.corruptionOutcome') = 'ffmpeg-frame-errors-v1'
            and json_extract(${metadata}, '$.integrity.evidence.contentProtection') = 'clear'`;

      const rows = await db
        .selectFrom("audiobook_parts as p")
        .innerJoin("file_assets as a", "a.id", "p.file_asset_id")
        .select(["p.id", "p.file_asset_id"])
        .where("p.status", "=", "present")
        .where("a.missing_since", "is", null)
        .where("a.post_processing_until", "is", null)
        .where(cachedCorrupt)
        .orderBy("p.id")
        .limit(100)
        .execute();
      const findings = [];
      for (const row of rows) {
        const target = { partId: row.id, fileAssetId: row.file_asset_id! };
        try {
          if (!scope.adult && (await adult(db, target))) continue;
          const e = await evidence(db, target);
          findings.push({
            target,
            title: `${e.canonical.work.title} — part ${e.canonical.part.part_number}${e.canonical.part.title ? `: ${e.canonical.part.title}` : ""}`,
            detail: "Recoverable recycle; identity, attachment and monitoring preserved",
          });
        } catch {
          /*Unknown or stale evidence is held.*/
        }
      }
      return findings;
    },
    async execute(ctx) {
      if (!ctx.assertActive || !ctx.withActiveTransaction) throw refused();
      if (!(await options.allowsDestructive()))
        throw new RepairStepBlockedError("Safe Mode prevents recycling");
      if (ctx.step.kind === "reopen-audiobook-part") {
        const own = await matchingReceipt(ctx);
        if (
          !own ||
          !(await journalDone(ctx.db, own.deletion_plan_id)) ||
          !(await metadataDone(ctx.db, ctx.target))
        )
          throw refused();
        const gap = new AudiobookPartGapReconciliationService(
          ctx.db,
          isPostgresDb(ctx.db) ? "postgres" : "sqlite",
          options.roots()
        );
        const targetRef = `audiobook-part:${ctx.target.partId}`;
        const preview = await gap.preview(targetRef);
        await gap.apply({
          targetRef,
          evidenceToken: preview.evidenceToken,
          actorId: ctx.actorUserId,
          correlationId: ctx.correlationId,
          withActiveTransaction: async (work) =>
            ctx.withActiveTransaction!(async (trx) => {
              const result = await work(trx);
              const current = await canonical(trx, ctx.target);
              if (
                current.partStatus !== "missing" ||
                current.representationStatus !== "incomplete" ||
                canonicalHash(current) !== ctx.step.params.canonicalHash
              )
                throw refused();
              const updated = await trx
                .updateTable("integrity_audiobook_repairs")
                .set({
                  gap_completed_at: nowIso(),
                  gap_representation_updated_at: current.representationUpdatedAt,
                })
                .where("plan_id", "=", ctx.planId)
                .where("deletion_plan_id", "=", own.deletion_plan_id)
                .where("gap_completed_at", "is", null)
                .executeTakeFirst();
              if (Number(updated.numUpdatedRows) !== 1) throw refused();
              return result;
            }),
          authorize: async (trx) => {
            await assertCanonical(ctx, trx);
          },
        });
        return { status: "missing", attachmentPreserved: true, monitoringPreserved: true };
      }
      if (ctx.step.kind !== "recycle-audiobook-corruption") throw refused();
      const recycler = options.recycler;
      let own = await matchingReceipt(ctx);
      if (!own) {
        own = await ctx.withActiveTransaction(async (trx) => {
          const c = await assertCanonical(ctx, trx);
          const e = await evidence(trx, ctx.target);
          if (e.revision !== ctx.step.params.revision) throw refused();
          const deletion = new DeletionExecutor(trx, new OwnershipGraph(trx), recycler);
          const plan = await deletion.createPlan({
            resourceRef: `audiobook-edition:${c.edition.identity_id}`,
            targetWitness: {
              kind: "audiobook-part",
              partId: ctx.target.partId,
              editionId: c.edition.identity_id,
              representationId: c.representation.id,
              fileAssetId: ctx.target.fileAssetId,
            },
            files: [{ id: e.asset.id, path: e.asset.path }],
            expectedContent: { [e.asset.id]: e.record.source },
            correlationId: ctx.correlationId,
          });
          if (plan.files.length !== 1 || plan.files[0]!.action !== "recycle") throw refused();
          const row = {
            plan_id: ctx.planId,
            deletion_plan_id: plan.id,
            part_id: ctx.target.partId,
            file_asset_id: ctx.target.fileAssetId,
            canonical_json: JSON.stringify(c),
            gap_completed_at: null,
            gap_representation_updated_at: null,
            created_at: nowIso(),
          };
          await trx.insertInto("integrity_audiobook_repairs").values(row).execute();
          return row;
        });
      }
      await assertCanonical(ctx, ctx.db);
      const deletion = new DeletionExecutor(ctx.db, new OwnershipGraph(ctx.db), recycler);
      const report = await deletion.execute(
        own.deletion_plan_id,
        "integrity: verified corrupt Audiobook audio",
        {
          assertActive: async () => {
            await assertCanonical(ctx, ctx.db);
            if (!(await options.allowsDestructive()))
              throw new RepairStepBlockedError("Safe Mode prevents recycling");
          },
        }
      );
      if (
        report.status !== "completed" ||
        report.recycledFiles.length !== 1 ||
        report.preservedSharedFiles.length
      )
        throw refused();
      await ctx.withActiveTransaction(async (trx) => {
        await assertCanonical(ctx, trx);
        await new DeletionExecutor(trx, new OwnershipGraph(trx), recycler).finalize(
          own!.deletion_plan_id
        );
      });
      return { status: "recycled", filesRecycled: 1, attachmentPreserved: true };
    },
  };
}

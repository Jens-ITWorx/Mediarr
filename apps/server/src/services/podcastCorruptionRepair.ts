import { createHash } from "node:crypto";
import { z } from "zod";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import {
  DeletionExecutor,
  OwnershipGraph,
  hasProtectedFileClaim,
  hasOtherDeletionTargetReferences,
  isVerifiedAudioIdentity,
  type Recycler,
} from "@mediarr/storage";
import type { RegisteredRoot } from "@mediarr/workbench";
import { isAdultFile, isAdultIdentity } from "./adultScope.js";
import { classifyCorruptionAsset, persistedFullDecodeCorruption } from "./corruptionEvidence.js";
import {
  assertIntegrityRepairActive,
  assertIntegrityRepairActor,
  integrityRepairReviewRequired,
} from "./integrityRepairAuthority.js";
import { PodcastGapReconciliationService } from "./podcastGapReconciliation.js";
import {
  RepairStepBlockedError,
  RepairStepRefusedError,
  type IntegrityRepairClass,
  type RepairStepContext,
} from "./integrityRepairExecutor.js";

const schema = z.object({ episodeId: z.string().uuid(), fileAssetId: z.string().uuid() }).strict();
type Target = z.infer<typeof schema>;
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const refused = () =>
  new RepairStepRefusedError("The exact Podcast attachment requires fresh corruption review");

/** Positively probed single-audio attachments only, never guessed unknown or mixed streams. */
export function podcastCorruptionRepair(options: {
  roots: () => RegisteredRoot[];
  recycler: Recycler;
  authorize: (db: Db, op: string) => Promise<boolean>;
  allowsDestructive: () => Promise<boolean>;
}): IntegrityRepairClass<Target> {
  const canonical = async (db: Db, target: Target) => {
    let episodeQuery = db
      .selectFrom("podcast_episodes")
      .innerJoin("media_identities", "media_identities.id", "podcast_episodes.identity_id")
      .selectAll("podcast_episodes")
      .where("media_identities.kind", "=", "podcast-episode")
      .where("podcast_episodes.identity_id", "=", target.episodeId);
    if (db.isTransaction && isPostgresDb(db)) episodeQuery = episodeQuery.forUpdate();
    const episode = await episodeQuery.executeTakeFirst();
    let showQuery = episode
      ? db
          .selectFrom("podcast_shows")
          .innerJoin("media_identities", "media_identities.id", "podcast_shows.identity_id")
          .selectAll("podcast_shows")
          .where("media_identities.kind", "=", "podcast-show")
          .where("podcast_shows.identity_id", "=", episode.show_identity_id)
      : undefined;
    if (showQuery && db.isTransaction && isPostgresDb(db)) showQuery = showQuery.forUpdate();
    const show = await showQuery?.executeTakeFirst();
    if (
      !episode ||
      !show ||
      episode.file_asset_id !== target.fileAssetId ||
      episode.monitored !== 1 ||
      show.monitored !== 1
    )
      throw refused();
    if (Buffer.byteLength(JSON.stringify({ episode, show })) > 2 * 1024 * 1024) throw refused();
    return { episode, show };
  };
  const adult = async (db: Db, target: Target) =>
    (await isAdultFile(db, target.fileAssetId)) || (await isAdultIdentity(db, target.episodeId));
  const evidence = async (db: Db, target: Target) => {
    const c = await canonical(db, target);
    if (c.episode.wanted !== 0) throw refused();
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
      root.domain !== "podcast" ||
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
        kind: "podcast-episode",
        episodeId: target.episodeId,
        showId: c.episode.show_identity_id,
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
    const current = await canonical(db, ctx.target);
    if (digest(current) !== ctx.step.params.canonicalHash) throw refused();
    await assertIntegrityRepairActive(ctx, db, await adult(db, ctx.target));
    if (!(await options.authorize(db, "podcast.corruption.repair"))) throw refused();
    return current;
  };
  const receipt = (db: Db, planId: string) =>
    db
      .selectFrom("integrity_podcast_repairs")
      .selectAll()
      .where("plan_id", "=", planId)
      .executeTakeFirst();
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
    id: "corruption.podcast-recycle",
    label: "Recycle corrupt Podcast audio",
    description:
      "Recoverably recycle a verified corrupt audio attachment and re-want the same monitored episode.",
    effect: "recycle",
    targetSchema: schema,
    isAdult: (target, db) => adult(db, target),
    async plan(target, ctx) {
      const e = await evidence(ctx.db, target).catch(() => {
        throw integrityRepairReviewRequired();
      });
      await assertIntegrityRepairActor(ctx.db, ctx.actorUserId, await adult(ctx.db, target));
      const params = {
        canonicalHash: digest(e.canonical),
        revision: e.revision,
        rootHash: digest(e.root),
        rootId: e.root.id,
      };
      return {
        revision: e.revision,
        resourceRef: `podcast-episode:${target.episodeId}`,
        title: `Repair corrupt Podcast audio for ${e.canonical.episode.title}`,
        summary: {
          episodeTitle: e.canonical.episode.title,
          domain: "podcast",
          format: e.audio.container,
          codec: e.audio.codec,
          monitoringPreserved: true,
          attachmentPreserved: true,
        },
        mutationOp: "podcast.corruption.repair",
        blockedReason: (await options.allowsDestructive()) ? null : "Safe Mode prevents recycling",
        steps: [
          {
            kind: "recycle-podcast-corruption",
            description: "Recycle the exact verified corrupt attachment recoverably",
            params,
            preconditions: { revision: e.revision, verifiedAudio: true, fullDecodeCorruption: true },
          },
          {
            kind: "rewant-podcast-gap",
            description:
              "Re-want the same episode while preserving identity, attachment and monitoring",
            params,
            preconditions: { canonicalIdentityPreserved: true, matchingRecycleRequired: true },
          },
        ],
      };
    },
    async check(ctx) {
      try {
        const own = await receipt(ctx.db, ctx.planId);
        if (
          own &&
          (own.episode_id !== ctx.target.episodeId ||
            own.file_asset_id !== ctx.target.fileAssetId ||
            digest(JSON.parse(own.canonical_json)) !== ctx.step.params.canonicalHash)
        )
          throw refused();
        if (ctx.step.kind === "rewant-podcast-gap") {
          if (
            !own ||
            !(await journalDone(ctx.db, own.deletion_plan_id)) ||
            !(await metadataDone(ctx.db, ctx.target))
          )
            throw refused();
          const current = await canonical(ctx.db, ctx.target);
          const event = await ctx.db
            .selectFrom("events")
            .select("id")
            .where("type", "=", "workbench.representation_gap.reconciled")
            .where("correlation_id", "=", ctx.correlationId)
            .where("resource_ref", "=", `podcast-episode:${ctx.target.episodeId}`)
            .executeTakeFirst();
          if (event && current.episode.wanted === 1)
            return {
              state: "already_done",
              result: { status: "wanted", attachmentPreserved: true },
            };
          if (digest(current) !== ctx.step.params.canonicalHash) throw refused();
          return { state: "ready" };
        }
        const current = await canonical(ctx.db, ctx.target);
        if (digest(current) !== ctx.step.params.canonicalHash) throw refused();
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
      const rows = await db
        .selectFrom("podcast_episodes")
        .select(["identity_id", "file_asset_id"])
        .where("file_asset_id", "is not", null)
        .where("wanted", "=", 0)
        .orderBy("identity_id")
        .limit(100)
        .execute();
      const findings = [];
      for (const row of rows) {
        const target = { episodeId: row.identity_id, fileAssetId: row.file_asset_id! };
        try {
          if (!scope.adult && (await adult(db, target))) continue;
          const e = await evidence(db, target);
          findings.push({
            target,
            title: e.canonical.episode.title,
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
      if (ctx.step.kind === "rewant-podcast-gap") {
        const own = await receipt(ctx.db, ctx.planId);
        if (
          !own ||
          !(await journalDone(ctx.db, own.deletion_plan_id)) ||
          !(await metadataDone(ctx.db, ctx.target))
        )
          throw refused();
        const gap = new PodcastGapReconciliationService(
          ctx.db,
          isPostgresDb(ctx.db) ? "postgres" : "sqlite",
          options.roots()
        );
        const targetRef = `podcast-episode:${ctx.target.episodeId}`;
        const preview = await gap.preview(targetRef);
        await gap.apply({
          targetRef,
          evidenceToken: preview.evidenceToken,
          actorId: ctx.actorUserId,
          correlationId: ctx.correlationId,
          withActiveTransaction: ctx.withActiveTransaction,
          authorize: async (trx) => {
            await assertCanonical(ctx, trx);
          },
        });
        return { status: "wanted", attachmentPreserved: true, monitoringPreserved: true };
      }
      const recycler: Recycler = {
        recycleFile: async (file, reason, reviewed) => {
          if (!reviewed || !options.recycler.recycleFileReviewedFenced) throw refused();
          return options.recycler.recycleFileReviewedFenced(file, reason, reviewed, async () => {
            await assertCanonical(ctx, ctx.db);
            if (!(await options.allowsDestructive()))
              throw new RepairStepBlockedError("Safe Mode prevents recycling");
          });
        },
        ...(options.recycler.recoverIntent
          ? { recoverIntent: (id: string) => options.recycler.recoverIntent!(id) }
          : {}),
      };
      let own = await receipt(ctx.db, ctx.planId);
      if (!own) {
        own = await ctx.withActiveTransaction(async (trx) => {
          const c = await assertCanonical(ctx, trx);
          const e = await evidence(trx, ctx.target);
          if (e.revision !== ctx.step.params.revision) throw refused();
          const deletion = new DeletionExecutor(trx, new OwnershipGraph(trx), recycler);
          const plan = await deletion.createPlan({
            resourceRef: `podcast-episode:${ctx.target.episodeId}`,
            targetWitness: {
              kind: "podcast-episode",
              episodeId: ctx.target.episodeId,
              showId: c.episode.show_identity_id,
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
            episode_id: ctx.target.episodeId,
            file_asset_id: ctx.target.fileAssetId,
            canonical_json: JSON.stringify(c),
            created_at: nowIso(),
          };
          await trx.insertInto("integrity_podcast_repairs").values(row).execute();
          return row;
        });
      }
      await assertCanonical(ctx, ctx.db);
      const deletion = new DeletionExecutor(ctx.db, new OwnershipGraph(ctx.db), recycler);
      const report = await deletion.execute(
        own.deletion_plan_id,
        "integrity: verified corrupt Podcast audio"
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

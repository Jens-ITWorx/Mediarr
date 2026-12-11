import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { withMusicRepresentationWrite } from "@mediarr/domain";
import { AudioRenditionTargetSchema } from "@mediarr/contracts";
import { validateMusicRenditionSetupProfile, validateMusicRenditionRoot } from "@mediarr/soulseek";
import {
  DeletionExecutor,
  OwnershipGraph,
  hasOtherMusicRenditionReferences,
  hasProtectedFileClaim,
  hasActiveStagedDerivationClaim,
  isVerifiedAudioIdentity,
  lockDeletionFileAsset,
  type Recycler,
} from "@mediarr/storage";
import { isWithin, type RegisteredRoot } from "@mediarr/workbench";
import { isAdultFile, isAdultIdentity } from "./adultScope.js";
import { classifyCorruptionAsset, persistedFullDecodeCorruption } from "./corruptionEvidence.js";
import {
  assertIntegrityRepairActive,
  assertIntegrityRepairActor,
  integrityRepairReviewRequired,
} from "./integrityRepairAuthority.js";
import {
  RepairStepBlockedError,
  RepairStepRefusedError,
  type IntegrityRepairClass,
  type RepairStepContext,
} from "./integrityRepairExecutor.js";

const schema = z
  .object({
    representationId: z.string().uuid(),
    trackId: z.string().uuid(),
    fileAssetId: z.string().uuid(),
  })
  .strict();
type Target = z.infer<typeof schema>;
const digest = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const refused = () =>
  new RepairStepRefusedError("The exact Music rendition track requires fresh corruption review");

/** One corrupt rendition track; healthy mappings and canonical acquisition wishes are preserved. */
export function musicCorruptionRepair(options: {
  roots: () => RegisteredRoot[];
  recycler: Recycler;
  authorize: (db: Db, op: string) => Promise<boolean>;
  allowsDestructive: () => Promise<boolean>;
  allowsRegisteredRootWrites: () => boolean;
  removalBlocked: (db: Db, albumId: string, editionId: string) => Promise<boolean>;
}): IntegrityRepairClass<Target> {
  const canonical = async (db: Db, t: Target) => {
    const slot = await db
      .selectFrom("music_representations")
      .selectAll()
      .where("id", "=", t.representationId)
      .executeTakeFirst();
    if (!slot) throw refused();
    const edition = await db
      .selectFrom("album_editions")
      .selectAll()
      .where("id", "=", slot.edition_id)
      .executeTakeFirst();
    if (!edition) throw refused();
    const album = await db
      .selectFrom("album_groups")
      .selectAll()
      .where("identity_id", "=", edition.album_group_identity_id)
      .executeTakeFirst();
    const track = await db
      .selectFrom("tracks")
      .selectAll()
      .where("id", "=", t.trackId)
      .where("album_edition_id", "=", edition.id)
      .executeTakeFirst();
    const root = await db
      .selectFrom("root_folders")
      .selectAll()
      .where("id", "=", slot.root_folder_id)
      .executeTakeFirst();
    const profile = await db
      .selectFrom("representation_profiles")
      .selectAll()
      .where("id", "=", slot.profile_id)
      .executeTakeFirst();
    if (
      !album ||
      album.monitored !== 1 ||
      !track ||
      !root ||
      root.domain !== "music" ||
      !profile ||
      profile.domain !== "music"
    )
      throw refused();
    const artist = await db
      .selectFrom("artists")
      .selectAll()
      .where("identity_id", "=", album.artist_identity_id)
      .executeTakeFirst();
    if (!artist) throw refused();
    const desired = await db
      .selectFrom("music_rendition_desired_assignments")
      .selectAll()
      .where("representation_id", "=", t.representationId)
      .executeTakeFirst();
    const result = { slot, edition, album, artist, track, root, profile, desired: desired ?? null };
    if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024) throw refused();
    const setup = validateMusicRenditionSetupProfile({
      id: profile.id,
      domain: profile.domain,
      is_default: profile.is_default,
      name: profile.name,
      slots: profile.slots,
      updated_at: profile.updated_at,
    });
    validateMusicRenditionRoot({
      id: root.id,
      domain: root.domain,
      path: root.path,
      label: root.label,
    });
    const configured = setup.slots.find((s) => s.key === slot.slot_key);
    if (
      !configured ||
      configured.rootFolderId !== root.id ||
      !configured.audioTarget ||
      Buffer.byteLength(slot.audio_target) > 65536 ||
      digest(AudioRenditionTargetSchema.parse(JSON.parse(slot.audio_target))) !==
        digest(configured.audioTarget)
    )
      throw refused();
    if (await options.removalBlocked(db, album.identity_id, edition.id)) throw refused();
    return result;
  };
  const adult = async (db: Db, t: Target) => {
    const parent = await db
      .selectFrom("music_representations as r")
      .innerJoin("album_editions as e", "e.id", "r.edition_id")
      .select("e.album_group_identity_id")
      .where("r.id", "=", t.representationId)
      .executeTakeFirst();
    return (
      (await isAdultFile(db, t.fileAssetId)) ||
      (!!parent && (await isAdultIdentity(db, parent.album_group_identity_id)))
    );
  };
  const materialRoot = async (
    c: Awaited<ReturnType<typeof canonical>>,
    file: string
  ): Promise<RegisteredRoot> => {
    if (!options.allowsRegisteredRootWrites()) throw refused();
    const meta = await lstat(c.root.path).catch(() => null);
    if (!meta?.isDirectory() || meta.isSymbolicLink()) throw refused();
    // This is the exact validated material root of the selected rendition. It does not
    // widen the Workbench's browsing namespace or make a download/private scope writable.
    const parent = await realpath(path.dirname(file)).catch(() => null);
    const physicalFile = parent ? path.join(parent, path.basename(file)) : null;
    for (const scope of options.roots()) {
      if (scope.writable && (scope.kind !== "library" || scope.domain === "music")) continue;
      const physicalScope = await realpath(scope.path).catch(() => null);
      if (
        isWithin(path.resolve(scope.path), path.resolve(file)) ||
        (physicalScope && physicalFile && isWithin(physicalScope, physicalFile))
      )
        throw refused();
    }
    return {
      id: `registered-music:${c.root.id}`,
      kind: "library",
      domain: "music",
      path: c.root.path,
      writable: true,
    };
  };
  const mapping = (db: Db, t: Target) =>
    db
      .selectFrom("music_representation_files")
      .selectAll()
      .where("representation_id", "=", t.representationId)
      .where("track_id", "=", t.trackId)
      .executeTakeFirst();
  const evidence = async (db: Db, t: Target) => {
    const c = await canonical(db, t);
    const m = await mapping(db, t);
    const asset = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", t.fileAssetId)
      .executeTakeFirst();
    const record = persistedFullDecodeCorruption(asset?.media_info ?? null);
    if (
      !m ||
      m.edition_id !== c.edition.id ||
      m.file_asset_id !== t.fileAssetId ||
      !asset ||
      asset.missing_since ||
      asset.post_processing_until ||
      !record ||
      !isVerifiedAudioIdentity(record.evidence.verifiedAudio) ||
      record.source.linkCount !== 1
    )
      throw refused();
    const root = await materialRoot(c, asset.path);
    const finding = await classifyCorruptionAsset(asset, [root]);
    if (
      !finding?.reviewable ||
      !root ||
      root.kind !== "library" ||
      root.domain !== "music" ||
      !root.writable ||
      root.path !== c.root.path
    )
      throw refused();
    // The owning rendition mapping is itself a deliberate hold. Review does not release it;
    // the executor later requires the existing file-exact grant under the asset lock.
    if (
      (await hasOtherMusicRenditionReferences(db, t)) ||
      (await hasActiveStagedDerivationClaim(db, {
        fileAssetId: t.fileAssetId,
        path: asset.path,
        identity: { deviceId: record.source.deviceId, inode: record.source.inode },
      }))
    )
      throw refused();
    const foreign = await db
      .selectFrom("ownership_claims as c")
      .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
      .select("c.id")
      .where("p.device_id", "=", record.source.deviceId)
      .where("p.inode", "=", record.source.inode)
      .where("c.active", "=", 1)
      .where((eb) =>
        eb.or([eb("c.owner_kind", "!=", "library"), eb("c.owner_ref", "!=", t.fileAssetId)])
      )
      .executeTakeFirst();
    if (foreign) throw refused();
    return {
      canonical: c,
      root,
      asset,
      record,
      audio: record.evidence.verifiedAudio,
      revision: digest({ c, m, root, asset, record }),
    };
  };
  const ownReceipt = (db: Db, planId: string) =>
    db
      .selectFrom("integrity_music_repairs")
      .selectAll()
      .where("plan_id", "=", planId)
      .executeTakeFirst();
  const journalDone = async (db: Db, id: string) => {
    const p = await db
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
      p?.status === "completed" &&
      ops.length === 1 &&
      ops[0]!.kind === "recycle" &&
      ops[0]!.state === "done"
    );
  };
  const metadataDone = async (db: Db, t: Target) => {
    const a = await db
      .selectFrom("file_assets")
      .select("missing_since")
      .where("id", "=", t.fileAssetId)
      .executeTakeFirst();
    const active = await db
      .selectFrom("ownership_claims")
      .select("id")
      .where("owner_kind", "=", "library")
      .where("owner_ref", "=", t.fileAssetId)
      .where("active", "=", 1)
      .executeTakeFirst();
    return !!a?.missing_since && !active;
  };
  const assertCurrent = async (ctx: RepairStepContext<Target>, db: Db) => {
    const c = await canonical(db, ctx.target);
    const asset = await db
      .selectFrom("file_assets")
      .select("path")
      .where("id", "=", ctx.target.fileAssetId)
      .executeTakeFirst();
    if (!asset) throw refused();
    const root = await materialRoot(c, asset.path);
    if (
      digest(c) !== ctx.step.params.canonicalHash ||
      !root.writable ||
      root.id !== ctx.step.params.rootId ||
      digest(root) !== ctx.step.params.rootHash
    )
      throw refused();
    await assertIntegrityRepairActive(ctx, db, await adult(db, ctx.target));
    if (!(await options.authorize(db, "music.corruption.repair"))) throw refused();
    return c;
  };
  const matchingReceipt = async (ctx: RepairStepContext<Target>) => {
    const r = await ownReceipt(ctx.db, ctx.planId);
    if (
      r &&
      (r.representation_id !== ctx.target.representationId ||
        r.track_id !== ctx.target.trackId ||
        r.file_asset_id !== ctx.target.fileAssetId ||
        digest(JSON.parse(r.canonical_json)) !== ctx.step.params.canonicalHash)
    )
      throw refused();
    return r;
  };
  const withCurrent = async <T>(
    ctx: RepairStepContext<Target>,
    action: (db: Db, c: Awaited<ReturnType<typeof canonical>>) => Promise<T>
  ): Promise<T> => {
    if (!ctx.withActiveTransaction) throw refused();
    return ctx.withActiveTransaction(async (trx) => {
      await lockDeletionFileAsset(trx, ctx.target.fileAssetId);
      const c = await canonical(trx, ctx.target);
      return withMusicRepresentationWrite(
        trx,
        {
          albumId: c.album.identity_id,
          editionId: c.edition.id,
          representationId: ctx.target.representationId,
        },
        async (admitted) => {
          const current = await assertCurrent(ctx, admitted);
          return action(admitted, current);
        }
      );
    });
  };
  return {
    id: "corruption.music-rendition-recycle",
    label: "Corrupt Music rendition track",
    description:
      "Recoverably recycle one verified corrupt rendition track while preserving healthy tracks and canonical wishes.",
    effect: "recycle",
    targetSchema: schema,
    isAdult: (t, db) => adult(db, t),
    async plan(t, ctx) {
      const e = await evidence(ctx.db, t).catch(() => {
        throw integrityRepairReviewRequired();
      });
      await assertIntegrityRepairActor(ctx.db, ctx.actorUserId, await adult(ctx.db, t));
      const params = {
        canonicalHash: digest(e.canonical),
        revision: e.revision,
        rootHash: digest(e.root),
        rootId: e.root.id,
      };
      return {
        revision: e.revision,
        resourceRef: `album:${e.canonical.album.identity_id}`,
        title: `Repair corrupt track ${e.canonical.track.title} — ${e.canonical.artist.name} / ${e.canonical.album.title} [${e.canonical.slot.slot_key}]`,
        summary: {
          domain: "music",
          trackTitle: e.canonical.track.title,
          artistName: e.canonical.artist.name,
          albumTitle: e.canonical.album.title,
          slotKey: e.canonical.slot.slot_key,
          format: e.audio.container,
          codec: e.audio.codec,
          monitoringPreserved: true,
          healthyTracksPreserved: true,
        },
        mutationOp: "music.corruption.repair",
        blockedReason: (await options.allowsDestructive()) ? null : "Safe Mode prevents recycling",
        steps: [
          {
            kind: "recycle-music-corruption",
            description: "Recycle only the verified corrupt rendition track recoverably",
            params,
            preconditions: {
              revision: e.revision,
              verifiedAudio: true,
              fullDecodeCorruption: true,
              singleOwner: true,
            },
          },
          {
            kind: "reopen-music-rendition-track",
            description:
              "Reopen the exact rendition track without changing healthy siblings or canonical wishes",
            params,
            preconditions: { canonicalIdentityPreserved: true, matchingRecycleRequired: true },
          },
        ],
      };
    },
    async check(ctx) {
      try {
        const own = await matchingReceipt(ctx);
        const c = await canonical(ctx.db, ctx.target);
        if (digest(c) !== ctx.step.params.canonicalHash) throw refused();
        if (own) {
          const done =
            (await journalDone(ctx.db, own.deletion_plan_id)) &&
            (await metadataDone(ctx.db, ctx.target));
          const m = await mapping(ctx.db, ctx.target);
          const grant = await ctx.db
            .selectFrom("music_representation_release_grants")
            .select(["status", "plan_id"])
            .where("id", "=", own.grant_id)
            .executeTakeFirst();
          if (!grant || grant.plan_id !== own.deletion_plan_id) throw refused();
          if (ctx.step.kind === "reopen-music-rendition-track") {
            if (!done) throw refused();
            if (!m && grant.status === "consumed")
              return {
                state: "already_done",
                result: { status: "wanted", healthyTracksPreserved: true },
              };
            if (m?.file_asset_id !== ctx.target.fileAssetId || grant.status !== "active")
              throw refused();
            return { state: "ready" };
          }
          if (done)
            return { state: "already_done", result: { status: "recycled", filesRecycled: 1 } };
          if (grant.status !== "active") throw refused();
          return { state: "ready" };
        }
        if (ctx.step.kind !== "recycle-music-corruption") throw refused();
        if ((await evidence(ctx.db, ctx.target)).revision !== ctx.step.params.revision)
          throw refused();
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
        .selectFrom("music_representation_files as m")
        .innerJoin("file_assets as a", "a.id", "m.file_asset_id")
        .select(["m.representation_id", "m.track_id", "m.file_asset_id"])
        .where("a.missing_since", "is", null)
        .where("a.post_processing_until", "is", null)
        .where(cachedCorrupt)
        .orderBy("m.representation_id")
        .orderBy("m.track_id")
        .limit(100)
        .execute();
      const findings = [];
      for (const r of rows) {
        const target = {
          representationId: r.representation_id,
          trackId: r.track_id,
          fileAssetId: r.file_asset_id,
        };
        try {
          if (!scope.adult && (await adult(db, target))) continue;
          const e = await evidence(db, target);
          findings.push({
            target,
            title: `${e.canonical.artist.name} / ${e.canonical.album.title} — ${e.canonical.track.title} [${e.canonical.slot.slot_key}]`,
            detail: "Recoverable recycle; healthy tracks and canonical wishes preserved",
          });
        } catch {
          /* Unsupported, shared and stale cases remain review work. */
        }
      }
      return findings;
    },
    async execute(ctx) {
      if (!ctx.assertActive || !ctx.withActiveTransaction) throw refused();
      if (!(await options.allowsDestructive()))
        throw new RepairStepBlockedError("Safe Mode prevents recycling");
      let own = await matchingReceipt(ctx);
      if (ctx.step.kind === "reopen-music-rendition-track") {
        if (
          !own ||
          !(await journalDone(ctx.db, own.deletion_plan_id)) ||
          !(await metadataDone(ctx.db, ctx.target))
        )
          throw refused();
        await withCurrent(ctx, async (trx) => {
          const m = await mapping(trx, ctx.target);
          if (
            m?.file_asset_id !== ctx.target.fileAssetId ||
            (await hasOtherMusicRenditionReferences(trx, ctx.target))
          )
            throw refused();
          const g = await trx
            .selectFrom("music_representation_release_grants")
            .selectAll()
            .where("id", "=", own!.grant_id)
            .where("plan_id", "=", own!.deletion_plan_id)
            .where("status", "=", "active")
            .executeTakeFirst();
          if (!g) throw refused();
          await trx
            .deleteFrom("music_representation_files")
            .where("representation_id", "=", ctx.target.representationId)
            .where("track_id", "=", ctx.target.trackId)
            .where("file_asset_id", "=", ctx.target.fileAssetId)
            .execute();
          await trx
            .updateTable("music_representation_release_grants")
            .set({ status: "consumed", closed_at: nowIso() })
            .where("id", "=", own!.grant_id)
            .where("status", "=", "active")
            .execute();
        });
        return { status: "wanted", healthyTracksPreserved: true, monitoringPreserved: true };
      }
      if (ctx.step.kind !== "recycle-music-corruption") throw refused();
      if (!own)
        own = await withCurrent(ctx, async (trx, c) => {
          const e = await evidence(trx, ctx.target);
          if (e.revision !== ctx.step.params.revision) throw refused();
          const release = { grantId: randomUUID(), planId: randomUUID() };
          const stamp = nowIso();
          await trx
            .insertInto("music_representation_release_grants")
            .values({
              id: release.grantId,
              plan_id: release.planId,
              album_id: c.album.identity_id,
              edition_id: c.edition.id,
              representation_id: ctx.target.representationId,
              purpose: "replace",
              status: "active",
              reason: null,
              created_by: ctx.actorUserId,
              created_at: stamp,
              closed_at: null,
            })
            .execute();
          await trx
            .insertInto("music_representation_release_files")
            .values({
              grant_id: release.grantId,
              representation_id: ctx.target.representationId,
              track_id: ctx.target.trackId,
              file_asset_id: ctx.target.fileAssetId,
              path: e.asset.path,
              device_id: e.record.source.deviceId,
              inode: e.record.source.inode,
              size_bytes: e.record.source.sizeBytes,
              mtime: e.record.source.mtime,
            })
            .execute();
          const deletion = new DeletionExecutor(trx, new OwnershipGraph(trx), options.recycler);
          const plan = await deletion.createPlan({
            resourceRef: `album:${c.album.identity_id}`,
            files: [{ id: e.asset.id, path: e.asset.path }],
            expectedContent: { [e.asset.id]: e.record.source },
            representationRelease: release,
            planId: release.planId,
            correlationId: ctx.correlationId,
          });
          if (plan.files.length !== 1 || plan.files[0]!.action !== "recycle") throw refused();
          const row = {
            plan_id: ctx.planId,
            deletion_plan_id: plan.id,
            grant_id: release.grantId,
            representation_id: ctx.target.representationId,
            track_id: ctx.target.trackId,
            file_asset_id: ctx.target.fileAssetId,
            canonical_json: JSON.stringify(c),
            created_at: stamp,
          };
          await trx.insertInto("integrity_music_repairs").values(row).execute();
          return row;
        });
      await assertCurrent(ctx, ctx.db);
      const report = await new DeletionExecutor(
        ctx.db,
        new OwnershipGraph(ctx.db),
        options.recycler
      ).execute(own.deletion_plan_id, "integrity: verified corrupt Music rendition track", {
        assertActive: async () => {
          await assertCurrent(ctx, ctx.db);
          const m = await mapping(ctx.db, ctx.target);
          if (
            m?.file_asset_id !== ctx.target.fileAssetId ||
            (await hasOtherMusicRenditionReferences(ctx.db, ctx.target))
          )
            throw refused();
          if (
            await hasProtectedFileClaim(ctx.db, {
              fileAssetId: ctx.target.fileAssetId,
              representationRelease: { grantId: own!.grant_id, planId: own!.deletion_plan_id },
            })
          )
            throw refused();
          if (!(await options.allowsDestructive()))
            throw new RepairStepBlockedError("Safe Mode prevents recycling");
        },
      });
      if (
        report.status !== "completed" ||
        report.recycledFiles.length !== 1 ||
        report.preservedSharedFiles.length
      )
        throw refused();
      // Complete the exact journal's inventory/ownership metadata before the next step
      // tests it. A crash here resumes this same intent rather than recycling again.
      await withCurrent(ctx, async (trx) => {
        await new DeletionExecutor(trx, new OwnershipGraph(trx), options.recycler).finalize(
          own!.deletion_plan_id
        );
      });
      return { status: "recycled", filesRecycled: 1, healthyTracksPreserved: true };
    },
  };
}

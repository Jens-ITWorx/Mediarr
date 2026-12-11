import { AppError, ErrorCode, seriesTypeSchema, type LibraryProfileImpact, libraryProfileImpactSummarySchema } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_0ab4454911,
  requestSchema_b8eba81f2c,
  requestSchema_bdd56948bd,
  requestSchema_c49fd0b62a,
  requestSchema_dae85d9631,
  requestSchema_e5987c16b3,
} from "@mediarr/contracts/requests/libraryMassEdit";
import type { Db } from "@mediarr/database";
import { withRepresentationWrite } from "@mediarr/domain";
import { lockCustomFormats } from "@mediarr/release-engine";
import { readVideoTitleImpact } from "../services/videoTitleImpact.js";
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { assignItemRepresentationProfile } from "../services/itemRepresentationProfile.js";
import { getLibraryTags, saveLibraryTags } from "../services/library-tags.js";
import type { Runtime } from "../services/runtime.js";
import { bulkAssignQuery, readBulkAssignCandidates, type BulkAssignQuery } from "../services/profileBulkAssign.js";
import { getSeriesOptions, saveSeriesOptions } from "../services/series-options.js";
import {
  readUnmonitorDeleted,
  saveUnmonitorDeleted,
  unmonitorDeletedSchema,
} from "../services/unmonitorDeleted.js";

/** Radarr Movie Editor / Sonarr Series Editor (ledger #269 G7): one bounded batch. */
export const MASS_EDIT_LIMIT = 100;

export const massEditSchema = z
  .object({
    kind: requestSchema_b8eba81f2c,
    ids: z.array(requestSchema_bdd56948bd).min(1).max(MASS_EDIT_LIMIT),
    /** true runs every item in a rolled-back transaction: the per-item outcome, nothing saved */
    dryRun: requestSchema_dae85d9631,
    representationProfile: requestSchema_c49fd0b62a,
    tags: requestSchema_0ab4454911,
    seriesType: seriesTypeSchema.optional(),
    /** apply only: the per-item revision the dry run returned (CAS on the reviewed state) */
    expectedRevisions: requestSchema_e5987c16b3,
  })
  .strict()
  .refine((v) => v.representationProfile || v.tags || v.seriesType, {
    message: "Choose at least one change",
  })
  .refine((v) => v.kind === "series" || v.seriesType === undefined, {
    message: "Series type applies to series only",
    path: ["seriesType"],
  })
  .refine(
    (v) => v.dryRun || (v.expectedRevisions && v.ids.every((id) => v.expectedRevisions![id])),
    {
      message: "Preview the changes first: every item needs the revision its preview returned",
      path: ["expectedRevisions"],
    }
  );
type MassEdit = z.infer<typeof massEditSchema>;

class DryRunRollback extends Error {
  constructor(readonly outcome: ItemOutcome) {
    super("dry run");
  }
}
interface ItemOutcome {
  impact?: LibraryProfileImpact;
  revision?: string;
  representationProfile?: "changed" | "unchanged";
  tags?: "changed" | "unchanged";
  seriesType?: "changed" | "unchanged";
}

/** The reviewed state of one item: its profile assignment, tags and (series) options. */
async function itemRevision(trx: Db, kind: MassEdit["kind"], id: string, impactFingerprint?:string): Promise<string> {
  const row = await trx
    .selectFrom(kind === "movie" ? "movies" : "series")
    .select("representation_profile_id")
    .where("identity_id", "=", id)
    .executeTakeFirst();
  if (!row)
    throw new AppError(
      ErrorCode.NOT_FOUND,
      applicationMessage("apiMessage.not_found_66bec2bd38", { apiValue0: `${kind}` }),
      404
    );
  // The selected tags, not the shared catalog: a new catalog entry does not change this item.
  const tags = [...(await getLibraryTags(trx, kind, id)).selectedTagIds].sort((a, b) => a - b);
  const options = kind === "series" ? (await getSeriesOptions(trx, id)).revision : null;
  return createHash("sha256")
    .update(JSON.stringify({ kind, id, profile: row.representation_profile_id, tags, options, ...(impactFingerprint ? {impactFingerprint} : {}) }))
    .digest("hex");
}

async function editOne(trx: Db, edit: MassEdit, id: string, signal?:AbortSignal): Promise<ItemOutcome> {
  if (!edit.representationProfile) return editOneLocked(trx,edit,id,signal);
  await lockCustomFormats(trx);
  return withRepresentationWrite(trx,async locked=>{
    // Match assignment's config -> item lock ordering before evaluating the reviewed evidence.
    await locked.updateTable(edit.kind === "movie" ? "movies" : "series").set(eb=>({updated_at:eb.ref("updated_at")})).where("identity_id","=",id).execute();
    return editOneLocked(locked,edit,id,signal);
  });
}
async function editOneLocked(trx:Db, edit:MassEdit,id:string,signal?:AbortSignal):Promise<ItemOutcome> {
  signal?.throwIfAborted();
  const before = edit.representationProfile ? await readVideoTitleImpact(trx,edit.kind,id,edit.representationProfile.representationProfileId,signal) : undefined;
  const revision = await itemRevision(trx, edit.kind, id, before?.fingerprint);
  if (!edit.dryRun && edit.expectedRevisions?.[id] !== revision)
    throw new AppError(
      ErrorCode.CONFLICT,
      applicationMessage("apiMessage.this_item_changed_since_the_c927472349"),
      409
    );
  const outcome: ItemOutcome = { revision };
  if (edit.representationProfile) {
    const { changed } = await assignItemRepresentationProfile(trx, edit.kind, id, {
      representationProfileId: edit.representationProfile.representationProfileId,
      ...(edit.representationProfile.expectedRepresentationProfileUpdatedAt
        ? {
            expectedRepresentationProfileUpdatedAt:
              edit.representationProfile.expectedRepresentationProfileUpdatedAt,
          }
        : {}),
    });
    outcome.representationProfile = changed ? "changed" : "unchanged";
    const after = await readVideoTitleImpact(trx,edit.kind,id,edit.representationProfile.representationProfileId,signal);
    outcome.impact = {before:before!.flags,after:after.flags};
  }
  if (edit.tags) {
    const current = await getLibraryTags(trx, edit.kind, id);
    const known = new Set(current.catalog.map((tag) => tag.id));
    const unknown = edit.tags.add.filter((tag) => !known.has(tag));
    if (unknown.length)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.a_chosen_tag_no_longer_dc3e1acaad"),
        409
      );
    const next = new Set(current.selectedTagIds);
    for (const tag of edit.tags.add) next.add(tag);
    for (const tag of edit.tags.remove) next.delete(tag);
    const changed =
      next.size !== current.selectedTagIds.length ||
      current.selectedTagIds.some((tag) => !next.has(tag));
    if (changed)
      await saveLibraryTags(
        trx,
        edit.kind,
        id,
        current.revision,
        [...next].sort((a, b) => a - b)
      );
    outcome.tags = changed ? "changed" : "unchanged";
  }
  if (edit.seriesType) {
    const current = await getSeriesOptions(trx, id);
    if (!current.editable)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.series_policy_needs_configuration_review_9d475fbd37"),
        409
      );
    await saveSeriesOptions(trx, id, current.revision, edit.seriesType);
    outcome.seriesType = current.seriesType === edit.seriesType ? "unchanged" : "changed";
  }
  return outcome;
}

export function registerLibraryMassEditRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  const authorize = async (connection: Db, op: string) => {
    if (!(await runtime.authorizeDatabaseMutation(connection, op)))
      throw new AppError(
        ErrorCode.EFFECT_DENIED,
        applicationMessage("apiMessage.library_changes_are_disabled_in_4521b18d0e"),
        503
      );
  };

  /**
   * Per item: one transaction through the single-item setters (profile compatibility, tag catalog
   * and series options CAS). One failing item never blocks the rest; deny-all refuses the batch.
   */
  app.post("/library/mass-edit", { schema: { tags: ["library"] } }, async (req, reply) => {
    requireAdmin(req);
    const parsed = massEditSchema.safeParse(req.body);
    if (!parsed.success)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        parsed.error.issues[0]?.message ?? "Invalid mass edit",
        400
      );
    const edit = parsed.data;
    const authorizeCurrent = edit.dryRun ? null : currentAdminDatabaseWrite(req, runtime, `library.${edit.kind}.mass-edit`);
    if (!edit.dryRun) await authorize(db, `library.${edit.kind}.mass-edit`);
    const results: (
      | ({ id: string; ok: true } & ItemOutcome)
      | { id: string; ok: false; code: string; message: string }
    )[] = [];
    const controller = new AbortController();
    const abort = () => controller.abort(new Error("Library preview request aborted"));
    const disconnected = () => { if (!reply.raw.writableEnded) abort(); };
    req.raw.once("aborted",abort);
    reply.raw.once("close",disconnected);
    if (req.raw.aborted) abort();
    let denied = false;
    try {
    for (const id of [...new Set(edit.ids)]) {
      controller.signal.throwIfAborted();
      // Deny-all switched on mid-batch: the remaining items are reported as denied, not written.
      if (denied) {
        results.push({
          id,
          ok: false,
          code: ErrorCode.EFFECT_DENIED,
          message: "Library changes are disabled in the current runtime mode",
        });
        continue;
      }
      try {
        const outcome = await db.transaction().execute(async (trx) => {
          if (authorizeCurrent) await authorizeCurrent(trx);
          const result = await editOne(trx, edit, id,controller.signal);
          controller.signal.throwIfAborted();
          controller.signal.throwIfAborted();
          if (edit.dryRun) throw new DryRunRollback(result);
          return result;
        });
        results.push({ id, ok: true, ...outcome });
      } catch (error) {
        if (error instanceof DryRunRollback) {
          results.push({ id, ok: true, ...error.outcome });
          continue;
        }
        if (error instanceof AppError && error.code === ErrorCode.EFFECT_DENIED) denied = true;
        results.push({
          id,
          ok: false,
          code: error instanceof AppError ? error.code : "INTERNAL",
          message: error instanceof AppError ? error.message : "Unexpected failure",
        });
      }
    }
    } finally { req.raw.off("aborted",abort); reply.raw.off("close",disconnected); }
    const impacts = results.flatMap(result=>result.ok && result.impact ? [result.impact] : []);
    const profileImpact = edit.representationProfile ? libraryProfileImpactSummarySchema.parse({
      evaluatedTitles:impacts.length,blockedTitles:results.filter(result=>!result.ok).length,
      unknownTitles:impacts.filter(impact=>impact.before.unknown || impact.after.unknown).length,
      missingAfterTitles:impacts.filter(impact=>impact.after.missing).length,
      upgradeAfterTitles:impacts.filter(impact=>impact.after.upgrade).length,
      newlyMissingTitles:impacts.filter(impact=>impact.after.missing && !impact.before.missing && !impact.before.unknown).length,
      newlyUpgradeTitles:impacts.filter(impact=>impact.after.upgrade && !impact.before.upgrade && !impact.before.unknown).length,
    }) : undefined;
    return {
      ...(profileImpact ? {profileImpact} : {}),
      kind: edit.kind,
      dryRun: edit.dryRun,
      requested: results.length,
      succeeded: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      denied: results.filter((r) => !r.ok && r.code === ErrorCode.EFFECT_DENIED).length,
      results,
    };
  });

  /** ST017: setups using a quality profile and the titles matching the bulk-assign filters. */
  app.get(
    "/policy/profiles/:id/bulk-assign-candidates",
    { schema: { params: z.strictObject({ id: z.string().min(1).max(64) }), querystring: bulkAssignQuery, tags: ["library"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      return readBulkAssignCandidates(db, id, req.query as BulkAssignQuery);
    }
  );

  // -- ledger #269 G6: Unmonitor deleted movies/episodes (default off) ------------------------
  app.get("/library/unmonitor-deleted", { schema: { tags: ["library"] } }, async (req) => {
    requireAdmin(req);
    return readUnmonitorDeleted(db);
  });
  app.put(
    "/library/unmonitor-deleted",
    { schema: { body: unmonitorDeletedSchema, tags: ["library"] } },
    async (req) => {
      requireAdmin(req);
      const value = req.body as z.infer<typeof unmonitorDeletedSchema>;
      return db.transaction().execute(async (trx) => {
        await authorize(trx, "library.unmonitor-deleted.settings");
        return saveUnmonitorDeleted(trx, value);
      });
    }
  );
}

import { classifyFailure, releaseFingerprint } from "@mediarr/acquisition";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  postRecoveryStrikesByFingerprintForgiveParamsSchema,
  postRecoveryRehuntClearBodySchema,
  postRecoveryRehuntBodySchema,
  postRecoveryQuarantineByIdResolveBodySchema,
  postRecoveryQuarantineByIdResolveParamsSchema,
  postRecoveryStrikesBlockBodySchema,
} from "@mediarr/contracts/requests/recovery";
import type { Db } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { adultNotFound, assertRefVisible, freshPrivacyScope, isAdultRef, isPrivateCorrelation, scopeList } from "../services/adultScope.js";
import { readRecoveryRehuntOutcome } from "../services/recoveryRehuntOutcome.js";
import { failurePatterns } from "../services/failurePatterns.js";
import { RecoveryViewService } from "../services/recovery-view.js";
import type { Runtime } from "../services/runtime.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { importUndoSubject, reviewImportUndo } from "../services/importUndoReview.js";
import {
  RELAXATION_MAX_HOURS,
  RELAXATION_MIN_HOURS,
  createQualityRelaxation,
  readQualityRelaxationOptions,
} from "../services/qualityRelaxation.js";
import { readReleaseActions, recordReleaseAction } from "../services/releaseActionHistory.js";
import { quarantineContents } from "../services/quarantineContents.js";
import { rehuntDispatchFor } from "../services/rehuntDispatch.js";

/**
 * Download Problems / Recovery API (§17–§21).
 *
 * Read routes explain; write routes act through guarded commands. There is deliberately NO endpoint
 * that bans a release group, and none that "trusts" a quarantined payload — those are the two
 * controls whose existence would undo the safety work behind them.
 */
export function registerRecoveryRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  const view = new RecoveryViewService(db);

  // OP078: failures clustering on one indexer or client (7 days); read-only, scoped like /events.
  app.get("/recovery/failure-patterns", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    return failurePatterns(db, { hidePrivate: !(await freshPrivacyScope(req, db)).adult });
  });

  /** A target-bound, whitelisted receipt; generic payload/result data never reaches this route. */
  app.get("/recovery/rehunt/jobs/:jobId/outcome", { schema: {
    params: z.object({ jobId: z.string().min(1).max(200) }).strict(),
    querystring: z.object({ resourceRef: z.string().min(1).max(1000) }).strict(), tags: ["recovery"],
  } }, async req => {
    requireAdmin(req);
    const { jobId } = req.params as { jobId: string };
    const { resourceRef } = req.query as { resourceRef: string };
    if (isAdultRef(resourceRef) && !(await freshPrivacyScope(req, db)).adult) throw adultNotFound();
    return readRecoveryRehuntOutcome(db, jobId, resourceRef, async correlationId => {
      if ((isAdultRef(resourceRef) || await isPrivateCorrelation(db, correlationId)) && !(await freshPrivacyScope(req, db)).adult) throw adultNotFound();
    });
  });

  /** Everything currently going wrong, with evidence and a recommended action per row. */
  app.get("/recovery/problems", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    // adult grabs/refs (and private correlations) are listed only inside the adult privacy scope
    const problems = await scopeList(req, db, await view.problems(200));
    return {
      problems,
      counts: {
        total: problems.length,
        blocked: problems.filter((p) => p.blocked).length,
        quarantined: problems.filter((p) => p.quarantine.length > 0).length,
        exhausted: problems.filter((p) => p.rehunt?.exhausted).length,
      },
    };
  });

  /**
   * Payload classification explainability (§20). Structural policy, NOT antivirus: it answers
   * "is this the kind of file we expected to import?", never "is this malware?".
   */
  app.get("/recovery/payload-policy", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    return {
      disclaimer:
        "Structural payload policy, not antivirus. Mediarr classifies whether a file is the kind of thing a media library expects to import; it makes no claim to detect malware.",
      classifications: [
        {
          id: "EXPECTED_MEDIA",
          meaning: "A recognised media payload whose content matches what its name claims.",
          example: "Movie.mkv whose bytes really are Matroska",
          importable: true,
        },
        {
          id: "ALLOWED_SIDECAR",
          meaning: "A recognised companion file kept alongside the media.",
          example: "Movie.srt, poster.jpg",
          importable: true,
        },
        {
          id: "SUSPICIOUS",
          meaning:
            "Not conclusively unsafe, but not what was expected — a declared media file whose content is a different known type, or an archive left over after unpack.",
          example: "Movie.mkv whose bytes are a PDF",
          importable: false,
        },
        {
          id: "DENIED",
          meaning:
            "Never importable into a media library: executable content, a script, a shortcut, or an executable disguised behind a media extension.",
          example: "Codec-Installer.exe — executable content",
          importable: false,
        },
      ],
      failClosed:
        "One DENIED file fails the WHOLE payload. Cherry-picking the good files out of a payload that also shipped an executable is exactly the outcome the attacker wanted.",
    };
  });

  /** Quarantined payloads awaiting an operator decision. */
  app.get("/recovery/quarantine", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    const items = await scopeList(req, db, await runtime.quarantine.list(200));
    return {
      items: items.map((i) => {
        let parsed: { reason?: string; evidence?: string[] } = {};
        try {
          parsed = JSON.parse(i.evidence) as { reason?: string; evidence?: string[] };
        } catch {
          parsed = { reason: i.evidence, evidence: [] };
        }
        return {
          id: i.id,
          grabId: i.grabId,
          originalPath: i.originalPath,
          quarantinePath: i.quarantinePath,
          sizeBytes: i.sizeBytes,
          classification: i.classification,
          reason: parsed.reason ?? "",
          evidence: parsed.evidence ?? [],
          quarantinedAt: i.quarantinedAt,
          deviceId: i.deviceId,
          inode: i.inode,
        };
      }),
    };
  });

  /**
   * OP083: what a quarantined item holds before deciding — presence and identity, the magic-byte
   * type of its leading bytes, and the rest of its payload. Read-only; nothing is opened for writing.
   */
  app.get(
    "/recovery/quarantine/:id/contents",
    { schema: { params: postRecoveryQuarantineByIdResolveParamsSchema, tags: ["recovery"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const item = await db.selectFrom("quarantine_items").selectAll().where("id", "=", id).executeTakeFirst();
      if (!item || (await scopeList(req, db, [item])).length === 0)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
      return quarantineContents(db, runtime.quarantine.root, item, (rows) => scopeList(req, db, rows));
    }
  );

  /**
   * Record an operator decision on a quarantined item. This NEVER deletes the file — purging is a
   * separate retention-controlled action — so a mis-click cannot destroy evidence.
   */
  app.post(
    "/recovery/quarantine/:id/resolve",
    {
      schema: {
        params: postRecoveryQuarantineByIdResolveParamsSchema,
        body: postRecoveryQuarantineByIdResolveBodySchema,
        tags: ["recovery"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const b = req.body as { decision: "released" | "discarded"; reason: string };
      const item = await db
        .selectFrom("quarantine_items")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst();
      if (item && (await scopeList(req, db, [item])).length === 0)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.not_found_e3ebaa16dd"),
          404
        );
      await runtime.quarantine.resolve(id, b.decision, b.reason);
      return { id, decision: b.decision };
    }
  );

  /**
   * OP122: the latest quarantine decisions. Each says whether it can still be taken back: only while
   * nothing from its download was imported (the grab is not imported and has no import plan).
   */
  app.get("/recovery/quarantine/resolved", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    const items = await scopeList(req, db, await runtime.quarantine.listResolved(50));
    const imported = await importedGrabs(db, items.map((i) => i.grabId));
    return {
      items: items.map((i) => ({
        id: i.id,
        grabId: i.grabId,
        originalPath: i.originalPath,
        classification: i.classification,
        resolvedAt: i.resolvedAt,
        decision: i.resolution?.startsWith("discarded") ? "discarded" : "released",
        reopenable: !(i.grabId && imported.has(i.grabId)),
      })),
    };
  });

  /** OP122: take back a quarantine decision while its download is not imported. Never moves a file. */
  app.post(
    "/recovery/quarantine/:id/reopen",
    { schema: { params: postRecoveryQuarantineByIdResolveParamsSchema, tags: ["recovery"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const item = await db.selectFrom("quarantine_items").selectAll().where("id", "=", id).executeTakeFirst();
      if (!item || (await scopeList(req, db, [item])).length === 0)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
      if (item.grab_id && (await importedGrabs(db, [item.grab_id])).has(item.grab_id))
        throw new AppError(ErrorCode.CONFLICT, "This download was already imported; the decision can no longer be taken back.", 409);
      if (!(await runtime.quarantine.reopen(id)))
        throw new AppError(ErrorCode.CONFLICT, "This item has no decision to take back.", 409);
      return { id, reopened: true };
    }
  );

  /**
   * OP107: downloads whose archives could not be unpacked, with the reason. A cleanly failed unpack
   * can be tried again (extraction failures are often temporary); one that needs reconciliation
   * (staging left behind, the source changed) cannot, and says so.
   */
  app.get("/recovery/unpack-failures", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    const adult = (await freshPrivacyScope(req, db)).adult;
    const rows = await unpackFailures(db);
    const visible = [];
    for (const row of rows)
      if (adult || (!isAdultRef(row.resource_ref) && !(await isPrivateCorrelation(db, row.correlation_id))))
        visible.push(row);
    return {
      items: visible.map((row) => ({
        grabId: row.grab_id,
        title: row.release_title,
        archiveCount: row.archive_count,
        reason: row.error ? sanitizeForEgress(row.error).value : null,
        failedAt: row.updated_at,
        retryable: row.status === "failed",
      })),
    };
  });

  /** OP107: unpack once more — the normal guarded import job runs again for this download. */
  app.post(
    "/recovery/unpack-failures/:id/retry",
    { schema: { params: postRecoveryQuarantineByIdResolveParamsSchema, tags: ["recovery"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const adult = (await freshPrivacyScope(req, db)).adult;
      const row = (await unpackFailures(db, id))[0];
      if (!row || (!adult && (isAdultRef(row.resource_ref) || (await isPrivateCorrelation(db, row.correlation_id)))))
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
      if (row.status !== "failed")
        throw new AppError(ErrorCode.CONFLICT, "This unpack needs reconciliation first; it cannot simply be tried again.", 409);
      const jobId = await runtime.engine.enqueue(
        "import.grab",
        { grabId: row.grab_id },
        { idempotencyKey: `unpack-retry:${row.id}:${row.updated_at}`, correlationId: row.correlation_id, ...(row.resource_ref ? { resourceRef: row.resource_ref } : {}) }
      );
      return { grabId: row.grab_id, jobId };
    }
  );

  /** Strikes against EXACT releases, with the evidence behind each. */
  app.get("/recovery/strikes", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    const strikes = await scopeList(req, db, await runtime.recovery.list(200));
    return {
      strikes: strikes.map((s) => ({
        ...s,
        deterministic: classifyFailure(s.reason).deterministic,
      })),
      note: "Strikes are recorded against an exact release (title + indexer) and never against a release group or indexer — one bad encode says nothing about a group's other work.",
    };
  });

  /** Clear the strikes on ONE exact release so it becomes eligible again. */
  app.post(
    "/recovery/strikes/:fingerprint/forgive",
    { schema: { params: postRecoveryStrikesByFingerprintForgiveParamsSchema, tags: ["recovery"] } },
    async (req) => {
      const user = requireAdmin(req);
      const { fingerprint } = req.params as { fingerprint: string };
      await runtime.recovery.forgive(fingerprint);
      // OP121: forgiving resets the strike row in place; keep a trace of who did it and when
      const strike = await db
        .selectFrom("release_strikes")
        .select(["release_title"])
        .where("fingerprint", "=", fingerprint)
        .executeTakeFirst();
      await recordReleaseAction(db, {
        action: "forgiven",
        fingerprint,
        releaseTitle: strike?.release_title ?? null,
        actorUserId: user.id,
      });
      return { fingerprint, forgiven: true };
    }
  );

  /** OP121: what was already done about this release and its item — blocked, forgiven, searched again. */
  app.get(
    "/recovery/history",
    {
      schema: {
        querystring: z
          .object({
            fingerprint: z.string().min(1).max(200),
            resourceRef: z.string().min(1).max(1000).optional(),
          })
          .strict(),
        tags: ["recovery"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const q = req.query as { fingerprint: string; resourceRef?: string };
      await assertRefVisible(req, db, q.resourceRef);
      const adult = (await freshPrivacyScope(req, db)).adult;
      return {
        entries: await readReleaseActions(db, {
          fingerprint: q.fingerprint,
          resourceRef: q.resourceRef ?? null,
          adult,
        }),
      };
    }
  );

  /** Block one exact release without waiting for it to accumulate strikes. */
  app.post(
    "/recovery/strikes/block",
    {
      schema: {
        body: postRecoveryStrikesBlockBodySchema,
        tags: ["recovery"],
      },
    },
    async (req) => {
      const user = requireAdmin(req);
      const b = req.body as {
        releaseTitle: string;
        indexerId?: string | null;
        resourceRef?: string | null;
        reason: string;
      };
      await assertRefVisible(req, db, b.resourceRef);
      // routed through the same ledger as an automatic failure so the evidence trail is uniform
      const decision = await runtime.recovery.recordFailure({
        releaseTitle: b.releaseTitle,
        indexerId: b.indexerId ?? null,
        resourceRef: b.resourceRef ?? null,
        reason: `blocked by operator: ${b.reason}`,
      });
      const fingerprint = releaseFingerprint(b.releaseTitle, b.indexerId ?? null);
      await recordReleaseAction(db, {
        action: "blocked",
        fingerprint,
        releaseTitle: b.releaseTitle,
        resourceRef: b.resourceRef ?? null,
        actorUserId: user.id,
      });
      return {
        fingerprint,
        blocked: decision.blocked,
        strikes: decision.strikes,
      };
    }
  );

  /** Re-Hunt state for everything in recovery — attempts, backoff, exhaustion. */
  app.get("/recovery/rehunts", { schema: { tags: ["recovery"] } }, async (req) => {
    requireAdmin(req);
    return { due: await scopeList(req, db, await runtime.recovery.dueRehunts()) };
  });

  /**
   * Ask for a re-Hunt now. It goes through the SAME guarded acquisition job as an automatic one, so
   * Safe Mode / Observe denies it exactly as it would deny the scheduled attempt.
   */
  app.post(
    "/recovery/rehunt",
    {
      schema: {
        body: postRecoveryRehuntBodySchema,
        tags: ["recovery"],
      },
    },
    async (req, reply) => {
      const user = requireAdmin(req);
      const b = req.body as { resourceRef: string; representation?: string | null };
      await assertRefVisible(req, db, b.resourceRef);
      const state = await runtime.recovery.rehuntState(b.resourceRef);
      if (state?.exhausted) {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.re_hunt_attempts_are_exhausted_c6a5ac2834"),
          409
        );
      }
      // the same mapping the automatic re-hunt sweep uses; visibility was checked above, and any
      // other kind keeps the generic search as before
      const dispatch = rehuntDispatchFor(b.resourceRef, b.representation, true) ?? {
        type: "acquire.search" as const,
        payload: { resourceRef: b.resourceRef, ...(b.representation ? { representationSlot: b.representation } : {}) },
      };
      const jobId = await runtime.engine.enqueue(dispatch.type, dispatch.payload, { resourceRef: b.resourceRef });
      await recordReleaseAction(db, { action: "rehunt", resourceRef: b.resourceRef, actorUserId: user.id });
      reply.code(202);
      return { queued: true, jobId, resourceRef: b.resourceRef };
    }
  );

  /**
   * OP082 — what a one-search lower-quality exception could do for this item: the current profile,
   * the qualities that may be accepted once, and the item's previous exceptions. Read-only.
   */
  app.get(
    "/recovery/quality-relaxation",
    {
      schema: {
        querystring: z
          .object({
            resourceRef: z.string().min(1).max(1000),
            representation: z.string().min(1).max(200).optional(),
          })
          .strict(),
        tags: ["recovery"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const q = req.query as { resourceRef: string; representation?: string };
      await assertRefVisible(req, db, q.resourceRef);
      return readQualityRelaxationOptions(db, runtime, q.resourceRef, q.representation ?? null);
    }
  );

  /**
   * OP082 — record the exception and queue its ONE search through the normal guarded
   * `acquire.search` job. The quality profile is not edited; the exception ends with that search.
   */
  app.post(
    "/recovery/quality-relaxation",
    {
      schema: {
        body: z
          .object({
            resourceRef: z.string().min(1).max(1000),
            representation: z.string().min(1).max(200).nullable().optional(),
            quality: z.string().min(1).max(40),
            hours: z.number().int().min(RELAXATION_MIN_HOURS).max(RELAXATION_MAX_HOURS),
          })
          .strict(),
        tags: ["recovery"],
      },
    },
    async (req, reply) => {
      const actor = requireAdmin(req);
      const b = req.body as { resourceRef: string; representation?: string | null; quality: string; hours: number };
      await assertRefVisible(req, db, b.resourceRef);
      const authorize = currentAdminDatabaseWrite(req, runtime, "recovery.quality-relaxation", b.resourceRef);
      const created = await createQualityRelaxation(
        db,
        runtime,
        {
          resourceRef: b.resourceRef,
          representation: b.representation ?? null,
          quality: b.quality,
          hours: b.hours,
          actorId: actor.id,
        },
        authorize
      );
      reply.code(202);
      return { queued: true, resourceRef: b.resourceRef, ...created };
    }
  );

  /**
   * OP098 — could this import be undone? Read-only journal + filesystem evidence; nothing is moved.
   * Scoped like the activity it belongs to: a private item's import does not exist outside scope.
   */
  app.get(
    "/recovery/imports/:planId/undo-review",
    { schema: { params: z.object({ planId: z.string().min(1).max(200) }).strict(), tags: ["recovery"] } },
    async (req) => {
      requireAdmin(req);
      const { planId } = req.params as { planId: string };
      const subject = await importUndoSubject(db, planId);
      await assertRefVisible(req, db, subject.resourceRef);
      if ((await isPrivateCorrelation(db, subject.correlationId)) && !(await freshPrivacyScope(req, db)).adult)
        throw adultNotFound();
      return reviewImportUndo(db, planId);
    }
  );

  /** Clear an item's recovery state entirely (attempts + backoff), e.g. after fixing the cause. */
  app.post(
    "/recovery/rehunt/clear",
    { schema: { body: postRecoveryRehuntClearBodySchema, tags: ["recovery"] } },
    async (req) => {
      const user = requireAdmin(req);
      const { resourceRef } = req.body as { resourceRef: string };
      const authorize = currentAdminDatabaseWrite(req, runtime, "recovery.rehunt-clear", resourceRef);
      await db.transaction().execute(async (trx) => {
        await authorize(trx);
        await assertRefVisible(req, trx, resourceRef);
        await runtime.recovery.clearRehunt(resourceRef, trx);
      });
      await recordReleaseAction(db, { action: "rehunt_cleared", resourceRef, actorUserId: user.id });
      return { resourceRef, cleared: true };
    }
  );
}

/**
 * OP107: the latest unpack operation of each download that is not imported, when it failed or
 * needs review. Bounded to the 50 most recent.
 */
export async function unpackFailures(db: Db, grabId?: string) {
  const rows = await db
    .selectFrom("unpack_operations as u")
    .innerJoin("grabs as g", "g.id", "u.grab_id")
    .select([
      "u.id", "u.grab_id", "u.status", "u.error", "u.archive_count", "u.updated_at",
      "g.release_title", "g.resource_ref", "g.correlation_id",
    ])
    .where("g.status", "!=", "imported")
    .where("g.import_plan_id", "is", null)
    .$if(grabId !== undefined, (q) => q.where("u.grab_id", "=", grabId!))
    .orderBy("u.updated_at", "desc")
    .limit(200)
    .execute();
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latest.has(row.grab_id)) latest.set(row.grab_id, row);
  return [...latest.values()].filter((row) => row.status === "failed" || row.status === "needs_review").slice(0, 50);
}

/**
 * OP122: grabs whose download already reached the library — status imported, or an import plan was
 * made for it. A quarantine decision on such a download can no longer be taken back.
 */
export async function importedGrabs(db: Db, grabIds: readonly (string | null)[]): Promise<Set<string>> {
  const ids = [...new Set(grabIds.filter((id): id is string => Boolean(id)))];
  if (!ids.length) return new Set();
  const rows = await db
    .selectFrom("grabs")
    .select(["id", "status", "import_plan_id"])
    .where("id", "in", ids)
    .execute();
  return new Set(rows.filter((row) => row.status === "imported" || row.import_plan_id !== null).map((row) => row.id));
}

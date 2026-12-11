import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  requestSchema_28b5b12598,
  requestSchema_49449c28fe,
  requestSchema_6bcea57fde,
  requestSchema_81aec4c4f0,
  requestSchema_eaf261e132,
} from "@mediarr/contracts/requests/musicDeduplication";
import type { Db } from "@mediarr/database";
import type { MusicDedupPlanV1 } from "@mediarr/storage";
import type { FastifyInstance } from "fastify";
import { lstat } from "node:fs/promises";
import { requireAdmin } from "../plugins/auth.js";
import {
  loadDedupScan,
  loadMusicAsset,
  assertMusicDuplicateAccess,
  integrityDuplicateChild,
  scopeMusicDuplicateScan,
  type MusicDedupScan,
} from "../services/musicDeduplication.js";
import type { Runtime } from "../services/runtime.js";
import { recordDuplicatePrivacy } from "../services/integrityDuplicatePrivacy.js";

export function registerMusicDeduplicationRoutes(app: FastifyInstance, db: Db, runtime: Runtime) {
  const prefix = "/music/deduplication";
  const root = () =>
    runtime.workbench.roots().find((r) => r.kind === "library" && r.domain === "music");
  const visible = async (actorId: string, evidence: unknown) => {
    try {
      await assertMusicDuplicateAccess(db, runtime.workbench.roots(), actorId, evidence);
      return true;
    } catch (error) {
      if (error instanceof AppError && error.statusCode === 404) return false;
      throw error;
    }
  };
  app.post(
    `${prefix}/recover-lock`,
    { schema: { body: requestSchema_49449c28fe } },
    async (req) => {
      requireAdmin(req);
      if (!(await runtime.mode.observeStatus()).observe)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.enter_observe_before_recovering_an_b1e2699a4e"),
          409
        );
      if (!root())
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_root_is_unavailable_d282e8c5d0"),
          409
        );
      const result = await runtime.musicDeduplication.recoverAbandonedLock(root()!.path);
      if (!result.released) throw new AppError(ErrorCode.CONFLICT, result.reason, 409);
      return result;
    }
  );
  const view = async (row: { id: string; plan: string; status: string; error: string | null }) => {
    const plan = JSON.parse(row.plan) as MusicDedupPlanV1;
    const final = await db
      .selectFrom("import_plans")
      .select(["status", "error"])
      .where("id", "=", `${row.id}:finalize`)
      .executeTakeFirst();
    const backup = await lstat(plan.backupPath, { bigint: true }).catch(() => null);
    return {
      id: row.id,
      revision: plan.revision,
      status: row.status,
      canonicalPath: plan.canonical.path,
      duplicatePath: plan.duplicate.path,
      sizeBytes: plan.duplicate.identity.sizeBytes,
      retainedBytes:
        backup?.isFile() &&
        String(backup.dev) === plan.duplicate.identity.deviceId &&
        String(backup.ino) === plan.duplicate.identity.inode
          ? Number(backup.size)
          : 0,
      reclaimedBytes: final?.status === "completed" ? plan.duplicate.identity.sizeBytes : 0,
      reason: final?.error ?? row.error,
    };
  };
  app.get(prefix, async (req) => {
    const actor = requireAdmin(req);
    await assertMusicDuplicateAccess(db, runtime.workbench.roots(), actor.id, {
      root: root()?.path,
    });
    const scan = await db
      .selectFrom("jobs")
      .selectAll()
      .where("type", "=", "music.dedup-scan")
      .orderBy("queued_at", "desc")
      .orderBy("id", "desc")
      .executeTakeFirst();
    const rows = await db
      .selectFrom("import_plans")
      .selectAll()
      .where("plan", "like", '%"kind":"music-dedup"%')
      .orderBy("created_at", "desc")
      .limit(50)
      .execute();
    const rawReport = scan?.result ? (JSON.parse(scan.result) as MusicDedupScan) : null;
    const scanVisible =
      scan && (await visible(actor.id, { id: scan.id, correlationId: scan.correlation_id }));
    const report =
      rawReport && scanVisible
        ? await scopeMusicDuplicateScan(rawReport, (value) => visible(actor.id, value))
        : null;
    const safeRows = [];
    for (const row of rows) {
      if (
        integrityDuplicateChild(row.correlation_id) ||
        !(await visible(actor.id, { id: row.id, correlationId: row.correlation_id }))
      )
        continue;
      const plan = JSON.parse(row.plan) as MusicDedupPlanV1;
      if (plan.version !== 1 || plan.root !== root()?.path || !(await visible(actor.id, plan)))
        continue;
      safeRows.push(row);
    }
    const operations = await db
      .selectFrom("jobs")
      .select(["id", "payload", "status", "error", "result"])
      .where("type", "=", "music.dedup-execute")
      .orderBy("queued_at", "desc")
      .orderBy("id", "desc")
      .limit(100)
      .execute();
    return {
      root: root()?.path ?? null,
      writable: root()?.writable === true,
      scan:
        scan && scanVisible
          ? {
              id: scan.id,
              status: scan.status,
              phase: scan.phase,
              error: scan.error
                ? ((JSON.parse(scan.error) as { message?: string }).message ?? "Scan failed")
                : null,
              report: report
                ? {
                    checked: report.checked,
                    complete: report.complete,
                    nextAfter: report.nextAfter,
                    groups: report.groups,
                    skipped: report.skipped,
                  }
                : null,
            }
          : null,
      plans: await Promise.all(
        safeRows.map(async (row) => {
          const result = await view(row);
          const operation = operations.find(
            (job) => (JSON.parse(job.payload) as { planId: string }).planId === row.id
          );
          if (operation && ["queued", "running"].includes(operation.status))
            result.status = "executing";
          if (operation?.error)
            result.reason =
              (JSON.parse(operation.error) as { message?: string }).message ??
              "Deduplication job failed";
          if (operation?.status === "failed" && result.status !== "completed")
            result.status = "failed";
          if (operation?.result) {
            const report = JSON.parse(operation.result) as { reason?: string };
            if (report.reason) result.reason = report.reason;
          }
          return result;
        })
      ),
    };
  });
  app.post(`${prefix}/scan`, { schema: { body: requestSchema_6bcea57fde } }, async (req) => {
    const actor = requireAdmin(req);
    await assertMusicDuplicateAccess(db, runtime.workbench.roots(), actor.id, {
      root: root()?.path,
    });
    if (!root())
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.configure_a_music_library_first_7ac76a4e79"),
        400
      );
    const body = req.body as { continueJobId?: string };
    let previous: MusicDedupScan | null = null;
    if (body.continueJobId) {
      previous = await loadDedupScan(db, body.continueJobId);
      await assertMusicDuplicateAccess(db, runtime.workbench.roots(), actor.id, {
        id: body.continueJobId,
        report: previous,
      });
      if (!previous.nextAfter || previous.complete || previous.root !== root()!.path)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.no_matching_scan_continuation_is_aa60a04277"),
          409
        );
    }
    let privateScan = false;
    const job = await db.transaction().execute(async (trx) => {
      privateScan = await assertMusicDuplicateAccess(trx, runtime.workbench.roots(), actor.id, {
        id: body.continueJobId,
        report: previous,
      });
      if (privateScan)
        await recordDuplicatePrivacy(trx, runtime.workbench.roots(), {
          id: body.continueJobId!,
          correlationId: req.id,
          plan: previous,
        });
      return runtime.engine.enqueueInTransaction(
        trx,
        "music.dedup-scan",
        { ...body, requestedBy: actor.id },
        {
          resourceRef: "library:music",
          idempotencyKey: "music-dedup-scan",
          correlationId: req.id,
          workload: "integrity",
        }
      );
    });
    if (privateScan) runtime.privateCorrelations.remember(req.id);
    return { jobId: job.id };
  });
  app.post(
    `${prefix}/plans`,
    {
      schema: {
        body: requestSchema_81aec4c4f0,
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const body = req.body as {
        scanJobId: string;
        canonicalAssetId: string;
        duplicateAssetId: string;
      };
      const report = await loadDedupScan(db, body.scanJobId);
      await assertMusicDuplicateAccess(db, runtime.workbench.roots(), actor.id, {
        id: body.scanJobId,
        report,
        ...body,
      });
      if (report.root !== root()?.path)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.library_root_changed_scan_again_e0f4bbc192"),
          409
        );
      const group = report.groups.find(
        (g) =>
          g.candidates.some((c) => c.assetId === body.canonicalAssetId) &&
          g.candidates.some((c) => c.assetId === body.duplicateAssetId)
      );
      if (!group)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.choose_two_files_from_the_67fff222d0"),
          409
        );
      const canonical = await loadMusicAsset(db, body.canonicalAssetId);
      const duplicate = await loadMusicAsset(db, body.duplicateAssetId);
      if (!canonical || !duplicate)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.music_file_registration_changed_scan_f8973b8e01"),
          409
        );
      try {
        const plan = await runtime.musicDeduplication.createPlan({
          root: report.root,
          canonical: { assetId: canonical.id, path: canonical.path },
          duplicate: { assetId: duplicate.id, path: duplicate.path },
          correlationId: req.id,
        });
        await assertMusicDuplicateAccess(db, runtime.workbench.roots(), actor.id, plan);
        return view({ id: plan.id, plan: JSON.stringify(plan), status: "planned", error: null });
      } catch (error) {
        if (error instanceof AppError && [403, 404].includes(error.statusCode)) throw error;
        throw new AppError(
          ErrorCode.CONFLICT,
          error instanceof Error ? error.message : "Cannot create a safe deduplication plan",
          409
        );
      }
    }
  );
  const action = (finalize: boolean) => async (req: Parameters<typeof requireAdmin>[0]) => {
    const actor = requireAdmin(req);
    if (!root()?.writable)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_music_library_is_configured_1bfd07e9d5"),
        409
      );
    const { id } = req.params as { id: string };
    const { revision } = req.body as { revision: string };
    const row = await db
      .selectFrom("import_plans")
      .select(["id", "plan", "correlation_id"])
      .where("id", "=", id)
      .executeTakeFirst();
    const plan = row ? (JSON.parse(row.plan) as MusicDedupPlanV1) : null;
    if (
      plan?.kind !== "music-dedup" ||
      plan.version !== 1 ||
      integrityDuplicateChild(row!.correlation_id)
    )
      throw new AppError(
        ErrorCode.NOT_FOUND,
        applicationMessage("apiMessage.deduplication_plan_not_found_3b9c54f6fb"),
        404
      );
    await assertMusicDuplicateAccess(db, runtime.workbench.roots(), actor.id, { ...row, plan });
    if (plan.revision !== revision || plan.root !== root()!.path)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.the_reviewed_plan_or_library_9632821b03"),
        409
      );
    const active = await db
      .selectFrom("jobs")
      .select(["id", "payload"])
      .where("type", "=", "music.dedup-execute")
      .where("status", "in", ["queued", "running"])
      .execute();
    for (const job of active) {
      const payload = JSON.parse(job.payload) as { planId: string; finalize: boolean };
      if (payload.planId === id && payload.finalize === finalize) return { jobId: job.id };
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.another_deduplication_operation_is_active_bc00bb1010"),
        409
      );
    }
    let privateJob = false;
    const job = await db.transaction().execute(async (trx) => {
      privateJob = await assertMusicDuplicateAccess(trx, runtime.workbench.roots(), actor.id, {
        ...row,
        plan,
      });
      await recordDuplicatePrivacy(trx, runtime.workbench.roots(), {
        id: plan.id,
        correlationId: req.id,
        plan,
      });
      return runtime.engine.enqueueInTransaction(
        trx,
        "music.dedup-execute",
        { planId: id, revision, finalize, requestedBy: actor.id },
        {
          resourceRef: "library:music",
          idempotencyKey: `music-dedup:${id}:${finalize}`,
          correlationId: req.id,
          workload: "integrity",
        }
      );
    });
    if (privateJob) runtime.privateCorrelations.remember(req.id);
    return { jobId: job.id };
  };
  app.post(
    `${prefix}/plans/:id/execute`,
    {
      schema: {
        params: requestSchema_28b5b12598,
        body: requestSchema_eaf261e132,
      },
    },
    action(false)
  );
  app.post(
    `${prefix}/plans/:id/finalize`,
    {
      schema: {
        params: requestSchema_28b5b12598,
        body: requestSchema_eaf261e132,
      },
    },
    action(true)
  );
}

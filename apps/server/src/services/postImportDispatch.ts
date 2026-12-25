import path from "node:path";
import { isPostgresDb, nowIso, type Db } from "@mediarr/database";
import { Outbox, type JobContext, type JobEngine } from "@mediarr/jobs";
import type { PostImportPlan } from "@mediarr/extensions";

/** Recover only targets proven by this grab's completed, server-owned import journal.
 * A replay never re-parses the original download or accepts paths from a job payload.
 */
export async function recoveredPostImportPaths(db: Db, grabId: string, planId: string | null): Promise<string[]> {
  const grab = await db.selectFrom("grabs").select("import_plan_id").where("id", "=", grabId)
    .where("status", "=", "imported").executeTakeFirst();
  if (!grab || grab.import_plan_id !== planId) return [];
  const source = await db.selectFrom("app_settings").select("value")
    .where("key", "=", `post-import.source:${grabId}`).executeTakeFirst();
  if (source) {
    if (Buffer.byteLength(source.value) > 1_048_576) return [];
    let receipt: { version?: unknown; planId?: unknown; files?: unknown };
    try { receipt = JSON.parse(source.value) as typeof receipt; } catch { return []; }
    if (receipt?.version !== 1 || receipt.planId !== planId || !Array.isArray(receipt.files) ||
        receipt.files.length > 4096 || receipt.files.some((file) => typeof file !== "string" ||
          file.length > 8192 || !path.isAbsolute(file) || file.includes("\0"))) return [];
    return presentPaths(db, [...new Set(receipt.files as string[])]);
  }
  if (!planId) return [];
  const journal = await db.selectFrom("import_plans").select(["plan", "status"])
    .where("id", "=", planId).executeTakeFirst();
  if (!journal || journal.status !== "completed" || Buffer.byteLength(journal.plan) > 1_048_576) return [];
  let plan: { id?: unknown; files?: unknown };
  try { plan = JSON.parse(journal.plan) as typeof plan; } catch { return []; }
  if (!plan || plan.id !== planId || !Array.isArray(plan.files) || plan.files.length > 4096) return [];
  const paths: string[] = [];
  for (const file of plan.files as { role?: unknown; targetPath?: unknown }[]) {
    if (!file || file.role !== "media") continue;
    if (typeof file.targetPath !== "string" || file.targetPath.length > 8192 ||
        !path.isAbsolute(file.targetPath) || file.targetPath.includes("\0")) return [];
    paths.push(file.targetPath);
  }
  if (!paths.length || new Set(paths).size !== paths.length) return [];
  const operations = await db.selectFrom("file_operations").select("target_path")
    .where("plan_id", "=", planId).where("state", "=", "done")
    .where("kind", "in", ["hardlink", "reflink", "place"]).limit(4097).execute();
  if (operations.length > 4096) return [];
  const placed = new Set(operations.map((operation) => operation.target_path));
  if (paths.some((target) => !placed.has(target))) return [];
  return presentPaths(db, paths);
}

async function presentPaths(db: Db, paths: string[]): Promise<string[]> {
  // Do not revive superseded/missing assets. Consumers recheck policy and physical state at execution.
  const present: string[] = [];
  for (let offset = 0; offset < paths.length; offset += 200) {
    const assets = await db.selectFrom("file_assets").select("path")
      .where("path", "in", paths.slice(offset, offset + 200)).where("missing_since", "is", null).execute();
    present.push(...assets.map((asset) => asset.path));
  }
  return present;
}

/** Child jobs, external-delivery intents and their durable receipt commit together.
 * The receipt outlives individual jobs/outbox rows, so a retry cannot duplicate already delivered work.
 * It is bookkeeping only: each consumer retains its own current effect/slot/path authorization.
 */
export async function dispatchPostImport(
  ctx: JobContext, engine: JobEngine, grabId: string, planId: string | null, plan: PostImportPlan
): Promise<{ dispatched: boolean }> {
  if (!ctx.withActiveTransaction) throw new Error("Post-import dispatch requires a current execution transaction");
  return ctx.withActiveTransaction(async (trx) => {
    let source = trx.selectFrom("grabs").select(["status", "import_plan_id", "resource_ref", "actor_user_id"])
      .where("id", "=", grabId);
    if (isPostgresDb(trx)) source = source.forUpdate();
    const grab = await source.executeTakeFirst();
    if (!grab || grab.status !== "imported" || grab.import_plan_id !== planId)
      throw new Error("Post-import source changed before dispatch");
    const key = `post-import.dispatched:${grabId}`;
    const previous = await trx.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
    if (previous) {
      let receipt: { version?: unknown; planId?: unknown };
      try { receipt = JSON.parse(previous.value) as typeof receipt; }
      catch { throw new Error("Post-import dispatch receipt requires review"); }
      if (receipt?.version !== 1 || receipt.planId !== planId)
        throw new Error("Post-import dispatch source conflicts with its receipt");
      return { dispatched: false };
    }
    const deliveries = new Outbox(trx);
    for (const step of plan.steps) {
      if (step.kind === "job") {
        await engine.enqueueInTransaction(trx, step.type, step.payload, {
          ...(step.priority === undefined ? {} : { priority: step.priority }),
          ...(grab.resource_ref ? { resourceRef: grab.resource_ref } : {}),
          actorUserId: grab.actor_user_id ?? null,
          correlationId: ctx.correlationId,
          parentJobId: ctx.jobId,
        });
      } else await deliveries.enqueue(step.topic, step.payload);
    }
    await trx.insertInto("app_settings").values({ key, value: JSON.stringify({ version: 1, planId }), updated_at: nowIso() }).execute();
    return { dispatched: true };
  });
}

/** The still-present files among an import's placed paths (a direct import's own result). */
export async function presentImportedPaths(db: Db, paths: readonly string[]): Promise<string[]> {
  const unique = [...new Set(paths)].filter((file) => typeof file === "string" && file.length > 0 &&
    file.length <= 8192 && path.isAbsolute(file) && !file.includes("\0"));
  return unique.length ? presentPaths(db, unique) : [];
}

/**
 * Post-import dispatch for an import that does not run through a grab (podcast episode, periodical
 * issue, creator media): the same child jobs and delivery intents, committed with a durable receipt
 * keyed on the importing job, so a retry of that job never duplicates delivered work.
 */
export async function dispatchDirectPostImport(
  ctx: JobContext, engine: JobEngine, source: { resourceRef: string; actorUserId?: string | null }, plan: PostImportPlan
): Promise<{ dispatched: boolean }> {
  if (!ctx.withActiveTransaction) throw new Error("Post-import dispatch requires a current execution transaction");
  return ctx.withActiveTransaction(async (trx) => {
    const key = `post-import.dispatched:job:${ctx.jobId}`;
    const previous = await trx.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
    if (previous) return { dispatched: false };
    const deliveries = new Outbox(trx);
    for (const step of plan.steps) {
      if (step.kind === "job") {
        await engine.enqueueInTransaction(trx, step.type, step.payload, {
          ...(step.priority === undefined ? {} : { priority: step.priority }),
          resourceRef: source.resourceRef,
          actorUserId: source.actorUserId ?? null,
          correlationId: ctx.correlationId,
          parentJobId: ctx.jobId,
        });
      } else await deliveries.enqueue(step.topic, step.payload);
    }
    await trx.insertInto("app_settings").values({
      key, value: JSON.stringify({ version: 1, resourceRef: source.resourceRef }), updated_at: nowIso(),
    }).execute();
    return { dispatched: true };
  });
}

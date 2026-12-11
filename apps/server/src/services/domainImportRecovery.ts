import type { Db } from "@mediarr/database";
import type { JobContext } from "@mediarr/jobs";
import {
  readDomainImport, DomainImportCompletionConflict, type DomainImportAuthority, type DomainImportIntent,
} from "@mediarr/storage";

/** Bounded completion on the existing maintenance tick: no downloads, journal replay or library
 * file effects. Importers may clean their own completed staging under fresh filesystem authority;
 * unfinished journals retain their exact original retry path and source evidence. */
export async function recoverDomainImportCompletions(db: Db, ctx: JobContext, options: {
  authority: (intent: DomainImportIntent) => DomainImportAuthority;
  complete: (intent: DomainImportIntent, authority: DomainImportAuthority) => Promise<unknown>;
  report: (intent: DomainImportIntent, outcome: "completed" | "needs_review", reason: string | null) => Promise<void>;
  review: (planId: string, payloadSha256: string, reason: string) => Promise<boolean>;
  reportInvalid: (planId: string, reason: string) => Promise<void>;
}) {
  const rows = await db.selectFrom("domain_import_completions as c").leftJoin("jobs as j", "j.id", "c.origin_job_id")
    .select(["c.plan_id as plan_id", "c.payload_sha256 as payload_sha256"])
    .where("c.status", "=", "pending").where(eb => eb.or([
      eb("j.status", "in", ["succeeded", "failed", "cancelled"]), eb("j.id", "is", null),
    ])).orderBy("c.created_at").orderBy("c.plan_id").limit(20).execute();
  let completed = 0, held = 0, active = 0;
  for (const row of rows) {
    ctx.signal.throwIfAborted();
    await ctx.assertActive?.();
    let record: Awaited<ReturnType<typeof readDomainImport>>;
    try { record = await readDomainImport(db, row.plan_id); }
    catch {
      // No parsed domain identity or authority can be borrowed from corrupt evidence. Only the
      // current maintenance owner may mark this exact context held, then continue the bounded tail.
      ctx.signal.throwIfAborted();
      await ctx.assertActive?.();
      held++;
      const reason = "Original completion context is missing, corrupt or exceeds its evidence budget";
      if (await options.review(row.plan_id, row.payload_sha256, reason)) await options.reportInvalid(row.plan_id, reason);
      continue;
    }
    if (record.intent.originJobId) {
      const origin = await db.selectFrom("jobs").select("status").where("id", "=", record.intent.originJobId).executeTakeFirst();
      if (origin && !["succeeded", "failed", "cancelled"].includes(origin.status)) { active++; continue; }
    }
    const port = options.authority(record.intent);
    try {
      await options.complete(record.intent, port);
      completed++;
      await options.report(record.intent, "completed", null);
    } catch (error) {
      ctx.signal.throwIfAborted();
      await ctx.assertActive?.();
      const reason = error instanceof DomainImportCompletionConflict ? error.message.slice(0, 512)
        : "Original import proof is unavailable; review the recorded plan and completion context";
      held++;
      // A mode/authority denial cannot turn itself into a metadata write. Retain the pending intent.
      // Holding a failed proof is maintenance bookkeeping, not a grant to attach media. It uses
      // current maintenance actor/mode locks, so a source exclusion cannot starve the valid tail.
      const changed = await options.review(row.plan_id, record.row.payload_sha256, reason);
      if (changed) await options.report(record.intent, "needs_review", reason);
    }
  }
  return { completed, held, active };
}

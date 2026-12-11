import { z } from "zod";
import { createHash } from "node:crypto";
import { nowIso, type Db } from "@mediarr/database";
import type { JobContext } from "@mediarr/jobs";
import type { RegisteredRoot } from "@mediarr/storage";
import { cleanupProposals } from "./cleanupProposals.js";
import { isAdultRootId } from "./adultScope.js";
import type { AttentionInbox } from "./operations.js";

const KEY = "cleanup.weekly.observation";
const REPORT_LIMIT = 5_000;
const stateSchema = z.object({ week: z.string().datetime(), observedAt: z.string().datetime(),
  nextCursor: z.string().max(8192).nullable(), complete: z.boolean(), budgetLimited: z.boolean(),
  candidateIds: z.array(z.string().max(100)).max(REPORT_LIMIT), skippedParents: z.array(z.string().max(100)).max(REPORT_LIMIT),
}).strict();
type Report = z.infer<typeof stateSchema>;
const weekStart = (now: Date) => {
  const week = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  week.setUTCDate(week.getUTCDate() - (week.getUTCDay() + 6) % 7);
  return week.toISOString();
};
async function read(db: Db) {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", KEY).executeTakeFirst();
  if (!row || Buffer.byteLength(row.value) > 1024 * 1024) return { raw: row?.value, report: null };
  try { return { raw: row.value, report: stateSchema.parse(JSON.parse(row.value)) }; }
  catch { return { raw: row.value, report: null }; }
}

/** Register as one existing READ job, weekly. Bounded continuations are serial child jobs, never a scheduler. */
export async function observeWeeklyCleanup(input: {
  ctx: JobContext; db: Db; roots: () => RegisteredRoot[]; attention: Pick<AttentionInbox, "raise">; now?: Date;
}) {
  const { ctx, db } = input, now = input.now ?? new Date();
  const payload = z.object({ week: z.string().datetime().optional() }).strict().parse(ctx.payload ?? {});
  const week = payload.week ?? weekStart(now);
  if (week > weekStart(now)) throw new Error("Future cleanup observation is invalid");
  const prior = await read(db);
  if (prior.report && prior.report.week > week) return { superseded: true };
  let report: Report = prior.report?.week === week ? prior.report : { week, observedAt: now.toISOString(), nextCursor: null,
    complete: false, budgetLimited: false, candidateIds: [], skippedParents: [] };
  if (!report.complete && !report.budgetLimited) {
    let expected = prior.raw;
    for (let page = 0; page < 5; page++) {
      ctx.signal.throwIfAborted(); await ctx.assertActive?.();
      const allRoots = input.roots(), roots = allRoots.filter(root => !isAdultRootId(root.id) && root.domain !== "adult");
      const fresh = await cleanupProposals({ db, roots, adult: false, adultRoot: allRoots.find(root => isAdultRootId(root.id) || root.domain === "adult")?.path ?? null,
        watchedOnly: true, now, ...(report.nextCursor ? { cursor: report.nextCursor } : {}) });
      const ids = [...new Set([...report.candidateIds, ...fresh.candidates.filter(candidate => candidate.source === "watched-old").map(candidate => candidate.id)])];
      report = { week, observedAt: now.toISOString(), nextCursor: fresh.nextCursor, complete: fresh.nextCursor === null,
        budgetLimited: ids.length > REPORT_LIMIT, candidateIds: ids.slice(0, REPORT_LIMIT),
        skippedParents: [...new Set([...report.skippedParents, ...fresh.skippedParents])].slice(0, REPORT_LIMIT) };
      const encoded = JSON.stringify(report);
      await db.transaction().execute(async trx => {
        await ctx.assertActive?.(trx); ctx.signal.throwIfAborted();
        if (expected === undefined) {
          const added = await trx.insertInto("app_settings").values({ key: KEY, value: encoded, updated_at: nowIso() }).onConflict(c => c.column("key").doNothing()).executeTakeFirst();
          if (Number(added.numInsertedOrUpdatedRows) !== 1) throw new Error("Weekly cleanup observation changed");
        } else {
          const changed = await trx.updateTable("app_settings").set({ value: encoded, updated_at: nowIso() }).where("key", "=", KEY).where("value", "=", expected).executeTakeFirst();
          if (Number(changed.numUpdatedRows) !== 1) throw new Error("Weekly cleanup observation changed");
        }
        await ctx.assertActive?.(trx);
      });
      expected = encoded;
      await ctx.setProgress(report.candidateIds.length, null, "proposals", "observing");
      await ctx.checkpointResult?.({ week, candidates: report.candidateIds.length, complete: report.complete, budgetLimited: report.budgetLimited });
      if (report.complete || report.budgetLimited) break;
    }
  }
  ctx.signal.throwIfAborted(); await ctx.assertActive?.();
  if (!report.complete && !report.budgetLimited) await ctx.enqueueChild("cleanup.observe-weekly", { week }, {
    idempotencyKey: `cleanup-observe:${week}:${createHash("sha256").update(report.nextCursor ?? "").digest("hex")}`, maxAttempts: 1,
  });
  else if (report.candidateIds.length || report.budgetLimited || report.skippedParents.length) await input.attention.raise({ fingerprint: "cleanup-weekly-proposals", kind: "cleanup-proposal", severity: "info",
    title: "Weekly cleanup proposals are ready", detail: "Review the current watched-and-old suggestions in Storage. Nothing was moved or deleted.",
    source: "storage", affected: { week }, actions: ["resolve"], explanation: {
      what: "A weekly public-library observation recorded cleanup suggestions.", why: "Enabled media servers reported these indexed files watched and not played recently.",
      impact: "Suggestions may help reduce library storage; recycling itself does not free disk space.", dataSafety: "The observation changed no media and granted no removal authority.",
      attempted: "Mediarr read bounded pages of current indexed watch evidence.", recommended: "Open Storage, refresh the suggestions and review each selected action through its existing ownership and recycle checks.",
    } });
  return { week, complete: report.complete, incomplete: !report.complete || report.budgetLimited || report.skippedParents.length > 0,
    budgetLimited: report.budgetLimited, capturedCandidates: report.candidateIds.length };
}

/** Retained IDs are hints only. Every exposed suggestion is rebuilt under CURRENT public privacy/evidence. */
export async function readWeeklyCleanup(input: { db: Db; roots: RegisteredRoot[]; adultRoot: string | null; offset?: number; now?: Date }) {
  const { report } = await read(input.db);
  const offset = input.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > REPORT_LIMIT) throw new Error("Invalid weekly cleanup offset");
  if (!report) return { available: false as const, candidates: [], nextOffset: null };
  const ids = report.candidateIds.slice(offset, offset + 50);
  const fresh = ids.length ? await cleanupProposals({ db: input.db, roots: input.roots.filter(root => !isAdultRootId(root.id) && root.domain !== "adult"),
    adult: false, adultRoot: input.adultRoot, watchedOnly: true, parentIds: ids, ...(input.now ? { now: input.now } : {}) }) : null;
  return { available: true as const, week: report.week, observedAt: report.observedAt, complete: report.complete, budgetLimited: report.budgetLimited,
    coverage: "captured-public-proposals-only" as const, incomplete: !report.complete || report.budgetLimited || report.skippedParents.length > 0,
    candidates: fresh?.candidates.filter(candidate => ids.includes(candidate.id)) ?? [],
    nextOffset: offset + 50 < report.candidateIds.length ? offset + 50 : null };
}

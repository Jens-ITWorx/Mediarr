import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, type Db } from "@mediarr/database";
import type { JobContext } from "@mediarr/jobs";
import type { RegisteredRoot } from "@mediarr/storage";
import type { ComicIssueCreators } from "./comicIssueCreators.js";

export const comicCreatorIndexPayload = z.object({
  version: z.literal(1), actorUserId: z.uuid(), rootRevision: z.string().regex(/^[a-f0-9]{64}$/), afterIssueId: z.uuid().optional(),
}).strict();
export const comicCreatorRootsRevision = (roots: readonly RegisteredRoot[]) => createHash("sha256").update(JSON.stringify(roots)).digest("hex");

/** Explicit metadata observation, chunked by the existing engine; no media, monitoring or provider mutation. */
export async function executeComicCreatorIndex(db: Db, ctx: JobContext, ports: {
  creators: Pick<ComicIssueCreators, "indexPage">;
  roots: () => readonly RegisteredRoot[];
  authorize: (transaction?: Db) => Promise<void>;
}) {
  const payload = comicCreatorIndexPayload.parse(ctx.payload);
  if (typeof ctx.assertActive !== "function") throw new AppError(ErrorCode.CONFLICT, "Current comic indexing generation is unavailable", 409);
  const generation = ctx.assertActive.bind(ctx);
  const assertActive = async (connection: Db = db) => {
    ctx.signal.throwIfAborted(); await generation(connection);
    let actors = connection.selectFrom("users").select(["id", "role", "disabled_at"]).where("id", "=", payload.actorUserId);
    if (connection.isTransaction && isPostgresDb(connection)) actors = actors.forShare().noWait();
    const actor = await actors.executeTakeFirst();
    const job = await connection.selectFrom("jobs").select(["type", "status", "actor_user_id"]).where("id", "=", ctx.jobId).executeTakeFirst();
    if (!actor || actor.role !== "admin" || actor.disabled_at !== null || !job || job.type !== "comics.creators-index" || job.status !== "running" || job.actor_user_id !== payload.actorUserId)
      throw new AppError(ErrorCode.FORBIDDEN, "Current comic indexing authority is unavailable", 403);
    if (comicCreatorRootsRevision(ports.roots()) !== payload.rootRevision) throw new AppError(ErrorCode.CONFLICT, "Registered comic source roots changed", 409);
    await ports.authorize(connection); ctx.signal.throwIfAborted();
  };
  await assertActive();
  const result = await ports.creators.indexPage({ ...(payload.afterIssueId ? { afterIssueId: payload.afterIssueId } : {}), signal: ctx.signal, assertActive });
  await assertActive();
  if (result.nextAfterIssueId) {
    await ctx.enqueueChild("comics.creators-index", { ...payload, afterIssueId: result.nextAfterIssueId }, {
      actorUserId: payload.actorUserId, resourceRef: "comics:creator-index",
      idempotencyKey: `comics-creators-index:${ctx.jobId}:${result.nextAfterIssueId}`,
    });
  }
  await ctx.setProgress(result.examined, result.examined, "issues", "recording-creator-credits");
  return result;
}

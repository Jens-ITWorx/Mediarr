import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type { RootOverrideAction } from "@mediarr/contracts/video-root-policy";
import { nowIso, type Db } from "@mediarr/database";
import { beginVideoRootOverride, settleVideoRootOverride, withRepresentationWrite } from "@mediarr/domain";
import { outstandingRenamePlan, resolveRootMoveTarget, reviewRootOverride, rootMoveConflict, rootMoveDomain } from "./rootMove.js";
import type { Runtime } from "./runtime.js";

interface EmptyMovieRootRequest {
  resourceRef: string;
  targetRootFolderId: string;
  override: RootOverrideAction;
}

type EmptyMovieRootRuntime = Pick<Runtime, "workbench" | "libraryRoots">;

async function review(db: Db, runtime: EmptyMovieRootRuntime, input: EmptyMovieRootRequest) {
  if (rootMoveDomain(input.resourceRef) !== "movie" || input.override.rootFolderId !== input.targetRootFolderId)
    rootMoveConflict("Select an explicit destination for an empty movie slot.");
  const id = input.resourceRef.slice("movie:".length);
  const targetRoot = await resolveRootMoveTarget(db, runtime.workbench.roots(), "movie", input.targetRootFolderId, { metadataOnly: true });
  const canonical = await realpath(targetRoot.path);
  if (path.relative(targetRoot.path, canonical) !== "")
    rootMoveConflict("The destination root must be a canonical directory.");
  const file = await db.selectFrom("movie_editions")
    .innerJoin("movie_edition_files", "movie_edition_files.edition_id", "movie_editions.id")
    .select("movie_edition_files.file_asset_id").where("movie_editions.movie_identity_id", "=", id)
    .executeTakeFirst();
  const grab = await db.selectFrom("grabs").select("id").where("resource_ref", "=", input.resourceRef)
    .where("status", "not in", ["failed", "abandoned"]).executeTakeFirst();
  const evidence = await reviewRootOverride(db, input.resourceRef, targetRoot, input.override, runtime.libraryRoots.movie);
  if (file || grab || evidence.representations.length || await outstandingRenamePlan(db, input.resourceRef))
    rootMoveConflict("An empty movie with no file links, representations, grabs or pending moves is required.");
  const destinationReview = createHash("sha256").update(JSON.stringify([canonical, evidence.pendingMoveToken])).digest("hex");
  return { id, targetRoot, evidence, destinationReview };
}

export async function reviewEmptyMovieRoot(db: Db, runtime: EmptyMovieRootRuntime, input: EmptyMovieRootRequest) {
  const { targetRoot, destinationReview } = await review(db, runtime, input);
  return {
    resourceRef: input.resourceRef, targetRoot, override: input.override, destinationReview,
    previewOnly: true as const, policyOnly: true, totalFiles: 0, truncated: false, rows: [],
  };
}

export async function prepareEmptyMovieRoot(
  db: Db, runtime: EmptyMovieRootRuntime, input: EmptyMovieRootRequest, expectedReview: string,
  actorUserId: string, authorize: (trx: Db) => Promise<void>
) {
  return db.transaction().execute(async trx => {
    await authorize(trx);
    return withRepresentationWrite(trx, async locked => {
      const checked = await review(locked, runtime, input);
      if (checked.destinationReview !== expectedReview)
        rootMoveConflict("The reviewed destination changed. Preview it again.");
      const owner = { domain: "movie" as const, id: checked.id };
      const { pendingMoveToken } = checked.evidence;
      await beginVideoRootOverride(locked, owner, { ...input.override, pendingMoveToken });
      await settleVideoRootOverride(locked, owner, input.override.slotKey, pendingMoveToken);
      await locked.insertInto("events").values({
        id: randomUUID(), type: "library.root_override_changed", occurred_at: nowIso(),
        correlation_id: expectedReview, resource_ref: input.resourceRef, job_id: null,
        payload: JSON.stringify({ actorUserId, ...input.override, revision: input.override.expectedRevision + 2 }),
      }).execute();
      return { queued: [], policyOnly: true };
    });
  });
}

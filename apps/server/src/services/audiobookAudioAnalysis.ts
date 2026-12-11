import { lstat } from "node:fs/promises";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, type Db } from "@mediarr/database";
import type { JobContext } from "@mediarr/jobs";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  type FfprobeRunner,
  type RegisteredRoot,
} from "@mediarr/storage";
import { analyzeCurrentMediaAsset } from "./mediaAnalysisEvidence.js";
import { defaultAudioProbeRunner } from "@mediarr/audiobooks";
import { ADULT_ROOT_ID } from "./adultScope.js";

export const audiobookAudioAnalyzePayload = z.object({ editionId: z.uuid() }).strict();
function changed(): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    "Audiobook analysis identity, ownership or current administrator changed. Review the edition again.",
    409
  );
}
async function snapshot(db: Db, editionId: string) {
  return db
    .selectFrom("audiobook_parts as part")
    .innerJoin("audiobook_representations as rep", "rep.id", "part.representation_id")
    .leftJoin("file_assets as asset", "asset.id", "part.file_asset_id")
    .select([
      "part.id",
      "part.representation_id",
      "part.status",
      "rep.status as representationStatus",
      "rep.part_count",
      "asset.id as assetId",
      "asset.path",
      "asset.device_id",
      "asset.inode",
      "asset.size_bytes",
      "asset.mtime",
      "asset.missing_since",
      "asset.post_processing_until",
    ])
    .where("rep.edition_identity_id", "=", editionId)
    .orderBy("part.id")
    .limit(101)
    .execute()
    .then((rows) =>
      rows.map((row) => ({
        ...row,
        post_processing_until:
          row.post_processing_until !== null &&
          Number.isFinite(Date.parse(row.post_processing_until)) &&
          Date.parse(row.post_processing_until) <= Date.now()
            ? null
            : row.post_processing_until,
      }))
    );
}
type Options = {
  roots: () => RegisteredRoot[];
  runner?: FfprobeRunner;
  authorize: (db?: Db) => Promise<void>;
};
/** Typed durable edition request; the client supplies no paths, provider facts or analysis receipts. */
export async function runAudiobookAudioAnalysis(
  db: Db,
  ctx: JobContext,
  options: Options
): Promise<{ analyzed: number; skipped: number; total: number }> {
  const input = audiobookAudioAnalyzePayload.parse(ctx.payload);
  const assertActive = ctx.assertActive;
  if (!assertActive) throw new Error("Audiobook analysis requires a current execution fence.");
  const actor = async (exec: Db) => {
    const job = await exec
      .selectFrom("jobs")
      .select(["actor_user_id", "type", "resource_ref"])
      .where("id", "=", ctx.jobId)
      .executeTakeFirst();
    if (
      !job?.actor_user_id ||
      job.type !== "audiobooks.audio-analyze" ||
      job.resource_ref !== `audiobook-edition:${input.editionId}`
    )
      changed();
    let query = exec
      .selectFrom("users")
      .select(["role", "disabled_at"])
      .where("id", "=", job.actor_user_id);
    if (exec.isTransaction && isPostgresDb(exec)) query = query.forShare().noWait();
    const current = await query.executeTakeFirst();
    if (current?.role !== "admin" || current.disabled_at !== null) changed();
  };
  ctx.signal.throwIfAborted();
  await assertActive();
  await options.authorize();
  await actor(db);
  if (
    !(await db
      .selectFrom("audiobook_editions")
      .select("identity_id")
      .where("identity_id", "=", input.editionId)
      .executeTakeFirst())
  )
    changed();
  const initial = await snapshot(db, input.editionId);
  if (initial.length > 100)
    throw new AppError(
      ErrorCode.CONFLICT,
      "Audiobook analysis exceeds the 100-part inspection budget.",
      409
    );
  const revision = JSON.stringify(initial),
    rootsRevision = JSON.stringify(options.roots());
  let analyzed = 0,
    skipped = 0;
  for (const selected of initial) {
    ctx.signal.throwIfAborted();
    if (
      selected.status !== "present" ||
      selected.assetId === null ||
      selected.path === null ||
      selected.missing_since !== null ||
      selected.representationStatus === "retired"
    ) {
      skipped++;
      continue;
    }
    const currentScope = async (exec: Db = db) => {
      await assertActive(exec);
      ctx.signal.throwIfAborted();
      await options.authorize(exec);
      await actor(exec);
      if (
        JSON.stringify(await snapshot(exec, input.editionId)) !== revision ||
        JSON.stringify(options.roots()) !== rootsRevision
      )
        changed();
      if (
        !selected.device_id ||
        !selected.inode ||
        !selected.mtime ||
        selected.size_bytes === null ||
        (selected.post_processing_until !== null &&
          (!Number.isFinite(Date.parse(selected.post_processing_until)) ||
            Date.parse(selected.post_processing_until) > Date.now()))
      )
        changed();
      const claims = await exec
        .selectFrom("ownership_claims as c")
        .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
        .select(["c.path", "p.device_id", "p.inode", "p.size_bytes"])
        .where("c.owner_kind", "=", "library")
        .where("c.owner_ref", "=", selected.assetId!)
        .where("c.active", "=", 1)
        .limit(2)
        .execute();
      if (
        claims.length !== 1 ||
        claims[0]!.path !== selected.path ||
        claims[0]!.device_id !== selected.device_id ||
        claims[0]!.inode !== selected.inode ||
        Number(claims[0]!.size_bytes) !== Number(selected.size_bytes)
      )
        changed();
      const roots = options.roots();
      const source = await containPath(
        selected.path!,
        roots.filter((root) => root.kind === "library" && root.domain === "audiobook")
      );
      for (const root of roots.filter(
        (entry) => entry.id === ADULT_ROOT_ID || entry.domain === "adult"
      ))
        if (isWithin(await realPathAllowingMissing(root.path), source.realPath)) changed();
      const stat = await lstat(selected.path!, { bigint: true });
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        String(stat.dev) !== selected.device_id ||
        String(stat.ino) !== selected.inode ||
        Number(stat.size) !== Number(selected.size_bytes) ||
        new Date(Number(stat.mtimeMs)).toISOString() !== selected.mtime
      )
        changed();
    };
    await currentScope(); // Before the existing governed probe, again at each owning commit fence.
    await analyzeCurrentMediaAsset(
      db,
      { id: selected.assetId, path: selected.path },
      { signal: ctx.signal, assertActive: currentScope },
      options.runner ?? defaultAudioProbeRunner
    );
    analyzed++;
    await ctx.setProgress(analyzed + skipped, initial.length, "files", "Audiobook audio metadata");
  }
  await assertActive();
  await options.authorize();
  await actor(db);
  if (
    JSON.stringify(await snapshot(db, input.editionId)) !== revision ||
    JSON.stringify(options.roots()) !== rootsRevision
  )
    changed();
  ctx.signal.throwIfAborted();
  return { analyzed, skipped, total: initial.length };
}

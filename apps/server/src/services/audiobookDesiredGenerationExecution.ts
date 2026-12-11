import { applicationMessage } from "@mediarr/contracts/api-messages";
import { withImportFloor } from "./importFloor.js";
import { createHash } from "node:crypto";
import path from "node:path";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  isPostgresDb,
  lockBookIsbnWrite,
  lockQualityProfileReferences,
  sql,
  type Db,
} from "@mediarr/database";
import {
  AudiobookTransform,
  inspectAudiobookJobsForReadiness,
  lockAudiobookImportParents,
  readAudiobookDesiredAssignment,
  readAudiobookGenerationAuthority,
} from "@mediarr/audiobooks";
import { lockCustomFormats } from "@mediarr/release-engine";
import type { JobContext } from "@mediarr/jobs";
import type { RegisteredRoot } from "@mediarr/workbench";
import { parseAudiobookReconfigurationJob } from "./audiobookReconfigurationJob.js";
import { readAudiobookDesiredGenerationIntent } from "./audiobookDesiredGeneration.js";
import { reviewAudiobookDesiredReadiness } from "./audiobookDesiredReadiness.js";
import { readAudiobookDesiredAcquisitionScope } from "./audiobookAcquisitionTarget.js";
import { containWritablePath } from "@mediarr/storage";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const changed = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.the_desired_audiobook_generation_changed_39efc8cd8a"),
    409
  );

/** Versioned jobs never inherit legacy defaults or destructive source-retirement options. */
export async function executeAudiobookDesiredGeneration(
  db: Db,
  ctx: JobContext,
  options: {
    sourceLibraryRoot: string;
    roots: readonly RegisteredRoot[];
    ffmpeg: ConstructorParameters<typeof AudiobookTransform>[1]["ffmpeg"];
    probeRunner?: ConstructorParameters<typeof AudiobookTransform>[1]["probeRunner"];
    authorizeWrite: NonNullable<
      ConstructorParameters<typeof AudiobookTransform>[1]["authorizeWrite"]
    >;
    authorizeMutate: NonNullable<
      ConstructorParameters<typeof AudiobookTransform>[1]["authorizeMutate"]
    >;
  }
) {
  const job = parseAudiobookReconfigurationJob(ctx.payload);
  const payload = JSON.stringify(job);
  if (!ctx.assertActive || db.isTransaction) throw changed();
  const active = ctx.assertActive;
  // A single SQL statement gives even a borrowed RC phase one policy snapshot. Comparing
  // raw rows to the validated initial snapshot avoids weakening the search reader's RR gate.
  const policyEvidence = async (trx: Db) => {
    const pg = isPostgresDb(trx);
    const aggregate = (table: string, columns: string[], condition?: ReturnType<typeof sql>) => {
      const where = condition ? sql`where ${condition}` : sql``;
      return pg
        ? sql`(select coalesce(json_agg(row_to_json(p) order by p.id)::text, '[]') from (select * from ${sql.table(table)} ${where}) p)`
        : sql`(select coalesce(json_group_array(json_object(${sql.join(columns.flatMap((column) => [sql.lit(column), sql.ref(column)]))})), '[]') from (select * from ${sql.table(table)} ${where} order by id))`;
    };
    const cells = [
      aggregate("quality_profiles", [
        "id",
        "name",
        "items",
        "cutoff",
        "upgrades_allowed",
        "min_format_score",
        "cutoff_format_score",
        "format_scores",
        "size_limits",
        "quality_groups",
        "audio_policy",
        "created_at",
        "updated_at",
      ]),
      aggregate("custom_formats", ["id", "name", "spec", "media_domains"]),
      aggregate("delay_profiles", [
        "id",
        "name",
        "preferred_protocol",
        "torrent_delay_minutes",
        "usenet_delay_minutes",
        "bypass_above_format_score",
        "created_at",
        "media_domains",
        "tag_ids",
      ]),
    ];
    const settings = pg
      ? sql`(select coalesce(json_agg(p order by p.key)::text, '[]') from (select key, value from app_settings where key = 'delay.activeProfileId' or key like 'policy.profile.archived:%') p)`
      : sql`(select coalesce(json_group_array(json_object('key', key, 'value', value)), '[]') from (select key, value from app_settings where key = 'delay.activeProfileId' or key like 'policy.profile.archived:%' order by key))`;
    cells.push(settings);
    const result = await sql<{
      evidence: string | null;
    }>`select case when ${pg ? sql`octet_length(evidence)` : sql`length(cast(evidence as blob))`} <= 1048576 then evidence else null end as evidence from (select ${sql.join(cells, sql` || `)} as evidence) policy_snapshot`.execute(
      trx
    );
    if (typeof result.rows[0]?.evidence !== "string") throw changed();
    return digest(result.rows[0].evidence);
  };
  let validated: Awaited<ReturnType<typeof readAudiobookDesiredGenerationIntent>>;
  let expectedPolicyEvidence: string;
  const snapshot = async <T>(work: (trx: Db) => Promise<T>) => {
    const transaction = db.transaction();
    return (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(work);
  };
  const check = async (trx: Db, initial: boolean) => {
    ctx.signal.throwIfAborted();
    await active(trx);
    await lockBookIsbnWrite(trx);
    await lockAudiobookImportParents(trx, job.editionId);
    await lockCustomFormats(trx);
    if (initial) {
      expectedPolicyEvidence = await policyEvidence(trx);
      validated = await readAudiobookDesiredGenerationIntent(
        trx,
        job.editionId,
        options.sourceLibraryRoot,
        options.roots
      );
    }
    const before = validated;
    await lockQualityProfileReferences(trx, [
      before.desired.assignment.qualityProfileId,
      before.resolvedProfileId,
    ]);
    const rootId = before.desired.assignment.rootFolderId;
    if (rootId !== null) {
      const retained = await trx
        .updateTable("root_folders")
        .set({ id: sql.ref("id") })
        .where("id", "=", rootId)
        .where("domain", "=", "audiobook")
        .returning("id")
        .executeTakeFirst();
      if (!retained) throw changed();
    }
    const evidence = async () => {
      await active(trx);
      let modeQuery = trx
        .selectFrom("app_settings")
        .select("key")
        .where("key", "=", "runtime.denyAllSideEffects")
        .where("value", "=", "0");
      if (isPostgresDb(trx)) modeQuery = modeQuery.forShare().noWait();
      const mode = await modeQuery.executeTakeFirst();
      if (!mode) throw changed();
      const row = await trx
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", ctx.jobId)
        .where("type", "=", "audiobooks.m4b")
        .where("payload", "=", payload)
        .where("status", "=", "running")
        .where("resource_ref", "=", `audiobook-edition:${job.editionId}`)
        .where("max_attempts", "=", 1)
        .executeTakeFirst();
      if (!row) throw changed();
      const desired = await readAudiobookDesiredAssignment(trx, job.editionId);
      const scope = await readAudiobookDesiredAcquisitionScope(
        trx,
        job.editionId,
        options.sourceLibraryRoot
      );
      const generation = await readAudiobookGenerationAuthority(trx, job.editionId);
      if (
        desired.revision !== job.desiredRevision ||
        validated.policyRevision !== job.policyRevision ||
        generation.revision !== job.generationRevision ||
        !scope ||
        path.resolve(scope.libraryRoot) !== path.resolve(job.libraryRoot) ||
        digest(scope.desiredAssignment) !== digest(job.desiredAssignment) ||
        (await policyEvidence(trx)) !== expectedPolicyEvidence
      )
        throw changed();
      await containWritablePath(
        scope.libraryRoot,
        options.roots.filter((root) => root.kind === "library" && root.domain === "audiobook")
      );
      const jobs = await inspectAudiobookJobsForReadiness(trx, job.editionId);
      const own = jobs.evidence.filter((entry) => entry.id === ctx.jobId);
      if (
        own.length !== 1 ||
        own[0]!.status !== "running" ||
        JSON.stringify(jobs.blockers) !== JSON.stringify(["job_active"]) ||
        digest({
          ...jobs,
          blockers: [],
          evidence: jobs.evidence.filter((entry) => entry.id !== ctx.jobId),
        }) !== job.jobHistoryRevision
      )
        throw changed();
      if (initial) {
        const readiness = await reviewAudiobookDesiredReadiness(trx, job.editionId);
        if (
          !readiness.populated ||
          readiness.materialRevision !== job.materialRevision ||
          JSON.stringify(readiness.blockers) !== JSON.stringify(["job_active"])
        )
          throw changed();
      }
      ctx.signal.throwIfAborted();
      return validated;
    };
    await evidence();
    const capability = await options.authorizeMutate(trx);
    if (!capability) throw changed();
    return evidence();
  };
  const initial = await snapshot((trx) => check(trx, true));
  const assertCurrent = async (transaction?: Db) => {
    if (transaction) await check(transaction, false);
    else await snapshot((trx) => check(trx, false));
  };
  const transform = new AudiobookTransform(db, {
    sourceLibraryRoot: options.sourceLibraryRoot,
    libraryRoot: job.libraryRoot,
    audioPolicy: initial.audioPolicy,
    authorizeMutate: options.authorizeMutate,
    authorizeWrite: options.authorizeWrite,
    importPolicy: withImportFloor({ preferHardlink: false, allowReflink: true, allowMove: true }),
    ffmpeg: options.ffmpeg,
    ...(options.probeRunner ? { probeRunner: options.probeRunner } : {}),
  });
  const result = await transform.toM4B(job.editionId, job.representationId, {
    recycleSources: false,
    bitrate: job.bitrate,
    expectedSourceRevision: job.sourceRevision,
    signal: ctx.signal,
    assertActive: assertCurrent,
  });
  return { editionId: job.editionId, result };
}

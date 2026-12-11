import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { AppError, ErrorCode, musicRenditionAcquisitionTargetSchema } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import { DEFAULT_POLICY, ResourceGovernor, type WorkloadName } from "@mediarr/jobs";
import {
  parseDesiredRenditionTransferEnvelope,
  parseRenditionTransferEnvelope,
} from "@mediarr/soulseek";
import {
  isWithin,
  musicCopyKind,
  musicCopyReviewSchema,
  musicCopyVersionMatches,
  partialPathFor,
  type ImportPlan,
} from "@mediarr/storage";
import {
  musicTitleCopyBindingsSchema,
  musicTitleCopyReceiptSchema,
  proposedMusicTagCopyName,
} from "./musicTitleCopyContracts.js";
import { readMusicRenditionDesiredTransferReceipts } from "./musicRenditionDesiredImportHistory.js";
import { musicRenditionAcquisitionPayload } from "./musicRenditionAcquisition.js";
import { inspectMusicRenditionDesiredStagedHistory } from "./musicRenditionDesiredStagedHistory.js";
import { readMusicRenditionDesiredRenameHistory } from "./musicRenditionDesiredRenameHistory.js";
import {
  inspectMusicRenditionDesiredDerivedRegistration,
  type DerivedRegistrationRequest,
} from "./musicRenditionDesiredDerivedRegistration.js";
import { inspectMusicRenditionDesiredCopyJobHistory } from "./musicRenditionDesiredCopyJobHistory.js";
import {
  inspectMusicRenditionDesiredAcquisitionJobHistory,
  type MusicRenditionDesiredAcquisitionCompletedEvidence,
} from "./musicRenditionDesiredAcquisitionJobHistory.js";

const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_transfer_and_derivation_history_0a500a7a40"), 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = z.string().uuid();
const timestamp = z.string().datetime({ offset: true });
const acquisitionResultSchema = z.strictObject({
  status: z.enum([
    "fulfilled",
    "partial",
    "no-winner",
    "degraded",
    "unconfigured",
    "failed",
    "blocked",
  ]),
  fulfilledTracks: z.number().int().min(0).max(10000),
  reason: z.string().max(262144).nullable(),
  winnerUsername: z.string().min(1).max(256).nullable(),
});
const MAX_ROWS = 500;
const MAX_BYTES = 1_048_576;

const transferFields = [
  ["id", 36],
  ["resource_ref", 256],
  ["album_identity_id", 36],
  ["candidate", 262_144],
  ["username", 1024],
  ["completed_path", 8192],
  ["correlation_id", 256],
  ["error", 16384],
  ["state", 32],
  ["created_at", 40],
  ["updated_at", 40],
] as const;
const derivationFields = [
  ["id", 256],
  ["kind", 64],
  ["resource_ref", 256],
  ["request_key", 256],
  ["copy_plan_id", 256],
  ["placement_plan_id", 256],
  ["source_file_asset_id", 36],
  ["active_source_file_asset_id", 36],
  ["derived_file_asset_id", 36],
  ["stage_path", 8192],
  ["target_path", 8192],
  ["placement_plan", 64_000],
  ["created_identity", 64_000],
  ["error", 64_000],
  ["intent", 262_144],
  ["phase", 32],
  ["revision", 16],
  ["execution_job_id", 36],
  ["execution_owner", 256],
  ["execution_token", 256],
  ["execution_generation", 16],
  ["copy_receipt", 262_144],
  ["sealed_evidence", 262_144],
  ["placement_receipt", 262_144],
  ["retirement_evidence", 262_144],
  ["created_at", 40],
  ["updated_at", 40],
  ["completed_at", 40],
] as const;
const jobFields = [
  ["id", 36],
  ["type", 256],
  ["status", 16],
  ["resource_ref", 256],
  ["idempotency_key", 1024],
  ["payload", 262_144],
  ["result", 262_144],
  ["lease_expires_at", 40],
  ["finished_at", 40],
  ["execution_generation", 16],
  ["cancel_requested", 1],
  ["worker_id", 256],
  ["started_at", 40],
  ["correlation_id", 256],
  ["error", 16384],
  ["workload", 64],
] as const;
const leaseFields = [
  ["id", 36],
  ["job_id", 36],
  ["execution_generation", 16],
  ["workload", 64],
  ["resource_class", 64],
  ["keys", 16_384],
  ["acquired_at", 40],
  ["heartbeat_at", 40],
  ["expires_at", 40],
  ["released_at", 40],
] as const;

type StoredRow = Record<string, string | number | null> & { bounded: number };
type Budget = { rows: number; bytes: number };

/** Historical pending facts only; this result grants no effect, current-state, or save authority. */
export async function inspectMusicRenditionDesiredPendingHistory(db: Db, input: unknown) {
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_pending_history_target_b5094397d3"), 400);
  const target = parsed.data;

  const read = async (trx: Db) => {
    const admitted = hasMusicRepresentationWriteAdmission(trx, target.representationId);
    if (!admitted && !(await hasConsistentReadIsolation(trx))) throw conflict();
    const present = await trx
      .selectFrom("music_representations as r")
      .innerJoin("album_editions as e", "e.id", "r.edition_id")
      .select("r.id")
      .where("r.id", "=", target.representationId)
      .where("r.edition_id", "=", target.editionId)
      .where("e.album_group_identity_id", "=", target.albumIdentityId)
      .where("r.status", "=", "prepared")
      .executeTakeFirst();
    if (!present) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_representation_not_found_d72e7a2818"), 404);

    const postgres = isPostgresDb(trx);
    const budget: Budget = { rows: 0, bytes: 0 };
    const numericColumns = new Set(["revision", "execution_generation", "cancel_requested"]);
    const bytes = (column: string) => {
      const ref = sql.ref(column);
      if (numericColumns.has(column))
        return postgres
          ? sql`octet_length(cast(${ref} as text))`
          : sql`length(cast(${ref} as text))`;
      return postgres ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
    };
    const safeCell = (column: string, maximum: number) => {
      if (numericColumns.has(column)) {
        const storage = postgres ? sql`true` : sql`typeof(${sql.ref(column)}) = 'integer'`;
        return sql`(${sql.ref(column)} is null or (${storage} and ${sql.ref(column)} >= 0 and ${sql.ref(column)} <= 9007199254740991 and ${bytes(column)} <= ${maximum}))`;
      }
      const storage = postgres ? sql`true` : sql`typeof(${sql.ref(column)}) in ('text', 'null')`;
      return sql`(${storage} and coalesce(${bytes(column)}, 0) <= ${maximum})`;
    };

    const validJson = (column: string) => {
      const ref = sql.ref(column);
      return postgres
        ? sql`case when ${ref} is null then true when ${bytes(column)} > 262144 then false else ${ref} is json with unique keys end`
        : sql`case when ${ref} is null then true when typeof(${ref}) != 'text' or ${bytes(column)} > 262144 then false when json_valid(${ref}) then not exists (select 1 from json_tree(${ref}) as members where members.key is not null group by members.parent, members.key having count(*) > 1) else false end`;
    };
    const capture = async (
      table: "soulseek_transfers" | "staged_derivations" | "jobs" | "resource_leases",
      fields: readonly (readonly [string, number])[],
      scope: ReturnType<typeof sql>
    ) => {
      const safe = sql.join(
        fields.map(([column, maximum]) => safeCell(column, maximum)),
        sql` and `
      );
      const rowBytes = sql.join(
        fields.map(([column]) => sql`coalesce(${bytes(column)}, 0)`),
        sql` + `
      );
      const summary = await sql<{
        count: number | string;
        bytes: number | string;
        safe: number;
      }>`select count(*) as count, coalesce(sum(${rowBytes}), 0) as bytes, coalesce(min(case when ${safe} then 1 else 0 end), 1) as safe from ${sql.table(table)} where ${scope}`.execute(
        trx
      );
      const count = Number(summary.rows[0]?.count);
      const size = Number(summary.rows[0]?.bytes);
      if (
        !Number.isSafeInteger(count) ||
        count < 0 ||
        count > MAX_ROWS - budget.rows ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > MAX_BYTES - budget.bytes ||
        summary.rows[0]?.safe !== 1
      )
        throw conflict();

      if (postgres && admitted) {
        const locked = await sql<{
          id: string | null;
        }>`select case when ${safeCell("id", 256)} then id else null end as id from ${sql.table(table)} where ${scope} order by id limit ${MAX_ROWS - budget.rows + 1} for update nowait`.execute(
          trx
        );
        if (locked.rows.length !== count || locked.rows.some((row) => row.id === null))
          throw conflict();
      }

      // Recheck the aggregate in the projection so RC growth cannot hydrate unbudgeted cells.
      const withinBudget = sql`
        count(*) over () = ${count} and sum(${rowBytes}) over () = ${size} and
        count(*) over () <= ${MAX_ROWS - budget.rows} and
        sum(${rowBytes}) over () <= ${MAX_BYTES - budget.bytes}`;
      const columns = fields.map(
        ([column, maximum]) =>
          sql`case when ${safeCell(column, maximum)} and ${withinBudget} then ${sql.ref(column)} else null end as ${sql.id(column)}`
      );
      if (table === "jobs") {
        columns.push(
          sql`case when ${validJson("payload")} and ${validJson("result")} then 1 else 0 end as json_valid`
        );
      }
      if (table === "soulseek_transfers")
        columns.push(sql`case when ${validJson("candidate")} then 1 else 0 end as json_valid`);
      if (table === "staged_derivations")
        columns.push(sql`case when ${validJson("intent")} then 1 else 0 end as json_valid`);
      const selected =
        await sql<StoredRow>`select ${sql.join(columns)}, case when ${safe} and ${withinBudget} then 1 else 0 end as bounded from ${sql.table(table)} where ${scope} order by id limit ${MAX_ROWS - budget.rows + 1}`.execute(
          trx
        );
      if (selected.rows.length !== count || selected.rows.some((row) => row.bounded !== 1))
        throw conflict();
      budget.rows += count;
      budget.bytes += size;
      return selected.rows;
    };

    const desiredRef = `music-rendition-desired:${target.representationId}`;
    const transfers = await capture(
      "soulseek_transfers",
      transferFields,
      sql`album_identity_id = ${target.albumIdentityId} or resource_ref = ${`music-rendition:${target.representationId}`} or resource_ref = ${desiredRef}`
    );
    // resource_ref is album-scoped in the canonical staged-derivation journal. Every row in that
    // coarse scope is budgeted first; only canonical V2 intent bindings can prove another slot
    // unrelated to this exact prepared rendition.
    const derivations = await capture(
      "staged_derivations",
      derivationFields,
      sql`resource_ref = ${`album:${target.albumIdentityId}`} or resource_ref = ${`music-rendition:${target.representationId}`}`
    );
    const tokens = Object.values(target).map((value) => value.toLowerCase());
    const jsonWitnesses = sql.join(
      tokens.map((token) =>
        postgres
          ? sql`lower(witness.item #>> '{}') like ${`%${token}%`}`
          : sql`lower(cast(witness.atom as text)) like ${`%${token}%`} or lower(cast(witness.key as text)) like ${`%${token}%`}`
      ),
      sql` or `
    );
    const jsonScope = (column: string) => {
      const ref = sql.ref(column);
      return postgres
        ? sql`case when ${ref} is null then false when ${bytes(column)} > 262144 then true when ${validJson(column)} then exists (select 1 from jsonb_path_query(jsonb_build_array(cast(${ref} as jsonb)), 'strict $.**') as witness(item) where ${jsonWitnesses}) else true end`
        : sql`case when ${ref} is null then false when typeof(${ref}) != 'text' or ${bytes(column)} > 262144 then true when ${validJson(column)} then exists (select 1 from json_tree(${ref}) as witness where ${jsonWitnesses}) else true end`;
    };
    const directJobScope = ["resource_ref", "idempotency_key"].flatMap((column) =>
      tokens.map((token) => sql`lower(cast(${sql.ref(column)} as text)) like ${`%${token}%`}`)
    );
    const jobScope = sql`(
      resource_ref = ${`music-rendition:${target.representationId}`} or
      ${sql.join(directJobScope, sql` or `)} or
      ${jsonScope("payload")} or ${jsonScope("result")}
    )`;
    const jobs = await capture("jobs", jobFields, jobScope);
    const jobIds = jobs.map((row) => row.id).filter((id): id is string => typeof id === "string");
    const leases = jobIds.length
      ? await capture(
          "resource_leases",
          leaseFields,
          sql`job_id in (${sql.join(
            jobIds.map((id) => sql`${id}`),
            sql`, `
          )})`
        )
      : [];

    const blockers = new Set<string>();
    const verifiedRetirements = new Set<string>();
    const verifiedCompletions = new Set<string>();
    const completedCopyEvidence: DerivedRegistrationRequest[] = [];
    const verifiedCopyJobs = new Set<string>();
    const facts: unknown[] = [];
    const importEvidence = transfers.some(
      (row) =>
        row.state === "imported" ||
        (row.resource_ref === desiredRef &&
          ["completed", "needs_review"].includes(String(row.state)))
    )
      ? await readMusicRenditionDesiredTransferReceipts(trx, target, {
          remainingRows: MAX_ROWS - budget.rows,
          remainingBytes: MAX_BYTES - budget.bytes,
        })
      : null;
    if (importEvidence) {
      budget.rows += importEvidence.consumed.rows;
      budget.bytes += importEvidence.consumed.bytes;
    }
    if (importEvidence) facts.push({ importRevision: importEvidence.assessment.revision });
    if (derivations.some((row) => row.phase === "completed" || row.phase === "cancelled")) {
      const stagedEvidence = await inspectMusicRenditionDesiredStagedHistory(trx, target, {
        remainingRows: MAX_ROWS - budget.rows,
        remainingBytes: MAX_BYTES - budget.bytes,
      });
      budget.rows += stagedEvidence.consumed.rows;
      budget.bytes += stagedEvidence.consumed.bytes;
      // Nested receipts affect the witness, but structural proof alone cannot release domain holds.
      facts.push({ stagedRevision: stagedEvidence.revision });
      const completedRequests: DerivedRegistrationRequest[] = [];
      const retiredIds = new Set<string>();
      const origins = stagedEvidence.witnesses.flatMap((witness) => {
        const row = derivations.find((candidate) => candidate.id === witness.derivationId);
        try {
          if (!row || typeof row.intent !== "string" || row.json_valid !== 1) return [];
          const intent = JSON.parse(row.intent) as {
            bindings: unknown;
            copyPlan: ImportPlan;
            review: unknown;
          };
          const bindings = musicTitleCopyBindingsSchema.parse(intent.bindings);
          if (bindings.version !== 2) return [];
          const request = bindings.request;
          const file = intent.copyPlan.files[0]!;
          const sourcePath = file.sourcePath;
          const original =
            witness.kind === "retired-unstarted"
              ? witness.proof.original
              : musicTitleCopyReceiptSchema.parse({
                  type: file.sourceType,
                  deviceId: file.sourceDevice,
                  inode: file.sourceInode,
                  sizeBytes: file.sizeBytes,
                  sha256: file.sourceContentSha256,
                  linkCount: file.sourceLinkCount ?? 1,
                });
          const id = `flac-title-${request.token}`;
          const expectedStage = path.join(
            path.dirname(sourcePath),
            `.mediarr-${id}${request.mode === "mp3-tags" ? ".mp3" : ".flac"}`
          );
          const expectedTarget = path.join(
            path.dirname(sourcePath),
            proposedMusicTagCopyName(path.basename(sourcePath), request.token)
          );
          const paths = [sourcePath, expectedStage, partialPathFor(expectedStage), expectedTarget];
          const root = bindings.containment[0]!;
          if (
            request.albumId !== target.albumIdentityId ||
            request.editionId !== target.editionId ||
            request.representationId !== target.representationId ||
            request.fileId !== witness.proof.sourceFileAssetId ||
            row.id !== id ||
            row.request_key !== id ||
            row.kind !== musicCopyKind(request.mode) ||
            row.stage_path !== expectedStage ||
            row.target_path !== expectedTarget ||
            !isDeepStrictEqual(bindings.origin.sourceReceipt, original) ||
            bindings.containment.some(
              (entry, index) =>
                entry.rootPath !== root.rootPath ||
                entry.rootRealPath !== root.rootRealPath ||
                entry.rootDeviceId !== root.rootDeviceId ||
                entry.rootInode !== root.rootInode ||
                path.resolve(entry.targetPath) !== path.resolve(paths[index]!) ||
                path.resolve(entry.rootRealPath, entry.relativePath) !==
                  path.resolve(entry.targetPath) ||
                !isWithin(entry.rootRealPath, entry.targetPath)
            )
          )
            return [];
          if (witness.kind === "completed") {
            const review = musicCopyReviewSchema.parse(intent.review);
            if (
              !musicCopyVersionMatches(review.version, request.mode) ||
              review.source.sha256 !== original.sha256 ||
              !isDeepStrictEqual(review.source.identity, {
                type: original.type,
                deviceId: original.deviceId,
                inode: original.inode,
                sizeBytes: original.sizeBytes,
                linkCount: original.linkCount,
              }) ||
              typeof row.sealed_evidence !== "string"
            )
              return [];
            const sealed = JSON.parse(row.sealed_evidence) as { proof: unknown };
            completedRequests.push({
              derivationId: id,
              sourceFileAssetId: witness.proof.sourceFileAssetId,
              derivedFileAssetId: witness.proof.derivedFileAssetId,
              targetPath: expectedTarget,
              receipt: witness.proof.placed,
              bindings,
              review,
              sealedProof: sealed.proof,
            });
          } else retiredIds.add(id);
          return [
            {
              id,
              fileAssetId: request.fileId,
              trackId: request.trackId,
              rootPath: root.rootPath,
              origin: {
                reference: bindings.origin.receiptChain,
                sourcePath,
                receipt: original,
              },
            },
          ];
        } catch {
          return [];
        }
      });
      if (origins.length) {
        const originEvidence = await readMusicRenditionDesiredRenameHistory(
          trx,
          target,
          {
            remainingRows: MAX_ROWS - budget.rows,
            remainingBytes: MAX_BYTES - budget.bytes,
          },
          origins
        );
        budget.rows += originEvidence.consumed.rows;
        budget.bytes += originEvidence.consumed.bytes;
        facts.push({ stagedOriginRevision: originEvidence.assessment.revision });
        const verifiedOrigins = new Set(originEvidence.verifiedOrigins);
        for (const id of verifiedOrigins) if (retiredIds.has(id)) verifiedRetirements.add(id);
        if (completedRequests.length) {
          const derivedEvidence = await inspectMusicRenditionDesiredDerivedRegistration(
            trx,
            target,
            completedRequests,
            { remainingRows: MAX_ROWS - budget.rows, remainingBytes: MAX_BYTES - budget.bytes }
          );
          budget.rows += derivedEvidence.consumed.rows;
          budget.bytes += derivedEvidence.consumed.bytes;
          facts.push({ derivedRegistrationRevision: derivedEvidence.revision });
          for (const id of derivedEvidence.verifiedDerivations)
            if (verifiedOrigins.has(id)) {
              verifiedCompletions.add(id);
              const request = completedRequests.find((item) => item.derivationId === id);
              if (request) completedCopyEvidence.push(request);
            }
        }
      }
    }
    const copyJobs = jobs
      .filter((row) => row.type === "music.title-copy")
      .map((row) => ({
        ...row,
        // The captured SQL flag is true only when both payload and result have unique JSON keys.
        payload_valid: row.json_valid,
        result_valid: row.json_valid,
      }));
    if (copyJobs.length && completedCopyEvidence.length) {
      const copyJobEvidence = await inspectMusicRenditionDesiredCopyJobHistory(
        trx,
        target,
        copyJobs,
        completedCopyEvidence,
        { remainingRows: MAX_ROWS - budget.rows, remainingBytes: MAX_BYTES - budget.bytes }
      );
      budget.rows += copyJobEvidence.consumed.rows;
      budget.bytes += copyJobEvidence.consumed.bytes;
      facts.push({ copyJobRevision: copyJobEvidence.revision });
      for (const id of copyJobEvidence.verifiedJobIds) verifiedCopyJobs.add(id);
    }
    let transferCount = 0;
    let derivationCount = 0;
    let jobCount = 0;
    let leaseCount = 0;
    const confirmedTransfers: {
      correlationId: string | number | null;
      bindingRevision: string;
      tracks: number;
      username: string;
    }[] = [];
    const confirmedDesired: MusicRenditionDesiredAcquisitionCompletedEvidence[] = [];
    for (const row of transfers) {
      transferCount++;
      const id = row.id;
      const resourceRef = row.resource_ref;
      const albumId = row.album_identity_id;
      const state = row.state;
      let exact = false;
      let receiptConfirmed = false;
      try {
        if (typeof row.candidate !== "string" || row.json_valid !== 1) throw new Error();
        if (String(resourceRef).startsWith("music-rendition-desired:")) {
          const envelope = parseDesiredRenditionTransferEnvelope(row.candidate);
          exact =
            envelope.binding.albumIdentityId === target.albumIdentityId &&
            envelope.binding.editionId === target.editionId &&
            envelope.binding.representationId === target.representationId &&
            resourceRef === desiredRef &&
            albumId === target.albumIdentityId &&
            row.username === envelope.candidate.username &&
            (row.completed_path === null || row.completed_path === envelope.destination);
          if (!exact) blockers.add("transfer_scope_requires_review");
          // Desired recovery may leave a lost acknowledgement outside `imported`; only the
          // original V3 import receipt for this exact envelope can settle that history.
          if (
            exact &&
            ["completed", "needs_review", "imported"].includes(String(state)) &&
            row.completed_path === envelope.destination &&
            (state === "needs_review" || row.error === null) &&
            typeof row.correlation_id === "string" &&
            importEvidence?.assessment.settled
          ) {
            const matching = importEvidence.receipts.filter((receipt) => receipt.transferId === id);
            const receipt = matching[0];
            receiptConfirmed =
              matching.length === 1 &&
              receipt!.representationId === target.representationId &&
              receipt!.trackId === envelope.trackId &&
              receipt!.bindingDigest === digest(envelope.binding) &&
              receipt!.desired?.bindingDigest === digest(envelope.desiredBinding) &&
              receipt!.desired.integrity === envelope.integrity &&
              receipt!.desired.correlationId === row.correlation_id;
            if (receiptConfirmed)
              confirmedDesired.push({
                transferId: String(id),
                trackId: envelope.trackId,
                preparedRevision: envelope.binding.revision,
                desiredRevision: envelope.desiredBinding.revision,
                username: envelope.candidate.username,
                correlationId: row.correlation_id,
                representationId: target.representationId,
                editionId: target.editionId,
                albumIdentityId: target.albumIdentityId,
              });
          }
        } else {
          const envelope = parseRenditionTransferEnvelope(row.candidate);
          exact =
            envelope.binding.albumIdentityId === target.albumIdentityId &&
            envelope.binding.editionId === target.editionId &&
            envelope.binding.representationId === target.representationId &&
            resourceRef === `music-rendition:${target.representationId}` &&
            albumId === target.albumIdentityId &&
            row.username === envelope.candidate.username &&
            (row.completed_path === null || row.completed_path === envelope.destination);
          if (!exact) blockers.add("transfer_scope_requires_review");
          if (
            state === "imported" &&
            exact &&
            row.completed_path === envelope.destination &&
            row.error === null &&
            importEvidence?.assessment.settled
          ) {
            const matching = importEvidence.receipts.filter((receipt) => receipt.transferId === id);
            const bindingDigest = digest(envelope.binding);
            receiptConfirmed =
              matching.length > 0 &&
              new Set(matching.map((receipt) => receipt.trackId)).size === matching.length &&
              matching.every(
                (receipt) =>
                  receipt.representationId === target.representationId &&
                  receipt.bindingDigest === bindingDigest &&
                  envelope.binding.tracks.some((track) => track.id === receipt.trackId)
              );
            if (receiptConfirmed)
              confirmedTransfers.push({
                correlationId: row.correlation_id ?? null,
                bindingRevision: envelope.binding.revision,
                tracks: matching.length,
                username: envelope.candidate.username,
              });
          }
        }
      } catch {
        blockers.add("transfer_history_requires_review");
      }
      if (
        !uuid.safeParse(id).success ||
        !["queued", "downloading", "completed", "imported", "failed", "needs_review"].includes(
          String(state)
        ) ||
        typeof row.created_at !== "string" ||
        !Number.isFinite(Date.parse(row.created_at)) ||
        typeof row.updated_at !== "string" ||
        !Number.isFinite(Date.parse(row.updated_at))
      )
        blockers.add("transfer_history_requires_review");
      if (["queued", "downloading"].includes(String(state))) blockers.add("pending_transfer");
      if (!receiptConfirmed && (state === "completed" || state === "imported"))
        blockers.add("transfer_receipt_requires_review");
      if (!receiptConfirmed && state === "needs_review") blockers.add("transfer_needs_review");
      if (state === "failed") blockers.add("transfer_failed");
      facts.push({
        id,
        resourceRef,
        albumId,
        state,
        exact,
        candidate: row.candidate,
        username: row.username,
        completedPath: row.completed_path,
        correlationId: row.correlation_id,
        error: row.error,
        receiptConfirmed,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      });
    }

    const verifiedDesiredJobs = new Set<string>();
    for (const evidence of confirmedDesired) {
      // The transfer correlation names the one durable job that may have produced this receipt.
      const desiredJobs = jobs
        .filter(
          (row) =>
            row.type === "music.rendition.desired.acquire" &&
            `music-rendition-desired-job:${row.id}` === evidence.correlationId
        )
        .map((row) => ({ ...row, payload_valid: row.json_valid, result_valid: row.json_valid }));
      // A receipt alone never settles desired history: its exact job may be pruned or ambiguous.
      if (!desiredJobs.length) {
        blockers.add("desired_transfer_job_requires_review");
        continue;
      }
      const desiredJobEvidence = await inspectMusicRenditionDesiredAcquisitionJobHistory(
        trx,
        target,
        desiredJobs,
        evidence,
        { remainingRows: MAX_ROWS - budget.rows, remainingBytes: MAX_BYTES - budget.bytes }
      );
      budget.rows += desiredJobEvidence.consumed.rows;
      budget.bytes += desiredJobEvidence.consumed.bytes;
      facts.push({ desiredJobRevision: desiredJobEvidence.revision });
      // The verifier binds the job result to this exact transferId; each side must be one-to-one.
      if (
        desiredJobEvidence.verifiedJobIds.length !== 1 ||
        verifiedDesiredJobs.has(desiredJobEvidence.verifiedJobIds[0]!)
      )
        blockers.add("desired_transfer_job_requires_review");
      for (const id of desiredJobEvidence.verifiedJobIds) verifiedDesiredJobs.add(id);
    }

    for (const row of derivations) {
      // Retain every bounded coarse-scope witness, even if canonical bindings exclude a sibling.
      facts.push({ derivation: row });
      let scoped = false;
      let opaque = false;
      try {
        if (typeof row.intent !== "string" || row.json_valid !== 1) throw new Error();
        const parsedIntent: unknown = JSON.parse(row.intent);
        if (!parsedIntent || typeof parsedIntent !== "object" || Array.isArray(parsedIntent))
          throw new Error();
        const bindings = musicTitleCopyBindingsSchema.safeParse(
          (parsedIntent as { bindings?: unknown }).bindings
        );
        if (!bindings.success || bindings.data.version !== 2) {
          opaque = true;
        } else {
          const request = bindings.data.request;
          const binding = {
            albumIdentityId: request.albumId,
            editionId: request.editionId,
            representationId: request.representationId,
          };
          scoped =
            binding.albumIdentityId === target.albumIdentityId &&
            binding.editionId === target.editionId &&
            binding.representationId === target.representationId;
          if (binding.albumIdentityId !== target.albumIdentityId)
            blockers.add("derivation_scope_requires_review");
        }
      } catch {
        opaque = true;
      }
      if (opaque) {
        scoped = true;
        blockers.add("derivation_scope_requires_review");
      }
      if (row.resource_ref === `music-rendition:${target.representationId}` && !scoped) {
        scoped = true;
        blockers.add("derivation_scope_requires_review");
      }
      if (!scoped) continue;
      derivationCount++;
      const phase = String(row.phase ?? "");
      const generation = row.execution_generation;
      if (
        typeof row.id !== "string" ||
        typeof row.kind !== "string" ||
        !Number.isSafeInteger(row.revision) ||
        Number(row.revision) < 0 ||
        typeof row.created_at !== "string" ||
        !Number.isFinite(Date.parse(row.created_at)) ||
        typeof row.updated_at !== "string" ||
        !Number.isFinite(Date.parse(row.updated_at))
      )
        blockers.add("derivation_history_requires_review");
      const claimPresent =
        row.execution_job_id !== null ||
        row.execution_owner !== null ||
        row.execution_token !== null ||
        generation !== null;
      if (!uuid.safeParse(row.execution_job_id).success && row.execution_job_id !== null)
        blockers.add("derivation_history_requires_review");
      if (claimPresent) blockers.add("derivation_execution_claim");
      if (
        [
          "planned",
          "copying",
          "copied",
          "mutating",
          "sealed",
          "placing",
          "metadata_pending",
        ].includes(phase)
      )
        blockers.add("pending_derivation");
      else if (phase === "needs_review") blockers.add("derivation_needs_review");
      else if (phase === "completed") {
        if (!verifiedCompletions.has(String(row.id)))
          blockers.add("derivation_receipt_requires_review");
      } else if (phase === "cancelled") {
        if (!verifiedRetirements.has(String(row.id)))
          blockers.add("derivation_retirement_requires_review");
      } else blockers.add("derivation_history_requires_review");
    }

    for (const row of jobs) {
      jobCount++;
      let relevant = false;
      let acquisition: z.infer<typeof musicRenditionAcquisitionPayload> | null = null;
      try {
        if (typeof row.payload !== "string") throw new Error();
        const payload: unknown = JSON.parse(row.payload);
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error();
        if (row.type === "music.title-copy") {
          relevant = verifiedCopyJobs.has(String(row.id));
          if (!relevant) blockers.add("copy_job_receipt_requires_review");
        } else {
          const targetPayload = (payload as { target?: unknown }).target;
          const scoped = musicRenditionAcquisitionTargetSchema.safeParse(targetPayload);
          relevant =
            scoped.success &&
            scoped.data.albumIdentityId === target.albumIdentityId &&
            scoped.data.editionId === target.editionId &&
            scoped.data.representationId === target.representationId;
        }
        if (!relevant) blockers.add("job_scope_requires_review");
        if (row.type === "music.rendition.acquire") {
          const parsed = musicRenditionAcquisitionPayload.safeParse(payload);
          if (!parsed.success || row.resource_ref !== `music-rendition:${target.representationId}`)
            blockers.add("job_history_requires_review");
          else acquisition = parsed.data;
        }
      } catch {
        blockers.add("job_history_requires_review");
      }
      const status = String(row.status ?? "");
      if (
        !uuid.safeParse(row.id).success ||
        !["queued", "running", "succeeded", "failed", "cancelled"].includes(status)
      )
        blockers.add("job_history_requires_review");
      if (["queued", "running"].includes(status)) blockers.add("pending_job");
      // Only a verified original-receipt execution settles terminal desired history.
      if (
        row.type === "music.rendition.desired.acquire" &&
        !["queued", "running"].includes(status) &&
        !verifiedDesiredJobs.has(String(row.id))
      )
        blockers.add("desired_job_receipt_requires_review");
      if (
        row.json_valid !== 1 ||
        (!["queued", "running"].includes(status) && !timestamp.safeParse(row.finished_at).success)
      )
        blockers.add("job_history_requires_review");
      if (row.lease_expires_at !== null) blockers.add("retained_job_lease");
      if (typeof row.result === "string") {
        try {
          const result: unknown = JSON.parse(row.result);
          if (row.type === "music.rendition.acquire") {
            const parsed = acquisitionResultSchema.safeParse(result);
            if (!parsed.success) blockers.add("job_history_requires_review");
            else if (
              ["fulfilled", "partial"].includes(parsed.data.status) ||
              parsed.data.fulfilledTracks > 0
            ) {
              const linked = confirmedTransfers.filter(
                (transfer) => transfer.correlationId === `music-rendition-job:${row.id}`
              );
              if (
                !acquisition ||
                linked.length !== 1 ||
                linked[0]!.bindingRevision !== acquisition.expectedBindingRevision ||
                linked[0]!.tracks !== parsed.data.fulfilledTracks ||
                linked[0]!.username !== parsed.data.winnerUsername
              )
                blockers.add("unrepresented_transfer_job");
            }
          }
        } catch {
          blockers.add("job_history_requires_review");
        }
      } else if (row.type === "music.rendition.acquire" && row.status === "succeeded")
        blockers.add("job_history_requires_review");
      facts.push({
        id: row.id,
        type: row.type,
        status,
        resourceRef: row.resource_ref,
        payload: row.payload,
        result: row.result,
        leaseExpiresAt: row.lease_expires_at,
        finishedAt: row.finished_at,
        executionGeneration: row.execution_generation,
        cancelRequested: row.cancel_requested,
        workerId: row.worker_id,
        startedAt: row.started_at,
        correlationId: row.correlation_id,
        error: row.error,
        workload: row.workload,
      });
    }
    const leaseBlocker = (jobId: unknown) =>
      verifiedCopyJobs.has(String(jobId))
        ? "copy_job_resource_lease_requires_review"
        : verifiedDesiredJobs.has(String(jobId))
          ? "desired_job_resource_lease_requires_review"
          : null;
    for (const jobId of [...verifiedCopyJobs, ...verifiedDesiredJobs]) {
      if (leases.filter((row) => row.job_id === jobId).length !== 1)
        blockers.add(leaseBlocker(jobId)!);
    }
    const governor = new ResourceGovernor(trx);
    for (const row of leases) {
      leaseCount++;
      if (row.released_at === null) blockers.add("retained_resource_lease");
      if (
        !uuid.safeParse(row.id).success ||
        !uuid.safeParse(row.job_id).success ||
        !Object.hasOwn(DEFAULT_POLICY.workloads, String(row.workload)) ||
        !["cpu", "disk", "net", "mixed"].includes(String(row.resource_class)) ||
        ![row.acquired_at, row.heartbeat_at, row.expires_at].every(
          (value) => timestamp.safeParse(value).success
        ) ||
        (row.released_at !== null && !timestamp.safeParse(row.released_at).success)
      )
        blockers.add("resource_lease_requires_review");
      try {
        const keys = z.array(z.string().min(1).max(8192)).parse(JSON.parse(String(row.keys)));
        const job = jobs.find((item) => item.id === row.job_id);
        const verifiedBlocker = job ? leaseBlocker(job.id) : null;
        if (job && verifiedBlocker) {
          if (
            typeof job.payload !== "string" ||
            (job.workload !== null &&
              (typeof job.workload !== "string" ||
                !Object.hasOwn(DEFAULT_POLICY.workloads, job.workload)))
          ) {
            blockers.add(verifiedBlocker);
          } else {
            const profile = governor.profileFor({
              type: String(job.type),
              payload: job.payload,
              workload: job.workload as WorkloadName | null,
            });
            const [acquired, heartbeat, expires, released, finished] = [
              row.acquired_at,
              row.heartbeat_at,
              row.expires_at,
              row.released_at,
              job.finished_at,
            ].map((value) => Date.parse(String(value)));
            if (
              !Number.isSafeInteger(row.execution_generation) ||
              Number(row.execution_generation) < 1 ||
              row.execution_generation !== job.execution_generation ||
              row.workload !== profile.workload ||
              row.resource_class !== profile.resourceClass ||
              !isDeepStrictEqual(keys, profile.keys) ||
              ![acquired, heartbeat, expires, released, finished].every(Number.isFinite) ||
              acquired! > heartbeat! ||
              heartbeat! >= expires! ||
              heartbeat! > released! ||
              acquired! > finished! ||
              expires! <= finished! ||
              released! < finished!
            )
              blockers.add(verifiedBlocker);
          }
        }
      } catch {
        blockers.add("resource_lease_requires_review");
      }
      facts.push({
        id: row.id,
        jobId: row.job_id,
        executionGeneration: row.execution_generation,
        workload: row.workload,
        resourceClass: row.resource_class,
        keys: row.keys,
        acquiredAt: row.acquired_at,
        heartbeatAt: row.heartbeat_at,
        expiresAt: row.expires_at,
        releasedAt: row.released_at,
      });
    }

    return {
      version: 1 as const,
      target,
      transferCount,
      derivationCount,
      jobCount,
      leaseCount,
      settled: blockers.size === 0,
      completeness: "partial" as const,
      blockers: [...blockers].sort(),
      revision: digest({ target, facts }),
    };
  };

  try {
    if (db.isTransaction) return await read(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(read);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : null;
    if (code && ["55P03", "40001", "40P01"].includes(code)) throw conflict();
    throw error;
  }
}

import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode, musicRenditionAcquisitionTargetSchema } from "@mediarr/contracts";
import {
  hasConsistentReadIsolation,
  isPostgresDb,
  sql,
  type Db,
  type StagedDerivationArtifactHoldsTable,
} from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import {
  completedStagedDerivationFromJournals,
  readBoundedImportJournal,
  retiredUnstartedDerivationFromJournal,
  type ImportJournalProof,
} from "@mediarr/storage";

const MAX_ROWS = 500;
const MAX_BYTES = 1_048_576;
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_staged_derivation_history_requires_d923a81d8c"), 409);
type Budget = { remainingRows: number; remainingBytes: number };
type Row = Parameters<typeof completedStagedDerivationFromJournals>[0] & Record<string, unknown>;
type Hold = StagedDerivationArtifactHoldsTable;
type StructuralWitness =
  | {
      derivationId: string;
      kind: "completed";
      proof: ReturnType<typeof completedStagedDerivationFromJournals>;
    }
  | {
      derivationId: string;
      kind: "retired-unstarted";
      proof: ReturnType<typeof retiredUnstartedDerivationFromJournal>;
    };

const derivationFields = [
  ["id", 256],
  ["kind", 64],
  ["resource_ref", 256],
  ["request_key", 256],
  ["source_file_asset_id", 36],
  ["active_source_file_asset_id", 36],
  ["derived_file_asset_id", 36],
  ["copy_plan_id", 256],
  ["placement_plan_id", 256],
  ["stage_path", 8192],
  ["target_path", 8192],
  ["placement_plan", 64000],
  ["intent", 262144],
  ["phase", 32],
  ["revision", 16],
  ["execution_job_id", 36],
  ["execution_owner", 256],
  ["execution_token", 256],
  ["execution_generation", 16],
  ["created_identity", 64000],
  ["copy_receipt", 262144],
  ["sealed_evidence", 262144],
  ["placement_receipt", 262144],
  ["retirement_evidence", 262144],
  ["error", 64000],
  ["created_at", 40],
  ["updated_at", 40],
  ["completed_at", 40],
] as const;
const holdFields = [
  ["derivation_id", 256],
  ["role", 16],
  ["path", 8192],
  ["normalized_path", 8192],
  ["device_id", 64],
  ["inode", 64],
] as const;
const planFields = [
  ["id", 256],
  ["status", 32],
  ["plan", 8000000],
  ["correlation_id", 256],
  ["created_at", 40],
  ["updated_at", 40],
  ["completed_at", 40],
  ["error", 64000],
] as const;
const operationFields = [
  ["id", 36],
  ["plan_id", 256],
  ["kind", 32],
  ["source_path", 32768],
  ["target_path", 32768],
  ["expected", 64000],
  ["state", 32],
  ["started_at", 40],
  ["finished_at", 40],
  ["error", 64000],
] as const;

function textBytes(db: Db, column: string) {
  const value = sql.ref(column);
  return isPostgresDb(db)
    ? sql`octet_length(cast(${value} as text))`
    : sql`length(cast(${value} as blob))`;
}

function bytesExpr(db: Db, fields: readonly (readonly [string, number])[]) {
  return sql.join(
    fields.map(([column]) => sql`coalesce(${textBytes(db, column)}, 0)`),
    sql` + `
  );
}

function safeExpr(db: Db, fields: readonly (readonly [string, number])[]) {
  return sql.join(
    fields.map(
      ([column, maximum]) =>
        sql`(${sql.ref(column)} is null or (${textBytes(db, column)} <= ${maximum} and ${isPostgresDb(db) ? sql`true` : sql`typeof(${sql.ref(column)}) in ('text', 'integer', 'null')`}))`
    ),
    sql` and `
  );
}

async function read(
  db: Db,
  target: ReturnType<typeof musicRenditionAcquisitionTargetSchema.parse>,
  inputBudget: Budget
) {
  if (
    !Number.isSafeInteger(inputBudget.remainingRows) ||
    inputBudget.remainingRows < 0 ||
    inputBudget.remainingRows > MAX_ROWS ||
    !Number.isSafeInteger(inputBudget.remainingBytes) ||
    inputBudget.remainingBytes < 0 ||
    inputBudget.remainingBytes > MAX_BYTES
  )
    throw conflict();

  const admitted = hasMusicRepresentationWriteAdmission(db, target.representationId);
  if (!admitted && !(await hasConsistentReadIsolation(db))) throw conflict();
  const scope = sql`resource_ref = ${`album:${target.albumIdentityId}`} or resource_ref = ${`music-rendition:${target.representationId}`}`;
  const postgres = isPostgresDb(db);

  if (postgres && admitted) {
    try {
      let remainingLocks = inputBudget.remainingRows;
      const locked = async (query: ReturnType<typeof sql>) => {
        const count = (await query.execute(db)).rows.length;
        if (count > remainingLocks) throw conflict();
        remainingLocks -= count;
      };
      await locked(
        sql`select 1 as locked from staged_derivations where ${scope} order by id limit ${remainingLocks + 1} for update nowait`
      );
      await locked(
        sql`select 1 as locked from staged_derivation_artifact_holds where derivation_id in (select id from staged_derivations where ${scope}) order by derivation_id, role limit ${remainingLocks + 1} for update nowait`
      );
      await locked(
        sql`select 1 as locked from import_plans where id in (select copy_plan_id from staged_derivations where ${scope} union select placement_plan_id from staged_derivations where ${scope} and placement_plan_id is not null) order by id limit ${remainingLocks + 1} for update nowait`
      );
      await locked(
        sql`select 1 as locked from file_operations where plan_id in (select copy_plan_id from staged_derivations where ${scope} union select placement_plan_id from staged_derivations where ${scope} and placement_plan_id is not null) order by id limit ${remainingLocks + 1} for update nowait`
      );
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (["55P03", "40001", "40P01"].includes(code)) throw conflict();
      throw error;
    }
  }

  const summary = async (
    table:
      | "staged_derivations"
      | "staged_derivation_artifact_holds"
      | "import_plans"
      | "file_operations",
    fields: readonly (readonly [string, number])[],
    where: ReturnType<typeof sql>
  ) => {
    const result = await sql<{
      count: number | string;
      bytes: number | string;
      safe: number;
    }>`select count(*) as count, coalesce(sum(${bytesExpr(db, fields)}), 0) as bytes, coalesce(min(case when ${safeExpr(db, fields)} then 1 else 0 end), 1) as safe from ${sql.table(table)} where ${where}`.execute(
      db
    );
    const count = Number(result.rows[0]?.count);
    const bytes = Number(result.rows[0]?.bytes);
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      result.rows[0]?.safe !== 1
    )
      throw conflict();
    return { count, bytes };
  };

  const planScope = sql`id in (select copy_plan_id from staged_derivations where ${scope} union select placement_plan_id from staged_derivations where ${scope} and placement_plan_id is not null)`;
  const derivationsPreflight = await summary("staged_derivations", derivationFields, scope);
  const holdsPreflight = await summary(
    "staged_derivation_artifact_holds",
    holdFields,
    sql`derivation_id in (select id from staged_derivations where ${scope})`
  );
  const plansPreflight = await summary("import_plans", planFields, planScope);
  const operationsPreflight = await summary(
    "file_operations",
    operationFields,
    sql`plan_id in (select ${sql.ref("id")} from import_plans where ${planScope})`
  );
  const totalRows =
    derivationsPreflight.count +
    holdsPreflight.count +
    plansPreflight.count +
    operationsPreflight.count;
  const fixedBytes = derivationsPreflight.bytes + holdsPreflight.bytes;
  const totalBytes = fixedBytes + plansPreflight.bytes + operationsPreflight.bytes;
  if (
    !Number.isSafeInteger(totalRows) ||
    totalRows > inputBudget.remainingRows ||
    !Number.isSafeInteger(totalBytes) ||
    totalBytes > inputBudget.remainingBytes
  )
    throw conflict();

  const hydrate = async <T extends Record<string, unknown>>(
    table: "staged_derivations" | "staged_derivation_artifact_holds",
    fields: readonly (readonly [string, number])[],
    where: ReturnType<typeof sql>,
    expectedCount: number,
    expectedBytes: number
  ): Promise<T[]> => {
    const within = sql`count(*) over () = ${expectedCount} and sum(${bytesExpr(db, fields)}) over () = ${expectedBytes}`;
    const columns = fields.map(
      ([column, maximum]) =>
        sql`case when ${within} and ${safeExpr(db, [[column, maximum]])} then ${sql.ref(column)} else null end as ${sql.id(column)}`
    );
    const rows =
      await sql<T>`select ${sql.join(columns)}, case when ${within} and ${safeExpr(db, fields)} then 1 else 0 end as bounded from ${sql.table(table)} where ${where} order by ${sql.ref(fields[0]![0])} limit ${expectedCount + 1}`.execute(
        db
      );
    if (rows.rows.length !== expectedCount || rows.rows.some((row) => row.bounded !== 1))
      throw conflict();
    return rows.rows;
  };

  const derivations = await hydrate<Row>(
    "staged_derivations",
    derivationFields,
    scope,
    derivationsPreflight.count,
    derivationsPreflight.bytes
  );
  const holds = await hydrate<Hold & Record<string, unknown>>(
    "staged_derivation_artifact_holds",
    holdFields,
    sql`derivation_id in (select id from staged_derivations where ${scope})`,
    holdsPreflight.count,
    holdsPreflight.bytes
  );
  const readBudget = { remainingBytes: inputBudget.remainingBytes - fixedBytes };
  const planIds = [
    ...new Set(
      derivations
        .flatMap((row) => [row.copy_plan_id, row.placement_plan_id])
        .filter((id): id is string => typeof id === "string")
    ),
  ];
  const journals = new Map<string, ImportJournalProof>();
  for (const planId of planIds) {
    try {
      journals.set(planId, await readBoundedImportJournal(db, planId, undefined, readBudget));
    } catch {
      throw conflict();
    }
  }

  const holdGroups = new Map<string, Hold[]>();
  for (const hold of holds)
    holdGroups.set(hold.derivation_id, [...(holdGroups.get(hold.derivation_id) ?? []), hold]);
  const witnesses: StructuralWitness[] = [];
  const outcomes: { id: unknown; phase: unknown; accepted: boolean }[] = [];
  for (const row of derivations) {
    let witness: (typeof witnesses)[number] | undefined;
    try {
      if (row.phase === "completed" && row.placement_plan_id) {
        if ((holdGroups.get(row.id) ?? []).length) throw conflict();
        const copy = journals.get(row.copy_plan_id);
        const placement = journals.get(row.placement_plan_id);
        if (!copy || !placement) throw conflict();
        witness = {
          derivationId: row.id,
          kind: "completed",
          proof: completedStagedDerivationFromJournals(row, copy, placement),
        };
      } else if (row.phase === "cancelled") {
        const copy = journals.get(row.copy_plan_id);
        if (!copy) throw conflict();
        witness = {
          derivationId: row.id,
          kind: "retired-unstarted",
          proof: retiredUnstartedDerivationFromJournal(row, copy, holdGroups.get(row.id) ?? []),
        };
      }
    } catch {
      witness = undefined;
    }
    if (witness) witnesses.push(witness);
    outcomes.push({ id: row.id, phase: row.phase, accepted: Boolean(witness) });
  }

  const journalFacts = [...journals.entries()].sort(([a], [b]) => a.localeCompare(b));
  const facts = {
    target,
    derivations,
    holds: [...holds].sort((a, b) =>
      `${a.derivation_id}:${a.role}`.localeCompare(`${b.derivation_id}:${b.role}`)
    ),
    journals: journalFacts,
    outcomes,
  };
  const consumed = { rows: totalRows, bytes: totalBytes };
  return {
    version: 1 as const,
    witnesses,
    outcomes,
    revision: createHash("sha256").update(JSON.stringify(facts)).digest("hex"),
    consumed,
  };
}

/** Historical structural proofs only; this result grants no current, codec, save, or effect authority. */
export async function inspectMusicRenditionDesiredStagedHistory(
  db: Db,
  input: unknown,
  budget: Budget
) {
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_staged_history_target_7f491b2d22"), 400);
  const work = (trx: Db) => read(trx, parsed.data, budget);
  try {
    if (db.isTransaction) return await work(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(work);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (["55P03", "40001", "40P01"].includes(code)) throw conflict();
    throw error;
  }
}

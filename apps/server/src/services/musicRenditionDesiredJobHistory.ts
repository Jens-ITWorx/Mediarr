import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { AppError, ErrorCode, musicRenditionAcquisitionTargetSchema } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";

const conflict = () => new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_job_history_requires_review_bb5ad37ef5"), 409);
const fields = [
  ["id", 36],
  ["type", 256],
  ["status", 16],
  ["resource_ref", 1024],
  ["idempotency_key", 1024],
  ["payload", 262144],
  ["result", 262144],
  ["error", 16384],
  ["lease_expires_at", 24],
  ["worker_id", 256],
  ["queued_at", 24],
  ["started_at", 24],
  ["finished_at", 24],
  ["correlation_id", 256],
  ["parent_job_id", 36],
] as const;
type Job = Record<(typeof fields)[number][0], string | null> & {
  cancel_requested: number;
  execution_generation: number;
  attempt: number;
  payload_valid: number;
  result_valid: number;
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = musicRenditionAcquisitionTargetSchema.shape.representationId;
const timestamp = (value: string | null) =>
  value !== null && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

/** Job facts only, not complete material/journal readiness or authority to change settings. */
export async function inspectMusicRenditionDesiredJobHistory(db: Db, input: unknown) {
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(input);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_job_history_target_21ccdfd20f"), 400);
  const target = parsed.data;
  const read = async (connection: Db) => {
    const admitted = hasMusicRepresentationWriteAdmission(connection, target.representationId);
    if (!admitted && !(await hasConsistentReadIsolation(connection))) throw conflict();
    const present = await connection
      .selectFrom("music_representations as r")
      .innerJoin("album_editions as e", "e.id", "r.edition_id")
      .select("r.id")
      .where("r.id", "=", target.representationId)
      .where("r.edition_id", "=", target.editionId)
      .where("e.album_group_identity_id", "=", target.albumIdentityId)
      .where("r.status", "=", "prepared")
      .executeTakeFirst();
    if (!present) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_representation_not_found_d72e7a2818"), 404);
    const postgres = isPostgresDb(connection);
    const tokens = Object.values(target).map((value) => value.toLowerCase());
    const witnesses = sql.join(
      tokens.map((token) =>
        postgres
          ? sql`lower(witness.item #>> '{}') like ${`%${token}%`}`
          : sql`lower(cast(witness.atom as text)) like ${`%${token}%`} or lower(cast(witness.key as text)) like ${`%${token}%`}`
      ),
      sql` or `
    );
    const bytes = (column: string) =>
      postgres
        ? sql`octet_length(${sql.ref(column)})`
        : sql`length(cast(${sql.ref(column)} as blob))`;
    const validJson = (column: string) => {
      const ref = sql.ref(column);
      return postgres
        ? sql`case when ${ref} is null then true when ${bytes(column)} > 262144 then false else ${ref} is json with unique keys end`
        : sql`case when ${ref} is null then true when typeof(${ref}) != 'text' or ${bytes(column)} > 262144 then false when json_valid(${ref}) then not exists (select 1 from json_tree(${ref}) as members where members.key is not null group by members.parent, members.key having count(*) > 1) else false end`;
    };
    const jsonScope = (column: string) => {
      const ref = sql.ref(column);
      // Opaque scope must not be silently treated as an unrelated job.
      return postgres
        ? sql`case when ${ref} is null then false when ${bytes(column)} > 262144 then true when ${validJson(column)} then exists (select 1 from jsonb_path_query(jsonb_build_array(cast(${ref} as jsonb)), 'strict $.**') as witness(item) where ${witnesses}) else true end`
        : sql`case when ${ref} is null then false when typeof(${ref}) != 'text' or ${bytes(column)} > 262144 then true when ${validJson(column)} then exists (select 1 from json_tree(${ref}) as witness where ${witnesses}) else true end`;
    };
    const direct = ["resource_ref", "idempotency_key"].flatMap((column) =>
      tokens.map((token) => sql`lower(cast(${sql.ref(column)} as text)) like ${`%${token}%`}`)
    );
    const scope = sql`(${sql.join([...direct, jsonScope("payload"), jsonScope("result")], sql` or `)})`;
    const textSafe = (column: string, maximum: number) => {
      const ref = sql.ref(column);
      const storage = postgres ? sql`true` : sql`typeof(${ref}) in ('text', 'null')`;
      return sql`(${storage} and coalesce(${bytes(column)}, 0) <= ${maximum})`;
    };
    const numericColumns = ["cancel_requested", "execution_generation", "attempt"] as const;
    const numericSafe = (column: string) => {
      const ref = sql.ref(column);
      const storage = postgres ? sql`true` : sql`typeof(${ref}) = 'integer'`;
      return sql`(${storage} and ${ref} >= 0 and ${ref} <= 9007199254740991)`;
    };
    const safe = sql.join(
      [
        ...fields.map(([column, maximum]) => textSafe(column, maximum)),
        ...numericColumns.map(numericSafe),
      ],
      sql` and `
    );
    const totalBytes = sql.join(
      fields.map(([column]) => sql`coalesce(${bytes(column)}, 0)`),
      sql` + `
    );
    const budget = await sql<{
      count: number | string;
      bytes: number | string;
      safe: number;
    }>`select count(*) as count, coalesce(sum(${totalBytes}), 0) as bytes, coalesce(min(case when ${safe} then 1 else 0 end), 1) as safe from jobs where ${scope}`.execute(
      connection
    );
    const count = Number(budget.rows[0]?.count),
      size = Number(budget.rows[0]?.bytes);
    if (
      !Number.isSafeInteger(count) ||
      count > 500 ||
      count < 0 ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > 1048576 ||
      budget.rows[0]?.safe !== 1
    )
      throw conflict();
    let lockedIds: (string | null)[] | undefined;
    if (postgres && admitted) {
      const locked = await sql<{
        id: string | null;
      }>`select case when ${textSafe("id", 36)} then id else null end as id from jobs where ${scope} order by id limit 501 for share nowait`.execute(
        connection
      );
      lockedIds = locked.rows.map((row) => row.id);
      if (lockedIds.length !== count || lockedIds.some((id) => id === null)) throw conflict();
    }
    // The projection independently bounds an RC race after preflight, before any payload is hydrated.
    const windowBudget = sql`count(*) over () <= 500 and sum(${totalBytes}) over () <= 1048576`;
    const projected = [
      ...fields.map(
        ([column, maximum]) =>
          sql`case when ${textSafe(column, maximum)} and ${windowBudget} then ${sql.ref(column)} else null end as ${sql.id(column)}`
      ),
      ...numericColumns.map(
        (column) =>
          sql`case when ${numericSafe(column)} and ${windowBudget} then ${sql.ref(column)} else null end as ${sql.id(column)}`
      ),
    ];
    const rows = await sql<
      Job & { bounded: number }
    >`select ${sql.join(projected)}, case when ${safe} and ${windowBudget} then 1 else 0 end as bounded, case when ${validJson("payload")} then 1 else 0 end as payload_valid, case when ${validJson("result")} then 1 else 0 end as result_valid from jobs where ${scope} order by id limit 501`.execute(
      connection
    );
    if (
      rows.rows.length !== count ||
      rows.rows.length > 500 ||
      rows.rows.some((row) => row.bounded !== 1)
    )
      throw conflict();
    if (lockedIds && rows.rows.some((row, index) => row.id !== lockedIds[index])) throw conflict();
    const blockers = new Set<string>();
    for (const row of rows.rows) {
      if (
        !row.id ||
        !row.type ||
        !row.payload ||
        !["queued", "running", "succeeded", "failed", "cancelled"].includes(row.status ?? "") ||
        ![0, 1].includes(row.cancel_requested) ||
        !Number.isSafeInteger(row.execution_generation) ||
        row.execution_generation < 0 ||
        !Number.isSafeInteger(row.attempt) ||
        row.attempt < 0
      )
        throw conflict();
      if (["queued", "running"].includes(row.status!)) blockers.add("active_jobs");
      if (row.lease_expires_at !== null) blockers.add("retained_job_lease");
      if (row.payload_valid !== 1 || row.result_valid !== 1)
        blockers.add("job_history_requires_review");
      if (
        !uuid.safeParse(row.id).success ||
        (row.parent_job_id !== null && !uuid.safeParse(row.parent_job_id).success) ||
        !timestamp(row.queued_at) ||
        (row.started_at !== null && !timestamp(row.started_at)) ||
        (!["queued", "running"].includes(row.status!) && !timestamp(row.finished_at))
      )
        blockers.add("job_history_requires_review");
      try {
        const payload: unknown = JSON.parse(row.payload);
        if (!payload || typeof payload !== "object" || Array.isArray(payload))
          blockers.add("job_history_requires_review");
        if (row.result !== null) JSON.parse(row.result);
      } catch {
        blockers.add("job_history_requires_review");
      }
    }
    return {
      version: 1 as const,
      target,
      jobCount: count,
      settled: blockers.size === 0,
      blockers: [...blockers].sort(),
      revision: digest({ target, jobs: rows.rows }),
    };
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  try {
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(read);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : null;
    if (code && ["55P03", "40001", "40P01"].includes(code)) throw conflict();
    throw error;
  }
}

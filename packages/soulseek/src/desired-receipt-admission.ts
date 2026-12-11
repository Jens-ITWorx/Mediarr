import { lstat } from "node:fs/promises";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  RemotePathMapper,
  readCompletedImportReceipt,
  sourceContentSnapshot,
  verifyTargetContainment,
  type ImportPlan,
  type TargetContainmentEvidence,
} from "@mediarr/storage";
import { SoulseekMusicImport } from "./import.js";
import { readMusicImportIntent } from "./fulfillment.js";
import { readMusicImportJournal } from "./journal.js";
import { readDesiredRenditionImportTransfer } from "./rendition-fulfillment.js";

type Plugin = Parameters<Db["withPlugin"]>[0];
type QueryNode = Parameters<Plugin["transformQuery"]>[0]["node"];
type QueryId = Parameters<Plugin["transformQuery"]>[0]["queryId"];
declare const admissionBrand: unique symbol;
export type DesiredReceiptAdmission = Readonly<{ [admissionBrand]: true }>;

const MAX_QUERIES = 256;
const MAX_ROWS = 10_001;
const MAX_ROW_BYTES = 1_048_576;
const MAX_BYTES = 16 * MAX_ROW_BYTES;
// Retained ASTs and duplicate observations have a separate bound from hydrated SQL results.
const MAX_RETAINED_BYTES = 64 * MAX_ROW_BYTES;
const MAX_SQL_BYTES = 1_048_576;
const MAX_PARAMETERS = 16_000;
export const MAX_DESIRED_RECEIPT_ADMISSIONS = 500;
const safeFunctions = new Set(["length", "octet_length", "coalesce", "cast", "count", "sum"]);
const forbiddenWords = new Set([
  "insert",
  "update",
  "delete",
  "merge",
  "with",
  "into",
  "returning",
  "for",
  "lock",
  "create",
  "alter",
  "drop",
  "truncate",
  "grant",
  "revoke",
  "copy",
  "call",
  "do",
  "set",
  "reset",
  "show",
  "pragma",
  "attach",
  "detach",
  "vacuum",
  "explain",
  "begin",
  "commit",
  "rollback",
  "savepoint",
  "release",
  "union",
  "intersect",
  "except",
]);
const allowedNodes = new Set([
  "SelectQueryNode",
  "RawNode",
  "FromNode",
  "TableNode",
  "SchemableIdentifierNode",
  "IdentifierNode",
  "SelectionNode",
  "SelectAllNode",
  "ColumnNode",
  "ReferenceNode",
  "AliasNode",
  "WhereNode",
  "BinaryOperationNode",
  "OperatorNode",
  "ValueNode",
  "ValueListNode",
  "PrimitiveValueListNode",
  "AndNode",
  "OrNode",
  "ParensNode",
  "JoinNode",
  "OnNode",
  "OrderByNode",
  "OrderByItemNode",
  "LimitNode",
]);

function refuse(): never {
  throw new Error("Desired receipt admission proof is unavailable or unsupported");
}

// This is a deliberately small read-SQL vocabulary, not a general SQL parser. Unknown
// syntax and functions fail closed before execution, including within RawNode SELECTs.
function assertReadSql(query: string) {
  const tokens: string[] = [];
  const lexer =
    /\s+|'(?:''|[^'])*'|"(?:""|[^"])*"|\$\d+|\?|[a-z_][a-z_0-9]*|\d+(?:\.\d+)?|[(),.*+=<>!\-]/giy;
  let at = 0;
  while (at < query.length) {
    lexer.lastIndex = at;
    const match = lexer.exec(query);
    if (!match || query.startsWith("--", at)) refuse();
    at = lexer.lastIndex;
    if (match[0].trim()) tokens.push(match[0]);
  }
  if (tokens[0]?.toLowerCase() !== "select") refuse();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!.toLowerCase();
    if (forbiddenWords.has(token)) refuse();
    if (/^[a-z_"]/i.test(token) && tokens[i + 1] === "(") {
      if (
        ![
          "in",
          "exists",
          "from",
          "and",
          "or",
          "select",
          "where",
          "when",
          "not",
          "then",
          "else",
        ].includes(token) &&
        !safeFunctions.has(token)
      )
        refuse();
    }
    if (token === "cast") {
      let depth = 0,
        typeChecked = false;
      for (let j = i + 1; j < tokens.length; j++) {
        if (tokens[j] === "(") depth++;
        if (tokens[j] === ")" && --depth === 0) break;
        if (depth === 1 && tokens[j]?.toLowerCase() === "as") {
          if (
            !["integer", "bigint", "text", "blob"].includes(tokens[j + 1]?.toLowerCase() ?? "") ||
            tokens[j + 2] !== ")"
          )
            refuse();
          typeChecked = true;
        }
      }
      if (!typeChecked) refuse();
    }
  }
}

function assertTree(value: unknown, budget = { nodes: 0 }, depth = 0): void {
  if (depth > 80 || ++budget.nodes > 40_000) refuse();
  if (Array.isArray(value)) {
    for (const child of value) assertTree(child, budget, depth + 1);
  } else if (value && typeof value === "object") {
    const node = value as Record<string, unknown>;
    if (typeof node.kind !== "string" || !allowedNodes.has(node.kind)) refuse();
    if (node.kind === "ValueNode") {
      scalar(node.value);
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (key !== "kind") assertTree(child, budget, depth + 1);
    }
  } else if (
    value !== undefined &&
    value !== null &&
    !["string", "number", "boolean"].includes(typeof value)
  )
    refuse();
}

function scalar(value: unknown): string | number | boolean | null {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Math.abs(value) <= Number.MAX_SAFE_INTEGER
  )
    return value;
  return refuse();
}

type ReadQuery = { node: QueryNode; key: string; parameterBytes: number };
type Observation = ReadQuery & { columns: string[]; rows: string[] };
type Physical = {
  file: string;
  containment: TargetContainmentEvidence;
  snapshot: Awaited<ReturnType<typeof sourceContentSnapshot>>;
};
type Witness = {
  adapter: ReturnType<Db["getExecutor"]>["adapter"];
  observations: readonly Observation[];
  physical: Physical;
  retainedBytes: number;
};
const witnesses = new WeakMap<DesiredReceiptAdmission, Witness>();

function observe(db: Db) {
  const pending = new WeakMap<QueryId, ReadQuery>();
  const observations: Observation[] = [];
  let count = 0,
    bytes = 0,
    failed = false;
  const guard = <T>(read: () => T): T => {
    try {
      return read();
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  const plugin: Plugin = {
    transformQuery({ node, queryId }) {
      return guard(() => {
        // The kernel must still check its real transaction isolation. SHOW is not data evidence.
        if (
          node.kind === "RawNode" &&
          node.parameters.length === 0 &&
          node.sqlFragments.length === 1 &&
          node.sqlFragments[0] === "show transaction_isolation"
        )
          return node;
        if (++count > MAX_QUERIES || !["SelectQueryNode", "RawNode"].includes(node.kind)) refuse();
        assertTree(node);
        const compiled = db.getExecutor().compileQuery(node, queryId);
        if (
          Buffer.byteLength(compiled.sql) > MAX_SQL_BYTES ||
          compiled.parameters.length > MAX_PARAMETERS
        )
          refuse();
        const parameterBytes = compiled.parameters.reduce<number>(
          (total, value) => total + Buffer.byteLength(JSON.stringify(scalar(value))),
          0
        );
        if (parameterBytes > MAX_BYTES) refuse();
        assertReadSql(compiled.sql);
        const key = JSON.stringify([compiled.sql, compiled.parameters]);
        bytes += Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(node));
        if (bytes > MAX_BYTES) refuse();
        const saved = structuredClone(node);
        pending.set(queryId, {
          node: saved,
          key,
          parameterBytes,
        });
        return saved;
      });
    },
    async transformResult({ queryId, result }) {
      return guard(() => {
        const read = pending.get(queryId);
        if (!read) return result;
        pending.delete(queryId);
        if (result.rows.length > MAX_ROWS) refuse();
        const columns = Object.keys(result.rows[0] ?? {}).sort();
        if (columns.length > 64 || columns.some((column) => !/^[a-z_][a-z_0-9]*$/i.test(column)))
          refuse();
        bytes += Buffer.byteLength(JSON.stringify(columns));
        if (bytes > MAX_BYTES) refuse();
        const rows = result.rows
          .map((row) => {
            if (JSON.stringify(Object.keys(row).sort()) !== JSON.stringify(columns)) refuse();
            const encoded = JSON.stringify(columns.map((key) => scalar(row[key])));
            if (Buffer.byteLength(encoded) > MAX_ROW_BYTES) refuse();
            bytes += Buffer.byteLength(encoded);
            if (bytes > MAX_BYTES) refuse();
            return encoded;
          })
          .sort();
        observations.push({ ...read, columns, rows });
        return result;
      });
    },
  };
  return {
    db: db.withPlugin(plugin),
    observations,
    valid: () => !failed && count === observations.length,
    retainedBytes: () => bytes,
  };
}

function deduplicate(batch: readonly Witness[]): Observation[] {
  const unique = new Map<string, Observation>();
  let parameterBytes = 0;
  for (const witness of batch) {
    for (const observation of witness.observations) {
      const previous = unique.get(observation.key);
      if (previous) {
        // Different expectations for the same read cannot hold in any common snapshot.
        if (
          previous.columns.length !== observation.columns.length ||
          previous.columns.some((column, index) => column !== observation.columns[index]) ||
          previous.rows.length !== observation.rows.length ||
          previous.rows.some((row, index) => row !== observation.rows[index])
        )
          refuse();
      } else {
        parameterBytes += observation.parameterBytes;
        if (parameterBytes > MAX_BYTES) refuse();
        unique.set(observation.key, observation);
      }
    }
  }
  return [...unique.values()];
}

function compileWitness(db: Db, observations: readonly Observation[]) {
  if (!observations.length) refuse();
  const pg = isPostgresDb(db);
  let sqlBytes = 0,
    parameters = 0,
    payloadBytes = 0;
  const parts = observations.map(({ node, columns, rows }, index) => {
    const values = columns.map((column) => sql.ref(`admission_row.${column}`));
    const rowBytes = values.length
      ? sql.join(
          values.map((value) =>
            pg
              ? sql`octet_length(coalesce(cast(${value} as text), ''))`
              : sql`length(cast(coalesce(cast(${value} as text), '') as blob))`
          ),
          sql` + `
        )
      : sql`0`;
    const row = pg
      ? sql`json_build_array(${sql.join(values)})`
      : sql`json_array(${sql.join(values)})`;
    const boundedRow = sql`case when ${rowBytes} <= ${sql.lit(MAX_ROW_BYTES)} then ${row} else null end`;
    const aggregate = pg
      ? sql`coalesce(cast(json_agg(${boundedRow}) as text), '[]')`
      : sql`json_group_array(${boundedRow})`;
    const expectedBytes = rows.reduce((total, row) => total + Buffer.byteLength(row), 0);
    const sourceName = sql.id(`admission_source_${index}`);
    const cte = sql`${sourceName} as materialized (
      select * from (${{ toOperationNode: () => node }}) as admission_source
      limit ${sql.lit(rows.length + 1)})`;
    const source = sql`${sourceName} as admission_row`;
    // Materialize each bounded read once in the common statement snapshot. Preflight
    // cardinality and raw bytes before aggregating JSON; count+1 detects growth.
    const payloadLimit = Math.min(
      MAX_BYTES,
      expectedBytes + rows.length * (columns.length + 2) * 2 + 32
    );
    payloadBytes += payloadLimit;
    if (payloadBytes > MAX_BYTES) refuse();
    const part = sql`select ${sql.lit(index)} as ordinal,
      case when ${pg ? sql`octet_length(payload)` : sql`length(cast(payload as blob))`} <= ${sql.lit(payloadLimit)} then payload else null end as payload
      from (with ${cte} select case when
        (select count(*) = ${sql.lit(rows.length)} and coalesce(sum(${rowBytes}), 0) <= ${sql.lit(expectedBytes)} from ${source})
        then (select ${aggregate} from ${source}) else null end as payload) as admission_group`;
    // Bound construction incrementally as well as the final compiled statement.
    const fragment = part.compile(db.withoutPlugins());
    sqlBytes += Buffer.byteLength(fragment.sql);
    parameters += fragment.parameters.length;
    if (sqlBytes > MAX_SQL_BYTES * 4 || parameters > MAX_PARAMETERS) refuse();
    return part;
  });
  // SQLite limits arms of each compound SELECT, not the entire statement. Nest small
  // groups without executing separate statements or losing a common RC snapshot.
  const groups: ReturnType<typeof sql>[] = [];
  for (let index = 0; index < parts.length; index += 200) {
    groups.push(
      sql`select * from (${sql.join(parts.slice(index, index + 200), sql` union all `)}) as admission_rows`
    );
  }
  // Keep each source local to its observation: global WITH scope amplified native
  // SQLite preparation memory for large receipt batches.
  // These remain arms of one statement with one common connection/snapshot.
  const statement = sql`${sql.join(groups, sql` union all `)}`;
  const query = statement.compile(db.withoutPlugins());
  if (Buffer.byteLength(query.sql) > MAX_SQL_BYTES * 4 || query.parameters.length > MAX_PARAMETERS)
    refuse();
  return query;
}

async function compare(db: Db, batch: readonly Witness[]): Promise<boolean> {
  // Only replay already transformed, validated SQL. Do not invoke application plugins again.
  // withoutPlugins preserves this connection/transaction, including its uncommitted changes.
  const observations = deduplicate(batch);
  const query = compileWitness(db, observations);
  const result = await db.withoutPlugins().executeQuery(query);
  if (result.rows.length !== observations.length) return false;
  const seen = new Set<number>();
  let bytes = 0;
  for (const raw of result.rows) {
    const row = raw as { ordinal: number; payload: string | null };
    const observation = observations[row.ordinal];
    if (
      !Number.isSafeInteger(row.ordinal) ||
      !observation ||
      seen.has(row.ordinal) ||
      typeof row.payload !== "string"
    )
      return false;
    seen.add(row.ordinal);
    bytes += Buffer.byteLength(row.payload);
    if (bytes > MAX_BYTES) return false;
    const rows: unknown = JSON.parse(row.payload);
    if (
      !Array.isArray(rows) ||
      rows.length > MAX_ROWS ||
      rows.some((value) => !Array.isArray(value))
    )
      return false;
    const canonical = rows.map((value: unknown[]) => JSON.stringify(value.map(scalar))).sort();
    if (JSON.stringify(canonical) !== JSON.stringify(observation.rows)) return false;
  }
  return true;
}

async function stable({ file, containment, snapshot }: Physical): Promise<boolean> {
  if (!(await verifyTargetContainment(containment))) return false;
  const current = await lstat(file, { bigint: true });
  return (
    current.isFile() &&
    String(current.dev) === snapshot.identity.deviceId &&
    String(current.ino) === snapshot.identity.inode &&
    Number(current.size) === snapshot.identity.sizeBytes &&
    String(current.mtimeNs) === snapshot.mtimeNs &&
    String(current.ctimeNs) === snapshot.ctimeNs
  );
}

/** Process-local original-receipt evidence only. Null means unsupported, unproven or over budget. */
export async function captureDesiredReceiptAdmission(
  db: Db,
  transferId: string
): Promise<DesiredReceiptAdmission | null> {
  try {
    if (
      typeof transferId !== "string" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(transferId)
    )
      return null;
    const capture = async (trx: Db) => {
      if (!(await hasConsistentReadIsolation(trx))) return null;
      const observed = observe(trx);
      const connection = observed.db;
      const { envelope } = await readDesiredRenditionImportTransfer(connection, transferId);
      const importer = new SoulseekMusicImport(connection, {
        musicLibraryRoot: envelope.desiredBinding.root.path,
        pathMapper: new RemotePathMapper([]),
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
      });
      const proof = await importer.reconcileDesiredRenditionTransfer({ transferId });
      if (
        proof.status !== "imported" ||
        proof.fulfilled.length !== 1 ||
        proof.fulfilled[0]!.trackId !== envelope.trackId
      )
        return null;
      const intents = await connection
        .selectFrom("music_import_fulfillments")
        .select("plan_id")
        .where("transfer_id", "=", transferId)
        .limit(2)
        .execute();
      if (intents.length !== 1) return null;
      const intent = await readMusicImportIntent(connection, intents[0]!.plan_id, transferId);
      const payload = JSON.parse(intent.payload) as { containment: TargetContainmentEvidence };
      const journal = await readMusicImportJournal(connection, intent.plan_id);
      const receipt = await readCompletedImportReceipt(
        connection,
        JSON.parse(journal.journal.plan) as ImportPlan
      );
      const file = proof.fulfilled[0]!.file;
      const snapshot = await sourceContentSnapshot(file, {
        deviceId: receipt.deviceId,
        inode: receipt.inode,
        type: "file",
        sizeBytes: receipt.sizeBytes,
      });
      if (snapshot.sha256 !== receipt.sha256) return null;
      if (!observed.valid()) return null;
      const witness: Witness = {
        adapter: db.getExecutor().adapter,
        observations: observed.observations,
        physical: { file, containment: payload.containment, snapshot },
        retainedBytes:
          observed.retainedBytes() +
          Buffer.byteLength(JSON.stringify({ file, containment: payload.containment, snapshot })),
      };
      if (
        witness.retainedBytes > MAX_BYTES ||
        !(await compare(trx, [witness])) ||
        !(await stable(witness.physical))
      )
        return null;
      const token = Object.freeze({}) as DesiredReceiptAdmission;
      witnesses.set(token, witness);
      return token;
    };
    if (db.isTransaction) return await capture(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(capture);
  } catch {
    return null;
  }
}

/** Pure admission budget, usable after each capture before retaining the next witness. */
export function withinDesiredReceiptAdmissionBudget(
  proofs: readonly DesiredReceiptAdmission[]
): boolean {
  if (
    !Array.isArray(proofs) ||
    proofs.length > MAX_DESIRED_RECEIPT_ADMISSIONS ||
    new Set(proofs).size !== proofs.length
  )
    return false;
  let bytes = 0;
  for (const proof of proofs) {
    const witness = witnesses.get(proof);
    if (!witness) return false;
    bytes += witness.retainedBytes;
    if (bytes > MAX_RETAINED_BYTES) return false;
  }
  return true;
}

/** Exactly one SQL snapshot plus physical stability checks; no authority callbacks or writes. */
export async function verifyDesiredReceiptAdmission(
  db: Db,
  proof: DesiredReceiptAdmission
): Promise<boolean> {
  return verifyDesiredReceiptAdmissions(db, [proof]);
}

/** One common statement snapshot for the complete history set supplied by the fenced caller. */
export async function verifyDesiredReceiptAdmissions(
  db: Db,
  proofs: readonly DesiredReceiptAdmission[]
): Promise<boolean> {
  try {
    if (!withinDesiredReceiptAdmissionBudget(proofs)) return false;
    const batch: Witness[] = [];
    for (const proof of proofs) {
      const witness = witnesses.get(proof);
      if (!witness || witness.adapter !== db.getExecutor().adapter) return false;
      batch.push(witness);
    }
    if (!batch.length) return true;
    if (!(await compare(db, batch))) return false;
    for (const witness of batch) if (!(await stable(witness.physical))) return false;
    return true;
  } catch {
    return false;
  }
}

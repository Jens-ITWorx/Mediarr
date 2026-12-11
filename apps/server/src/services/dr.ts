import { createHash } from "node:crypto";
import type { Db } from "@mediarr/database";
import { migrations, sql } from "@mediarr/database";

/**
 * Dialect-agnostic disaster recovery (R19). SQLite backups use VACUUM INTO (a physical snapshot),
 * but PostgreSQL deployments need a proven, portable DR path that does not depend on pg_dump being
 * present in the container. This is a LOGICAL archive: every user table is exported to JSON and can
 * be restored into a freshly-migrated, empty database of EITHER dialect. Restore runs in one
 * transaction with foreign-key enforcement deferred for the load, so table/insert order is
 * irrelevant, and re-enabled at commit so a violating archive still fails closed.
 *
 * JSON/blob columns are stored as TEXT and booleans as 0/1 integers on both dialects (the dual-
 * dialect schema keeps them portable), so archived values are plain JSON scalars that re-insert
 * cleanly across dialects.
 */

export type DrDialect = "sqlite" | "postgres";

const SYSTEM_TABLES = new Set(["kysely_migration", "kysely_migration_lock"]);

export interface DrArchive {
  schemaVersion: string;
  createdAt: string;
  dialect: DrDialect;
  /** table name → all rows (order-independent; restore defers FK checks) */
  tables: Record<string, Record<string, unknown>[]>;
}

export interface DrManifest {
  schemaVersion: string;
  createdAt: string;
  dialect: DrDialect;
  tableCount: number;
  rowCount: number;
  sha256: string;
  /** H-secret: the encryption-key FINGERPRINT the archive's secrets require (never the key itself).
   * A restore without the matching key cannot decrypt these credentials — DR needs the DB backup
   * PLUS the matching Mediarr encryption key (backed up/escrowed separately). null = no key recorded. */
  keyFingerprint: string | null;
}

function latestSchemaVersion(): string {
  return Object.keys(migrations).sort().at(-1)!;
}

export async function listUserTables(db: Db, dialect: DrDialect): Promise<string[]> {
  if (dialect === "postgres") {
    const res = await sql<{
      tablename: string;
    }>`select tablename from pg_tables where schemaname = current_schema()`.execute(db);
    return res.rows
      .map((r) => r.tablename)
      .filter((t) => !SYSTEM_TABLES.has(t))
      .sort();
  }
  const res = await sql<{
    name: string;
  }>`select name from sqlite_master where type = 'table' and name not like 'sqlite_%'`.execute(db);
  return res.rows
    .map((r) => r.name)
    .filter((t) => !SYSTEM_TABLES.has(t))
    .sort();
}

/** Foreign-key edges as (child → parent) pairs, from the live catalog. */
async function foreignKeyEdges(
  db: Db,
  dialect: DrDialect,
  tables: string[]
): Promise<{ child: string; parent: string }[]> {
  if (dialect === "postgres") {
    const res = await sql<{ child: string; parent: string }>`
      select tc.table_name as child, ccu.table_name as parent
      from information_schema.table_constraints tc
      join information_schema.constraint_column_usage ccu
        on ccu.constraint_name = tc.constraint_name and ccu.constraint_schema = tc.constraint_schema
      where tc.constraint_type = 'FOREIGN KEY' and tc.table_schema = current_schema()`.execute(db);
    return res.rows;
  }
  const edges: { child: string; parent: string }[] = [];
  for (const child of tables) {
    const res = await sql<{
      table: string;
    }>`select "table" from pragma_foreign_key_list(${sql.lit(child)})`.execute(db);
    for (const r of res.rows) edges.push({ child, parent: r.table });
  }
  return edges;
}

/**
 * Order tables parents-before-children (Kahn topological sort) so a plain, fail-closed restore
 * satisfies every foreign key without disabling constraint enforcement. The schema has no self-
 * referential or cyclic FKs; any table not in the FK graph is appended in a stable order.
 */
function topologicalOrder(tables: string[], edges: { child: string; parent: string }[]): string[] {
  const inSet = new Set(tables);
  const indeg = new Map<string, number>(tables.map((t) => [t, 0]));
  const children = new Map<string, string[]>(tables.map((t) => [t, []]));
  for (const { child, parent } of edges) {
    if (child === parent || !inSet.has(child) || !inSet.has(parent)) continue;
    children.get(parent)!.push(child);
    indeg.set(child, (indeg.get(child) ?? 0) + 1);
  }
  const queue = tables.filter((t) => (indeg.get(t) ?? 0) === 0);
  const order: string[] = [];
  while (queue.length > 0) {
    const t = queue.shift()!;
    order.push(t);
    for (const c of children.get(t) ?? []) {
      indeg.set(c, (indeg.get(c) ?? 0) - 1);
      if (indeg.get(c) === 0) queue.push(c);
    }
  }
  // any residual (would only happen with a cycle) — append so nothing is silently dropped
  for (const t of tables) if (!order.includes(t)) order.push(t);
  return order;
}

/** Read every table from one committed snapshot, including while ingestion continues. */
export async function exportArchive(db: Db, dialect: DrDialect): Promise<DrArchive> {
  const transaction = db.transaction();
  // PostgreSQL READ COMMITTED creates a new snapshot per SELECT, even inside a transaction.
  // A child inserted after its parent table was exported would make that archive unrestorable.
  // SQLite's read transaction already retains a snapshot; it has no repeatable-read setting.
  return (
    dialect === "postgres" ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(async (snapshot) => {
    const tables = await listUserTables(snapshot, dialect);
    const out: Record<string, Record<string, unknown>[]> = {};
    for (const table of tables) {
      out[table] = (await snapshot
        .selectFrom(table as never)
        .selectAll()
        .execute()) as Record<string, unknown>[];
    }
    return {
      schemaVersion: latestSchemaVersion(),
      createdAt: new Date().toISOString(),
      dialect,
      tables: out,
    };
  });
}

/** Deterministic content hash + manifest for a stored archive (corruption is DETECTABLE). */
export function manifestFor(archive: DrArchive): DrManifest {
  const rowCount = Object.values(archive.tables).reduce((n, rows) => n + rows.length, 0);
  const sha256 = createHash("sha256").update(JSON.stringify(archive.tables)).digest("hex");
  // the required encryption-key fingerprint travels in the archive's app_settings (never the key)
  const appSettings = (archive.tables["app_settings"] ?? []) as { key?: string; value?: string }[];
  const keyFingerprint = appSettings.find((r) => r.key === "secrets.keyFingerprint")?.value ?? null;
  return {
    schemaVersion: archive.schemaVersion,
    createdAt: archive.createdAt,
    dialect: archive.dialect,
    tableCount: Object.keys(archive.tables).length,
    rowCount,
    sha256,
    keyFingerprint,
  };
}

/**
 * Restore an archive into `target`, which must be a migrated database of the same schema. The
 * restore REPLACES the target's contents (migration-seeded rows included) with the archive. Runs in
 * a single transaction with FK enforcement deferred; any constraint violation aborts the whole
 * restore (fail-closed — a corrupt archive never leaves a half-restored database).
 */
export async function importArchive(
  target: Db,
  dialect: DrDialect,
  archive: DrArchive
): Promise<{ tables: number; rows: number }> {
  let rows = 0;
  const tables = Object.keys(archive.tables);
  const edges = await foreignKeyEdges(target, dialect, tables);
  const insertOrder = topologicalOrder(tables, edges); // parents before children
  const deleteOrder = [...insertOrder].reverse(); // children before parents
  await target.transaction().execute(async (trx) => {
    // replace: clear every table the archive repopulates (migration-seeded rows included), so a
    // restore is a faithful reproduction of the source, not a merge. Deleting children-first and
    // inserting parents-first satisfies every foreign key WITHOUT disabling constraint enforcement,
    // so a corrupt archive still fails closed and rolls the whole restore back.
    for (const table of deleteOrder) {
      await (trx as unknown as Db).deleteFrom(table as never).execute();
    }
    for (const table of insertOrder) {
      const records = archive.tables[table] ?? [];
      if (records.length === 0) continue;
      // chunk so a wide table never exceeds the driver's bound-parameter ceiling (~65k on PG)
      const columns = Object.keys(records[0]!).length || 1;
      const chunkSize = Math.max(1, Math.floor(60_000 / columns));
      for (let i = 0; i < records.length; i += chunkSize) {
        const chunk = records.slice(i, i + chunkSize);
        await (trx as unknown as Db)
          .insertInto(table as never)
          .values(chunk as never)
          .execute();
        rows += chunk.length;
      }
    }
  });
  return { tables: tables.length, rows };
}

export interface DrDrillResult {
  ok: boolean;
  detail: string;
  tables: number;
  rows: number;
  mismatches: { table: string; source: number; restored: number }[];
}

/**
 * Restore-drill: export the live database, restore it into a DISPOSABLE freshly-migrated target,
 * and prove every table's row count matches. Never touches the live database. This is what makes
 * PostgreSQL DR PROVEN rather than merely documented.
 */
export async function restoreDrill(
  source: Db,
  dialect: DrDialect,
  makeDisposableTarget: () => Promise<{ db: Db; destroy: () => Promise<void> }>
): Promise<DrDrillResult> {
  const archive = await exportArchive(source, dialect);
  const target = await makeDisposableTarget();
  try {
    const imported = await importArchive(target.db, dialect, archive);
    const mismatches: DrDrillResult["mismatches"] = [];
    for (const [table, records] of Object.entries(archive.tables)) {
      const row = await (target.db as unknown as Db)
        .selectFrom(table as never)
        .select((eb) => eb.fn.countAll<number>().as("n"))
        .executeTakeFirstOrThrow();
      const restored = Number((row as { n: number }).n);
      if (restored !== records.length) mismatches.push({ table, source: records.length, restored });
    }
    return {
      ok: mismatches.length === 0,
      detail:
        mismatches.length === 0
          ? "archive restored into a disposable target; all row counts match"
          : "row-count mismatch after restore",
      tables: imported.tables,
      rows: imported.rows,
      mismatches,
    };
  } finally {
    await target.destroy();
  }
}

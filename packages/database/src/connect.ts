import SqliteDatabase from "better-sqlite3";
import { Kysely, PostgresAdapter, PostgresDialect, SqliteDialect, sql } from "kysely";
import pg from "pg";
import type { AppConfig } from "@mediarr/config";
import type { Database } from "./types.js";

export type Db = Kysely<Database>;

export function isPostgresDb(db: Db): boolean {
  return db.getExecutor().adapter instanceof PostgresAdapter;
}

/** Whether an existing transaction promises one snapshot across multiple SELECTs. */
export async function hasConsistentReadIsolation(db: Db): Promise<boolean> {
  if (!db.isTransaction) return false;
  if (!isPostgresDb(db)) return true;
  const result = await sql<{ transaction_isolation: string }>`show transaction_isolation`.execute(
    db
  );
  return ["repeatable read", "serializable"].includes(result.rows[0]?.transaction_isolation ?? "");
}

export interface DbHandle {
  db: Db;
  driver: "sqlite" | "postgres";
  destroy: () => Promise<void>;
}

export function createSqliteDb(sqlitePath: string): DbHandle {
  const sqlite = new SqliteDatabase(sqlitePath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("synchronous = NORMAL");
  const db = new Kysely<Database>({ dialect: new SqliteDialect({ database: sqlite }) });
  return { db, driver: "sqlite", destroy: () => db.destroy() };
}

// int8 (bigint) arrives as string by default; parse to number. Safe while values stay below
// 2^53 (file sizes, counts — ~9 PB). Revisit with typed bigint columns if that ever changes.
pg.types.setTypeParser(20, (v) => Number(v));

export interface PostgresDbOptions {
  max?: number;
  /** Bound waiting for a pool slot / initial connection; zero in node-postgres means forever. */
  connectionTimeoutMs?: number;
  /** Server-side bound for every SQL statement, including lock waits. */
  statementTimeoutMs?: number;
  /** Client-side query backstop, slightly wider than the server-side cancellation by default. */
  queryTimeoutMs?: number;
}

export function postgresPoolConfig(
  connectionString: string,
  options: PostgresDbOptions = {}
): pg.PoolConfig {
  const statementTimeoutMs = options.statementTimeoutMs ?? 30_000;
  return {
    connectionString,
    max: options.max ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 10_000,
    statement_timeout: statementTimeoutMs,
    query_timeout: options.queryTimeoutMs ?? statementTimeoutMs + 5_000,
    application_name: "mediarr",
  };
}

export function createPostgresDb(
  connectionString: string,
  options: PostgresDbOptions = {}
): DbHandle {
  // Pool size is configurable so the TEST harness can keep a small per-context footprint: the
  // full parallel lane opens many pools against ONE shared container, and default max:10 × many
  // forks can exhaust the server's connection limit (starving poll-heavy tests). Production keeps
  // the default 10.
  const pool = new pg.Pool(postgresPoolConfig(connectionString, options));
  // pg's documented requirement: an idle client that errors (server restart, a terminated backend, a
  // network blip) emits 'error' on the pool — with NO listener the process CRASHES on an unhandled
  // error. The pool already discards the bad client; this handler just prevents that crash. It is
  // safe for production (transient idle errors shouldn't take down the server) and lets the test
  // harness force-drop a database without an unhandled terminated-connection error.
  pool.on("error", () => undefined);
  const db = new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
  return { db, driver: "postgres", destroy: () => db.destroy() };
}

export function createDb(config: AppConfig): DbHandle {
  return config.database.driver === "postgres"
    ? createPostgresDb(config.database.url.reveal())
    : createSqliteDb(config.database.sqlitePath);
}

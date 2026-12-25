import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { createSqliteDb, postgresPoolConfig, SQLITE_WAL_LIMIT_BYTES } from "./connect.js";

describe("PostgreSQL pool liveness bounds", () => {
  it("never leaves connection acquisition or statements unbounded", () => {
    expect(postgresPoolConfig("postgres://example.invalid/mediarr")).toMatchObject({
      max: 10,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 30_000,
      query_timeout: 35_000,
      application_name: "mediarr",
    });
  });

  it("allows deliberate tighter bounds for short-lived administrative/test pools", () => {
    expect(
      postgresPoolConfig("postgres://example.invalid/mediarr", {
        max: 2,
        connectionTimeoutMs: 1_000,
        statementTimeoutMs: 5_000,
        queryTimeoutMs: 6_000,
      })
    ).toMatchObject({
      max: 2,
      connectionTimeoutMillis: 1_000,
      statement_timeout: 5_000,
      query_timeout: 6_000,
    });
  });

  it("runs schema migrations without any statement timeout", () => {
    const config = postgresPoolConfig("postgres://example.invalid/mediarr", { unboundedStatements: true });
    expect(config).toMatchObject({ max: 1, options: "-c statement_timeout=0", application_name: "mediarr-migrate" });
    expect(config.statement_timeout).toBeUndefined();
    expect(config.query_timeout).toBeUndefined();
  });
});

describe("SQLite write-ahead log", () => {
  it("shrinks back to its limit after a large write is checkpointed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-wal-"));
    const file = path.join(dir, "wal.db");
    const { db, destroy } = createSqliteDb(file);
    try {
      await sql`CREATE TABLE t (b BLOB)`.execute(db);
      await sql`INSERT INTO t VALUES (zeroblob(${SQLITE_WAL_LIMIT_BYTES + 8 * 1024 * 1024}))`.execute(db);
      expect(statSync(`${file}-wal`).size).toBeGreaterThan(SQLITE_WAL_LIMIT_BYTES);
      await sql`PRAGMA wal_checkpoint(RESTART)`.execute(db);
      await sql`INSERT INTO t VALUES (zeroblob(16))`.execute(db); // the next write restarts the log
      expect(statSync(`${file}-wal`).size).toBeLessThanOrEqual(SQLITE_WAL_LIMIT_BYTES);
    } finally {
      await destroy();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

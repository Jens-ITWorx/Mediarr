import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPostgresDb, createSqliteDb, type DbHandle } from "./connect.js";
import { migrations, migrateToLatest } from "./migrate.js";

export interface TestDbContext {
  handle: DbHandle;
  cleanup: () => Promise<void>;
}

/** Fresh migrated SQLite database in a disposable temp directory. */
export async function createSqliteTestDb(): Promise<TestDbContext> {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-db-"));
  const handle = createSqliteDb(path.join(dir, "test.db"));
  await migrateToLatest(handle.db);
  return {
    handle,
    cleanup: async () => {
      await handle.destroy();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Fresh migrated PostgreSQL database created on the server named by TEST_POSTGRES_URL (one
 * throwaway DATABASE per test context — full isolation including Kysely's migration tables, so
 * concurrent test files cannot race). Returns null when the env var is unset (dialect matrix
 * then runs SQLite-only — CI provides the URL via a service container).
 */
// Template name is keyed by the migration SET so an added/removed migration auto-invalidates it.
// (Editing a migration's body in place without renaming keeps the same name — drop the template
// or use a fresh container, which CI always does. This is the standard fast-test-DB pattern.)
const TEMPLATE_DB = `mediarr_tmpl_${createHash("sha1").update(Object.keys(migrations).sort().join(",")).digest("hex").slice(0, 12)}`;
// A stable per-server advisory-lock key so concurrent forks serialize template creation.
const TEMPLATE_LOCK_KEY = 0x6d656469; // "medi"

let tuned = false;
/**
 * Tune the EPHEMERAL test PostgreSQL server for throughput, once per process. The full parallel lane
 * does heavy `CREATE DATABASE ... TEMPLATE` / `DROP DATABASE ... WITH FORCE` churn plus many small
 * commits against ONE shared container; with default durability (fsync + synchronous_commit +
 * full_page_writes) that I/O overhead + checkpoint pressure intermittently stalls DDL and
 * timing-sensitive tests past their timeout (root cause of the PG-lane flake — NOT a product bug and
 * NOT fixed by raising timeouts / serializing / retrying). Every setting here is a `sighup`/`user`
 * GUC applied with `ALTER SYSTEM` + `pg_reload_conf()` — NO restart, so it works against a plain
 * service container. Durability is irrelevant for a throwaway per-run database, so disabling it is
 * both safe and the correct fix. Runs under the template advisory lock so forks don't race it.
 */
// The single shared test container has finite CREATE/DROP DATABASE throughput (each op triggers file
// copy + checkpoint work). With ~16 forks all churning DDL at once, the aggregate I/O bursts stall an
// individual op for tens of seconds — the residual PG-lane flake. This is a cross-fork COUNTING
// SEMAPHORE (K session-level advisory locks) that bounds CONCURRENT create/drop-database to K, while
// leaving all forks running their TESTS in full parallel. It throttles ONLY the contended DDL to match
// the container's capacity — not the test suite — so it is a targeted capacity match, not a serialize.
// Database copies and drops compete with active test transactions for the same server's
// checkpoint and I/O capacity. Keep one provisioning statement in flight; test bodies and
// their independent connections remain parallel, including the bounded 500-album workflow.
const DDL_SLOTS = 1;
const DDL_LOCK_BASE = 0x6d656470; // "medp"
async function withDdlSlot<T>(url: string, run: (adminDb: DbHandle["db"]) => Promise<T>): Promise<T> {
  const { sql } = await import("kysely");
  // a DEDICATED single connection holds the advisory lock across the (non-transactional) DDL statement
  const conn = createPostgresDb(url, { max: 1 });
  try {
    for (;;) {
      for (let k = 0; k < DDL_SLOTS; k++) {
        const got = await sql<{ locked: boolean }>`select pg_try_advisory_lock(${DDL_LOCK_BASE + k}) as locked`.execute(conn.db);
        if (got.rows[0]?.locked) {
          try {
            return await run(conn.db);
          } finally {
            await sql`select pg_advisory_unlock(${DDL_LOCK_BASE + k})`.execute(conn.db).catch(() => undefined);
          }
        }
      }
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 40)); // all slots busy — brief jittered wait
    }
  } finally {
    await conn.destroy();
  }
}

async function tunePostgresForTests(adminDb: DbHandle["db"]): Promise<void> {
  if (tuned) return;
  const { sql } = await import("kysely");
  for (const stmt of [
    "alter system set fsync = 'off'",
    "alter system set synchronous_commit = 'off'",
    "alter system set full_page_writes = 'off'",
    "alter system set checkpoint_timeout = '60min'",
    "alter system set max_wal_size = '4GB'",
  ]) {
    await sql.raw(stmt).execute(adminDb).catch(() => undefined); // best-effort: a non-superuser lane still runs, just slower
  }
  await sql`select pg_reload_conf()`.execute(adminDb).catch(() => undefined);
  tuned = true;
}

/**
 * Ensures the migrated TEMPLATE database exists (created + migrated exactly once per server, even
 * across parallel worker processes, via a Postgres advisory lock). Each test context is then a
 * fast `CREATE DATABASE ... TEMPLATE` copy — eliminating the dominant per-file cost of running the
 * full migration set for every one of the ~50 PG test files, which otherwise saturates the single
 * shared container and starves timing-sensitive tests.
 */
async function ensureTemplate(adminUrl: string): Promise<void> {
  const { sql } = await import("kysely");
  const admin = createPostgresDb(adminUrl, { max: 1 });
  try {
    // hold a session-level advisory lock so only one fork builds the template at a time
    await sql`select pg_advisory_lock(${TEMPLATE_LOCK_KEY})`.execute(admin.db);
    try {
      // make the ephemeral server fast enough that DDL churn never stalls tests past their timeout
      await tunePostgresForTests(admin.db);
      const existing = await sql<{ datname: string }>`select datname from pg_database where datname = ${TEMPLATE_DB}`.execute(admin.db);
      if (existing.rows.length === 0) {
        await sql.raw(`create database ${TEMPLATE_DB}`).execute(admin.db);
        const tmplUrl = new URL(adminUrl);
        tmplUrl.pathname = `/${TEMPLATE_DB}`;
        const tmpl = createPostgresDb(tmplUrl.toString(), { max: 1 });
        await migrateToLatest(tmpl.db);
        await tmpl.destroy(); // MUST disconnect: a template cannot have active sessions when copied
      }
    } finally {
      await sql`select pg_advisory_unlock(${TEMPLATE_LOCK_KEY})`.execute(admin.db);
    }
  } finally {
    await admin.destroy();
  }
}

export async function createPostgresTestDb(): Promise<TestDbContext | null> {
  const url = process.env["TEST_POSTGRES_URL"];
  if (!url) return null;
  const dbName = `test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const { sql } = await import("kysely");

  await ensureTemplate(url);

  // fast copy of the already-migrated template (no per-file migration run), throttled through the DDL
  // semaphore so ~16 forks cannot burst create-database concurrency past the container's capacity.
  await withDdlSlot(url, (adminDb) => sql.raw(`create database ${dbName} template ${TEMPLATE_DB}`).execute(adminDb));

  const u = new URL(url);
  u.pathname = `/${dbName}`;
  // Small pool: the full parallel lane opens one context PER test file against ONE shared container; a
  // large per-context pool × many forks exhausts the server's connection limit. A context needs only a
  // handful of concurrent connections.
  const handle = createPostgresDb(u.toString(), { max: 4 });
  return {
    handle,
    cleanup: async () => {
      // Close the pool GRACEFULLY and fully, THEN drop. pool.end() ends the pool's own connections in
      // an orderly way (it never force-kills an in-flight query — which is what produced spurious
      // "terminating connection"/57P01 unhandled errors when we force-dropped underneath a live
      // connection). This completes promptly because the engine's admission lock wait is bounded
      // (governor lock_timeout), so a rare two-engine admission race can no longer leave a connection
      // blocked FOREVER for pool.end() to wait on — the root cause of the `governor-concurrency` 30s
      // hook-timeout hang. WITH FORCE on the drop is now only a belt-and-suspenders (the pool is
      // already closed, so it terminates nothing).
      await handle.destroy().catch(() => undefined);
      await withDdlSlot(url, (adminDb) => sql.raw(`drop database ${dbName} with (force)`).execute(adminDb));
    },
  };
}

/**
 * The dialect matrix for repository contract tests: always SQLite, plus PostgreSQL when
 * TEST_POSTGRES_URL is configured. Use for every repository/migration contract test so the two
 * dialects cannot drift silently (OPEN_RISKS: SQLite/Postgres semantic drift).
 */
export async function testDialects(): Promise<
  { name: "sqlite" | "postgres"; create: () => Promise<TestDbContext> }[]
> {
  const dialects: { name: "sqlite" | "postgres"; create: () => Promise<TestDbContext> }[] = [
    { name: "sqlite", create: createSqliteTestDb },
  ];
  if (process.env["TEST_POSTGRES_URL"]) {
    dialects.push({
      name: "postgres",
      create: async () => {
        const ctx = await createPostgresTestDb();
        if (!ctx) throw new Error("TEST_POSTGRES_URL unset");
        return ctx;
      },
    });
  }
  return dialects;
}

import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";
import {
  createPostgresTestDb,
  createSqliteTestDb,
  type TestDbContext,
} from "@mediarr/database/testing";
import { lockAudioWriteAuthority } from "./audioWriteAuthority.js";
import { hasAudiobookJobHistory } from "./audiobookJobHistory.js";
import { createSession, validateSession } from "./sessions.js";

type Scope = "role" | "session" | "setting";
type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
const pgTest = process.env["TEST_POSTGRES_URL"] ? it : it.skip;
const observe = <T>(task: Promise<T>): Promise<Outcome<T>> =>
  task.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error })
  );
function barrier<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}
async function bounded<T>(task: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Audio authority barrier failed: ${label}`)),
          10_000
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function reached<T, U>(signal: Promise<T>, task: Promise<Outcome<U>>, label: string) {
  return bounded(
    Promise.race([
      signal,
      task.then((result) => {
        if (!result.ok) throw result.error;
        throw new Error(`Audio authority task ended before ${label}`);
      }),
    ]),
    label
  );
}
async function configure(trx: Db) {
  await sql`set local statement_timeout = '5s'`.execute(trx);
  // A missing NOWAIT must produce statement cancellation, not masquerade as lock-timeout 55P03.
  await sql`set local lock_timeout = '0'`.execute(trx);
}
async function backend(trx: Db): Promise<number> {
  return (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx)).rows[0]!.pid;
}
async function blockedBy(db: Db, writerPid: number, guardPid: number) {
  await db.transaction().execute(async (observer) => {
    await configure(observer);
    const deadline = Date.now() + 5000;
    for (let attempt = 0; attempt < 512 && Date.now() < deadline; attempt++) {
      const { rows } = await sql<{
        blockers: number[];
      }>`select pg_blocking_pids(${writerPid}) as blockers`.execute(observer);
      if (rows[0]!.blockers.includes(guardPid)) return;
    }
    throw new Error("Competing writer never reached the guarded PostgreSQL lock");
  });
}
function succeeded<T>(result: Outcome<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

describe("Audio write authority PostgreSQL fences", () => {
  let ctx: TestDbContext | undefined, db: Db;
  let actorId: string, token: string, tokenHash: string;
  beforeEach(async () => {
    const created = await createPostgresTestDb();
    if (!created) throw new Error("PostgreSQL test selected without TEST_POSTGRES_URL");
    ctx = created;
    db = created.handle.db;
    actorId = randomUUID();
    const stamp = nowIso();
    await db
      .insertInto("users")
      .values({
        id: actorId,
        username: `audio-${randomUUID()}`,
        password_hash: "synthetic-audio-authority-fixture",
        role: "admin",
        disabled_at: null,
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    const session = await createSession(db, actorId, {});
    token = session.token;
    tokenHash = createHash("sha256").update(token).digest("hex");
    await db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: stamp })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: "0", updated_at: stamp }))
      .execute();
  });
  afterEach(async () => {
    await ctx?.cleanup();
    ctx = undefined;
  });

  async function revoke(connection: Db, scope: Scope) {
    if (scope === "role")
      await connection
        .updateTable("users")
        .set({ role: "user" })
        .where("id", "=", actorId)
        .execute();
    else if (scope === "session")
      await connection.deleteFrom("sessions").where("token_hash", "=", tokenHash).execute();
    else
      await connection
        .updateTable("app_settings")
        .set({ value: "1" })
        .where("key", "=", "runtime.denyAllSideEffects")
        .execute();
  }
  async function currentAuthority(trx: Db) {
    await lockAudioWriteAuthority(trx, actorId, token);
    const session = await validateSession(trx, token);
    const flag = await trx
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", "runtime.denyAllSideEffects")
      .executeTakeFirst();
    if (session?.user.id !== actorId || session.user.role !== "admin" || flag?.value !== "0")
      throw new AppError(ErrorCode.FORBIDDEN, "Synthetic current authority refused", 403);
  }
  async function mark(trx: Db, key: string) {
    await trx
      .insertInto("app_settings")
      .values({ key, value: "committed", updated_at: nowIso() })
      .execute();
  }

  pgTest.each(["role", "session", "setting"] as const)(
    "refuses a committed post-snapshot %s revocation on a real second connection",
    async (scope) => {
      const marker = `test.audio-authority.${randomUUID()}`;
      const result = await observe(
        db
          .transaction()
          .setIsolationLevel("repeatable read")
          .execute(async (trx) => {
            await configure(trx);
            const guardPid = await backend(trx); // Establish the repeatable-read snapshot before revocation.
            await db.transaction().execute(async (writer) => {
              await configure(writer);
              expect(await backend(writer)).not.toBe(guardPid);
              await revoke(writer, scope);
            });
            await currentAuthority(trx);
            await mark(trx, marker);
          })
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        const error = result.error as { code?: string; statusCode?: number };
        expect(error.code === "40001" || error.statusCode === 403).toBe(true);
      }
      expect(
        await db.selectFrom("app_settings").select("key").where("key", "=", marker).execute()
      ).toEqual([]);
    }
  );

  pgTest.each(["role", "session", "setting"] as const)(
    "returns NOWAIT 55P03 while an uncommitted %s writer retains its lock",
    async (scope) => {
      const held = barrier<number>(),
        release = barrier<void>();
      const writer = observe(
        db.transaction().execute(async (trx) => {
          await configure(trx);
          await revoke(trx, scope);
          held.resolve(await backend(trx));
          await bounded(release.promise, "release competing authority writer");
        })
      );
      try {
        const writerPid = await reached(held.promise, writer, "competing authority writer lock");
        await expect(
          db
            .transaction()
            .setIsolationLevel("repeatable read")
            .execute(async (trx) => {
              await configure(trx);
              expect(await backend(trx)).not.toBe(writerPid);
              await lockAudioWriteAuthority(trx, actorId, token);
            })
        ).rejects.toMatchObject({ code: "55P03" });
      } finally {
        release.resolve();
        succeeded(await writer);
      }
    }
  );

  pgTest.each(["role", "session", "setting"] as const)(
    "prevents a later %s writer from committing ahead of the fenced transaction",
    async (scope) => {
      const fenced = barrier<number>(),
        release = barrier<void>(),
        entering = barrier<number>();
      const marker = `test.audio-authority.${randomUUID()}`;
      const guard = observe(
        db
          .transaction()
          .setIsolationLevel("repeatable read")
          .execute(async (trx) => {
            await configure(trx);
            await currentAuthority(trx);
            fenced.resolve(await backend(trx));
            await bounded(release.promise, "release fenced authority owner");
            await currentAuthority(trx);
            await mark(trx, marker);
          })
      );
      let writer: Promise<Outcome<boolean>> | undefined;
      try {
        const guardPid = await reached(fenced.promise, guard, "authority fence");
        writer = observe(
          db.transaction().execute(async (trx) => {
            await configure(trx);
            entering.resolve(await backend(trx));
            await revoke(trx, scope);
            // Visibility of this marker proves the guarding transaction committed first.
            return !!(await trx
              .selectFrom("app_settings")
              .select("key")
              .where("key", "=", marker)
              .executeTakeFirst());
          })
        );
        const writerPid = await reached(entering.promise, writer, "competing writer entry");
        expect(writerPid).not.toBe(guardPid);
        await blockedBy(db, writerPid, guardPid);
        release.resolve();
        succeeded(await guard);
        expect(succeeded(await writer)).toBe(true);
      } finally {
        release.resolve();
        const drained = await Promise.all([guard, ...(writer ? [writer] : [])]);
        for (const result of drained) if (!result.ok) throw result.error;
      }
    }
  );

  pgTest(
    "owns the idle session exclusively before validateSession updates last_seen_at",
    async () => {
      const idle = new Date(Date.now() - 120_000).toISOString();
      await db
        .updateTable("sessions")
        .set({ last_seen_at: idle })
        .where("token_hash", "=", tokenHash)
        .execute();
      await db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          await configure(trx);
          const guardPid = await backend(trx);
          await lockAudioWriteAuthority(trx, actorId, token);
          // Test exclusivity BEFORE activity writes; SHARE followed by an UPDATE would otherwise pass.
          await expect(
            db.transaction().execute(async (contender) => {
              await configure(contender);
              expect(await backend(contender)).not.toBe(guardPid);
              await lockAudioWriteAuthority(contender, actorId, token);
            })
          ).rejects.toMatchObject({ code: "55P03" });
          expect((await validateSession(trx, token))?.user).toMatchObject({
            id: actorId,
            role: "admin",
          });
          const row = await trx
            .selectFrom("sessions")
            .select("last_seen_at")
            .where("token_hash", "=", tokenHash)
            .executeTakeFirstOrThrow();
          expect(Date.parse(row.last_seen_at)).toBeGreaterThan(Date.parse(idle));
        });
      const row = await db
        .selectFrom("sessions")
        .select("last_seen_at")
        .where("token_hash", "=", tokenHash)
        .executeTakeFirstOrThrow();
      expect(Date.parse(row.last_seen_at)).toBeGreaterThan(Date.parse(idle));
    }
  );

  pgTest(
    "retains the real expiry check and deletes an expired session under its exclusive fence",
    async () => {
      await db
        .updateTable("sessions")
        .set({ expires_at: new Date(Date.now() - 1).toISOString() })
        .where("token_hash", "=", tokenHash)
        .execute();
      await db.transaction().execute(async (trx) => {
        await configure(trx);
        await lockAudioWriteAuthority(trx, actorId, token);
        expect(await validateSession(trx, token)).toBeNull();
      });
      expect(
        await db
          .selectFrom("sessions")
          .select("token_hash")
          .where("token_hash", "=", tokenHash)
          .execute()
      ).toEqual([]);
    }
  );

  pgTest.each(["setting", "actor", "session", "token"] as const)(
    "refuses missing %s authority with 403",
    async (missing) => {
      if (missing === "setting")
        await db
          .deleteFrom("app_settings")
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
      if (missing === "session")
        await db.deleteFrom("sessions").where("token_hash", "=", tokenHash).execute();
      await expect(
        db
          .transaction()
          .execute((trx) =>
            lockAudioWriteAuthority(
              trx,
              missing === "actor" ? randomUUID() : actorId,
              missing === "token" ? null : token
            )
          )
      ).rejects.toMatchObject({ statusCode: 403 });
    }
  );

  pgTest.each([
    "malformed",
    "duplicate",
    "escaped-duplicate",
    "jsonb-nul",
    "jsonb-number",
    "large-unrelated",
  ] as const)(
    "keeps the PostgreSQL transaction usable after inspecting %s Audio history",
    async (scenario) => {
      const editionId = randomUUID(),
        other = randomUUID();
      const payload =
        scenario === "malformed"
          ? "{broken"
          : scenario === "duplicate"
            ? `{"editionId":"${other}","editionId":"${other}"}`
            : scenario === "escaped-duplicate"
              ? `{"editionId":"${other}","edition\\u0049d":"${other}"}`
              : scenario === "jsonb-nul"
                ? `{"editionId":"${other}","extra":"\\u0000"}`
                : scenario === "jsonb-number"
                  ? `{"editionId":"${other}","extra":1e1000000}`
                  : JSON.stringify({
                      editionId: other,
                      sourceFiles: Array.from(
                        { length: 4096 },
                        (_, i) => `/synthetic/staging/part-${i}.mp3`
                      ),
                    });
      if (scenario === "large-unrelated") expect(Buffer.byteLength(payload)).toBeGreaterThan(16384);
      await sql`insert into jobs (id, type, payload, status, priority, attempt, max_attempts,
        backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id)
        values (${randomUUID()}, 'audiobooks.import', ${payload}, 'queued', 0, 0, 3, 1000,
        ${nowIso()}, ${nowIso()}, 0, ${randomUUID()})`.execute(db);
      const marker = `test.audio-history.${randomUUID()}`;
      await db
        .transaction()
        .setIsolationLevel("repeatable read")
        .execute(async (trx) => {
          await configure(trx);
          expect(await hasAudiobookJobHistory(trx, editionId)).toBe(scenario !== "large-unrelated");
          expect(
            (await sql<{ usable: number }>`select 1 as usable`.execute(trx)).rows[0]!.usable
          ).toBe(1);
          await mark(trx, marker);
        });
      expect(
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", marker)
          .executeTakeFirst()
      ).toEqual({ value: "committed" });
    }
  );
});

describe("Audio write authority transaction contract [sqlite]", () => {
  it("requires an owning transaction even on SQLite", async () => {
    const ctx = await createSqliteTestDb();
    try {
      await expect(lockAudioWriteAuthority(ctx.handle.db, randomUUID(), null)).rejects.toThrow(
        "owning transaction"
      );
    } finally {
      await ctx.cleanup();
    }
  });
  it("leaves SQLite authority validation to the caller inside its owning transaction", async () => {
    const ctx = await createSqliteTestDb();
    try {
      await ctx.handle.db.transaction().execute(async (trx) => {
        await lockAudioWriteAuthority(trx, randomUUID(), null);
        expect(
          (await sql<{ usable: number }>`select 1 as usable`.execute(trx)).rows[0]!.usable
        ).toBe(1);
      });
    } finally {
      await ctx.cleanup();
    }
  });
});

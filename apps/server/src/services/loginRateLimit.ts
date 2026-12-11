import type { Db } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";

/**
 * Login attempt limiter, persisted in login_lockouts so a restart does not reset an active
 * lockout (M01 review finding 6). 5 consecutive failures per IP+username locks the pair for
 * 15 minutes; success clears it.
 */
const MAX_FAILURES = 5;
const MAX_IP_FAILURES = 25;
/**
 * D14 — per-ACCOUNT failures across every address (DECISION_LOG 2026-10-29). The IP+username pair
 * alone let a distributed guesser try 5 passwords per address forever; 20 failures from any mix of
 * addresses lock the account for the lockout window. A locked account is NOT a denial of service
 * for its owner: an address with no failures of its own within `CLEAN_ADDRESS_WINDOW_MS` still gets
 * its password verified and a correct one is accepted (see `assess`). A spraying address loses that
 * after its first miss. Operators can clear the lock with `src/cli/unlock-login.ts`.
 */
const MAX_ACCOUNT_FAILURES = 20;
const LOCKOUT_MS = 15 * 60 * 1000;
/** An address counts as clean when neither its pair nor its IP key failed within this window. */
export const CLEAN_ADDRESS_WINDOW_MS = 60 * 60 * 1000;
const RETENTION_MS = 24 * 60 * 60 * 1000;

export class LoginRateLimiter {
  constructor(private readonly db: Db) {}

  #key(ip: string, username: string): string {
    return `${ip} ${username.toLowerCase()}`;
  }

  #ipKey(ip: string): string {
    return `ip:${ip}`;
  }

  #accountKey(username: string): string {
    return `account:${username.toLowerCase()}`;
  }

  #keys(ip: string, username: string, account: boolean): string[] {
    return [
      this.#key(ip, username),
      this.#ipKey(ip),
      ...(account ? [this.#accountKey(username)] : []),
    ];
  }

  async #remaining(key: string): Promise<number> {
    const row = await this.db
      .selectFrom("login_lockouts")
      .selectAll()
      .where("lock_key", "=", key)
      .executeTakeFirst();
    if (!row?.locked_until) return 0;
    const remaining = new Date(row.locked_until).getTime() - Date.now();
    if (remaining <= 0) {
      // Expired lockouts start a clean window instead of re-locking after one typo.
      await this.db.deleteFrom("login_lockouts").where("lock_key", "=", key).execute();
      return 0;
    }
    return Math.ceil(remaining / 1000);
  }

  /**
   * Returns remaining lockout seconds, or 0 when the attempt may proceed. `account: true` (password
   * login) also applies the cross-address per-account limit; pseudo-usernames such as "mfa" must not
   * use it — they are shared by every user.
   */
  async check(ip: string, username: string, options: { account?: boolean } = {}): Promise<number> {
    let remaining = 0;
    for (const key of this.#keys(ip, username, options.account === true))
      remaining = Math.max(remaining, await this.#remaining(key));
    return remaining;
  }

  /**
   * D14 password-login admission. `blockedSeconds` > 0 refuses outright (pair or IP lock, never
   * bypassable). `accountLockedSeconds` > 0 with `cleanAddress` means: verify, accept a correct
   * password, refuse a wrong one without revealing more than a 429.
   */
  async assess(
    ip: string,
    username: string
  ): Promise<{ blockedSeconds: number; accountLockedSeconds: number; cleanAddress: boolean }> {
    const pair = this.#key(ip, username);
    const address = this.#ipKey(ip);
    const blockedSeconds = Math.max(await this.#remaining(pair), await this.#remaining(address));
    const accountLockedSeconds = await this.#remaining(this.#accountKey(username));
    const since = new Date(Date.now() - CLEAN_ADDRESS_WINDOW_MS).toISOString();
    const recent = await this.db
      .selectFrom("login_lockouts")
      .select("lock_key")
      .where("lock_key", "in", [pair, address])
      .where("failures", ">", 0)
      .where("updated_at", ">=", since)
      .executeTakeFirst();
    return { blockedSeconds, accountLockedSeconds, cleanAddress: !recent };
  }

  /** Operator recovery (support CLI): clear one account's cross-address lock. */
  async unlockAccount(username: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom("login_lockouts")
      .where("lock_key", "=", this.#accountKey(username))
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0) > 0;
  }

  async recordFailure(
    ip: string,
    username: string,
    options: { account?: boolean } = {}
  ): Promise<void> {
    // M4 — ATOMIC increment. The old select→compute→write lost increments under concurrent failures
    // (two requests both read N, both wrote N+1), letting an attacker exceed the lock threshold. One
    // upsert increments and, when the NEW count crosses the threshold, stamps the lockout — in a
    // single statement, so every failure counts exactly once (SQLite + PostgreSQL).
    const now = nowIso();
    const lockUntil = new Date(Date.now() + LOCKOUT_MS).toISOString();
    const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
    await this.db.deleteFrom("login_lockouts").where("updated_at", "<", cutoff).execute();
    for (const key of this.#keys(ip, username, options.account === true)) {
      const threshold = key.startsWith("ip:")
        ? MAX_IP_FAILURES
        : key.startsWith("account:")
          ? MAX_ACCOUNT_FAILURES
          : MAX_FAILURES;
      await this.db
        .insertInto("login_lockouts")
        .values({ lock_key: key, failures: 1, locked_until: null, updated_at: now })
        .onConflict((oc) =>
          oc.column("lock_key").doUpdateSet({
            failures: sql`login_lockouts.failures + 1`,
            locked_until: sql`case when login_lockouts.failures + 1 >= ${sql.lit(threshold)} then ${sql.lit(lockUntil)} else login_lockouts.locked_until end`,
            updated_at: now,
          })
        )
        .execute();
    }
  }

  async recordSuccess(
    ip: string,
    username: string,
    options: { account?: boolean } = {}
  ): Promise<void> {
    // One valid credential must not erase spray evidence for other accounts at this address. A
    // proven password resets that account's cross-address counter.
    const keys = [
      this.#key(ip, username),
      ...(options.account ? [this.#accountKey(username)] : []),
    ];
    await this.db.deleteFrom("login_lockouts").where("lock_key", "in", keys).execute();
  }
}

export interface LoginAttemptRow {
  scope: "pair" | "address" | "account";
  ip: string | null;
  /** "mfa" is the shared pseudo-username for second-factor attempts */
  username: string | null;
  failures: number;
  /** only while the lock is still in force */
  lockedUntil: string | null;
  lastAttemptAt: string;
}

/**
 * ST093: recent failed sign-in evidence for administrators — failures per address, per
 * address+username and per account within the 24-hour retention window, with any active lock.
 * Read only; it never clears or extends a lock.
 */
export async function listLoginAttempts(db: Db, now = Date.now()): Promise<LoginAttemptRow[]> {
  const since = new Date(now - RETENTION_MS).toISOString();
  const rows = await db
    .selectFrom("login_lockouts")
    .selectAll()
    .where("updated_at", ">=", since)
    .where("failures", ">", 0)
    .orderBy("updated_at", "desc")
    .limit(200)
    .execute();
  return rows.map((row) => {
    const lockedUntil =
      row.locked_until && new Date(row.locked_until).getTime() > now ? row.locked_until : null;
    const base = { failures: Number(row.failures), lockedUntil, lastAttemptAt: row.updated_at };
    if (row.lock_key.startsWith("ip:"))
      return { scope: "address" as const, ip: row.lock_key.slice(3), username: null, ...base };
    if (row.lock_key.startsWith("account:"))
      return { scope: "account" as const, ip: null, username: row.lock_key.slice(8), ...base };
    const space = row.lock_key.indexOf(" ");
    return {
      scope: "pair" as const,
      ip: space > 0 ? row.lock_key.slice(0, space) : row.lock_key,
      username: space > 0 ? row.lock_key.slice(space + 1) : null,
      ...base,
    };
  });
}

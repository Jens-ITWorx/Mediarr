import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { LoginRateLimiter, listLoginAttempts } from "./services/loginRateLimit.js";

/**
 * M4 — the login failure counter must be ATOMIC. The old select→compute→write lost increments under
 * concurrency, letting an attacker exceed the 5-failure lock threshold without ever locking.
 */
for (const dialect of await testDialects()) {
  describe(`LoginRateLimiter [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("counts every concurrent failure exactly once and locks at the threshold", async () => {
      const limiter = new LoginRateLimiter(ctx.handle.db);
      // 5 failed logins for the same ip+username arrive concurrently
      await Promise.all(
        Array.from({ length: 5 }, () => limiter.recordFailure("10.0.0.1", "admin"))
      );

      const row = await ctx.handle.db
        .selectFrom("login_lockouts")
        .selectAll()
        .where("lock_key", "=", "10.0.0.1 admin")
        .executeTakeFirstOrThrow();
      expect(row.failures).toBe(5); // no lost increment
      expect(row.locked_until).not.toBeNull(); // threshold reached → locked
      expect(await limiter.check("10.0.0.1", "admin")).toBeGreaterThan(0); // the pair is locked out

      // success clears the lockout
      await limiter.recordSuccess("10.0.0.1", "admin");
      expect(await limiter.check("10.0.0.1", "admin")).toBe(0);
    });

    it("below the threshold does not lock", async () => {
      const limiter = new LoginRateLimiter(ctx.handle.db);
      await Promise.all(Array.from({ length: 3 }, () => limiter.recordFailure("10.0.0.2", "bob")));
      const row = await ctx.handle.db
        .selectFrom("login_lockouts")
        .selectAll()
        .where("lock_key", "=", "10.0.0.2 bob")
        .executeTakeFirstOrThrow();
      expect(row.failures).toBe(3);
      expect(row.locked_until).toBeNull();
      expect(await limiter.check("10.0.0.2", "bob")).toBe(0);
    });

    it("does not let one valid account erase aggregate password-spray evidence", async () => {
      const limiter = new LoginRateLimiter(ctx.handle.db);
      for (let attempt = 0; attempt < 25; attempt++) {
        await limiter.recordFailure("10.0.0.3", `victim-${attempt}`);
      }
      expect(await limiter.check("10.0.0.3", "another-victim")).toBeGreaterThan(0);

      await limiter.recordSuccess("10.0.0.3", "attacker-owned-account");
      expect(await limiter.check("10.0.0.3", "another-victim")).toBeGreaterThan(0);
    });

    it("starts a clean aggregate window after an expired lockout", async () => {
      const limiter = new LoginRateLimiter(ctx.handle.db);
      for (let attempt = 0; attempt < 25; attempt++) {
        await limiter.recordFailure("10.0.0.4", `victim-${attempt}`);
      }
      await ctx.handle.db
        .updateTable("login_lockouts")
        .set({ locked_until: new Date(Date.now() - 1_000).toISOString() })
        .where("lock_key", "=", "ip:10.0.0.4")
        .execute();

      expect(await limiter.check("10.0.0.4", "fresh-victim")).toBe(0);
      await limiter.recordFailure("10.0.0.4", "fresh-victim");
      const aggregate = await ctx.handle.db
        .selectFrom("login_lockouts")
        .select(["failures", "locked_until"])
        .where("lock_key", "=", "ip:10.0.0.4")
        .executeTakeFirstOrThrow();
      expect(aggregate).toMatchObject({ failures: 1, locked_until: null });
    });

    it("ST093: lists recent failures per address, pair and account with the active lock", async () => {
      const limiter = new LoginRateLimiter(ctx.handle.db);
      for (let i = 0; i < 5; i++)
        await limiter.recordFailure("10.0.0.9", "Admin", { account: true });
      const attempts = await listLoginAttempts(ctx.handle.db);
      const pair = attempts.find((row) => row.scope === "pair")!;
      expect(pair).toMatchObject({ ip: "10.0.0.9", username: "admin", failures: 5 });
      expect(pair.lockedUntil).not.toBeNull();
      expect(attempts.find((row) => row.scope === "address")).toMatchObject({ ip: "10.0.0.9", username: null, failures: 5, lockedUntil: null });
      expect(attempts.find((row) => row.scope === "account")).toMatchObject({ ip: null, username: "admin", failures: 5 });
      // an expired lock is reported without a lock; old rows leave the window
      const later = Date.now() + 16 * 60 * 1000;
      expect((await listLoginAttempts(ctx.handle.db, later)).find((row) => row.scope === "pair")!.lockedUntil).toBeNull();
      expect(await listLoginAttempts(ctx.handle.db, Date.now() + 25 * 60 * 60 * 1000)).toEqual([]);
    });
  });
}

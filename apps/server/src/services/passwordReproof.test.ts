import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { LoginRateLimiter } from "./loginRateLimit.js";
import { verifyPassword } from "./passwords.js";
import { requirePasswordReproof } from "./passwordReproof.js";

vi.mock("./passwords.js", () => ({
  verifyPassword: vi.fn(async (_hash: string, password: string) => password === "correct"),
}));

let context: TestDbContext;
const actor = { ip: "192.0.2.1", actorId: "stable-actor-id", passwordHash: "fixture-hash" };
beforeEach(async () => {
  context = await createSqliteTestDb();
  vi.mocked(verifyPassword).mockClear();
});
afterEach(async () => {
  await context.cleanup();
});

it("shares a persisted actor bucket across callers and stops verification after five failures", async () => {
  for (let attempt = 0; attempt < 5; attempt++) {
    await expect(
      requirePasswordReproof(context.handle.db, { ...actor, password: "wrong" })
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS", statusCode: 403 });
  }
  await expect(
    requirePasswordReproof(context.handle.db, { ...actor, password: "correct" })
  ).rejects.toMatchObject({ code: "RATE_LIMITED", statusCode: 429 });
  expect(verifyPassword).toHaveBeenCalledTimes(5);
  await expect(
    requirePasswordReproof(context.handle.db, {
      ...actor,
      actorId: "another-actor",
      password: "correct",
    })
  ).resolves.toBeUndefined();
});

it("a successful reproof clears its own failures without clearing login-account or address evidence", async () => {
  const db = context.handle.db,
    limiter = new LoginRateLimiter(db);
  for (let attempt = 0; attempt < 20; attempt++)
    await limiter.recordFailure(actor.ip, "real-login", { account: true });
  await expect(requirePasswordReproof(db, { ...actor, password: "wrong" })).rejects.toMatchObject({
    statusCode: 403,
  });
  await requirePasswordReproof(db, { ...actor, password: "correct" });
  expect(await limiter.check(actor.ip, "real-login", { account: true })).toBeGreaterThan(0);
  const evidence = await db.selectFrom("login_lockouts").selectAll().execute();
  expect(evidence.find((row) => row.lock_key === `ip:${actor.ip}`)?.failures).toBe(21);
  expect(evidence.some((row) => row.lock_key.includes("password-reprove:"))).toBe(false);
});

it("a vanished password record fails closed and counts against the same bucket", async () => {
  await expect(
    requirePasswordReproof(context.handle.db, {
      ...actor,
      passwordHash: undefined,
      password: "correct",
    })
  ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS", statusCode: 403 });
  expect(verifyPassword).not.toHaveBeenCalled();
  const row = await context.handle.db
    .selectFrom("login_lockouts")
    .select("failures")
    .where("lock_key", "=", `${actor.ip} password-reprove:${actor.actorId}`)
    .executeTakeFirstOrThrow();
  expect(row.failures).toBe(1);
});

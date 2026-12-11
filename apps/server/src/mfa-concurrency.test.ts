import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MfaService } from "./services/mfa.js";
import { base32Encode, hashRecoveryCode, stepFor, totpCodeForStep } from "./services/totp.js";

for (const dialect of await testDialects()) {
  describe(`MFA challenge concurrency [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let userId: string;
    let secret: string;
    let service: MfaService;

    beforeEach(async () => {
      ctx = await dialect.create();
      userId = randomUUID();
      secret = base32Encode(Buffer.from("atomic-mfa-secret-01", "ascii"));
      const now = nowIso();
      await ctx.handle.db
        .insertInto("users")
        .values({
          id: userId,
          username: `atomic-${dialect.name}`,
          password_hash: "not-used-by-service-test",
          role: "admin",
          created_at: now,
          updated_at: now,
          disabled_at: null,
        })
        .execute();
      await ctx.handle.db
        .insertInto("user_mfa")
        .values({
          user_id: userId,
          secret,
          confirmed_at: now,
          last_used_step: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
      service = new MfaService(ctx.handle.db);
    });

    afterEach(async () => {
      await ctx.cleanup();
    });

    it("never reserves more than five guesses under a parallel invalid burst", async () => {
      const { token } = await service.createChallenge(userId, "127.0.0.1");
      const results = await Promise.all(
        Array.from({ length: 20 }, () => service.verifySecondFactor(token, "malformed"))
      );
      const row = await ctx.handle.db
        .selectFrom("mfa_challenges")
        .selectAll()
        .where("user_id", "=", userId)
        .executeTakeFirstOrThrow();
      expect(Number(row.attempts)).toBe(5);
      expect(
        results.filter((result) => !result.ok && result.reason === "invalid-code")
      ).toHaveLength(5);
      expect(
        results.filter((result) => !result.ok && result.reason === "too-many-attempts")
      ).toHaveLength(15);

      const afterExhaustion = await service.verifySecondFactor(
        token,
        totpCodeForStep(secret, stepFor())
      );
      expect(afterExhaustion).toEqual({ ok: false, reason: "too-many-attempts" });
      expect(
        Number(
          (
            await ctx.handle.db
              .selectFrom("mfa_challenges")
              .select("attempts")
              .where("user_id", "=", userId)
              .executeTakeFirstOrThrow()
          ).attempts
        )
      ).toBe(5);
    });

    it("allows exactly one concurrent winner for the same valid challenge", async () => {
      const { token } = await service.createChallenge(userId, "127.0.0.1");
      const code = totpCodeForStep(secret, stepFor());
      const results = await Promise.all(
        Array.from({ length: 10 }, () => service.verifySecondFactor(token, code))
      );
      expect(results.filter((result) => result.ok)).toHaveLength(1);
      const row = await ctx.handle.db
        .selectFrom("mfa_challenges")
        .select(["attempts", "consumed_at"])
        .where("user_id", "=", userId)
        .executeTakeFirstOrThrow();
      expect(Number(row.attempts)).toBeLessThanOrEqual(5);
      expect(row.consumed_at).not.toBeNull();
    });

    it("burns one TOTP step across concurrent challenges, not once per challenge", async () => {
      const [a, b] = await Promise.all([
        service.createChallenge(userId, "127.0.0.1"),
        service.createChallenge(userId, "127.0.0.1"),
      ]);
      const code = totpCodeForStep(secret, stepFor());
      const results = await Promise.all([
        service.verifySecondFactor(a.token, code),
        service.verifySecondFactor(b.token, code),
      ]);
      expect(results.filter((result) => result.ok)).toHaveLength(1);
    });

    it("consumes one recovery code exactly once across concurrent challenges", async () => {
      const recoveryId = randomUUID();
      const recoveryCode = "ABCDE-FGHJK";
      await ctx.handle.db
        .insertInto("mfa_recovery_codes")
        .values({
          id: recoveryId,
          user_id: userId,
          code_hash: hashRecoveryCode(recoveryCode),
          created_at: nowIso(),
          used_at: null,
        })
        .execute();
      const [a, b] = await Promise.all([
        service.createChallenge(userId, "127.0.0.1"),
        service.createChallenge(userId, "127.0.0.1"),
      ]);

      const results = await Promise.all([
        service.verifySecondFactor(a.token, recoveryCode),
        service.verifySecondFactor(b.token, recoveryCode),
      ]);
      expect(results.filter((result) => result.ok && result.usedRecoveryCode)).toHaveLength(1);
      expect(results.filter((result) => !result.ok)).toHaveLength(1);
      expect(
        (
          await ctx.handle.db
            .selectFrom("mfa_recovery_codes")
            .select("used_at")
            .where("id", "=", recoveryId)
            .executeTakeFirstOrThrow()
        ).used_at
      ).not.toBeNull();
      const challenges = await ctx.handle.db
        .selectFrom("mfa_challenges")
        .select("consumed_at")
        .where("user_id", "=", userId)
        .execute();
      expect(challenges.filter((challenge) => challenge.consumed_at !== null)).toHaveLength(1);
    });

    it("never reserves an attempt for an already-expired challenge", async () => {
      const { token } = await service.createChallenge(userId, "127.0.0.1");
      await ctx.handle.db
        .updateTable("mfa_challenges")
        .set({ expires_at: new Date(Date.now() - 1).toISOString() })
        .where("user_id", "=", userId)
        .execute();

      const results = await Promise.all(
        Array.from({ length: 10 }, () => service.verifySecondFactor(token, "malformed"))
      );
      expect(results).toEqual(Array.from({ length: 10 }, () => ({ ok: false, reason: "expired" })));
      expect(
        Number(
          (
            await ctx.handle.db
              .selectFrom("mfa_challenges")
              .select("attempts")
              .where("user_id", "=", userId)
              .executeTakeFirstOrThrow()
          ).attempts
        )
      ).toBe(0);
    });

    it("rolls back a valid claim when the challenge expires after attempt reservation", async () => {
      const { token, expiresAt } = await service.createChallenge(userId, "127.0.0.1");
      const expiresAtMs = new Date(expiresAt).getTime();
      const beforeExpiry = expiresAtMs - 1_000;
      const code = totpCodeForStep(secret, stepFor(beforeExpiry));
      const now = vi
        .spyOn(Date, "now")
        .mockReturnValueOnce(beforeExpiry) // post-UPDATE eligibility recheck
        .mockReturnValueOnce(beforeExpiry) // TOTP step selection
        .mockReturnValue(expiresAtMs + 1); // inside the claim transaction
      try {
        expect(await service.verifySecondFactor(token, code)).toEqual({
          ok: false,
          reason: "expired",
        });
      } finally {
        now.mockRestore();
      }

      const challenge = await ctx.handle.db
        .selectFrom("mfa_challenges")
        .select(["attempts", "consumed_at"])
        .where("user_id", "=", userId)
        .executeTakeFirstOrThrow();
      expect(Number(challenge.attempts)).toBe(1);
      expect(challenge.consumed_at).toBeNull();
      expect(
        (
          await ctx.handle.db
            .selectFrom("user_mfa")
            .select("last_used_step")
            .where("user_id", "=", userId)
            .executeTakeFirstOrThrow()
        ).last_used_step
      ).toBeNull();
    });
  });
}

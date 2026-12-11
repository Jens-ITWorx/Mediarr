import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import type { SecretBox } from "@mediarr/config";
import { openColumn, sealColumn } from "./secret-fields.js";
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  otpauthUri,
  verifyTotp,
} from "./totp.js";

/**
 * MFA enrollment and second-factor verification (§32).
 *
 * The login flow is deliberately two-step: a correct password does NOT create a session for an
 * MFA-enrolled user. It creates a short-lived, single-use, server-side CHALLENGE, and only a valid
 * second factor exchanges that challenge for a session. Keeping the challenge as a database row
 * rather than a self-contained token means it can be revoked and cannot outlive its expiry.
 */

/** How long the operator has to produce a second factor after their password succeeded. */
const CHALLENGE_TTL_MS = 5 * 60 * 1000;
/** Second-factor guesses allowed per challenge before it is burned. */
const MAX_CHALLENGE_ATTEMPTS = 5;

class MfaClaimLost extends Error {}
class MfaChallengeExpired extends Error {}

export interface MfaStatus {
  enrolled: boolean;
  confirmed: boolean;
  recoveryCodesRemaining: number;
  recoveryCodesTotal: number;
}

export interface EnrollmentOffer {
  secret: string;
  otpauthUri: string;
}

export type SecondFactorResult =
  | { ok: true; userId: string; usedRecoveryCode: boolean }
  | { ok: false; reason: "invalid-challenge" | "expired" | "too-many-attempts" | "invalid-code" };

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class MfaService {
  constructor(
    private readonly db: Db,
    private readonly secretBox?: SecretBox | undefined
  ) {}

  async status(userId: string): Promise<MfaStatus> {
    const row = await this.db
      .selectFrom("user_mfa")
      .selectAll()
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (!row)
      return { enrolled: false, confirmed: false, recoveryCodesRemaining: 0, recoveryCodesTotal: 0 };
    const codes = await this.db
      .selectFrom("mfa_recovery_codes")
      .select(["id", "used_at"])
      .where("user_id", "=", userId)
      .execute();
    return {
      enrolled: true,
      confirmed: row.confirmed_at !== null,
      recoveryCodesRemaining: codes.filter((code) => code.used_at === null).length,
      // ST094: the size of the current set, so "7 of 10 unused" is a fact rather than an assumption
      recoveryCodesTotal: codes.length,
    };
  }

  /** True when this user must present a second factor to sign in. */
  async isRequired(userId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom("user_mfa")
      .select(["confirmed_at"])
      .where("user_id", "=", userId)
      .executeTakeFirst();
    return Boolean(row?.confirmed_at);
  }

  /**
   * Begin (or restart) enrollment. The secret is returned exactly once, here — after confirmation it
   * is never readable through the API again. Restarting enrollment for an already-confirmed user is
   * refused: that would be a silent downgrade of an active second factor.
   */
  async beginEnrollment(userId: string, account: string): Promise<EnrollmentOffer> {
    const existing = await this.db
      .selectFrom("user_mfa")
      .selectAll()
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (existing?.confirmed_at) {
      throw new Error("MFA is already enabled; disable it first");
    }
    const secret = generateTotpSecret();
    const now = nowIso();
    const sealed = sealColumn(secret, this.secretBox) ?? secret;
    if (existing) {
      await this.db
        .updateTable("user_mfa")
        .set({ secret: sealed, confirmed_at: null, last_used_step: null, updated_at: now })
        .where("user_id", "=", userId)
        .execute();
    } else {
      await this.db
        .insertInto("user_mfa")
        .values({
          user_id: userId,
          secret: sealed,
          confirmed_at: null,
          last_used_step: null,
          created_at: now,
          updated_at: now,
        })
        .execute();
    }
    return { secret, otpauthUri: otpauthUri({ secret, account }) };
  }

  /**
   * Confirm enrollment with a live code, proving the authenticator actually works before the account
   * starts depending on it. Recovery codes are generated here and returned exactly once.
   */
  async confirmEnrollment(
    userId: string,
    code: string
  ): Promise<{ recoveryCodes: string[] } | null> {
    const row = await this.db
      .selectFrom("user_mfa")
      .selectAll()
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (!row || row.confirmed_at) return null;
    const secret = openColumn(row.secret, this.secretBox) ?? row.secret;
    const result = verifyTotp(secret, code, { lastUsedStep: row.last_used_step });
    if (!result.valid) return null;

    const now = nowIso();
    const codes = generateRecoveryCodes(10);
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable("user_mfa")
        .set({ confirmed_at: now, last_used_step: result.step, updated_at: now })
        .where("user_id", "=", userId)
        .execute();
      // a fresh enrollment always starts from a clean set
      await trx.deleteFrom("mfa_recovery_codes").where("user_id", "=", userId).execute();
      for (const c of codes) {
        await trx
          .insertInto("mfa_recovery_codes")
          .values({
            id: randomUUID(),
            user_id: userId,
            code_hash: hashRecoveryCode(c),
            created_at: now,
            used_at: null,
          })
          .execute();
      }
    });
    return { recoveryCodes: codes };
  }

  /** Issue a single-use, short-lived challenge after a correct password. */
  async createChallenge(
    userId: string,
    ip: string | null
  ): Promise<{ token: string; expiresAt: string }> {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const expiresAt = new Date(now + CHALLENGE_TTL_MS).toISOString();
    await this.db
      .insertInto("mfa_challenges")
      .values({
        token_hash: hashToken(token),
        user_id: userId,
        created_at: new Date(now).toISOString(),
        expires_at: expiresAt,
        consumed_at: null,
        attempts: 0,
        ip,
      })
      .execute();
    return { token, expiresAt };
  }

  /**
   * Exchange a challenge + second factor. The challenge is consumed on SUCCESS; on failure the
   * attempt counter increments and the challenge burns after `MAX_CHALLENGE_ATTEMPTS`, so a stolen
   * challenge cannot be brute-forced across the 5-minute window.
   */
  async verifySecondFactor(challengeToken: string, code: string): Promise<SecondFactorResult> {
    const tokenHash = hashToken(challengeToken);
    const now = nowIso();
    // Reserve one of the challenge's five guesses in ONE committed statement. PostgreSQL locks and
    // re-checks the predicate after a concurrent writer; SQLite serializes the update under its WAL
    // write lock. There is no stale read whose `attempts + 1` can overwrite another request.
    const row = await this.db
      .updateTable("mfa_challenges")
      .set({ attempts: sql<number>`attempts + 1` })
      .where("token_hash", "=", tokenHash)
      .where("consumed_at", "is", null)
      .where("expires_at", ">", now)
      .where("attempts", "<", MAX_CHALLENGE_ATTEMPTS)
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      const current = await this.db
        .selectFrom("mfa_challenges")
        .select(["expires_at", "consumed_at", "attempts"])
        .where("token_hash", "=", tokenHash)
        .executeTakeFirst();
      if (!current || current.consumed_at) return { ok: false, reason: "invalid-challenge" };
      if (new Date(current.expires_at).getTime() <= Date.now())
        return { ok: false, reason: "expired" };
      return { ok: false, reason: "too-many-attempts" };
    }
    const expiresAtMs = new Date(row.expires_at).getTime();
    // The atomic UPDATE can wait behind another writer. Re-check wall-clock time after it returns so
    // a request that began just before expiry can never complete a login after the challenge expired.
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
      return { ok: false, reason: "expired" };
    }

    const mfa = await this.db
      .selectFrom("user_mfa")
      .selectAll()
      .where("user_id", "=", row.user_id)
      .executeTakeFirst();
    if (!mfa?.confirmed_at) return { ok: false, reason: "invalid-challenge" };

    const secret = openColumn(mfa.secret, this.secretBox) ?? mfa.secret;
    const totp = verifyTotp(secret, code, { lastUsedStep: mfa.last_used_step });
    if (totp.valid && totp.step !== null) {
      try {
        await this.db.transaction().execute(async (trx) => {
          // Claim the challenge first. Exactly one concurrent valid submission may own it.
          const claimed = await trx
            .updateTable("mfa_challenges")
            .set({ consumed_at: nowIso() })
            .where("token_hash", "=", row.token_hash)
            .where("consumed_at", "is", null)
            .returning("token_hash")
            .executeTakeFirst();
          if (!claimed) throw new MfaClaimLost();
          if (expiresAtMs <= Date.now()) throw new MfaChallengeExpired();
          // Replay defence is a CAS too: the same TOTP step cannot win on two separate challenges.
          const stepRecorded = await trx
            .updateTable("user_mfa")
            .set({ last_used_step: totp.step, updated_at: now })
            .where("user_id", "=", row.user_id)
            .where((eb) =>
              eb.or([
                eb("last_used_step", "is", null),
                eb("last_used_step", "<", totp.step as number),
              ])
            )
            .returning("user_id")
            .executeTakeFirst();
          if (!stepRecorded) throw new MfaClaimLost();
        });
        return { ok: true, userId: row.user_id, usedRecoveryCode: false };
      } catch (error) {
        if (error instanceof MfaChallengeExpired) return { ok: false, reason: "expired" };
        if (!(error instanceof MfaClaimLost)) throw error;
        return { ok: false, reason: "invalid-challenge" };
      }
    }

    // fall back to a recovery code — single use, matched on its hash
    const recovery = await this.db
      .selectFrom("mfa_recovery_codes")
      .selectAll()
      .where("user_id", "=", row.user_id)
      .where("code_hash", "=", hashRecoveryCode(code))
      .where("used_at", "is", null)
      .executeTakeFirst();
    if (recovery) {
      try {
        await this.db.transaction().execute(async (trx) => {
          const claimed = await trx
            .updateTable("mfa_challenges")
            .set({ consumed_at: nowIso() })
            .where("token_hash", "=", row.token_hash)
            .where("consumed_at", "is", null)
            .returning("token_hash")
            .executeTakeFirst();
          if (!claimed) throw new MfaClaimLost();
          if (expiresAtMs <= Date.now()) throw new MfaChallengeExpired();
          const used = await trx
            .updateTable("mfa_recovery_codes")
            .set({ used_at: now })
            .where("id", "=", recovery.id)
            .where("used_at", "is", null)
            .returning("id")
            .executeTakeFirst();
          if (!used) throw new MfaClaimLost();
        });
        return { ok: true, userId: row.user_id, usedRecoveryCode: true };
      } catch (error) {
        if (error instanceof MfaChallengeExpired) return { ok: false, reason: "expired" };
        if (!(error instanceof MfaClaimLost)) throw error;
        return { ok: false, reason: "invalid-challenge" };
      }
    }
    return { ok: false, reason: "invalid-code" };
  }

  /** Disabling MFA removes the secret AND every recovery code — no orphaned way back in. */
  async disable(userId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      // Match the verification lock order (challenge -> recovery/user). The inverse order can
      // deadlock PostgreSQL when an admin reset races a recovery-code exchange.
      await trx.deleteFrom("webauthn_challenges").where("user_id", "=", userId).execute();
      await trx.deleteFrom("mfa_challenges").where("user_id", "=", userId).execute();
      await trx.deleteFrom("webauthn_credentials").where("user_id", "=", userId).execute();
      await trx.deleteFrom("mfa_recovery_codes").where("user_id", "=", userId).execute();
      await trx.deleteFrom("user_mfa").where("user_id", "=", userId).execute();
      await trx
        .updateTable("sessions")
        .set({ mfa_verified_at: null })
        .where("user_id", "=", userId)
        .execute();
    });
  }

  /** Regenerate recovery codes (returned once). Requires an already-confirmed enrollment. */
  async regenerateRecoveryCodes(userId: string): Promise<string[] | null> {
    const row = await this.db
      .selectFrom("user_mfa")
      .select(["confirmed_at"])
      .where("user_id", "=", userId)
      .executeTakeFirst();
    if (!row?.confirmed_at) return null;
    const codes = generateRecoveryCodes(10);
    const now = nowIso();
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom("mfa_recovery_codes").where("user_id", "=", userId).execute();
      for (const c of codes) {
        await trx
          .insertInto("mfa_recovery_codes")
          .values({
            id: randomUUID(),
            user_id: userId,
            code_hash: hashRecoveryCode(c),
            created_at: now,
            used_at: null,
          })
          .execute();
      }
    });
    return codes;
  }

  /** Housekeeping: drop expired challenges (consumed rows expire minutes later anyway). */
  async pruneChallenges(): Promise<number> {
    const result = await this.db
      .deleteFrom("mfa_challenges")
      .where("expires_at", "<", nowIso())
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }
}

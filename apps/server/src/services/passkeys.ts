import { createHash, randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";

const CEREMONY_TTL_MS = 5 * 60 * 1_000;

function hashToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseTransports(value: string | null): AuthenticatorTransportFuture[] | undefined {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as AuthenticatorTransportFuture[]) : undefined;
  } catch {
    return undefined;
  }
}

export interface PasskeyContext {
  rpID: string;
  origin: string;
}

export interface PasskeySummary {
  id: string;
  name: string;
  deviceType: string;
  backedUp: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

class CeremonyClaimLost extends Error {}

export class PasskeyService {
  constructor(private readonly db: Db) {}

  async list(userId: string): Promise<PasskeySummary[]> {
    const rows = await this.db
      .selectFrom("webauthn_credentials")
      .selectAll()
      .where("user_id", "=", userId)
      .orderBy("created_at", "asc")
      .execute();
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      deviceType: row.device_type,
      backedUp: row.backed_up === 1,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
    }));
  }

  /** Read-only availability check for an existing password/OIDC MFA challenge. Creates no ceremony. */
  async hasForChallenge(mfaChallengeToken: string): Promise<boolean> {
    const mfaChallenge = await this.db
      .selectFrom("mfa_challenges")
      .select("user_id")
      .where("token_hash", "=", hashToken(mfaChallengeToken))
      .where("consumed_at", "is", null)
      .where("expires_at", ">", nowIso())
      .executeTakeFirst();
    if (!mfaChallenge) return false;
    const credential = await this.db
      .selectFrom("webauthn_credentials")
      .select("id")
      .where("user_id", "=", mfaChallenge.user_id)
      .limit(1)
      .executeTakeFirst();
    return credential !== undefined;
  }

  async registrationOptions(
    user: { id: string; username: string },
    context: PasskeyContext,
    preferredAuthenticatorType: "localDevice" | "securityKey"
  ) {
    const credentials = await this.db
      .selectFrom("webauthn_credentials")
      .selectAll()
      .where("user_id", "=", user.id)
      .execute();
    const options = await generateRegistrationOptions({
      rpName: "Mediarr",
      rpID: context.rpID,
      userID: createHash("sha256").update(`${context.rpID}\0${user.id}`).digest(),
      userName: user.username,
      userDisplayName: user.username,
      attestationType: "none",
      preferredAuthenticatorType,
      excludeCredentials: credentials.map((credential) => {
        const transports = parseTransports(credential.transports);
        return transports ? { id: credential.id, transports } : { id: credential.id };
      }),
      authenticatorSelection: {
        residentKey: "preferred",
        userVerification: "required",
      },
    });
    const id = randomUUID();
    const now = Date.now();
    await this.db
      .insertInto("webauthn_challenges")
      .values({
        id,
        user_id: user.id,
        purpose: "registration",
        challenge: options.challenge,
        mfa_challenge_hash: null,
        rp_id: context.rpID,
        origin: context.origin,
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + CEREMONY_TTL_MS).toISOString(),
        consumed_at: null,
      })
      .execute();
    return { ceremonyId: id, options };
  }

  async verifyRegistration(
    userId: string,
    ceremonyId: string,
    name: string,
    response: RegistrationResponseJSON
  ): Promise<PasskeySummary | null> {
    const ceremony = await this.db
      .selectFrom("webauthn_challenges")
      .selectAll()
      .where("id", "=", ceremonyId)
      .where("user_id", "=", userId)
      .where("purpose", "=", "registration")
      .where("consumed_at", "is", null)
      .executeTakeFirst();
    if (!ceremony || ceremony.expires_at <= nowIso()) return null;

    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: ceremony.challenge,
      expectedOrigin: ceremony.origin,
      expectedRPID: ceremony.rp_id,
      requireUserVerification: true,
    });
    if (!verification.verified || !verification.registrationInfo) return null;
    const { credential, credentialBackedUp, credentialDeviceType } = verification.registrationInfo;
    const now = nowIso();
    try {
      await this.db.transaction().execute(async (trx) => {
        const claimed = await trx
          .updateTable("webauthn_challenges")
          .set({ consumed_at: now })
          .where("id", "=", ceremony.id)
          .where("consumed_at", "is", null)
          .where("expires_at", ">", now)
          .returning("id")
          .executeTakeFirst();
        if (!claimed) throw new CeremonyClaimLost();
        await trx
          .insertInto("webauthn_credentials")
          .values({
            id: credential.id,
            user_id: userId,
            name: name.trim(),
            public_key: Buffer.from(credential.publicKey).toString("base64url"),
            counter: credential.counter,
            device_type: credentialDeviceType,
            backed_up: credentialBackedUp ? 1 : 0,
            transports: credential.transports ? JSON.stringify(credential.transports) : null,
            created_at: now,
            last_used_at: null,
          })
          .execute();
      });
    } catch (error) {
      if (error instanceof CeremonyClaimLost) return null;
      throw error;
    }
    return {
      id: credential.id,
      name: name.trim(),
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      createdAt: now,
      lastUsedAt: null,
    };
  }

  async authenticationOptions(mfaChallengeToken: string, context: PasskeyContext) {
    const mfaChallengeHash = hashToken(mfaChallengeToken);
    const mfaChallenge = await this.db
      .selectFrom("mfa_challenges")
      .selectAll()
      .where("token_hash", "=", mfaChallengeHash)
      .where("consumed_at", "is", null)
      .where("expires_at", ">", nowIso())
      .executeTakeFirst();
    if (!mfaChallenge) return null;
    const credentials = await this.db
      .selectFrom("webauthn_credentials")
      .selectAll()
      .where("user_id", "=", mfaChallenge.user_id)
      .execute();
    if (credentials.length === 0) return null;

    const options = await generateAuthenticationOptions({
      rpID: context.rpID,
      userVerification: "required",
      allowCredentials: credentials.map((credential) => {
        const transports = parseTransports(credential.transports);
        return transports ? { id: credential.id, transports } : { id: credential.id };
      }),
    });
    const id = randomUUID();
    const now = Date.now();
    await this.db
      .insertInto("webauthn_challenges")
      .values({
        id,
        user_id: mfaChallenge.user_id,
        purpose: "authentication",
        challenge: options.challenge,
        mfa_challenge_hash: mfaChallengeHash,
        rp_id: context.rpID,
        origin: context.origin,
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + CEREMONY_TTL_MS).toISOString(),
        consumed_at: null,
      })
      .execute();
    return { ceremonyId: id, options };
  }

  /** Issue an assertion ceremony bound to an already-authenticated user's current session flow. */
  async stepUpOptions(userId: string, context: PasskeyContext) {
    const credentials = await this.db
      .selectFrom("webauthn_credentials")
      .selectAll()
      .where("user_id", "=", userId)
      .execute();
    if (credentials.length === 0) return null;
    const options = await generateAuthenticationOptions({
      rpID: context.rpID,
      userVerification: "required",
      allowCredentials: credentials.map((credential) => {
        const transports = parseTransports(credential.transports);
        return transports ? { id: credential.id, transports } : { id: credential.id };
      }),
    });
    const id = randomUUID();
    const now = Date.now();
    await this.db
      .insertInto("webauthn_challenges")
      .values({
        id,
        user_id: userId,
        purpose: "step-up",
        challenge: options.challenge,
        mfa_challenge_hash: null,
        rp_id: context.rpID,
        origin: context.origin,
        created_at: new Date(now).toISOString(),
        expires_at: new Date(now + CEREMONY_TTL_MS).toISOString(),
        consumed_at: null,
      })
      .execute();
    return { ceremonyId: id, options };
  }

  async verifyAuthentication(
    ceremonyId: string,
    response: AuthenticationResponseJSON
  ): Promise<{ userId: string; purpose: "authentication" | "step-up" } | null> {
    const ceremony = await this.db
      .selectFrom("webauthn_challenges")
      .selectAll()
      .where("id", "=", ceremonyId)
      .where("purpose", "in", ["authentication", "step-up"])
      .where("consumed_at", "is", null)
      .executeTakeFirst();
    if (!ceremony || ceremony.expires_at <= nowIso()) return null;
    if (ceremony.purpose !== "authentication" && ceremony.purpose !== "step-up") return null;
    if (ceremony.purpose === "authentication" && !ceremony.mfa_challenge_hash) return null;
    const credential = await this.db
      .selectFrom("webauthn_credentials")
      .selectAll()
      .where("id", "=", response.id)
      .where("user_id", "=", ceremony.user_id)
      .executeTakeFirst();
    if (!credential) return null;

    const transports = parseTransports(credential.transports);
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: ceremony.challenge,
      expectedOrigin: ceremony.origin,
      expectedRPID: ceremony.rp_id,
      requireUserVerification: true,
      credential: {
        id: credential.id,
        publicKey: new Uint8Array(Buffer.from(credential.public_key, "base64url")),
        counter: credential.counter,
        ...(transports ? { transports } : {}),
      },
    });
    if (!verification.verified) return null;
    const now = nowIso();
    try {
      await this.db.transaction().execute(async (trx) => {
        const ceremonyClaim = await trx
          .updateTable("webauthn_challenges")
          .set({ consumed_at: now })
          .where("id", "=", ceremony.id)
          .where("consumed_at", "is", null)
          .where("expires_at", ">", now)
          .returning("id")
          .executeTakeFirst();
        if (!ceremonyClaim) throw new CeremonyClaimLost();
        if (ceremony.purpose === "authentication") {
          const mfaClaim = await trx
            .updateTable("mfa_challenges")
            .set({ consumed_at: now })
            .where("token_hash", "=", ceremony.mfa_challenge_hash as string)
            .where("user_id", "=", ceremony.user_id)
            .where("consumed_at", "is", null)
            .where("expires_at", ">", now)
            .returning("token_hash")
            .executeTakeFirst();
          if (!mfaClaim) throw new CeremonyClaimLost();
        }
        await trx
          .updateTable("webauthn_credentials")
          .set({ counter: verification.authenticationInfo.newCounter, last_used_at: now })
          .where("id", "=", credential.id)
          .execute();
      });
    } catch (error) {
      if (error instanceof CeremonyClaimLost) return null;
      throw error;
    }
    return { userId: ceremony.user_id, purpose: ceremony.purpose };
  }

  async remove(userId: string, credentialId: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom("webauthn_credentials")
      .where("id", "=", credentialId)
      .where("user_id", "=", userId)
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0) === 1;
  }

  /** Housekeeping: drop expired ceremony challenges (consumed rows expire minutes later anyway). */
  async pruneChallenges(): Promise<number> {
    const result = await this.db
      .deleteFrom("webauthn_challenges")
      .where("expires_at", "<", nowIso())
      .executeTakeFirst();
    return Number(result.numDeletedRows ?? 0);
  }
}

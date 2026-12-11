/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const emptyResponse = z.object({ ok: z.literal(true) });

export const postAuthMfaRecoveryCodesBodySchema = z.object({ password: z.string().min(1) });

export const postAuthMfaDisableBodySchema = z.object({
  password: z.string().min(1),
  code: z.string().min(1).max(64),
});

export const postAuthMfaStepUpBodySchema = z.object({ code: z.string().min(1).max(64) });

export const postAuthMfaConfirmBodySchema = z.object({ code: z.string().min(6).max(10) });

export const postAuthPasskeysRegisterVerifyBodySchema = z.object({
  ceremonyId: z.string().uuid(),
  name: z.string().trim().min(1).max(80),
  response: z.unknown(),
});

export const postAuthPasskeysRegisterOptionsBodySchema = z.object({
  preferredAuthenticatorType: z.enum(["localDevice", "securityKey"]),
});

export const postAuthMfaPasskeyVerifyBodySchema = z.object({
  ceremonyId: z.string().uuid(),
  response: z.unknown(),
});

export const postAuthMfaPasskeyOptionsBodySchema = z.object({ challengeToken: z.string().min(1) });

export const postAuthMfaVerifyBodySchema = z.object({
  challengeToken: z.string().min(1),
  code: z.string().min(1).max(64),
});

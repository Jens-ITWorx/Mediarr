/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const passwordBody = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(12).max(200),
  /** end other sessions — defaults ON, because a password change usually means "lock others out" */
  revokeOtherSessions: z.boolean().default(true),
});

export const putAdminUsersByIdDisabledBodySchema = z.object({
  disabled: z.boolean(),
  adminPassword: z.string().min(1),
});

export const deleteAccountSessionsByIdParamsSchema = z.object({ id: z.string() });

export const putAdminUsersByIdAdultAccessBodySchema = z
  .object({ granted: z.boolean(), adminPassword: z.string().min(1) })
  .strict();

export const postAdminUsersBodySchema = z.string().min(1);

export const postAdminUsersByIdMfaResetBodySchema = z.object({
  /** the acting admin re-proves themselves — a borrowed admin tab must not be enough */
  adminPassword: z.string().min(1),
  reason: z.string().min(3).max(300),
  revokeSessions: z.boolean().default(true),
});

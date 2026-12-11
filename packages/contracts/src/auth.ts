import { z } from "zod";

export const usernameSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-zA-Z0-9_.-]+$/, "letters, digits, dot, dash, underscore only");

export const passwordSchema = z.string().min(10).max(1024);

/** admin (full control), operator (search, acquire and job control; no configuration or security), user (viewer: read-only) */
export const userRoleSchema = z.enum(["admin", "operator", "user"]);
export type UserRole = z.infer<typeof userRoleSchema>;
export { ROLE_ACTION_MATRIX } from "./role-actions.js";

/** POST /api/v1/auth/setup — only permitted while zero users exist. */
export const setupRequestSchema = z.object({
  username: usernameSchema,
  password: passwordSchema,
  /** Deployment authority proof for first-admin setup on a non-loopback listener. */
  bootstrapToken: z.string().min(32).max(1024).optional(),
});

/** POST /api/v1/auth/login */
export const loginRequestSchema = z.object({
  username: usernameSchema,
  password: z.string().min(1).max(1024),
});

/** Explicit per-user permissions beyond the role (adult: TODO 259; never implied by admin). */
export const userPermissionSchema = z.enum(["adult"]);
export type UserPermission = z.infer<typeof userPermissionSchema>;

export const sessionUserSchema = z.object({
  id: z.string(),
  username: z.string(),
  role: userRoleSchema,
  permissions: z.array(userPermissionSchema).optional(),
});
export type SessionUser = z.infer<typeof sessionUserSchema>;

/** GET /api/v1/auth/session */
export const sessionResponseSchema = z.object({
  user: sessionUserSchema,
  expiresAt: z.string(),
  mfaRequired: z.boolean(),
  mfaVerifiedAt: z.string().nullable(),
  stepUpExpiresAt: z.string().nullable(),
  mfaEnrollmentRequired: z.boolean(),
  mfaPolicy: z.enum(["optional", "admins", "all"]),
  /** Private feature flags; present only for a user who may see the feature. */
  features: z.object({ adult: z.boolean() }).optional(),
  /**
   * SN004: the account's own presentation preferences, carried on the session read so Start needs
   * no extra request. Absent on older servers; `homeLayout: null` = nothing saved yet.
   */
  preferences: z
    .object({
      homeLayout: z
        .object({
          order: z.array(z.string().max(40)).max(32),
          hidden: z.array(z.string().max(40)).max(32),
          /** SN005: the phone-sized layout, when the account saved one */
          phone: z.object({ order: z.array(z.string().max(40)).max(32), hidden: z.array(z.string().max(40)).max(32) }).optional(),
        })
        .nullable(),
      /** SN097: the media types this account sees in menu, search and Start; null = all (presentation only) */
      mediaTypes: z.array(z.string().max(20)).max(20).nullable().optional(),
      /**
       * SN025/SN033/SN059/SN075: the account's shell choices — own shortcut keys, the order of the
       * media types in the menu, and which tour / "what is new" card it has seen. null = none saved.
       */
      shell: z
        .object({
          shortcuts: z.record(z.string().max(12), z.string().max(12)).optional(),
          navOrder: z.array(z.string().max(40)).max(20).optional(),
          tourDone: z.boolean().optional(),
          whatsNewSeen: z.string().max(40).optional(),
        })
        .nullable()
        .optional(),
      /** SN075: the account was created in the last seven days (the short tour may be offered) */
      newAccount: z.boolean().optional(),
      /**
       * SN092: the quiet hours of the enabled notification rules (administrators only), so the top
       * bar can say "Quiet until 07:00" without a request of its own. null = not shown to this role.
       */
      quiet: z
        .object({
          rules: z.number().int().min(0),
          windows: z.array(z.object({ window: z.string().max(40), bypassCritical: z.boolean() })).max(50),
        })
        .nullable()
        .optional(),
      /** ST103: interface language and density saved for the account; absent = nothing saved */
      display: z
        .object({
          locale: z.enum(["en", "nl"]).optional(),
          density: z.enum(["comfortable", "compact", "dense"]).optional(),
        })
        .nullable()
        .optional(),
    })
    .optional(),
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

/** GET /api/v1/auth/setup-status (unauthenticated by design: the login screen needs it) */
export const setupStatusResponseSchema = z.object({
  setupComplete: z.boolean(),
});
export type SetupStatusResponse = z.infer<typeof setupStatusResponseSchema>;

/**
 * Zod-free contract core (`@mediarr/contracts/core`). The web app's boot path (API client, live
 * activity feed) imports only these constants and types, so the first-paint chunk does not pull in
 * zod and every schema module. Keep this file free of runtime dependencies.
 */

/** All v1 routes mount under this prefix. Breaking changes require a new version prefix. */
export const API_V1 = "/api/v1";

/**
 * Stable machine-readable error codes. UI and integrations key behavior off these — never off
 * message text. Add codes; never repurpose them.
 */
export const ErrorCode = {
  // generic
  VALIDATION_FAILED: "VALIDATION_FAILED",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  INTERNAL: "INTERNAL",
  // auth
  UNAUTHENTICATED: "UNAUTHENTICATED",
  FORBIDDEN: "FORBIDDEN",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  RATE_LIMITED: "RATE_LIMITED",
  SETUP_ALREADY_COMPLETE: "SETUP_ALREADY_COMPLETE",
  CSRF_REJECTED: "CSRF_REJECTED",
  // effect boundary (V3-C1): a side-effecting request was suppressed by the active runtime mode
  EFFECT_DENIED: "EFFECT_DENIED",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * The single error envelope every Mediarr API error uses. `correlationId` ties the response to
 * structured log lines and the activity trace, so users can diagnose without shell access.
 * `apiErrorSchema` (in `error.ts`) validates exactly this shape.
 */
export interface ApiMessageDescriptor {
  key: string;
  params?: Record<string, string> | undefined;
}

export interface LocalizedApplicationMessage {
  message: string;
  displayMessage?: ApiMessageDescriptor | undefined;
}

export interface ApiError {
  code: ErrorCode;
  message: string;
  correlationId: string;
  details?: Record<string, unknown> | undefined;
  displayMessage?: ApiMessageDescriptor | undefined;
}

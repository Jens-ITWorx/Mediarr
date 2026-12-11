import { z } from "zod";
import {
  ErrorCode,
  type ApiError,
  type ApiMessageDescriptor,
  type LocalizedApplicationMessage,
} from "./core.js";

// ErrorCode, ApiError and API_V1 live in the zod-free `core.ts` entry (web first-paint path).
export { ErrorCode } from "./core.js";

/**
 * The single error envelope every Mediarr API error uses. `correlationId` ties the response to
 * structured log lines and (later) the activity trace, so users can diagnose without shell access.
 */
export const apiErrorSchema = z.object({
  code: z.enum(Object.values(ErrorCode) as [ErrorCode, ...ErrorCode[]]),
  message: z.string(),
  correlationId: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
  displayMessage: z
    .object({
      key: z.string().max(200),
      params: z
        .record(z.string(), z.string().max(4096))
        .refine((value) => Object.keys(value).length <= 32)
        .optional(),
    })
    .optional(),
});
export type { ApiError, ApiMessageDescriptor, LocalizedApplicationMessage } from "./core.js";

// The schema and the zod-free interface must describe the same envelope.
type SchemaApiError = z.infer<typeof apiErrorSchema>;
const _schemaMatchesCore: [SchemaApiError] extends [ApiError]
  ? [ApiError] extends [SchemaApiError]
    ? true
    : false
  : false = true;
void _schemaMatchesCore;

/** Application-level error carrying a stable code + HTTP status. Thrown anywhere server-side. */
export class AppError extends Error {
  readonly displayMessage?: ApiMessageDescriptor | undefined;
  constructor(
    readonly code: ErrorCode,
    message: string | LocalizedApplicationMessage,
    readonly statusCode: number,
    readonly details?: Record<string, unknown>
  ) {
    super(typeof message === "string" ? message : message.message);
    this.displayMessage = typeof message === "string" ? undefined : message.displayMessage;
    this.name = "AppError";
  }
}

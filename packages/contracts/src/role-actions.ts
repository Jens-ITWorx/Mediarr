/**
 * Which roles may perform each kind of action. The server enforces it (plugins/auth.ts) and the
 * web shows the same table (SN102), so the two can never drift apart.
 */
export const ROLE_ACTION_MATRIX = {
  READ_SEARCH: ["admin", "operator", "user"],
  // Operator (TODO 322): day-to-day acquisition and job control, never configuration or security
  ACQUIRE_MUTATE: ["admin", "operator"],
  JOB_CONTROL: ["admin", "operator"],
  ADMIN_CONFIGURATION: ["admin"],
  SECURITY_CONTROL: ["admin"],
} as const satisfies Record<string, readonly ("admin" | "operator" | "user")[]>;

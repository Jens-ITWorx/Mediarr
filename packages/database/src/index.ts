export * from "./types.js";
export * from "./connect.js";
export * from "./migrate.js";
export * from "./quality-profile-references.js";
export * from "./book-isbn-write.js";
export * from "./actor-context.js";
export * from "./subtitle-defaults.js";
export * from "./connection-health.js";
export { sql } from "kysely";
export type { ExpressionBuilder, Selectable, Transaction } from "kysely";

/** Current UTC time in the canonical stored format (ISO-8601, millisecond precision, Z). */
export function nowIso(): string {
  return new Date().toISOString();
}

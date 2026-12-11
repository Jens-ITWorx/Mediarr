import type { Kysely } from "kysely";

/**
 * Notification Intelligence (§1–§4) — a routing/policy layer ABOVE the durable Outbox, which keeps
 * doing exactly what it already does: deliver reliably, with retries.
 *
 * `notification_rules` decides WHO hears about WHAT. Rules are evaluated deterministically (by
 * priority, then id) so the same event always routes the same way and a rule can be pointed at.
 *
 * `notification_incidents` is the dedupe/grouping ledger. Ten provider failures in five minutes are
 * ONE incident with an occurrence count, not ten messages — and because the row carries the
 * delivered marker, an Outbox retry re-delivers the same incident rather than manufacturing a
 * second user-visible notification.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("notification_rules")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("target_id", "text", (c) =>
      c.notNull().references("notification_targets.id").onDelete("cascade")
    )
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("enabled", "integer", (c) => c.notNull().defaultTo(1))
    /** lower runs first; ties broken by id so evaluation is fully deterministic */
    .addColumn("priority", "integer", (c) => c.notNull().defaultTo(100))
    /** JSON string[]; empty = every class */
    .addColumn("event_classes", "text", (c) => c.notNull().defaultTo("[]"))
    .addColumn("min_severity", "text", (c) => c.notNull().defaultTo("info"))
    /** JSON string[]; empty = every domain */
    .addColumn("domains", "text", (c) => c.notNull().defaultTo("[]"))
    /** null = everyone; otherwise only events attributable to this user */
    .addColumn("user_id", "text")
    /** "HH:MM-HH:MM" local-clock window during which non-critical delivery is deferred */
    .addColumn("quiet_hours", "text")
    .addColumn("quiet_hours_bypass_critical", "integer", (c) => c.notNull().defaultTo(1))
    /** seconds; equivalent events inside this window collapse into one incident */
    .addColumn("group_window_seconds", "integer", (c) => c.notNull().defaultTo(300))
    /** hold eligible events for the digest instead of delivering immediately */
    .addColumn("digest", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("notification_rules_target")
    .on("notification_rules")
    .columns(["enabled", "priority"])
    .execute();

  await db.schema
    .createTable("notification_incidents")
    .addColumn("id", "text", (c) => c.primaryKey())
    /** (rule, class, subject) — the identity that makes a repeat a repeat */
    .addColumn("fingerprint", "text", (c) => c.notNull())
    .addColumn("rule_id", "text", (c) => c.notNull())
    .addColumn("target_id", "text", (c) => c.notNull())
    .addColumn("event_class", "text", (c) => c.notNull())
    .addColumn("severity", "text", (c) => c.notNull())
    .addColumn("domain", "text")
    .addColumn("resource_ref", "text")
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("detail", "text")
    .addColumn("occurrences", "integer", (c) => c.notNull().defaultTo(1))
    .addColumn("first_seen_at", "text", (c) => c.notNull())
    .addColumn("last_seen_at", "text", (c) => c.notNull())
    /** set once the outbox has been asked to deliver it — makes delivery idempotent */
    .addColumn("delivered_at", "text")
    /** set when the event is being held for a digest rather than delivered immediately */
    .addColumn("digest_pending", "integer", (c) => c.notNull().defaultTo(0))
    /** set when quiet hours deferred it; delivery happens when the window closes */
    .addColumn("deferred_until", "text")
    .addColumn("correlation_id", "text")
    .execute();
  await db.schema
    .createIndex("notification_incidents_fingerprint")
    .on("notification_incidents")
    .columns(["fingerprint", "last_seen_at"])
    .execute();
  await db.schema
    .createIndex("notification_incidents_pending")
    .on("notification_incidents")
    .columns(["delivered_at", "digest_pending"])
    .execute();

  /**
   * Backfill a default rule for every EXISTING target. Routing now requires a rule, so without this
   * an operator's configured notifications would silently stop arriving after an upgrade — the worst
   * possible failure mode for a notification system. The default is permissive (every class, every
   * domain, immediate delivery) so behaviour is preserved, and the operator can narrow it afterwards.
   */
  const targets = await db
    .selectFrom("notification_targets" as never)
    .select(["id" as never])
    .execute();
  const now = new Date().toISOString();
  for (const row of targets as { id: string }[]) {
    await db
      .insertInto("notification_rules" as never)
      .values({
        id: `default-${row.id}`,
        target_id: row.id,
        name: "Default (migrated)",
        enabled: 1,
        priority: 100,
        event_classes: "[]",
        min_severity: "info",
        domains: "[]",
        user_id: null,
        quiet_hours: null,
        quiet_hours_bypass_critical: 1,
        group_window_seconds: 300,
        digest: 0,
        created_at: now,
        updated_at: now,
      } as never)
      .execute();
  }

  // delivery health on the target itself — "is this channel actually working?"
  for (const [column, type, def] of [
    ["health", "text", "unknown"],
    ["last_success_at", "text", null],
    ["last_failure_at", "text", null],
    ["last_error", "text", null],
    ["consecutive_failures", "integer", 0],
  ] as const) {
    await db.schema
      .alterTable("notification_targets")
      .addColumn(column, type as "text", (c) => (def === null ? c : c.defaultTo(def)))
      .execute();
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("notification_incidents").execute();
  await db.schema.dropTable("notification_rules").execute();
  for (const column of [
    "health",
    "last_success_at",
    "last_failure_at",
    "last_error",
    "consecutive_failures",
  ]) {
    await db.schema.alterTable("notification_targets").dropColumn(column).execute();
  }
}

import { sql, type Kysely } from "kysely";

/**
 * Generic Library Integrity repair plans (master TODO 340). One durable record per reviewed repair
 * plan, built read-only from current evidence by a registered finding class, and one row per
 * concrete step. The single-use review token is never stored in clear (`token_hash` only), is bound
 * to the evidence revision the plan was built from and authorizes only the first run within its TTL:
 * execution re-derives that revision and refuses on drift. At most one planned/executing plan exists
 * per finding (partial unique index; SQLite and PostgreSQL both support partial indexes). Step
 * `params` stay server-side (they may name host paths); only `description`, `preconditions` and
 * `result` are projected to an API. `privacy_scope` hides adult-scope plans
 * from callers outside the adult privacy scope.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("integrity_repair_plans")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("finding_class", "text", (c) => c.notNull())
    .addColumn("target_key", "text", (c) => c.notNull())
    .addColumn("target", "text", (c) => c.notNull())
    .addColumn("resource_ref", "text")
    .addColumn("privacy_scope", "text")
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("evidence_revision", "text", (c) => c.notNull())
    .addColumn("token_hash", "text", (c) => c.notNull())
    .addColumn("mutation_op", "text", (c) => c.notNull())
    .addColumn("title", "text", (c) => c.notNull())
    .addColumn("summary", "text", (c) => c.notNull())
    .addColumn("correlation_id", "text", (c) => c.notNull())
    .addColumn("created_by", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addColumn("reviewed_by", "text")
    .addColumn("reviewed_at", "text")
    .addColumn("job_id", "text")
    .addColumn("refusal", "text")
    .addColumn("completed_at", "text")
    .execute();
  await db.schema
    .createIndex("integrity_repair_plans_status_idx")
    .on("integrity_repair_plans")
    .columns(["status", "updated_at"])
    .execute();
  await db.schema
    .createIndex("integrity_repair_plans_target_idx")
    .on("integrity_repair_plans")
    .columns(["finding_class", "target_key"])
    .execute();

  await sql`create unique index integrity_repair_plans_open_target_uq on integrity_repair_plans (finding_class, target_key) where status in ('planned', 'executing')`.execute(
    db
  );

  await db.schema
    .createTable("integrity_repair_steps")
    .addColumn("plan_id", "text", (c) =>
      c.notNull().references("integrity_repair_plans.id").onDelete("cascade")
    )
    .addColumn("ordinal", "integer", (c) => c.notNull())
    .addColumn("kind", "text", (c) => c.notNull())
    .addColumn("description", "text", (c) => c.notNull())
    .addColumn("params", "text", (c) => c.notNull())
    .addColumn("preconditions", "text", (c) => c.notNull())
    .addColumn("status", "text", (c) => c.notNull())
    .addColumn("attempts", "integer", (c) => c.notNull().defaultTo(0))
    .addColumn("result", "text")
    .addColumn("error", "text")
    .addColumn("started_at", "text")
    .addColumn("finished_at", "text")
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("integrity_repair_steps_pk", ["plan_id", "ordinal"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("integrity_repair_steps").ifExists().execute();
  await db.schema.dropTable("integrity_repair_plans").ifExists().execute();
}

import { type Kysely } from "kysely";

/**
 * Hierarchical policy inheritance (M27). A generic, entity-agnostic policy layer: assignments attach
 * a partial policy document to a scope node along the chain
 *   Global → Domain → Library → Source → Tag(s) → Entity → Edition → Representation
 * and the resolver merges them most-general → most-specific with field-level provenance, conflict
 * detection, conditional application and versioning. The engine never needs to know the concrete
 * entity tables — the caller supplies the scope chain for a given item.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("policy_assignments")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("scope_type", "text", (c) => c.notNull()) // global|domain|library|source|tag|entity|edition|representation
    .addColumn("scope_id", "text") // null only for the single global scope
    .addColumn("fields", "text", (c) => c.notNull()) // JSON partial policy document (absent field = inherit)
    .addColumn("conditions", "text") // JSON [{path,op,value}] — conditional application (AND); null = always
    .addColumn("priority", "integer", (c) => c.notNull()) // tie-break among same-level (e.g. tag) assignments
    .addColumn("version", "integer", (c) => c.notNull()) // bumped on every field change
    .addColumn("enabled", "integer", (c) => c.notNull())
    .addColumn("note", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addUniqueConstraint("policy_assignments_scope_key", ["scope_type", "scope_id"])
    .execute();

  // named presets that can be applied onto any scope node
  await db.schema
    .createTable("policy_templates")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("name", "text", (c) => c.notNull().unique())
    .addColumn("domain", "text") // null = any domain
    .addColumn("fields", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();

  // append-only audit of assignment field changes (policy provenance over time)
  await db.schema
    .createTable("policy_revisions")
    .addColumn("id", "text", (c) => c.primaryKey())
    .addColumn("assignment_id", "text", (c) => c.notNull().references("policy_assignments.id").onDelete("cascade"))
    .addColumn("version", "integer", (c) => c.notNull())
    .addColumn("fields", "text", (c) => c.notNull())
    .addColumn("changed_at", "text", (c) => c.notNull())
    .addColumn("actor", "text")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const t of ["policy_revisions", "policy_templates", "policy_assignments"]) {
    await db.schema.dropTable(t).execute();
  }
}

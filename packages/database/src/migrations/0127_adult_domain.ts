import { sql, type Kysely } from "kysely";

/**
 * Optional adult domain (master TODO 258/259, DECISION_LOG 2026-10-28). The domain is off until the
 * owner enables it, and only users holding the `adult` permission can see it (administrators are
 * not implicitly permitted). `privacy_correlations` and the `privacy_scope` columns let shared lists
 * hide rows that carry no adult resource ref of their own. See docs/execution/ADULT_DOMAIN_PLAN.md.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("user_permissions")
    .addColumn("user_id", "text", (c) => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("permission", "text", (c) => c.notNull())
    .addColumn("granted_by", "text")
    .addColumn("granted_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("user_permissions_pk", ["user_id", "permission"])
    .execute();

  await db.schema
    .createTable("privacy_correlations")
    .addColumn("correlation_id", "text", (c) => c.primaryKey())
    .addColumn("scope", "text", (c) => c.notNull())
    .addColumn("created_at", "text", (c) => c.notNull())
    .execute();
  await db.schema.alterTable("attention_incidents").addColumn("privacy_scope", "text").execute();
  await db.schema.alterTable("notification_incidents").addColumn("privacy_scope", "text").execute();

  await db.schema
    .createTable("adult_studios")
    .addColumn("identity_id", "text", (c) =>
      c.primaryKey().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("parent_identity_id", "text", (c) =>
      c.references("adult_studios.identity_id").onDelete("set null")
    )
    .addColumn("stashdb_id", "text")
    .addColumn("url", "text")
    .addColumn("image_url", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("adult_studios_stashdb_idx")
    .on("adult_studios")
    .column("stashdb_id")
    .unique()
    .where(sql<boolean>`stashdb_id is not null`)
    .execute();

  await db.schema
    .createTable("adult_performers")
    .addColumn("identity_id", "text", (c) =>
      c.primaryKey().references("media_identities.id").onDelete("cascade")
    )
    .addColumn("name", "text", (c) => c.notNull())
    .addColumn("disambiguation", "text")
    .addColumn("aliases", "text") // JSON string[]
    .addColumn("gender", "text")
    .addColumn("stashdb_id", "text")
    .addColumn("image_url", "text")
    .addColumn("created_at", "text", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .execute();
  await db.schema
    .createIndex("adult_performers_stashdb_idx")
    .on("adult_performers")
    .column("stashdb_id")
    .unique()
    .where(sql<boolean>`stashdb_id is not null`)
    .execute();

  // adult_scenes (migration 0008) becomes the item table for scenes and movies.
  const scene = db.schema.alterTable("adult_scenes");
  await scene.addColumn("content_kind", "text", (c) => c.notNull().defaultTo("scene")).execute();
  await scene
    .addColumn("studio_identity_id", "text", (c) =>
      c.references("adult_studios.identity_id").onDelete("set null")
    )
    .execute();
  await scene.addColumn("stashdb_id", "text").execute();
  await scene.addColumn("code", "text").execute();
  await scene.addColumn("details", "text").execute();
  await scene.addColumn("duration_seconds", "integer").execute();
  await scene.addColumn("image_url", "text").execute();
  await scene.addColumn("wanted", "integer", (c) => c.notNull().defaultTo(0)).execute();
  await scene
    .addColumn("quality_profile_id", "text", (c) =>
      c.references("quality_profiles.id").onDelete("set null")
    )
    .execute();
  await scene.addColumn("last_search_at", "text").execute();
  await scene.addColumn("last_error", "text").execute();
  await scene.addColumn("created_at", "text", (c) => c.notNull().defaultTo("")).execute();
  await scene.addColumn("updated_at", "text", (c) => c.notNull().defaultTo("")).execute();
  await db.schema
    .createIndex("adult_scenes_stashdb_idx")
    .on("adult_scenes")
    .column("stashdb_id")
    .unique()
    .where(sql<boolean>`stashdb_id is not null`)
    .execute();
  await db.schema
    .createIndex("adult_scenes_studio_date_idx")
    .on("adult_scenes")
    .columns(["studio_identity_id", "release_date"])
    .execute();
  await db.schema
    .createIndex("adult_scenes_wanted_idx")
    .on("adult_scenes")
    .columns(["monitored", "wanted"])
    .execute();

  await db.schema
    .createTable("adult_scene_performers")
    .addColumn("scene_identity_id", "text", (c) =>
      c.notNull().references("adult_scenes.identity_id").onDelete("cascade")
    )
    .addColumn("performer_identity_id", "text", (c) =>
      c.notNull().references("adult_performers.identity_id").onDelete("cascade")
    )
    .addColumn("as_name", "text")
    .addPrimaryKeyConstraint("adult_scene_performers_pk", ["scene_identity_id", "performer_identity_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("adult_scene_performers").ifExists().execute();
  await db.schema.dropIndex("adult_scenes_wanted_idx").ifExists().execute();
  await db.schema.dropIndex("adult_scenes_studio_date_idx").ifExists().execute();
  await db.schema.dropIndex("adult_scenes_stashdb_idx").ifExists().execute();
  for (const column of [
    "updated_at",
    "created_at",
    "last_error",
    "last_search_at",
    "quality_profile_id",
    "wanted",
    "image_url",
    "duration_seconds",
    "details",
    "code",
    "stashdb_id",
    "studio_identity_id",
    "content_kind",
  ])
    await db.schema.alterTable("adult_scenes").dropColumn(column).execute();
  await db.schema.dropTable("adult_performers").ifExists().execute();
  await db.schema.dropTable("adult_studios").ifExists().execute();
  await db.schema.alterTable("notification_incidents").dropColumn("privacy_scope").execute();
  await db.schema.alterTable("attention_incidents").dropColumn("privacy_scope").execute();
  await db.schema.dropTable("privacy_correlations").ifExists().execute();
  await db.schema.dropTable("user_permissions").ifExists().execute();
}

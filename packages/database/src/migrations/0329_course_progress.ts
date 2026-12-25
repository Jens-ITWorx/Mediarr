import type { Kysely } from "kysely";

/**
 * Courses (service matrix "Cursussen"): an operator enters a course by hand. A course gets an
 * optional description, and every account keeps its own place in each lesson: the resume position,
 * the length when known, and whether the lesson is finished. Progress is presentation state of one
 * account; it never touches media, files or automation. Removing a lesson or account removes its
 * progress. Portable SQLite / PostgreSQL.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema.alterTable("courses").addColumn("description", "text").execute();
  await db.schema
    .createTable("course_lesson_progress")
    .addColumn("user_id", "text", (c) => c.notNull().references("users.id").onDelete("cascade"))
    .addColumn("lesson_id", "text", (c) =>
      c.notNull().references("course_lessons.id").onDelete("cascade")
    )
    .addColumn("position_seconds", "integer", (c) => c.notNull())
    .addColumn("duration_seconds", "integer")
    .addColumn("finished", "integer", (c) => c.notNull())
    .addColumn("updated_at", "text", (c) => c.notNull())
    .addPrimaryKeyConstraint("course_lesson_progress_pk", ["user_id", "lesson_id"])
    .execute();
  await db.schema
    .createIndex("course_lesson_progress_lesson_idx")
    .on("course_lesson_progress")
    .column("lesson_id")
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("course_lesson_progress").execute();
  await db.schema.alterTable("courses").dropColumn("description").execute();
}

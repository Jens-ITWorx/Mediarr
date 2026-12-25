import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { statIdentity } from "@mediarr/storage";
import { containPath, WorkbenchPathError, type RegisteredRoot } from "@mediarr/workbench";

/**
 * Courses (service matrix "Cursussen"). A course is entered by hand: a title, an optional
 * description, and lessons grouped in modules. A lesson may point at one file that already sits in
 * a registered library root; Mediarr only records that file, it never moves, renames or deletes it.
 * Every account keeps its own place per lesson (resume position, finished), and the course offers
 * "continue where you left off" from that.
 *
 * Modules are the `module_name` / `module_position` of their lessons; a lesson without a module sits
 * in the unnamed group. `lesson_position` counts within the module.
 */

export interface CourseLessonProgressView {
  positionSeconds: number;
  durationSeconds: number | null;
  finished: boolean;
  updatedAt: string;
}

export interface CourseLessonView {
  id: string;
  title: string;
  position: number;
  file: { id: string; path: string; sizeBytes: number; missing: boolean } | null;
  progress: CourseLessonProgressView | null;
}

export interface CourseModuleView {
  name: string | null;
  position: number;
  lessons: CourseLessonView[];
}

export interface CourseResume {
  lessonId: string;
  title: string;
  moduleName: string | null;
  positionSeconds: number;
  /** "resume" = carry on inside a started lesson; "next" = start the first unfinished lesson. */
  reason: "resume" | "next";
}

export interface CourseDetail {
  identityId: string;
  title: string;
  description: string | null;
  modules: CourseModuleView[];
  lessons: number;
  finished: number;
  resume: CourseResume | null;
}

export interface CourseSummary {
  identityId: string;
  title: string;
  description: string | null;
  lessons: number;
  finished: number;
  resume: CourseResume | null;
}

export interface OrderedLesson {
  id: string;
  title: string;
  moduleName: string | null;
  modulePosition: number;
  lessonPosition: number;
}

export interface LessonProgressState {
  positionSeconds: number;
  finished: boolean;
  updatedAt: string;
}

/** Course order: module position first, then the lesson position, then id for a stable tie. */
export function orderCourseLessons<T extends OrderedLesson>(lessons: readonly T[]): T[] {
  return [...lessons].sort(
    (a, b) =>
      a.modulePosition - b.modulePosition ||
      a.lessonPosition - b.lessonPosition ||
      a.id.localeCompare(b.id)
  );
}

/**
 * "Continue where you left off": the most recently touched lesson that is started but not finished;
 * otherwise the first unfinished lesson after the last finished one in course order (or the first
 * unfinished lesson at all); null when every lesson is finished or the course is empty.
 */
export function courseResume(
  lessons: readonly OrderedLesson[],
  progress: ReadonlyMap<string, LessonProgressState>
): CourseResume | null {
  const ordered = orderCourseLessons(lessons);
  let started: { lesson: OrderedLesson; state: LessonProgressState } | null = null;
  for (const lesson of ordered) {
    const state = progress.get(lesson.id);
    if (!state || state.finished || state.positionSeconds <= 0) continue;
    if (!started || state.updatedAt > started.state.updatedAt) started = { lesson, state };
  }
  if (started)
    return {
      lessonId: started.lesson.id,
      title: started.lesson.title,
      moduleName: started.lesson.moduleName,
      positionSeconds: started.state.positionSeconds,
      reason: "resume",
    };
  let lastFinished = -1;
  ordered.forEach((lesson, index) => {
    if (progress.get(lesson.id)?.finished) lastFinished = index;
  });
  const next =
    ordered.slice(lastFinished + 1).find((lesson) => !progress.get(lesson.id)?.finished) ??
    ordered.find((lesson) => !progress.get(lesson.id)?.finished);
  return next
    ? { lessonId: next.id, title: next.title, moduleName: next.moduleName, positionSeconds: 0, reason: "next" }
    : null;
}

const notFound = (what: string) => new AppError(ErrorCode.NOT_FOUND, `${what} not found`, 404);
const invalid = (message: string) => new AppError(ErrorCode.VALIDATION_FAILED, message, 400);

async function requireCourse(db: Db, courseId: string): Promise<void> {
  const row = await db
    .selectFrom("courses")
    .select("identity_id")
    .where("identity_id", "=", courseId)
    .executeTakeFirst();
  if (!row) throw notFound("Course");
}

async function lessonRows(db: Db, courseId: string) {
  return db
    .selectFrom("course_lessons")
    .select(["id", "title", "module_name", "module_position", "lesson_position", "file_asset_id"])
    .where("course_identity_id", "=", courseId)
    .execute();
}

const asOrdered = (row: {
  id: string;
  title: string;
  module_name: string | null;
  module_position: number | null;
  lesson_position: number;
}): OrderedLesson => ({
  id: row.id,
  title: row.title,
  moduleName: row.module_name,
  modulePosition: Number(row.module_position ?? 0),
  lessonPosition: Number(row.lesson_position),
});

async function progressFor(db: Db, userId: string, lessonIds: string[]) {
  const map = new Map<string, CourseLessonProgressView>();
  if (lessonIds.length === 0) return map;
  const rows = await db
    .selectFrom("course_lesson_progress")
    .select(["lesson_id", "position_seconds", "duration_seconds", "finished", "updated_at"])
    .where("user_id", "=", userId)
    .where("lesson_id", "in", lessonIds)
    .execute();
  for (const row of rows)
    map.set(row.lesson_id, {
      positionSeconds: Number(row.position_seconds),
      durationSeconds: row.duration_seconds === null ? null : Number(row.duration_seconds),
      finished: Number(row.finished) === 1,
      updatedAt: row.updated_at,
    });
  return map;
}

export async function readCourse(db: Db, courseId: string, userId: string): Promise<CourseDetail> {
  const course = await db
    .selectFrom("courses")
    .select(["identity_id", "title", "description"])
    .where("identity_id", "=", courseId)
    .executeTakeFirst();
  if (!course) throw notFound("Course");
  const rows = await lessonRows(db, courseId);
  const progress = await progressFor(db, userId, rows.map((row) => row.id));
  const fileIds = rows.flatMap((row) => (row.file_asset_id ? [row.file_asset_id] : []));
  const files = new Map(
    (fileIds.length === 0
      ? []
      : await db
          .selectFrom("file_assets")
          .select(["id", "path", "size_bytes", "missing_since"])
          .where("id", "in", fileIds)
          .execute()
    ).map((file) => [file.id, file])
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const modules: CourseModuleView[] = [];
  for (const lesson of orderCourseLessons(rows.map(asOrdered))) {
    let module = modules.at(-1);
    if (!module || module.name !== lesson.moduleName || module.position !== lesson.modulePosition) {
      module = { name: lesson.moduleName, position: lesson.modulePosition, lessons: [] };
      modules.push(module);
    }
    const fileId = byId.get(lesson.id)!.file_asset_id;
    const file = fileId ? files.get(fileId) : undefined;
    module.lessons.push({
      id: lesson.id,
      title: lesson.title,
      position: lesson.lessonPosition,
      file: file
        ? { id: file.id, path: file.path, sizeBytes: Number(file.size_bytes), missing: file.missing_since !== null }
        : null,
      progress: progress.get(lesson.id) ?? null,
    });
  }
  return {
    identityId: course.identity_id,
    title: course.title,
    description: course.description,
    modules,
    lessons: rows.length,
    finished: [...progress.values()].filter((state) => state.finished).length,
    resume: courseResume(rows.map(asOrdered), progress),
  };
}

export async function listCourses(db: Db, userId: string): Promise<CourseSummary[]> {
  const courses = await db
    .selectFrom("courses")
    .select(["identity_id", "title", "description"])
    .orderBy("title")
    .orderBy("identity_id")
    .limit(1000)
    .execute();
  if (courses.length === 0) return [];
  const lessons = await db
    .selectFrom("course_lessons")
    .select(["id", "course_identity_id", "title", "module_name", "module_position", "lesson_position"])
    .where("course_identity_id", "in", courses.map((course) => course.identity_id))
    .execute();
  const progress = await progressFor(db, userId, lessons.map((lesson) => lesson.id));
  return courses.map((course) => {
    const own = lessons.filter((lesson) => lesson.course_identity_id === course.identity_id);
    return {
      identityId: course.identity_id,
      title: course.title,
      description: course.description,
      lessons: own.length,
      finished: own.filter((lesson) => progress.get(lesson.id)?.finished).length,
      resume: courseResume(own.map(asOrdered), progress),
    };
  });
}

export async function createCourse(
  trx: Db,
  input: { title: string; description: string | null }
): Promise<string> {
  const id = randomUUID();
  const now = nowIso();
  await trx.insertInto("media_identities").values({ id, kind: "course", created_at: now, updated_at: now }).execute();
  await trx
    .insertInto("courses")
    .values({ identity_id: id, title: input.title, description: input.description, site: null, creator: null, monitored: 0 })
    .execute();
  return id;
}

export async function updateCourse(
  trx: Db,
  courseId: string,
  input: { title?: string | undefined; description?: string | null | undefined }
): Promise<void> {
  await requireCourse(trx, courseId);
  const set: { title?: string; description?: string | null } = {};
  if (input.title !== undefined) set.title = input.title;
  if (input.description !== undefined) set.description = input.description;
  if (Object.keys(set).length > 0)
    await trx.updateTable("courses").set(set).where("identity_id", "=", courseId).execute();
}

/** Removes the course, its lessons and everyone's progress. Lesson files stay where they are. */
export async function deleteCourse(trx: Db, courseId: string): Promise<void> {
  await requireCourse(trx, courseId);
  const lessonIds = (await lessonRows(trx, courseId)).map((row) => row.id);
  if (lessonIds.length > 0)
    await trx.deleteFrom("course_lesson_progress").where("lesson_id", "in", lessonIds).execute();
  await trx.deleteFrom("course_lessons").where("course_identity_id", "=", courseId).execute();
  await trx.deleteFrom("courses").where("identity_id", "=", courseId).execute();
  await trx.deleteFrom("media_identities").where("id", "=", courseId).execute();
}

/** A new lesson goes to the end of its module; a new module goes after the existing ones. */
export async function addLesson(
  trx: Db,
  courseId: string,
  input: { title: string; moduleName: string | null }
): Promise<string> {
  await requireCourse(trx, courseId);
  const rows = (await lessonRows(trx, courseId)).map(asOrdered);
  const sameModule = rows.filter((row) => row.moduleName === input.moduleName);
  const modulePosition =
    sameModule[0]?.modulePosition ??
    (rows.length === 0 ? 0 : Math.max(...rows.map((row) => row.modulePosition)) + 1);
  const lessonPosition =
    sameModule.length === 0 ? 0 : Math.max(...sameModule.map((row) => row.lessonPosition)) + 1;
  const id = randomUUID();
  await trx
    .insertInto("course_lessons")
    .values({
      id,
      course_identity_id: courseId,
      module_name: input.moduleName,
      module_position: modulePosition,
      lesson_position: lessonPosition,
      title: input.title,
      file_asset_id: null,
    })
    .execute();
  return id;
}

async function requireLesson(trx: Db, courseId: string, lessonId: string) {
  const row = await trx
    .selectFrom("course_lessons")
    .select(["id", "file_asset_id"])
    .where("id", "=", lessonId)
    .where("course_identity_id", "=", courseId)
    .executeTakeFirst();
  if (!row) throw notFound("Lesson");
  return row;
}

export async function renameLesson(trx: Db, courseId: string, lessonId: string, title: string): Promise<void> {
  await requireLesson(trx, courseId, lessonId);
  await trx.updateTable("course_lessons").set({ title }).where("id", "=", lessonId).execute();
}

/** Removes the lesson and its progress; the lesson's file stays where it is. */
export async function deleteLesson(trx: Db, courseId: string, lessonId: string): Promise<void> {
  await requireLesson(trx, courseId, lessonId);
  await trx.deleteFrom("course_lesson_progress").where("lesson_id", "=", lessonId).execute();
  await trx.deleteFrom("course_lessons").where("id", "=", lessonId).execute();
}

/**
 * Sets the whole layout at once: the modules in order, each with its lessons in order. Every lesson
 * of the course must appear exactly once, so a stale page cannot drop or duplicate a lesson. This
 * reorders lessons, reorders modules and moves lessons between modules in one step.
 */
export async function reorderCourse(
  trx: Db,
  courseId: string,
  modules: readonly { name: string | null; lessonIds: readonly string[] }[]
): Promise<void> {
  await requireCourse(trx, courseId);
  const existing = new Set((await lessonRows(trx, courseId)).map((row) => row.id));
  const names = modules.map((module) => module.name);
  if (new Set(names).size !== names.length) throw invalid("Each module may appear only once.");
  const given = modules.flatMap((module) => module.lessonIds);
  if (
    given.length !== existing.size ||
    new Set(given).size !== given.length ||
    given.some((id) => !existing.has(id))
  )
    throw new AppError(
      ErrorCode.CONFLICT,
      "The lesson list changed. Reload the course and try again.",
      409
    );
  let modulePosition = 0;
  for (const module of modules) {
    if (module.lessonIds.length === 0) continue;
    for (const [lessonPosition, id] of module.lessonIds.entries())
      await trx
        .updateTable("course_lessons")
        .set({ module_name: module.name, module_position: modulePosition, lesson_position: lessonPosition })
        .where("id", "=", id)
        .where("course_identity_id", "=", courseId)
        .execute();
    modulePosition++;
  }
}

/**
 * Points a lesson at a file that already sits in a registered library root, or clears it (null).
 * The file is only recorded: it is never moved, renamed or deleted, and clearing keeps the file.
 */
export async function attachLessonFile(
  trx: Db,
  courseId: string,
  lessonId: string,
  filePath: string | null,
  roots: readonly RegisteredRoot[]
): Promise<void> {
  await requireLesson(trx, courseId, lessonId);
  if (filePath === null) {
    await trx.updateTable("course_lessons").set({ file_asset_id: null }).where("id", "=", lessonId).execute();
    return;
  }
  const libraryRoots = roots.filter((root) => root.kind === "library");
  let realPath: string;
  let absolutePath: string;
  try {
    ({ realPath, absolutePath } = await containPath(filePath, libraryRoots));
  } catch (error) {
    if (error instanceof WorkbenchPathError)
      throw invalid("Choose a file inside one of the registered library folders.");
    throw error;
  }
  const info = await lstat(realPath).catch(() => null);
  if (!info?.isFile()) throw invalid("No file exists at this location.");
  const existing = await trx
    .selectFrom("file_assets")
    .select(["id", "missing_since"])
    .where("path", "in", [...new Set([realPath, absolutePath])])
    .executeTakeFirst();
  const now = nowIso();
  let fileAssetId = existing?.id;
  if (existing?.missing_since)
    await trx
      .updateTable("file_assets")
      .set({ missing_since: null, updated_at: now })
      .where("id", "=", existing.id)
      .execute();
  if (!fileAssetId) {
    const identity = await statIdentity(realPath);
    fileAssetId = randomUUID();
    await trx
      .insertInto("file_assets")
      .values({
        id: fileAssetId,
        path: realPath,
        size_bytes: identity.sizeBytes,
        mtime: identity.mtime,
        device_id: identity.deviceId,
        inode: identity.inode,
        link_count: identity.linkCount,
        media_info: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
        verified_at: now,
        missing_since: null,
        discovered_at: now,
        created_at: now,
        updated_at: now,
      })
      .execute();
  }
  await trx.updateTable("course_lessons").set({ file_asset_id: fileAssetId }).where("id", "=", lessonId).execute();
}

/** Saves one account's place in one lesson. Finishing keeps the position; a finished lesson stays. */
export async function saveLessonProgress(
  trx: Db,
  courseId: string,
  lessonId: string,
  userId: string,
  input: { positionSeconds: number; durationSeconds?: number | null | undefined; finished: boolean }
): Promise<void> {
  await requireLesson(trx, courseId, lessonId);
  const positionSeconds =
    input.durationSeconds != null ? Math.min(input.positionSeconds, input.durationSeconds) : input.positionSeconds;
  const values = {
    position_seconds: positionSeconds,
    duration_seconds: input.durationSeconds ?? null,
    finished: input.finished ? 1 : 0,
    updated_at: nowIso(),
  };
  await trx
    .insertInto("course_lesson_progress")
    .values({ user_id: userId, lesson_id: lessonId, ...values })
    .onConflict((conflict) => conflict.columns(["user_id", "lesson_id"]).doUpdateSet(values))
    .execute();
}

/** Forgets one account's place in one lesson (mark as not started). */
export async function clearLessonProgress(trx: Db, courseId: string, lessonId: string, userId: string): Promise<void> {
  await requireLesson(trx, courseId, lessonId);
  await trx
    .deleteFrom("course_lesson_progress")
    .where("user_id", "=", userId)
    .where("lesson_id", "=", lessonId)
    .execute();
}

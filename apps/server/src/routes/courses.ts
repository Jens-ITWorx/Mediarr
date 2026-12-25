import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { RegisteredRoot } from "@mediarr/storage";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { authorizeAction, requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import {
  addLesson,
  attachLessonFile,
  clearLessonProgress,
  createCourse,
  deleteCourse,
  deleteLesson,
  listCourses,
  readCourse,
  renameLesson,
  reorderCourse,
  saveLessonProgress,
  updateCourse,
} from "../services/courses.js";

/**
 * Courses (service matrix "Cursussen"): manual entry, lesson order and per-account resume.
 * Reading and saving one's own progress is open to every signed-in role; changing a course is
 * admin-only. Every write runs in one transaction behind `authorizeDatabaseMutation`, so Observe
 * refuses it (the central deny-all guard refuses it as well).
 */
const courseParams = z.object({ id: z.uuid() }).strict();
const lessonParams = z.object({ id: z.uuid(), lessonId: z.uuid() }).strict();
const title = z.string().trim().min(1).max(300);
const description = z.string().trim().max(4000).nullable();
const moduleName = z.string().trim().min(1).max(200).nullable();
const createBody = z.object({ title, description: description.optional() }).strict();
const updateBody = z.object({ title: title.optional(), description: description.optional() }).strict();
const lessonBody = z.object({ title, moduleName: moduleName.optional() }).strict();
const renameBody = z.object({ title }).strict();
const orderBody = z
  .object({
    modules: z
      .array(z.object({ name: moduleName, lessonIds: z.array(z.uuid()).max(2000) }).strict())
      .max(500),
  })
  .strict();
const fileBody = z.object({ path: z.string().min(1).max(4096).nullable() }).strict();
const seconds = z.number().int().min(0).max(1_000_000);
const progressBody = z
  .object({ positionSeconds: seconds, durationSeconds: seconds.nullable().optional(), finished: z.boolean() })
  .strict();

const emptyToNull = (value: string | null | undefined) =>
  value === undefined ? undefined : value === null || value === "" ? null : value;

export function registerCourseRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Pick<Runtime, "authorizeDatabaseMutation"> & { workbench: { roots: () => RegisteredRoot[] } }
): void {
  const write = <T>(operation: string, run: (trx: Db) => Promise<T>) =>
    db.transaction().execute(async (trx) => {
      if (!(await runtime.authorizeDatabaseMutation(trx, operation)))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          "Changes are switched off right now (Observe).",
          503
        );
      return run(trx);
    });

  app.get("/courses", { schema: { tags: ["courses"] } }, async (req) => {
    const user = authorizeAction(req, "READ_SEARCH");
    return { courses: await listCourses(db, user.id) };
  });

  app.post("/courses", { schema: { body: createBody, tags: ["courses"] } }, async (req, reply) => {
    const user = requireAdmin(req);
    const body = req.body as z.infer<typeof createBody>;
    const id = await write("courses.create", (trx) =>
      createCourse(trx, { title: body.title, description: emptyToNull(body.description) ?? null })
    );
    reply.code(201);
    return readCourse(db, id, user.id);
  });

  app.get("/courses/:id", { schema: { params: courseParams, tags: ["courses"] } }, async (req) => {
    const user = authorizeAction(req, "READ_SEARCH");
    return readCourse(db, (req.params as z.infer<typeof courseParams>).id, user.id);
  });

  app.put(
    "/courses/:id",
    { schema: { params: courseParams, body: updateBody, tags: ["courses"] } },
    async (req) => {
      const user = requireAdmin(req);
      const { id } = req.params as z.infer<typeof courseParams>;
      const body = req.body as z.infer<typeof updateBody>;
      await write("courses.edit", (trx) =>
        updateCourse(trx, id, { title: body.title, description: emptyToNull(body.description) })
      );
      return readCourse(db, id, user.id);
    }
  );

  app.delete("/courses/:id", { schema: { params: courseParams, tags: ["courses"] } }, async (req) => {
    requireAdmin(req);
    const { id } = req.params as z.infer<typeof courseParams>;
    await write("courses.delete", (trx) => deleteCourse(trx, id));
    return { deleted: id };
  });

  app.post(
    "/courses/:id/lessons",
    { schema: { params: courseParams, body: lessonBody, tags: ["courses"] } },
    async (req, reply) => {
      const user = requireAdmin(req);
      const { id } = req.params as z.infer<typeof courseParams>;
      const body = req.body as z.infer<typeof lessonBody>;
      const lessonId = await write("courses.lesson.add", (trx) =>
        addLesson(trx, id, { title: body.title, moduleName: body.moduleName ?? null })
      );
      reply.code(201);
      return { lessonId, course: await readCourse(db, id, user.id) };
    }
  );

  app.put(
    "/courses/:id/lessons/:lessonId",
    { schema: { params: lessonParams, body: renameBody, tags: ["courses"] } },
    async (req) => {
      const user = requireAdmin(req);
      const { id, lessonId } = req.params as z.infer<typeof lessonParams>;
      const body = req.body as z.infer<typeof renameBody>;
      await write("courses.lesson.edit", (trx) => renameLesson(trx, id, lessonId, body.title));
      return readCourse(db, id, user.id);
    }
  );

  app.delete(
    "/courses/:id/lessons/:lessonId",
    { schema: { params: lessonParams, tags: ["courses"] } },
    async (req) => {
      const user = requireAdmin(req);
      const { id, lessonId } = req.params as z.infer<typeof lessonParams>;
      await write("courses.lesson.delete", (trx) => deleteLesson(trx, id, lessonId));
      return readCourse(db, id, user.id);
    }
  );

  app.put(
    "/courses/:id/order",
    { schema: { params: courseParams, body: orderBody, tags: ["courses"] } },
    async (req) => {
      const user = requireAdmin(req);
      const { id } = req.params as z.infer<typeof courseParams>;
      const body = req.body as z.infer<typeof orderBody>;
      await write("courses.order", (trx) => reorderCourse(trx, id, body.modules));
      return readCourse(db, id, user.id);
    }
  );

  app.put(
    "/courses/:id/lessons/:lessonId/file",
    { schema: { params: lessonParams, body: fileBody, tags: ["courses"] } },
    async (req) => {
      const user = requireAdmin(req);
      const { id, lessonId } = req.params as z.infer<typeof lessonParams>;
      const body = req.body as z.infer<typeof fileBody>;
      await write("courses.lesson.file", (trx) =>
        attachLessonFile(trx, id, lessonId, body.path, runtime.workbench.roots())
      );
      return readCourse(db, id, user.id);
    }
  );

  app.put(
    "/courses/:id/lessons/:lessonId/progress",
    { schema: { params: lessonParams, body: progressBody, tags: ["courses"] } },
    async (req) => {
      const user = authorizeAction(req, "READ_SEARCH");
      const { id, lessonId } = req.params as z.infer<typeof lessonParams>;
      const body = req.body as z.infer<typeof progressBody>;
      await write("courses.progress", (trx) => saveLessonProgress(trx, id, lessonId, user.id, body));
      return readCourse(db, id, user.id);
    }
  );

  app.delete(
    "/courses/:id/lessons/:lessonId/progress",
    { schema: { params: lessonParams, tags: ["courses"] } },
    async (req) => {
      const user = authorizeAction(req, "READ_SEARCH");
      const { id, lessonId } = req.params as z.infer<typeof lessonParams>;
      await write("courses.progress", (trx) => clearLessonProgress(trx, id, lessonId, user.id));
      return readCourse(db, id, user.id);
    }
  );
}

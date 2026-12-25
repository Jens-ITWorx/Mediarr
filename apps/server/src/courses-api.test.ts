import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { courseResume } from "./services/courses.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

/**
 * Service matrix "Cursussen": a course is entered by hand, its lessons and modules keep the order
 * the operator sets, lesson files must already sit in a registered library root (and are never
 * touched), and every account keeps its own resume position per lesson. Observe refuses changes.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let db: Db;
let admin: string;
let viewer: string;
let lessonFile: string;

const setDenyAll = (on: boolean) =>
  db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: on ? "1" : "0" }))
    .execute();

const cookieOf = (response: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${response.cookies.find((c) => c.name === "mediarr_session")!.value}`;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-courses-"));
  dbCtx = await createSqliteTestDb();
  db = dbCtx.handle.db;
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(db, { dataDir: tmp, pollMs: 30 });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  admin = cookieOf(setup);
  await createUser(db, { username: "student", password: "a-long-password", role: "user" });
  viewer = cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "student", password: "a-long-password" },
    })
  );
  // the default movie library root is a registered library root
  const folder = path.join(tmp, "media", "movies", "Course videos");
  mkdirSync(folder, { recursive: true });
  lessonFile = path.join(folder, "01 Welcome.mp4");
  writeFileSync(lessonFile, "lesson bytes");
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  await setDenyAll(false);
});

type Lesson = { id: string; title: string; file: { path: string } | null; progress: { positionSeconds: number; finished: boolean } | null };
type Course = {
  identityId: string;
  title: string;
  description: string | null;
  modules: { name: string | null; lessons: Lesson[] }[];
  resume: { lessonId: string; positionSeconds: number; reason: string } | null;
  finished: number;
};

const call = (method: "GET" | "POST" | "PUT" | "DELETE", url: string, cookie: string, payload?: unknown) =>
  app.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload === undefined ? {} : { payload: payload as object }) });

async function newCourse(): Promise<{ id: string; lessons: Record<string, string> }> {
  const created = await call("POST", "/courses", admin, { title: "Woodworking", description: "Hand tools first" });
  expect(created.statusCode, created.body).toBe(201);
  const id = (created.json() as Course).identityId;
  const lessons: Record<string, string> = {};
  for (const [title, moduleName] of [
    ["Welcome", "Basics"],
    ["Sharpening", "Basics"],
    ["First box", "Projects"],
  ] as const) {
    const added = await call("POST", `/courses/${id}/lessons`, admin, { title, moduleName });
    expect(added.statusCode, added.body).toBe(201);
    lessons[title] = added.json().lessonId as string;
  }
  return { id, lessons };
}

const titles = (course: Course) =>
  course.modules.map((module) => [module.name, module.lessons.map((lesson) => lesson.title)]);

describe("courses", () => {
  it("creates a course by hand with modules and lessons in order", async () => {
    const { id } = await newCourse();
    const read = await call("GET", `/courses/${id}`, viewer);
    expect(read.statusCode, read.body).toBe(200);
    const course = read.json() as Course;
    expect(course).toMatchObject({ title: "Woodworking", description: "Hand tools first" });
    expect(titles(course)).toEqual([
      ["Basics", ["Welcome", "Sharpening"]],
      ["Projects", ["First box"]],
    ]);
    expect(course.resume).toMatchObject({ reason: "next", positionSeconds: 0 });
    const list = await call("GET", "/courses", viewer);
    expect(list.json().courses.some((row: { identityId: string }) => row.identityId === id)).toBe(true);
  });

  it("only administrators change courses", async () => {
    const { id, lessons } = await newCourse();
    expect((await call("POST", "/courses", viewer, { title: "Nope" })).statusCode).toBe(403);
    expect((await call("PUT", `/courses/${id}/lessons/${lessons.Welcome}/file`, viewer, { path: lessonFile })).statusCode).toBe(403);
    expect((await call("DELETE", `/courses/${id}`, viewer)).statusCode).toBe(403);
  });

  it("reorders lessons, moves a lesson between modules and reorders modules", async () => {
    const { id, lessons } = await newCourse();
    const order = await call("PUT", `/courses/${id}/order`, admin, {
      modules: [
        { name: "Projects", lessonIds: [lessons["First box"], lessons.Sharpening] },
        { name: "Basics", lessonIds: [lessons.Welcome] },
      ],
    });
    expect(order.statusCode, order.body).toBe(200);
    expect(titles(order.json() as Course)).toEqual([
      ["Projects", ["First box", "Sharpening"]],
      ["Basics", ["Welcome"]],
    ]);
    // a stale page that forgets a lesson is refused instead of losing it
    const stale = await call("PUT", `/courses/${id}/order`, admin, {
      modules: [{ name: "Basics", lessonIds: [lessons.Welcome] }],
    });
    expect(stale.statusCode).toBe(409);
    // a lesson added later goes to the end of its module
    const added = await call("POST", `/courses/${id}/lessons`, admin, { title: "Glue-up", moduleName: "Projects" });
    expect(titles(added.json().course as Course)[0]).toEqual(["Projects", ["First box", "Sharpening", "Glue-up"]]);
  });

  it("attaches only files inside a registered library root and never touches them", async () => {
    const { id, lessons } = await newCourse();
    const attached = await call("PUT", `/courses/${id}/lessons/${lessons.Welcome}/file`, admin, { path: lessonFile });
    expect(attached.statusCode, attached.body).toBe(200);
    const lesson = (attached.json() as Course).modules[0]!.lessons[0]!;
    expect(lesson.file?.path).toMatch(/01 Welcome\.mp4$/);

    const outside = path.join(tmp, "elsewhere.mp4");
    writeFileSync(outside, "x");
    const refused = await call("PUT", `/courses/${id}/lessons/${lessons.Sharpening}/file`, admin, { path: outside });
    expect(refused.statusCode).toBe(400);
    const traversal = await call("PUT", `/courses/${id}/lessons/${lessons.Sharpening}/file`, admin, {
      path: path.join(tmp, "media", "movies", "..", "elsewhere.mp4"),
    });
    expect(traversal.statusCode).toBe(400);
    const missing = await call("PUT", `/courses/${id}/lessons/${lessons.Sharpening}/file`, admin, {
      path: path.join(tmp, "media", "movies", "Course videos", "nope.mp4"),
    });
    expect(missing.statusCode).toBe(400);

    // clearing the file, removing the lesson and removing the course leave the file in place
    expect((await call("PUT", `/courses/${id}/lessons/${lessons.Welcome}/file`, admin, { path: null })).statusCode).toBe(200);
    await call("PUT", `/courses/${id}/lessons/${lessons.Sharpening}/file`, admin, { path: lessonFile });
    expect((await call("DELETE", `/courses/${id}/lessons/${lessons.Sharpening}`, admin)).statusCode).toBe(200);
    expect((await call("DELETE", `/courses/${id}`, admin)).statusCode).toBe(200);
    expect(existsSync(lessonFile)).toBe(true);
    expect(readFileSync(lessonFile, "utf8")).toBe("lesson bytes");
    expect((await call("GET", `/courses/${id}`, admin)).statusCode).toBe(404);
  });

  it("remembers each account's own place and continues where it left off", async () => {
    const { id, lessons } = await newCourse();
    const finish = await call("PUT", `/courses/${id}/lessons/${lessons.Welcome}/progress`, viewer, {
      positionSeconds: 300,
      durationSeconds: 300,
      finished: true,
    });
    expect(finish.statusCode, finish.body).toBe(200);
    expect((finish.json() as Course).resume).toMatchObject({ lessonId: lessons.Sharpening, reason: "next" });

    const midway = await call("PUT", `/courses/${id}/lessons/${lessons["First box"]}/progress`, viewer, {
      positionSeconds: 754,
      finished: false,
    });
    const mine = midway.json() as Course;
    expect(mine.resume).toEqual(
      expect.objectContaining({ lessonId: lessons["First box"], positionSeconds: 754, reason: "resume" })
    );
    expect(mine.finished).toBe(1);

    // the administrator has a separate place in the same course
    const theirs = (await call("GET", `/courses/${id}`, admin)).json() as Course;
    expect(theirs.finished).toBe(0);
    expect(theirs.resume).toMatchObject({ lessonId: lessons.Welcome, reason: "next" });
    expect(theirs.modules.flatMap((module) => module.lessons).every((lesson) => lesson.progress === null)).toBe(true);

    // the place survives a new read and the list shows the same resume point
    const list = (await call("GET", "/courses", viewer)).json().courses as { identityId: string; resume: Course["resume"] }[];
    expect(list.find((row) => row.identityId === id)?.resume).toMatchObject({ lessonId: lessons["First box"], positionSeconds: 754 });

    // "mark as not started" forgets the place
    const cleared = await call("DELETE", `/courses/${id}/lessons/${lessons["First box"]}/progress`, viewer);
    expect((cleared.json() as Course).resume).toMatchObject({ lessonId: lessons.Sharpening, reason: "next" });
  });

  it("refuses every change under Observe and leaves the data alone", async () => {
    const { id, lessons } = await newCourse();
    await setDenyAll(true);
    const attempts = [
      await call("POST", "/courses", admin, { title: "Under Observe" }),
      await call("PUT", `/courses/${id}`, admin, { title: "Renamed" }),
      await call("POST", `/courses/${id}/lessons`, admin, { title: "Extra", moduleName: null }),
      await call("PUT", `/courses/${id}/order`, admin, {
        modules: [{ name: "Basics", lessonIds: [lessons.Sharpening, lessons.Welcome, lessons["First box"]] }],
      }),
      await call("PUT", `/courses/${id}/lessons/${lessons.Welcome}/file`, admin, { path: lessonFile }),
      await call("PUT", `/courses/${id}/lessons/${lessons.Welcome}/progress`, viewer, { positionSeconds: 10, finished: false }),
      await call("DELETE", `/courses/${id}`, admin),
    ];
    for (const attempt of attempts) expect(attempt.statusCode, attempt.body).toBe(503);
    await setDenyAll(false);
    const course = (await call("GET", `/courses/${id}`, viewer)).json() as Course;
    expect(course.title).toBe("Woodworking");
    expect(titles(course)).toEqual([
      ["Basics", ["Welcome", "Sharpening"]],
      ["Projects", ["First box"]],
    ]);
    expect(course.modules[0]!.lessons[0]!.file).toBeNull();
    expect(course.modules[0]!.lessons[0]!.progress).toBeNull();
    expect(await db.selectFrom("courses").select("identity_id").where("title", "=", "Under Observe").execute()).toEqual([]);
  });

  it("refuses inside the transaction when the runtime denies the write", async () => {
    const { id } = await newCourse();
    const original = runtime.authorizeDatabaseMutation;
    const seen: string[] = [];
    runtime.authorizeDatabaseMutation = async (_db, operation) => {
      seen.push(operation);
      return null;
    };
    try {
      const refused = await call("PUT", `/courses/${id}`, admin, { title: "Renamed" });
      expect(refused.statusCode).toBe(503);
    } finally {
      runtime.authorizeDatabaseMutation = original;
    }
    expect(seen).toEqual(["courses.edit"]);
    expect(((await call("GET", `/courses/${id}`, admin)).json() as Course).title).toBe("Woodworking");
  });
});

describe("courseResume", () => {
  const lesson = (id: string, modulePosition: number, lessonPosition: number) => ({
    id,
    title: id,
    moduleName: null,
    modulePosition,
    lessonPosition,
  });
  const lessons = [lesson("c", 1, 0), lesson("a", 0, 0), lesson("b", 0, 1)];

  it("starts at the first lesson in course order", () => {
    expect(courseResume(lessons, new Map())?.lessonId).toBe("a");
  });
  it("prefers the most recently started unfinished lesson", () => {
    const progress = new Map([
      ["a", { positionSeconds: 20, finished: false, updatedAt: "2026-01-01T00:00:00.000Z" }],
      ["c", { positionSeconds: 40, finished: false, updatedAt: "2026-01-02T00:00:00.000Z" }],
    ]);
    expect(courseResume(lessons, progress)).toMatchObject({ lessonId: "c", positionSeconds: 40, reason: "resume" });
  });
  it("continues after the last finished lesson and is done when all are finished", () => {
    const done = (updatedAt: string) => ({ positionSeconds: 0, finished: true, updatedAt });
    expect(courseResume(lessons, new Map([["b", done("x")]]))?.lessonId).toBe("c");
    expect(courseResume(lessons, new Map([["c", done("x")]]))?.lessonId).toBe("a");
    expect(courseResume(lessons, new Map(["a", "b", "c"].map((id) => [id, done("x")])))).toBeNull();
  });
});

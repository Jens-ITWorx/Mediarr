import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  MovieRepository,
  MovieRepresentationRepository,
} from "@mediarr/domain";
import { captureDurableMediaIntegrityEvidence } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { activateMovieRepresentation } from "./services/compatRepresentation.js";
import { createUser } from "./services/users.js";
import { IntegrityRepairExecutor } from "./services/integrityRepairExecutor.js";
import { z } from "zod";

/**
 * Master TODO 340 — the generic Library Integrity repair-plan executor: read-only dry-run, durable
 * reviewed plans with an evidence-bound token, execution as a durable job with per-step status,
 * refusal on drift, crash/resume, idempotent retry, deny-all gating, role checks and adult privacy.
 * The migrated classes' legacy endpoints keep their own tests (corruption-repair.test.ts,
 * media-server-drift-refresh.test.ts) unchanged.
 */
const PASSWORD = "correct-horse-battery";
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string;
let adminCookie: string, userCookie: string, permittedCookie: string;
const db = () => dbCtx.handle.db;
const cookieOf = (res: { cookies: { name: string; value: string }[] }) =>
  `mediarr_session=${res.cookies.find((c) => c.name === "mediarr_session")!.value}`;
const call = (
  cookie: string,
  method: "GET" | "POST" | "PUT",
  url: string,
  payload?: Record<string, unknown>
) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload ? { payload } : {}),
  });
const login = async (username: string) =>
  cookieOf(
    await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username, password: PASSWORD },
    })
  );

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-integrity-repair-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  await ensureDefaultPolicies(db());
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: PASSWORD },
  });
  adminCookie = cookieOf(setup);
  await createUser(db(), { username: "viewer", password: PASSWORD, role: "user" });
  userCookie = await login("viewer");
  const permitted = await call(adminCookie, "POST", "/admin/users", {
    username: "permitted",
    password: PASSWORD,
    role: "admin",
    adminPassword: PASSWORD,
  });
  expect(permitted.statusCode, permitted.body).toBeLessThan(300);
  const grant = await call(adminCookie, "PUT", `/admin/users/${permitted.json().id}/adult-access`, {
    granted: true,
    adminPassword: PASSWORD,
  });
  expect(grant.statusCode, grant.body).toBe(200);
  permittedCookie = await login("permitted");
  await runtime.mode.setObserve(false);
}, 120_000);

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const root = (domain: string) =>
  runtime.workbench.roots().find((r) => r.kind === "library" && r.domain === domain)!.path;

async function insertAsset(filePath: string, mediaInfo: string | null) {
  const id = randomUUID();
  const now = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await db()
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: 10,
      mtime: null,
      media_info: mediaInfo,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

async function corruptMovie() {
  const title = `Exec-${randomUUID().slice(0, 6)}`;
  const movieId = await new MovieRepository(db()).create({ title, year: 2020 });
  await activateMovieRepresentation(db(), movieId, { slotKey: "1080p", label: "HD" });
  const edition = await db()
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movieId)
    .where("is_default", "=", 1)
    .executeTakeFirstOrThrow();
  const reps = new MovieRepresentationRepository(db());
  const rep = await reps.ensureSlot({ editionId: edition.id, slotKey: "1080p", monitored: true });
  await db()
    .updateTable("movie_representations")
    .set({ status: "filled" })
    .where("id", "=", rep)
    .execute();
  const filePath = path.join(root("movie"), title, "1080p.mkv");
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `bytes of ${filePath}`);
  const captured = await captureDurableMediaIntegrityEvidence(filePath, {
    hasAudio: false,
    corruptionRunner: async () => ({ ok: false, failureKind: "decode_frame_errors", contentProtection: "clear", diagnostics: ["decode error at 00:12:01"] }),
    toolVersionRunner: async () => "ffmpeg fixture decoder",
  });
  if (captured.status !== "captured") throw new Error("fixture changed while capturing");
  const assetId = await insertAsset(filePath, JSON.stringify({ integrity: captured.record }));
  await reps.attachFile(rep, assetId);
  return { movieId, assetId, filePath, rep };
}

async function snapshot() {
  const count = async (table: string) =>
    Number(
      (
        await db()
          .selectFrom(table as "jobs")
          .select((eb) => eb.fn.countAll<number>().as("n"))
          .executeTakeFirstOrThrow()
      ).n
    );
  const tables = [
    "integrity_repair_plans",
    "integrity_repair_steps",
    "events",
    "outbox",
    "attention_incidents",
    "recycle_items",
    "recycle_intents",
    "jobs",
    "file_assets",
  ];
  const counts: Record<string, number> = {};
  for (const table of tables) counts[table] = await count(table);
  const assets = await db().selectFrom("file_assets").selectAll().orderBy("id").execute();
  return { counts, assets };
}

async function settle(planId: string, cookie = adminCookie) {
  for (let i = 0; i < 200; i++) {
    const plan = (await call(cookie, "GET", `/integrity/repairs/plans/${planId}`)).json();
    if (["completed", "refused", "failed"].includes(plan.status)) return plan;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("plan did not settle");
}

const createPlan = (findingClass: string, target: Record<string, unknown>, cookie = adminCookie) =>
  call(cookie, "POST", "/integrity/repairs/plans", { findingClass, target });
const execute = (planId: string, token: string, cookie = adminCookie) =>
  call(cookie, "POST", `/integrity/repairs/plans/${planId}/execute`, { token, reviewed: true });

async function jellyfin(settings: Record<string, unknown> = {}) {
  const response = await call(adminCookie, "POST", "/integrations", {
    kind: "jellyfin",
    name: `JF ${randomUUID().slice(0, 4)}`,
    settings: { url: "http://127.0.0.1:1", apiKey: "jf-test-key", ...settings },
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().id as string;
}

async function setDenyAll(on: boolean) {
  await db()
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: on ? "1" : "0" }))
    .execute();
}

describe("integrity repair executor", () => {
  it("registers the migrated, review, absent-record, Podcast, Music and Audiobook corruption classes", async () => {
    const res = await call(adminCookie, "GET", "/integrity/repairs/classes");
    expect(res.statusCode).toBe(200);
    expect(res.json().classes.map((c: { id: string }) => c.id)).toEqual([
      "corruption.recycle",
      "media-server.not-listed",
      "case-fold-collision.review",
      "stale-record.forget-absent-unreferenced",
      "corruption.audiobook-part-recycle",
      "corruption.podcast-recycle",
      "corruption.music-rendition-recycle",
    ]);
  });

  it("dry-run is a read-only snapshot with concrete steps and no host paths", async () => {
    const { assetId } = await corruptMovie();
    const before = await snapshot();
    const res = await call(adminCookie, "POST", "/integrity/repairs/dry-run", {
      findingClass: "corruption.recycle",
      target: { assetId },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      readOnly: true,
      canExecute: true,
      findingClass: "corruption.recycle",
    });
    expect(body.steps).toHaveLength(1);
    expect(body.steps[0]).toMatchObject({
      kind: "recycle-corrupt-file",
      preconditions: { freshFullDecodeCorruption: true, singleOwner: true },
    });
    expect(res.body).not.toContain(root("movie"));
    expect(await snapshot()).toEqual(before);
  });

  it("executes a reviewed corruption plan as a durable job with per-step status and audit", async () => {
    const { movieId, assetId, filePath, rep } = await corruptMovie();
    const created = await createPlan("corruption.recycle", { assetId });
    expect(created.statusCode, created.body).toBe(201);
    const { plan, token } = created.json();
    expect(plan.status).toBe("planned");
    expect(plan.steps[0].status).toBe("pending");
    expect(created.body).not.toContain(root("movie"));
    expect(
      await db()
        .selectFrom("integrity_repair_plans")
        .select("token_hash")
        .where("id", "=", plan.id)
        .executeTakeFirstOrThrow()
    ).not.toEqual({ token_hash: token });

    const started = await execute(plan.id, token);
    expect(started.statusCode, started.body).toBe(202);
    expect(started.json().jobId).toEqual(expect.any(String));
    const done = await settle(plan.id);
    expect(done.status).toBe("completed");
    expect(done.jobActive).toBe(false);
    expect(done.steps[0]).toMatchObject({
      status: "done",
      attempts: 1,
      result: { status: "removed", filesRecycled: 1 },
    });
    expect(existsSync(filePath)).toBe(false);
    const movie = await db()
      .selectFrom("movies")
      .select("monitored")
      .where("identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    expect(movie.monitored).toBe(1);
    const status = await db()
      .selectFrom("movie_representations")
      .select("status")
      .where("id", "=", rep)
      .executeTakeFirstOrThrow();
    expect(status.status).toBe("wanted");
    const events = await db()
      .selectFrom("events")
      .select("type")
      .where("type", "like", "integrity.repair.%")
      .where("payload", "like", `%${plan.id}%`)
      .execute();
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        "integrity.repair.planned",
        "integrity.repair.executing",
        "integrity.repair.step",
        "integrity.repair.completed",
      ])
    );
    // A completed plan is never executed twice.
    expect((await execute(plan.id, token)).statusCode).toBe(409);

    // Crash after the recycle but before the step was recorded: the deletion journal under this
    // plan's correlation attributes the recycle, so the resumed step is already done (no 2nd effect).
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "executing" })
      .where("id", "=", plan.id)
      .execute();
    await db()
      .updateTable("integrity_repair_steps")
      .set({ status: "running", result: null })
      .where("plan_id", "=", plan.id)
      .execute();
    expect(
      await runtime.integrityRepairs.run({
        jobId: "recycle-replay",
        payload: { planId: plan.id },
        signal: new AbortController().signal,
      })
    ).toMatchObject({ status: "completed" });
    const replayed = (await call(adminCookie, "GET", `/integrity/repairs/plans/${plan.id}`)).json();
    expect(replayed.steps[0].status).toBe("already_done");
  });

  it("Safe Mode: dry-run reports plan-only and execution refuses up front without refusing the plan", async () => {
    const { assetId, filePath } = await corruptMovie();
    const setMode = async (mode: string) => {
      await db().deleteFrom("app_settings").where("key", "=", "runtime.mode").execute();
      await db()
        .insertInto("app_settings")
        .values({ key: "runtime.mode", value: mode, updated_at: nowIso() })
        .execute();
    };
    await setMode("safe");
    try {
      const dry = (
        await call(adminCookie, "POST", "/integrity/repairs/dry-run", {
          findingClass: "corruption.recycle",
          target: { assetId },
        })
      ).json();
      expect(dry.canExecute).toBe(false);
      expect(dry.executionDeniedReason).toMatch(/Safe Mode/);
      const { plan, token } = (await createPlan("corruption.recycle", { assetId })).json();
      const refused = await execute(plan.id, token);
      expect(refused.statusCode).toBe(503);
      expect(refused.json().message).toMatch(/Safe Mode/);
      expect(
        (await call(adminCookie, "GET", `/integrity/repairs/plans/${plan.id}`)).json().status
      ).toBe("planned");
      await setMode("normal");
      expect((await execute(plan.id, token)).statusCode).toBe(202);
      expect((await settle(plan.id)).status).toBe("completed");
      expect(existsSync(filePath)).toBe(false);
    } finally {
      await setMode("normal");
    }
  });

  it("expires an unstarted review after 24 hours", async () => {
    const { assetId, filePath } = await corruptMovie();
    const { plan, token } = (await createPlan("corruption.recycle", { assetId })).json();
    await db()
      .updateTable("integrity_repair_plans")
      .set({ created_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() })
      .where("id", "=", plan.id)
      .execute();
    const expired = await execute(plan.id, token);
    expect(expired.statusCode).toBe(409);
    expect(expired.json().message).toMatch(/expired/);
    expect(
      (await call(adminCookie, "GET", `/integrity/repairs/plans/${plan.id}`)).json().status
    ).toBe("refused");
    expect(existsSync(filePath)).toBe(true);
  });

  it("supersedes failed and abandoned plans, blocks a review while a job runs, and never refuses a plan a racing submit started", async () => {
    let jobState: string | null = null;
    let flip: string | null = null;
    let revision = "r1";
    const executor = new IntegrityRepairExecutor({
      db: db(),
      enqueue: async () => randomUUID(),
      jobStatus: async () => jobState,
      appendEvent: async () => undefined,
      authorize: async () => true,
    });
    executor.register({
      id: "test.fake",
      label: "fake",
      description: "fake",
      effect: "database",
      targetSchema: z.object({ k: z.string() }).strict(),
      isAdult: async () => false,
      async plan() {
        if (flip)
          await db()
            .updateTable("integrity_repair_plans")
            .set({ status: "executing" })
            .where("id", "=", flip)
            .execute();
        return {
          revision,
          resourceRef: null,
          title: "fake",
          summary: {},
          mutationOp: "test.fake",
          steps: [{ kind: "noop", description: "noop", params: {}, preconditions: {} }],
        };
      },
      check: async () => ({ state: "ready" }),
      execute: async () => ({}),
    });
    const scope = { adult: false };
    const status = async (id: string) => (await executor.getPlan(id, scope)).status;
    const create = () => executor.createPlan("test.fake", { k: "a" }, "tester", scope, "c");

    const first = await create();
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "failed" })
      .where("id", "=", first.plan.id)
      .execute();
    const second = await create();
    expect(await status(first.plan.id)).toBe("refused");
    // An executing plan whose job is gone is abandoned and superseded too.
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "executing", job_id: "gone" })
      .where("id", "=", second.plan.id)
      .execute();
    const third = await create();
    expect(await status(second.plan.id)).toBe("refused");
    // While a job is active, a new review is refused with an explanation.
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "executing", job_id: "live" })
      .where("id", "=", third.plan.id)
      .execute();
    jobState = "running";
    await expect(create()).rejects.toThrow(/running now/);
    // The partial unique index allows one planned/executing plan per finding.
    const duplicate = await db()
      .selectFrom("integrity_repair_plans")
      .selectAll()
      .where("id", "=", third.plan.id)
      .executeTakeFirstOrThrow();
    await expect(
      db()
        .insertInto("integrity_repair_plans")
        .values({ ...duplicate, id: randomUUID(), status: "planned" })
        .execute()
    ).rejects.toThrow(/unique/i);
    jobState = "succeeded";
    const fourth = await create();
    expect(await status(third.plan.id)).toBe("refused");

    // Race: another submit claims the plan while this one re-derives drifted evidence.
    flip = fourth.plan.id;
    revision = "r2";
    await expect(
      executor.execute(fourth.plan.id, fourth.token, "tester", scope, "c")
    ).rejects.toThrow(/concurrently/);
    expect(await status(fourth.plan.id)).toBe("executing");
  });

  it("refuses a forged token and refuses the plan when the evidence drifted", async () => {
    const { assetId, filePath } = await corruptMovie();
    const { plan, token } = (await createPlan("corruption.recycle", { assetId })).json();
    expect((await execute(plan.id, "0".repeat(64))).statusCode).toBe(409);
    // The first run always needs the token.
    expect(
      (
        await call(adminCookie, "POST", `/integrity/repairs/plans/${plan.id}/execute`, {
          reviewed: true,
        })
      ).statusCode
    ).toBe(409);
    expect(
      (await call(adminCookie, "GET", `/integrity/repairs/plans/${plan.id}`)).json().status
    ).toBe("planned");

    writeFileSync(filePath, "replaced bytes after the decode");
    const refused = await execute(plan.id, token);
    expect(refused.statusCode).toBe(409);
    const after = (await call(adminCookie, "GET", `/integrity/repairs/plans/${plan.id}`)).json();
    expect(after.status).toBe("refused");
    expect(after.refusal).toMatch(/stale|changed/i);
    expect(after.steps[0].status).toBe("pending");
    expect(existsSync(filePath)).toBe(true);
    // A refused plan stays refused.
    expect((await execute(plan.id, token)).statusCode).toBe(409);
  });

  it("refuses a step whose preconditions drifted after the plan started", async () => {
    const { assetId, filePath } = await corruptMovie();
    const { plan } = (await createPlan("corruption.recycle", { assetId })).json();
    // As if execution had been accepted and the bytes then changed before the step ran.
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "executing" })
      .where("id", "=", plan.id)
      .execute();
    writeFileSync(filePath, "changed between review and step");
    const result = await runtime.integrityRepairs.run({
      jobId: "manual",
      payload: { planId: plan.id },
      signal: new AbortController().signal,
    });
    expect(result).toMatchObject({ status: "refused", step: 0 });
    const view = (await call(adminCookie, "GET", `/integrity/repairs/plans/${plan.id}`)).json();
    expect(view.status).toBe("refused");
    expect(view.steps[0].status).toBe("refused");
    expect(existsSync(filePath)).toBe(true);
  });

  it("resumes an interrupted plan and retries idempotently (media-server rescan)", async () => {
    const file = await new FileAssetRepository(db()).upsertByPath({
      path: path.join(root("movie"), "Resume", "resume.mkv"),
      sizeBytes: 1,
      mtime: nowIso(),
    });
    const integrationId = await jellyfin();
    const target = { integrationId, paths: [file.path, file.path] };
    const dry = await call(adminCookie, "POST", "/integrity/repairs/dry-run", {
      findingClass: "media-server.not-listed",
      target,
    });
    expect(dry.statusCode, dry.body).toBe(200);
    expect(dry.body).not.toContain(file.path);
    const { plan, token } = (await createPlan("media-server.not-listed", target)).json();
    expect(plan.steps[0].description).toMatch(/rescan 1 present library file/);

    // Crash before the effect: plan accepted, step pending, no job ran.
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "executing", reviewed_by: null })
      .where("id", "=", plan.id)
      .execute();
    const signal = new AbortController().signal;
    expect(
      await runtime.integrityRepairs.run({ jobId: "a", payload: { planId: plan.id }, signal })
    ).toMatchObject({ status: "completed" });
    const outboxRows = () =>
      db()
        .selectFrom("outbox")
        .select(["id", "payload"])
        .where("kind", "=", "mediaserver.refresh")
        .where("dedupe_key", "=", `integrity-repair:${plan.id}:0`)
        .execute();
    expect(await outboxRows()).toHaveLength(1);
    expect(JSON.parse((await outboxRows())[0]!.payload)).toEqual({
      integrationId,
      paths: [file.path],
    });

    // Crash after the effect but before the step was recorded: resume re-classifies, never re-sends.
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "failed" })
      .where("id", "=", plan.id)
      .execute();
    await db()
      .updateTable("integrity_repair_steps")
      .set({ status: "failed", result: null, started_at: nowIso() })
      .where("plan_id", "=", plan.id)
      .execute();
    const resumed = await execute(plan.id, token);
    expect(resumed.statusCode, resumed.body).toBe(202);
    expect(resumed.json().resumed).toBe(true);
    const done = await settle(plan.id);
    expect(done.status).toBe("completed");
    expect(done.steps[0].status).toBe("already_done");
    expect(await outboxRows()).toHaveLength(1);

    // A step left "running" by a dead worker is also re-classified on the next run.
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "executing" })
      .where("id", "=", plan.id)
      .execute();
    await db()
      .updateTable("integrity_repair_steps")
      .set({ status: "running" })
      .where("plan_id", "=", plan.id)
      .execute();
    expect(
      await runtime.integrityRepairs.run({ jobId: "b", payload: { planId: plan.id }, signal })
    ).toMatchObject({ status: "completed" });
    expect(await outboxRows()).toHaveLength(1);

    // An operator who lost the one-time token (reload) may resume an already-reviewed execution.
    await db()
      .updateTable("integrity_repair_plans")
      .set({ status: "failed" })
      .where("id", "=", plan.id)
      .execute();
    await db()
      .updateTable("integrity_repair_steps")
      .set({ status: "failed" })
      .where("plan_id", "=", plan.id)
      .execute();
    const tokenless = await call(
      adminCookie,
      "POST",
      `/integrity/repairs/plans/${plan.id}/execute`,
      { reviewed: true }
    );
    expect(tokenless.statusCode, tokenless.body).toBe(202);
    expect((await settle(plan.id)).status).toBe("completed");
    expect(await outboxRows()).toHaveLength(1);

    // A mapped server is refused at planning, as by the legacy endpoint.
    const mapped = await jellyfin({
      pathMappings: [{ mediarrPath: root("movie"), serverPath: "/data" }],
    });
    expect(
      (await createPlan("media-server.not-listed", { integrationId: mapped, paths: [file.path] }))
        .statusCode
    ).toBe(400);
  });

  it("turns a case-fold collision into one durable review item, idempotently", async () => {
    const dir = path.join(root("movie"), `Collide-${randomUUID().slice(0, 6)}`);
    mkdirSync(dir, { recursive: true });
    // ß/ẞ fold together for Mediarr's key but are distinct names on NTFS and case-sensitive filesystems.
    let a = path.join(dir, "Straße.mkv");
    let b = path.join(dir, "Straẞe.mkv");
    writeFileSync(a, "a");
    writeFileSync(b, "b");
    if (lstatSync(a).ino === lstatSync(b).ino) {
      a = path.join(dir, "case.mkv");
      b = path.join(dir, "CASE.mkv");
      writeFileSync(a, "a");
      writeFileSync(b, "b");
    }
    const report = { scannedAt: nowIso(), caseFoldCollisions: [{ a, b }] };
    await db()
      .insertInto("app_settings")
      .values({ key: "integrity.lastReport", value: JSON.stringify(report), updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(report) }))
      .execute();
    const listed = await call(
      adminCookie,
      "GET",
      "/integrity/repairs/findings?findingClass=case-fold-collision.review"
    );
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.body).not.toContain(root("movie"));
    const [finding] = listed.json().findings;
    const collisionId = createHash("sha256").update(`${a}\u0000${b}`).digest("hex");
    expect(finding.target).toEqual({ collisionId });

    const first = (await createPlan("case-fold-collision.review", finding.target)).json();
    expect((await execute(first.plan.id, first.token)).statusCode).toBe(202);
    const done = await settle(first.plan.id);
    expect(done.status).toBe("completed");
    expect(done.steps[0].result.incidentId).toEqual(expect.any(String));
    const incidents = () =>
      db()
        .selectFrom("attention_incidents")
        .select(["id", "detail"])
        .where("fingerprint", "=", `integrity.case-fold:${collisionId}`)
        .execute();
    expect(await incidents()).toHaveLength(1);
    expect(JSON.stringify(await incidents())).not.toContain(root("movie"));
    expect(existsSync(a) && existsSync(b)).toBe(true);

    // A second reviewed plan for the same finding finds the item — even snoozed — and does not
    // duplicate it.
    await db()
      .updateTable("attention_incidents")
      .set({ state: "snoozed" })
      .where("fingerprint", "=", `integrity.case-fold:${collisionId}`)
      .execute();
    const second = (await createPlan("case-fold-collision.review", finding.target)).json();
    expect((await execute(second.plan.id, second.token)).statusCode).toBe(202);
    const again = await settle(second.plan.id);
    expect(again.steps[0].status).toBe("already_done");
    const rows = await db()
      .selectFrom("attention_incidents")
      .select("occurrences")
      .where("fingerprint", "=", `integrity.case-fold:${collisionId}`)
      .execute();
    expect(rows).toEqual([{ occurrences: 1 }]);

    // A collision whose file vanished is not repairable.
    rmSync(b);
    expect(
      (
        await call(adminCookie, "POST", "/integrity/repairs/dry-run", {
          findingClass: "case-fold-collision.review",
          target: finding.target,
        })
      ).statusCode
    ).toBe(409);
  });

  it("is deny-all gated: dry-run and planning stay available, execution answers 503", async () => {
    const { assetId, filePath } = await corruptMovie();
    await setDenyAll(true);
    try {
      const dry = await call(adminCookie, "POST", "/integrity/repairs/dry-run", {
        findingClass: "corruption.recycle",
        target: { assetId },
      });
      expect(dry.statusCode, dry.body).toBe(200);
      expect(dry.json().canExecute).toBe(false);
      const created = await createPlan("corruption.recycle", { assetId });
      expect(created.statusCode, created.body).toBe(201);
      const { plan, token } = created.json();
      const denied = await execute(plan.id, token);
      expect(denied.statusCode).toBe(503);
      expect(denied.json().code).toBe("EFFECT_DENIED");
      // A job that reaches its body under deny-all runs no step.
      await db()
        .updateTable("integrity_repair_plans")
        .set({ status: "executing" })
        .where("id", "=", plan.id)
        .execute();
      expect(
        await runtime.integrityRepairs.run({
          jobId: "c",
          payload: { planId: plan.id },
          signal: new AbortController().signal,
        })
      ).toMatchObject({ status: "suppressed" });
      const view = (await call(adminCookie, "GET", `/integrity/repairs/plans/${plan.id}`)).json();
      expect(view.steps[0].status).toBe("pending");
      expect(existsSync(filePath)).toBe(true);
    } finally {
      await setDenyAll(false);
    }
  });

  it("is administrator-only", async () => {
    const { assetId } = await corruptMovie();
    const { plan, token } = (await createPlan("corruption.recycle", { assetId })).json();
    for (const [method, url, payload] of [
      ["GET", "/integrity/repairs/classes", undefined],
      ["GET", "/integrity/repairs/findings?findingClass=case-fold-collision.review", undefined],
      [
        "POST",
        "/integrity/repairs/dry-run",
        { findingClass: "corruption.recycle", target: { assetId } },
      ],
      [
        "POST",
        "/integrity/repairs/plans",
        { findingClass: "corruption.recycle", target: { assetId } },
      ],
      ["GET", "/integrity/repairs/plans", undefined],
      ["GET", `/integrity/repairs/plans/${plan.id}`, undefined],
      ["POST", `/integrity/repairs/plans/${plan.id}/execute`, { token, reviewed: true }],
    ] as const) {
      const res = await call(
        userCookie,
        method,
        url,
        payload as Record<string, unknown> | undefined
      );
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    expect(
      (await call(adminCookie, "GET", `/integrity/repairs/plans/${plan.id}`)).json().status
    ).toBe("planned");
  });

  it("hides adult-scope findings and plans from callers outside the adult privacy scope", async () => {
    expect(
      (await call(permittedCookie, "PUT", "/adult/settings", { enabled: true })).statusCode
    ).toBe(200);
    const scene = await call(permittedCookie, "POST", "/adult/items", {
      kind: "scene",
      title: "Private Scene",
      releaseDate: "2026-01-15",
    });
    expect(scene.statusCode, scene.body).toBe(201);
    const adultAsset = await insertAsset(path.join(tmp, "adult", "private.mkv"), null);
    await db()
      .updateTable("adult_scenes")
      .set({ file_asset_id: adultAsset })
      .where("identity_id", "=", scene.json().identityId)
      .execute();

    // A guessed adult media-server path answers byte-identically to a path that is not present, on
    // the generic dry-run and on the legacy drift refresh (only the request correlation differs).
    const integrationId = await jellyfin();
    const adultPath = path.join(tmp, "adult", "private.mkv");
    const absentPath = path.join(root("movie"), "Nope", "absent.mkv");
    const adultRoot = runtime.workbench.roots().find((r) => r.id === "library:adult");
    const strip = (body: string) => {
      const { correlationId: _correlation, ...rest } = JSON.parse(body) as Record<string, unknown>;
      return JSON.stringify(rest);
    };
    const dryRunFor = (cookie: string, paths: string[]) =>
      call(cookie, "POST", "/integrity/repairs/dry-run", {
        findingClass: "media-server.not-listed",
        target: { integrationId, paths },
      });
    const legacyFor = (paths: string[]) =>
      call(adminCookie, "POST", `/integrations/${integrationId}/media-server-drift/refresh`, {
        paths,
      });
    const absent = await dryRunFor(adminCookie, [absentPath]);
    expect(absent.statusCode).toBe(409);
    const guesses = [
      [adultPath],
      ...(adultRoot ? [[path.join(adultRoot.path, "Guess", "x.mkv")]] : []),
    ];
    for (const guess of guesses) {
      const hidden = await dryRunFor(adminCookie, guess);
      expect(hidden.statusCode).toBe(absent.statusCode);
      expect(strip(hidden.body)).toBe(strip(absent.body));
    }
    const legacyAbsent = await legacyFor([absentPath]);
    expect(legacyAbsent.statusCode).toBe(409);
    for (const guess of guesses) {
      const hidden = await legacyFor(guess);
      expect(hidden.statusCode).toBe(legacyAbsent.statusCode);
      expect(strip(hidden.body)).toBe(strip(legacyAbsent.body));
    }
    // Inside the scope the adult file is a present file like any other.
    expect((await dryRunFor(permittedCookie, [adultPath])).statusCode).toBe(200);

    const target = { findingClass: "corruption.recycle", target: { assetId: adultAsset } };
    // Outside the scope the finding does not exist; inside it is evaluated on its evidence.
    expect((await call(adminCookie, "POST", "/integrity/repairs/dry-run", target)).statusCode).toBe(
      404
    );
    expect((await call(adminCookie, "POST", "/integrity/repairs/plans", target)).statusCode).toBe(
      404
    );
    expect(
      (await call(permittedCookie, "POST", "/integrity/repairs/dry-run", target)).statusCode
    ).toBe(409);

    const planId = randomUUID();
    const now = nowIso();
    await db()
      .insertInto("integrity_repair_plans")
      .values({
        id: planId,
        finding_class: "corruption.recycle",
        target_key: "x".repeat(64),
        target: JSON.stringify({ assetId: adultAsset }),
        resource_ref: null,
        privacy_scope: "adult",
        status: "planned",
        evidence_revision: "0".repeat(64),
        token_hash: "0".repeat(64),
        mutation_op: "movie.delete",
        title: "Private plan",
        summary: "{}",
        correlation_id: randomUUID(),
        created_by: null,
        created_at: now,
        updated_at: now,
        reviewed_by: null,
        reviewed_at: null,
        job_id: null,
        refusal: null,
        completed_at: null,
      })
      .execute();
    const list = await call(adminCookie, "GET", "/integrity/repairs/plans?limit=200");
    expect(list.body).not.toContain(planId);
    expect(list.body).not.toContain(adultAsset);
    expect((await call(adminCookie, "GET", `/integrity/repairs/plans/${planId}`)).statusCode).toBe(
      404
    );
    expect((await execute(planId, "0".repeat(64))).statusCode).toBe(404);
    expect(
      (await call(permittedCookie, "GET", "/integrity/repairs/plans?limit=200")).body
    ).toContain(planId);
    expect(
      (await call(permittedCookie, "GET", `/integrity/repairs/plans/${planId}`)).statusCode
    ).toBe(200);
    expect(
      (await call(permittedCookie, "PUT", "/adult/settings", { enabled: false })).statusCode
    ).toBe(200);
  });
});

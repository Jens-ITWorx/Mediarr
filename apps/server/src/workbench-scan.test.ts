import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import SqliteDatabase from "better-sqlite3";
import { sql } from "@mediarr/database";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { JobEngine, type JobContext } from "@mediarr/jobs";
import type { ImportCandidate, RegisteredRoot } from "@mediarr/workbench";
import { loadConfig } from "@mediarr/config";
import {
  prepareWorkbenchScan,
  readWorkbenchScan,
  runWorkbenchScan,
} from "./services/workbenchScan.js";
import { createRuntime } from "./services/runtime.js";
import type { Runtime } from "./services/runtime.js";
import { buildApp } from "./app.js";
import { createUser } from "./services/users.js";

let dbctx: TestDbContext;
let directory: string;
let actorId: string;
let engine: JobEngine;
let roots: RegisteredRoot[];
const candidate = (filePath: string): ImportCandidate => ({
  filePath,
  fileName: path.basename(filePath),
  ext: ".mkv",
  sizeBytes: 7,
  media: null,
  integrity: null,
  match: null,
  alternatives: [],
  status: "review",
  confidence: 0,
  reason: "Review fixture",
  ownership: null,
  importStrategy: "copy",
  destinationPreview: null,
  representationTarget: null,
});
let analyze = vi.fn<Runtime["workbench"]["analyze"]>(async (files) => files.map(candidate));
const workbench: Pick<Runtime["workbench"], "roots" | "analyze"> = {
  roots: () => roots,
  analyze: (files, opts) => analyze(files, opts),
};
beforeEach(async () => {
  dbctx = await createSqliteTestDb();
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-workbench-scan-"));
  roots = [{ id: "imports", kind: "import", path: directory, writable: false }];
  actorId = randomUUID();
  await dbctx.handle.db
    .insertInto("users")
    .values({
      id: actorId,
      username: `fixture-${actorId}`,
      password_hash: "inert",
      role: "admin",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      disabled_at: null,
    })
    .execute();
  engine = new JobEngine(dbctx.handle.db);
  analyze = vi.fn<Runtime["workbench"]["analyze"]>(async (files) => files.map(candidate));
});
afterEach(async () => {
  await engine.stop();
  await dbctx.cleanup();
  rmSync(directory, { recursive: true, force: true });
});
function files(count: number) {
  return Array.from({ length: count }, (_, i) => {
    const file = path.join(directory, `file-${i}.mkv`);
    writeFileSync(file, "fixture");
    return file;
  });
}
async function queued(selected: string[]) {
  const prepared = await prepareWorkbenchScan(dbctx.handle.db, workbench, actorId, {
    files: selected,
  });
  const jobId = await engine.enqueue("workbench.scan", prepared.payload, {
    actorUserId: actorId,
    resourceRef: prepared.resourceRef,
    idempotencyKey: prepared.idempotencyKey,
  });
  const controller = new AbortController();
  const snapshots: unknown[] = [];
  const context: JobContext = {
    jobId,
    correlationId: randomUUID(),
    payload: prepared.payload,
    signal: controller.signal,
    assertActive: async () => {
      controller.signal.throwIfAborted();
    },
    setPhase: async () => undefined,
    enqueueChild: async () => {
      throw new Error("No child effects");
    },
    setProgress: async (current, total) => {
      await dbctx.handle.db
        .updateTable("jobs")
        .set({ progress_current: current, progress_total: total })
        .where("id", "=", jobId)
        .execute();
    },
    checkpointResult: async (result) => {
      const value = JSON.stringify(result);
      snapshots.push(JSON.parse(value));
      await dbctx.handle.db
        .updateTable("jobs")
        .set({ result: value })
        .where("id", "=", jobId)
        .execute();
    },
  };
  return { prepared, jobId, context, controller, snapshots };
}

it("checkpoints selected files and re-proves physical identity before returning preview candidates", async () => {
  const selected = files(25);
  const job = await queued(selected);
  const result = await runWorkbenchScan(job.context, dbctx.handle.db, workbench);
  expect(result).toMatchObject({
    scanned: 25,
    remaining: 0,
    incomplete: false,
    stoppedReason: "complete",
  });
  expect(analyze.mock.calls[0]?.[1]?.signal).toBe(job.controller.signal);
  expect(new Set(analyze.mock.calls.map(([, opts]) => opts?.siblingCache)).size).toBe(1);
  expect(job.snapshots).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ scanned: 0, incomplete: true }),
      expect.objectContaining({ scanned: 10 }),
      expect.objectContaining({ scanned: 20 }),
    ])
  );
  expect(
    (await readWorkbenchScan(dbctx.handle.db, workbench, job.jobId, actorId)).candidates
  ).toHaveLength(25);
  await dbctx.handle.db
    .updateTable("users")
    .set({ role: "user" })
    .where("id", "=", actorId)
    .execute();
  await expect(
    readWorkbenchScan(dbctx.handle.db, workbench, job.jobId, actorId)
  ).rejects.toMatchObject({ statusCode: 404 });
  await expect(
    readWorkbenchScan(dbctx.handle.db, workbench, job.jobId, actorId, "status")
  ).rejects.toMatchObject({ statusCode: 404 });
  await dbctx.handle.db
    .updateTable("users")
    .set({ role: "admin" })
    .where("id", "=", actorId)
    .execute();
  writeFileSync(selected[0]!, "changed fixture bytes");
  await expect(
    readWorkbenchScan(dbctx.handle.db, workbench, job.jobId, actorId)
  ).rejects.toMatchObject({ statusCode: 409 });
  // Retry is a fresh scan, so changed source bytes are examined again rather than trusted.
  expect(
    (await readWorkbenchScan(dbctx.handle.db, workbench, job.jobId, actorId, "retry")).result
  ).toBeNull();
});

it("cancels between files and retains an explicitly incomplete last checkpoint", async () => {
  const job = await queued(files(25));
  analyze.mockImplementation(async (selected) => {
    if (analyze.mock.calls.length === 11) job.controller.abort(new Error("cancelled"));
    return selected.map(candidate);
  });
  await expect(runWorkbenchScan(job.context, dbctx.handle.db, workbench)).rejects.toThrow(
    "cancelled"
  );
  expect(analyze).toHaveBeenCalledTimes(11);
  const saved = await readWorkbenchScan(dbctx.handle.db, workbench, job.jobId, actorId);
  expect(saved.result).toMatchObject({
    scanned: 10,
    remaining: 15,
    incomplete: true,
    stoppedReason: "interrupted",
  });
  expect(saved.candidates).toHaveLength(10);
});

it("stops a revoked actor before the next twenty-file batch and private revocation before publishing a candidate", async () => {
  const job = await queued(files(22));
  analyze.mockImplementation(async (selected) => {
    if (analyze.mock.calls.length === 20)
      await dbctx.handle.db
        .updateTable("users")
        .set({ role: "user" })
        .where("id", "=", actorId)
        .execute();
    return selected.map(candidate);
  });
  await expect(runWorkbenchScan(job.context, dbctx.handle.db, workbench)).rejects.toMatchObject({
    statusCode: 404,
  });
  expect(analyze).toHaveBeenCalledTimes(20);
  await dbctx.handle.db
    .updateTable("users")
    .set({ role: "admin" })
    .where("id", "=", actorId)
    .execute();
  const privateDir = path.join(directory, "private");
  mkdirSync(privateDir);
  const privateFile = path.join(privateDir, "private.mkv");
  writeFileSync(privateFile, "fixture");
  roots.push({
    id: "library:adult",
    kind: "library",
    domain: "adult",
    path: privateDir,
    writable: true,
  });
  await dbctx.handle.db
    .insertInto("app_settings")
    .values({ key: "adult.enabled", value: "1", updated_at: new Date().toISOString() })
    .execute();
  await expect(
    prepareWorkbenchScan(dbctx.handle.db, workbench, actorId, { files: [privateFile] })
  ).rejects.toMatchObject({ statusCode: 404 });
  await dbctx.handle.db
    .insertInto("user_permissions")
    .values({
      user_id: actorId,
      permission: "adult",
      granted_at: new Date().toISOString(),
      granted_by: actorId,
    })
    .execute();
  const privateJob = await queued([privateFile]);
  expect(privateJob.prepared.resourceRef).toMatch(/^adult-workbench-scan:/);
  analyze.mockImplementation(async (selected) => {
    await dbctx.handle.db.deleteFrom("user_permissions").where("user_id", "=", actorId).execute();
    return selected.map(candidate);
  });
  await expect(
    runWorkbenchScan(privateJob.context, dbctx.handle.db, workbench)
  ).rejects.toMatchObject({ statusCode: 404 });
  expect(privateJob.snapshots).toEqual([expect.objectContaining({ scanned: 0 })]);
  await expect(
    readWorkbenchScan(dbctx.handle.db, workbench, privateJob.jobId, actorId)
  ).rejects.toMatchObject({ statusCode: 404 });
});

it("refuses stale roots and source swaps; stops at its result budget without claiming completion", async () => {
  const selected = files(1);
  const stale = await queued(selected);
  roots = [];
  await expect(runWorkbenchScan(stale.context, dbctx.handle.db, workbench)).rejects.toMatchObject({
    statusCode: 409,
  });
  roots = [{ id: "imports", kind: "import", path: directory, writable: false }];
  analyze.mockImplementation(async (paths) => {
    writeFileSync(paths[0]!, "replaced");
    return paths.map(candidate);
  });
  await expect(runWorkbenchScan(stale.context, dbctx.handle.db, workbench)).rejects.toMatchObject({
    statusCode: 409,
  });
  analyze.mockImplementation(async (paths) =>
    paths.map((file) => ({ ...candidate(file), reason: "x".repeat(8 * 1024 * 1024) }))
  );
  await dbctx.handle.db
    .updateTable("jobs")
    .set({ status: "failed" })
    .where("id", "=", stale.jobId)
    .execute();
  const budget = await queued(selected);
  const result = await runWorkbenchScan(budget.context, dbctx.handle.db, workbench);
  expect(result).toMatchObject({
    scanned: 0,
    remaining: 1,
    incomplete: true,
    stoppedReason: "budget",
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(8 * 1024 * 1024);
});

it("rechecks permission after proving a private destination that was absent from the original public selection", async () => {
  const selected = files(1);
  const privateDirectory = path.join(directory, "private-target");
  mkdirSync(privateDirectory);
  const destination = path.join(privateDirectory, "destination.mkv");
  roots.push({
    id: "library:adult",
    domain: "adult",
    kind: "library",
    path: privateDirectory,
    writable: true,
  });
  await dbctx.handle.db
    .insertInto("app_settings")
    .values({ key: "adult.enabled", value: "1", updated_at: new Date().toISOString() })
    .execute();
  await dbctx.handle.db
    .insertInto("user_permissions")
    .values({
      user_id: actorId,
      permission: "adult",
      granted_at: new Date().toISOString(),
      granted_by: actorId,
    })
    .execute();
  const job = await queued(selected);
  expect(job.prepared.payload.files[0]!.private).toBe(false);
  analyze.mockImplementation(async (paths) =>
    paths.map((file) => ({ ...candidate(file), destinationPreview: destination }))
  );
  await runWorkbenchScan(job.context, dbctx.handle.db, workbench);
  const database = (await sql<{ file: string }>`pragma database_list`.execute(dbctx.handle.db))
    .rows[0]!.file;
  const raw = new SqliteDatabase(database);
  let reads = 0;
  const racingWorkbench = {
    ...workbench,
    roots: () => {
      if (++reads === 4)
        raw
          .prepare("delete from user_permissions where user_id = ? and permission = 'adult'")
          .run(actorId);
      return roots;
    },
  };
  try {
    await expect(
      readWorkbenchScan(dbctx.handle.db, racingWorkbench, job.jobId, actorId)
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(reads).toBeGreaterThanOrEqual(4);
  } finally {
    raw.close();
  }
});

it("queues selected analysis once, controls only current authorized jobs, and retries with a new immutable receipt", async () => {
  const runtime = createRuntime(dbctx.handle.db, {
    dataDir: directory,
    masterKey: "42".repeat(32),
  });
  runtime.workbench.roots = () => roots;
  runtime.workbench.analyze = analyze;
  const app = await buildApp({
    config: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
    }),
    dbHandle: dbctx.handle,
    runtime,
  });
  try {
    // Existing inert service actor has no session; this route fixture uses a genuine password login.
    await createUser(dbctx.handle.db, {
      username: "route-admin",
      password: "correct-horse-battery",
      role: "admin",
    });
    await app.ready();
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "route-admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const call = (method: "GET" | "POST", url: string, payload?: object) =>
      app.inject({
        method,
        url: `/api/v1${url}`,
        headers: { cookie },
        ...(payload === undefined ? {} : { payload }),
      });
    await runtime.mode.setObserve(true);
    const selected = files(2);
    const started = await call("POST", "/workbench/scans", { files: selected });
    expect(started.statusCode, started.body).toBe(202);
    const id = started.json().jobId;
    expect((await call("POST", "/workbench/scans", { files: selected })).json().jobId).toBe(id);
    expect((await call("POST", `/workbench/scans/${id}/retry`)).statusCode).toBe(409);
    expect(analyze).not.toHaveBeenCalled();
    expect((await call("GET", `/workbench/scans/${id}`)).json()).toMatchObject({
      status: "queued",
      candidates: [],
      incomplete: true,
    });
    rmSync(selected[1]!);
    expect((await call("GET", `/workbench/scans/${id}`)).statusCode).toBe(200);
    expect((await call("GET", `/workbench/scans/${id}?includeResults=true`)).statusCode).toBe(409);
    expect((await call("POST", `/workbench/scans/${id}/cancel`)).statusCode).toBe(200);
    writeFileSync(selected[1]!, "fresh retry bytes");
    const before = await runtime.engine.get(id);
    const retried = await call("POST", `/workbench/scans/${id}/retry`);
    expect(retried.statusCode, retried.body).toBe(202);
    expect(retried.json().jobId).not.toBe(id);
    expect(await runtime.engine.get(id)).toEqual(before);
    const next = await runtime.engine.get(retried.json().jobId);
    expect(next?.actor_user_id).toBe(before?.actor_user_id);
    expect(JSON.parse(next!.payload).scanId).not.toBe(JSON.parse(before!.payload).scanId);
    expect(
      (await app.inject({ method: "GET", url: `/api/v1/workbench/scans/${id}` })).statusCode
    ).toBe(401);
    const other = randomUUID();
    await dbctx.handle.db
      .insertInto("users")
      .values({
        id: other,
        username: `viewer-${other}`,
        password_hash: "inert",
        role: "user",
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        disabled_at: null,
      })
      .execute();
    await expect(readWorkbenchScan(dbctx.handle.db, workbench, id, other)).rejects.toMatchObject({
      statusCode: 404,
    });
  } finally {
    await app.close();
  }
});

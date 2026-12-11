import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { PeriodicalRepository } from "@mediarr/periodicals";
import type { HttpRequester } from "@mediarr/networking";
import * as fsops from "../../../packages/storage/src/fsops.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

it("actual API/job recovery gives a fresh reviewed actor authority over only the cancelled original plan, without another download", async () => {
  const context = await createSqliteTestDb(), db = context.handle.db;
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-domain-recovery-api-"));
  const download = vi.fn<NonNullable<HttpRequester["downloadToFile"]>>(async (url, target) => {
    const body = Buffer.from("%PDF-1.7\ngenerated recovery fixture\n%%EOF");
    await writeFile(target, body);
    return { statusCode: 200, headers: {}, url: String(url), bytesWritten: body.length };
  });
  const runtime = createRuntime(db, { dataDir: dir, pollMs: 10, directMediaHttp: {
    request: async () => { throw new Error("unexpected buffered request"); }, downloadToFile: download,
  } });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: context.handle, runtime, webDistDir: path.join(dir, "no-web") });
  const reached = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const snapshot = fsops.sourceContentSnapshot;
  let blocked = false;
  const probe = vi.spyOn(fsops, "sourceContentSnapshot").mockImplementation(async (...args) => {
    const result = await snapshot(...args);
    if (!blocked && args[0].startsWith(path.join(dir, "media", "periodicals"))) {
      const completed = await db.selectFrom("import_plans").select("id").where("status", "=", "completed").executeTakeFirst();
      if (completed) { blocked = true; reached.resolve(); await release.promise; }
    }
    return result;
  });
  try {
    await app.ready();
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "origin", password: "correct-horse-battery" } });
    expect(setup.statusCode).toBe(200);
    const originCookie = `mediarr_session=${setup.cookies.find(cookie => cookie.name === "mediarr_session")!.value}`;
    expect((await app.inject({ method: "PUT", url: "/api/v1/operations/observe", headers: { cookie: originCookie },
      payload: { enabled: false } })).statusCode).toBe(200);
    const origin = await db.selectFrom("users").select("id").where("username", "=", "origin").executeTakeFirstOrThrow();
    const repo = new PeriodicalRepository(db);
    const publication = await repo.createPublication({ feedUrl: "https://generated.example/feed", monitored: true, formats: ["pdf"],
      meta: { title: "Generated Weekly", publisher: null, description: null, language: null } });
    const issue = await repo.upsertIssue(publication, { guid: "exact-issue", title: "Exact Recovery Issue", publishedAt: "2026-11-01T00:00:00Z",
      enclosureUrl: "https://generated.example/exact.pdf", enclosureType: "application/pdf", enclosureLength: null, format: "pdf" });
    const queued = await app.inject({ method: "POST", url: `/api/v1/periodicals/${publication}/issues/${issue}/download`, headers: { cookie: originCookie } });
    expect(queued.statusCode).toBe(202);
    const originJobId: string = queued.json().jobId;
    await runtime.engine.start();
    await expect.poll(() => blocked, { timeout: 10_000 }).toBe(true);
    await reached.promise;
    const cancelled = await app.inject({ method: "POST", url: `/api/v1/jobs/${originJobId}/cancel`, headers: { cookie: originCookie } });
    expect(cancelled.statusCode).toBe(200);
    release.resolve();
    await expect.poll(async () => (await runtime.engine.get(originJobId))?.status).toBe("cancelled");
    expect((await repo.getIssue(issue))!.fileAssetId).toBeNull();
    const record = await db.selectFrom("domain_import_completions").select(["plan_id", "payload_sha256", "origin_actor_id"]).executeTakeFirstOrThrow();
    expect(record.origin_actor_id).toBe(origin.id);

    // Deliberate cancellation and revoked historical authority remain intact. A malformed oldest
    // context cannot prevent the maintenance tick from holding the later real original separately.
    const corrupt = randomUUID(), bad = "invalid-json";
    await db.insertInto("domain_import_completions").values({ plan_id: corrupt, domain: "periodical", entity_id: randomUUID(),
      parent_id: null, origin_job_id: null, origin_actor_id: null, operation_ref: randomUUID(), source_key: "corrupt-fixture",
      payload: bad, payload_sha256: createHash("sha256").update(bad).digest("hex"), status: "pending", result: null,
      created_at: "2000-01-01T00:00:00.000Z", completed_at: null }).execute();
    await db.updateTable("users").set({ disabled_at: new Date().toISOString() }).where("id", "=", origin.id).execute();
    const sweepId = await runtime.engine.enqueue("import.sweep-interrupted", {}, { maxAttempts: 1 });
    await expect.poll(async () => (await runtime.engine.get(sweepId))?.status).toBe("succeeded");
    expect((await db.selectFrom("domain_import_completions").select("status").where("plan_id", "=", corrupt).executeTakeFirstOrThrow()).status).toBe("needs_review");
    expect((await db.selectFrom("domain_import_completions").select("status").where("plan_id", "=", record.plan_id).executeTakeFirstOrThrow()).status).toBe("needs_review");
    expect((await repo.getIssue(issue))!.fileAssetId).toBeNull();

    await createUser(db, { username: "recovery", password: "fresh-recovery-password", role: "admin" });
    const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "recovery", password: "fresh-recovery-password" } });
    expect(login.statusCode).toBe(200);
    const cookie = `mediarr_session=${login.cookies.find(cookie => cookie.name === "mediarr_session")!.value}`;
    expect((await app.inject({ method: "GET", url: "/api/v1/import-completions", headers: { cookie: originCookie } })).statusCode).toBe(401);
    const list = await app.inject({ method: "GET", url: "/api/v1/import-completions?limit=1", headers: { cookie } });
    expect(list.statusCode).toBe(200);
    expect(list.headers["cache-control"]).toBe("no-store");
    expect(list.json().items).toHaveLength(1);
    expect(list.json().nextCursor).toEqual(expect.any(String));
    expect(list.body).not.toContain(dir);
    const detail = await app.inject({ method: "GET", url: `/api/v1/import-completions/${record.plan_id}/recovery`, headers: { cookie } });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ canRequest: true, subjectTitle: "Exact Recovery Issue", originStatus: "cancelled" });
    const expectedRevision: string = detail.json().reviewRevision;
    expect((await app.inject({ method: "POST", url: `/api/v1/import-completions/${record.plan_id}/recovery`, headers: { cookie },
      payload: { expectedRevision: "0".repeat(64) } })).statusCode).toBe(409);
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "POST", url: `/api/v1/import-completions/${record.plan_id}/recovery`, headers: { cookie },
      payload: { expectedRevision } })).statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const accepted = await app.inject({ method: "POST", url: `/api/v1/import-completions/${record.plan_id}/recovery`, headers: { cookie }, payload: { expectedRevision } });
    expect(accepted.statusCode).toBe(202);
    const recoveryJobId: string = accepted.json().jobId;
    await expect.poll(async () => (await runtime.engine.get(recoveryJobId))?.status).toBe("succeeded");
    const afterUnknownAck = await app.inject({ method: "GET", url: `/api/v1/import-completions/${record.plan_id}/recovery`, headers: { cookie } });
    expect(afterUnknownAck.statusCode).toBe(200);
    expect(afterUnknownAck.json()).toMatchObject({ canRequest: false, status: "completed",
      recoveryAttempt: { jobId: recoveryJobId, status: "succeeded" } });
    expect(afterUnknownAck.json().reviewRevision).not.toBe(expectedRevision);
    expect((await repo.getIssue(issue))!.fileAssetId).toBeTruthy();
    expect(download).toHaveBeenCalledTimes(1);
    expect(await db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: record.plan_id }]);
    expect((await runtime.engine.get(originJobId))?.cancel_requested).toBe(1);
    expect((await db.selectFrom("users").select("disabled_at").where("id", "=", origin.id).executeTakeFirstOrThrow()).disabled_at).not.toBeNull();
    expect((await db.selectFrom("domain_import_completions").select("payload_sha256").where("plan_id", "=", record.plan_id).executeTakeFirstOrThrow()).payload_sha256).toBe(record.payload_sha256);
  } finally {
    release.resolve(); probe.mockRestore(); await runtime.stop(); await app.close(); await context.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

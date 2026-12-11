import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { BookRepository } from "@mediarr/domain";
import { previewPushJobRetry, pushRetryJobForIncidents } from "./services/pushJobRetry.js";

const ctx = await createSqliteTestDb(), db = ctx.handle.db;
const directory = mkdtempSync(path.join(tmpdir(), "mediarr-push-job-retry-"));
const runtime = createRuntime(db, { dataDir: directory });
const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
let cookie: string, actor: string, other: string;
const headers = () => ({ cookie });
const url = (id: string) => `/api/v1/push/jobs/${id}`;
async function failed(type = "acquire.search", owner: string | null = actor) {
  const resourceRef = `movie:${randomUUID()}`, correlationId = randomUUID();
  const id = await runtime.engine.enqueue(type, { resourceRef }, { actorUserId: owner, resourceRef, correlationId, idempotencyKey: randomUUID() });
  await db.updateTable("jobs").set({ status: "failed", finished_at: nowIso(), attempt: 3, max_attempts: 3, execution_generation: 4,
    error: '{"message":"fixture failed"}', result: '{"private":"not returned"}', progress_current: 2, progress_total: 3, phase: "failed" }).where("id", "=", id).execute();
  return { id, resourceRef, correlationId };
}
beforeAll(async () => {
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "retry-admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find(value => value.name === "mediarr_session")!.value}`;
  actor = (await db.selectFrom("users").select("id").where("username", "=", "retry-admin").executeTakeFirstOrThrow()).id;
  other = (await createUser(db, { username: "other-retry-admin", password: "correct-horse-battery", role: "admin" })).id;
  await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value: "0" })).execute();
});
afterAll(async () => { await app.close(); await runtime.stop(); await ctx.cleanup(); rmSync(directory, { recursive: true, force: true }); });

it("requires authenticated current ownership and confirms exactly one extra attempt of the same immutable job", async () => {
  const job = await failed(), original = await runtime.engine.get(job.id);
  expect((await app.inject({ url: `${url(job.id)}/retry-preview` })).statusCode).toBe(401);
  const foreign = await failed("acquire.search", other), system = await failed("acquire.search", null);
  for (const id of [foreign.id, system.id, randomUUID()]) expect((await app.inject({ url: `${url(id)}/retry-preview`, headers: headers() })).statusCode).toBe(404);
  const preview = await app.inject({ url: `${url(job.id)}/retry-preview`, headers: headers() });
  expect(preview.statusCode, preview.body).toBe(200);
  expect(preview.json()).toMatchObject({ jobId: job.id, retryAllowed: true, reason: "ready", status: "failed" });
  expect(preview.body).not.toContain("private"); expect(preview.body).not.toContain(job.resourceRef);
  const payload = { reviewToken: preview.json().reviewToken };
  const raced = await Promise.all([0, 1].map(() => app.inject({ method: "POST", url: `${url(job.id)}/retry`, headers: headers(), payload })));
  expect(raced.map(result => result.statusCode).sort()).toEqual([202, 409]);
  const confirmed = raced.find(result => result.statusCode === 202)!;
  expect(confirmed.statusCode, confirmed.body).toBe(202);
  expect(confirmed.json()).toEqual({ jobId: job.id, status: "queued" });
  expect(await runtime.engine.get(job.id)).toMatchObject({ payload: original!.payload, actor_user_id: actor, correlation_id: original!.correlation_id,
    idempotency_key: original!.idempotency_key, status: "queued", attempt: 3, max_attempts: 4, execution_generation: 5,
    error: null, result: null, finished_at: null, worker_id: null, progress_current: null, progress_total: null, phase: null });
  expect((await app.inject({ method: "POST", url: `${url(job.id)}/retry`, headers: headers(), payload })).statusCode).toBe(409);
  expect(await db.selectFrom("jobs").select("id").where("correlation_id", "=", job.correlationId).execute()).toHaveLength(1);
});

it("refuses stale reviews, destructive payloads, active leases and active idempotency collisions", async () => {
  const unsupported = await failed("library.rename");
  expect(await previewPushJobRetry(db, runtime, unsupported.id, actor, "fixture-session-proof")).toMatchObject({ reason: "unsupported-job", reviewToken: null });
  const changed = await failed();
  const preview = await app.inject({ url: `${url(changed.id)}/retry-preview`, headers: headers() });
  await db.updateTable("jobs").set({ execution_generation: 5 }).where("id", "=", changed.id).execute();
  expect((await app.inject({ method: "POST", url: `${url(changed.id)}/retry`, headers: headers(), payload: { reviewToken: preview.json().reviewToken } })).statusCode).toBe(409);
  const busy = await failed(), original = (await runtime.engine.get(busy.id))!;
  await db.insertInto("resource_leases").values({ id: randomUUID(), job_id: busy.id, execution_generation: 4, workload: "acquisition", resource_class: "net",
    keys: "[]", acquired_at: nowIso(), heartbeat_at: nowIso(), expires_at: new Date(Date.now() + 60_000).toISOString(), released_at: null }).execute();
  expect(await previewPushJobRetry(db, runtime, busy.id, actor, "fixture-session-proof")).toMatchObject({ reason: "active-work", retryAllowed: false });
  await db.updateTable("resource_leases").set({ released_at: nowIso() }).where("job_id", "=", busy.id).execute();
  await runtime.engine.enqueue("acquire.search", { resourceRef: busy.resourceRef }, { actorUserId: actor, resourceRef: busy.resourceRef, idempotencyKey: original.idempotency_key! });
  expect(await previewPushJobRetry(db, runtime, busy.id, actor, "fixture-session-proof")).toMatchObject({ reason: "active-work", retryAllowed: false });
});

it("retries actual canonical Book Work and Edition refs as the same job, while legacy or missing Book refs remain unsupported", async () => {
  const books = new BookRepository(db), authorId = await books.createAuthor({ name: "Retry Book Author" });
  const work = await books.addWork(authorId, { title: "Retry Book" }), edition = await books.addEdition(work, { kind: "ebook" });
  for (const resourceRef of [`book-work:${work}`, `book-edition:${edition}`, `book:${work}`, `book-work:${randomUUID()}`]) {
    const id = await runtime.engine.enqueue("books.acquire", { resourceRef, format: "epub", targetId: null }, { actorUserId: actor, resourceRef });
    await db.updateTable("jobs").set({ status: "failed", finished_at: nowIso(), attempt: 1, execution_generation: 2 }).where("id", "=", id).execute();
    const preview = await app.inject({ url: `${url(id)}/retry-preview`, headers: headers() });
    expect(preview.statusCode, preview.body).toBe(200);
    if (resourceRef === `book-work:${work}` || resourceRef === `book-edition:${edition}`) {
      expect(preview.json()).toMatchObject({ reason: "ready", retryAllowed: true });
      const retried = await app.inject({ method: "POST", url: `${url(id)}/retry`, headers: headers(), payload: { reviewToken: preview.json().reviewToken } });
      expect(retried.statusCode, retried.body).toBe(202); expect(retried.json()).toEqual({ jobId: id, status: "queued" });
      expect(await runtime.engine.get(id)).toMatchObject({ attempt: 1, max_attempts: 2, execution_generation: 3, resource_ref: resourceRef });
    } else expect(preview.json()).toMatchObject({ reason: "unsupported-job", retryAllowed: false });
  }
});

it("keeps Observe blocked after a normal review and rejects a revoked current administrator", async () => {
  const job = await failed();
  const preview = await app.inject({ url: `${url(job.id)}/retry-preview`, headers: headers() });
  await runtime.mode.setObserve(true);
  expect((await app.inject({ url: `${url(job.id)}/retry-preview`, headers: headers() })).json()).toMatchObject({ reason: "mode-blocked", retryAllowed: false });
  const refused = await app.inject({ method: "POST", url: `${url(job.id)}/retry`, headers: headers(), payload: { reviewToken: preview.json().reviewToken } });
  expect(refused.statusCode).toBe(503); expect((await runtime.engine.get(job.id))!.status).toBe("failed");
  await runtime.mode.setObserve(false);
  await db.updateTable("users").set({ role: "user" }).where("id", "=", actor).execute();
  expect((await app.inject({ url: `${url(job.id)}/retry-preview`, headers: headers() })).statusCode).toBe(403);
  await db.updateTable("users").set({ role: "admin" }).where("id", "=", actor).execute();
});

it("offers retry only for one incident-bound failed job owned by that recipient, never ambiguous/private/system work", async () => {
  const job = await failed(), incidentId = randomUUID(), at = nowIso();
  await db.insertInto("notification_incidents").values({ id: incidentId, fingerprint: incidentId, rule_id: "fixture-rule", target_id: "fixture-target", event_class: "ACQUISITION_FAILED",
    severity: "warning", domain: "movie", resource_ref: job.resourceRef, title: "Failed", detail: null, occurrences: 1, first_seen_at: at, last_seen_at: at,
    delivered_at: null, digest_pending: 0, deferred_until: null, correlation_id: job.correlationId, privacy_scope: null }).execute();
  expect(await pushRetryJobForIncidents(db, actor, [incidentId])).toBe(job.id);
  expect(await pushRetryJobForIncidents(db, other, [incidentId])).toBeNull();
  expect(await pushRetryJobForIncidents(db, actor, [incidentId, randomUUID()])).toBeNull();
  await db.insertInto("privacy_correlations").values({ correlation_id: job.correlationId, scope: "adult", created_at: at }).execute();
  expect(await pushRetryJobForIncidents(db, actor, [incidentId])).toBeNull();
  expect((await app.inject({ url: `${url(job.id)}/retry-preview`, headers: headers() })).statusCode).toBe(404);
  await db.deleteFrom("privacy_correlations").where("correlation_id", "=", job.correlationId).execute();
  await runtime.engine.enqueue("acquire.search", { resourceRef: job.resourceRef }, { actorUserId: actor, resourceRef: job.resourceRef, correlationId: job.correlationId });
  await db.updateTable("jobs").set({ status: "failed", finished_at: at }).where("correlation_id", "=", job.correlationId).execute();
  expect(await pushRetryJobForIncidents(db, actor, [incidentId])).toBeNull();
});

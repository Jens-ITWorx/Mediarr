import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { recoveryRehuntOutcomeSchema } from "@mediarr/contracts";
import type { GrabsTable, JobsTable } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { registerPrivateCorrelation } from "./services/adultScope.js";
import { readRecoveryRehuntOutcome } from "./services/recoveryRehuntOutcome.js";

describe.each(await testDialects())("target-bound re-hunt outcome [$name]", ({ create }) => {
  let context: TestDbContext, runtime: ReturnType<typeof createRuntime>, app: Awaited<ReturnType<typeof buildApp>>;
  let directory: string, cookie: string, clientId: string;
  const resourceRef = "movie:reviewed";
  const complete = (grabbed = false) => ({ grabbed, perSlot: [{ slot: "default", grabbed, searchComplete: true, reason: grabbed ? null : "no acceptable candidate" }] });
  beforeEach(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "mediarr-rehunt-outcome-"));
    context = await create();
    runtime = createRuntime(context.handle.db, { pollMs: 10_000, dataDir: directory });
    app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }),
      dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-dist") });
    const response = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    expect(response.statusCode, response.body).toBe(200);
    cookie = `mediarr_session=${response.cookies.find(entry => entry.name === "mediarr_session")!.value}`;
    clientId = randomUUID();
    await context.handle.db.insertInto("download_clients").values({ id: clientId, name: "Recorded outcome fixture", kind: "fixture", enabled: 0, priority: 0,
      host: null, port: null, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}",
      created_at: new Date().toISOString(), updated_at: new Date().toISOString() }).execute();
  });
  afterEach(async () => {
    vi.restoreAllMocks(); await app?.close(); await runtime?.stop(); await context?.cleanup();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  const outcome = (jobId: string, ref = resourceRef) => app.inject({ url: `/api/v1/recovery/rehunt/jobs/${encodeURIComponent(jobId)}/outcome?resourceRef=${encodeURIComponent(ref)}`, headers: { cookie } });
  async function job(options: { ref?: string; type?: string; status?: JobsTable["status"]; result?: unknown; rowRef?: string | null; payload?: unknown } = {}) {
    const ref = options.ref ?? resourceRef, correlation = randomUUID();
    const id = await runtime.engine.enqueue(options.type ?? (ref.startsWith("book-") ? "books.acquire" : "acquire.search"), options.payload ?? { resourceRef: ref, ...(ref.startsWith("book-") ? { format: "epub" } : {}) }, { resourceRef: ref, correlationId: correlation });
    await context.handle.db.updateTable("jobs").set({ status: options.status ?? "succeeded", result: JSON.stringify(options.result === undefined ? complete() : options.result),
      resource_ref: options.rowRef === undefined ? ref : options.rowRef }).where("id", "=", id).execute();
    return { id, ref, correlation };
  }
  async function attempt(value: Awaited<ReturnType<typeof job>>, results = 0, status: "completed" | "failed" | "cancelled" = "completed", ref = value.ref, correlation = value.correlation) {
    await context.handle.db.insertInto("search_attempts").values({ id: randomUUID(), intent: "{}", intent_hash: randomUUID(), trigger: "auto", resource_ref: ref,
      plan: "[]", dispatched_count: 1, skipped_count: 0, result_count: results, group_count: results, duration_ms: 1, outcome: status,
      started_at: new Date().toISOString(), correlation_id: correlation }).execute();
  }
  async function grab(value: Awaited<ReturnType<typeof job>>, status: GrabsTable["status"], external: string | null = "external-job", client: string | null = clientId) {
    const id = randomUUID();
    await context.handle.db.insertInto("grabs").values({ id, release_title: "PRIVATE https://secret.invalid/file?token=hidden", resource_ref: value.ref, indexer_id: null,
      download_client_id: client, external_client_job_id: external, status, grabbed_at: new Date().toISOString(), completed_at: null, import_plan_id: null,
      correlation_id: value.correlation, stall_strikes: 0, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null,
      representation_slot: "default", representation_slot_id: null, representation_slot_key: "default", idempotency_key: null }).execute();
    return id;
  }

  it("reports sent only with coherent successful handler output and confirmed client identity", async () => {
    const value = await job({ result: complete(true) });
    const id = await grab(value, "sent");
    await attempt(value, 8);
    for (const status of ["sent", "downloading", "completed", "imported"] as const) {
      await context.handle.db.updateTable("grabs").set({ status }).where("id", "=", id).execute();
      const response = await outcome(value.id);
      expect(response.statusCode, response.body).toBe(200);
      expect(recoveryRehuntOutcomeSchema.parse(response.json())).toEqual({ jobId: value.id, resourceRef, jobStatus: "succeeded", outcome: "sent", sentCount: 1, attemptCount: 1, resultCount: 8 });
      expect(response.body).not.toContain("PRIVATE"); expect(response.body).not.toContain("secret.invalid");
    }
    await context.handle.db.updateTable("grabs").set({ external_client_job_id: null }).where("id", "=", id).execute();
    expect((await outcome(value.id)).json()).toMatchObject({ outcome: "unconfirmed", sentCount: 0 });
    await context.handle.db.updateTable("grabs").set({ external_client_job_id: "external-job", download_client_id: null }).where("id", "=", id).execute();
    expect((await outcome(value.id)).json().outcome).toBe("unconfirmed");
  });

  it.each(["sent", "no_results"] as const)("projects current pending state when a prior %s job is retried during privacy preflight", async prior => {
    const value = await job({ result: complete(prior === "sent") });
    await attempt(value, prior === "sent" ? 5 : 0);
    if (prior === "sent") await grab(value, "sent");
    let checks = 0;
    const result = await readRecoveryRehuntOutcome(context.handle.db, value.id, value.ref, async correlation => {
      expect(correlation).toBe(value.correlation);
      if (++checks === 1)
        await context.handle.db.updateTable("jobs").set({ status: "queued", result: null }).where("id", "=", value.id).execute();
    });
    expect(result).toMatchObject({ jobId: value.id, jobStatus: "queued", outcome: "pending" });
    expect(checks).toBe(2);
  });

  it("revalidates target/correlation bindings after the asynchronous privacy preflight", async () => {
    const value = await job();
    await expect(readRecoveryRehuntOutcome(context.handle.db, value.id, value.ref, async () => {
      await context.handle.db.updateTable("jobs").set({ payload: JSON.stringify({ resourceRef: "movie:changed" }) }).where("id", "=", value.id).execute();
    })).rejects.toMatchObject({ statusCode: 404 });
  });

  it("requires literal zero completed candidate results and no grab intent for no_results", async () => {
    const value = await job();
    expect((await outcome(value.id)).json().outcome).toBe("unconfirmed");
    await attempt(value);
    await attempt(value, 10, "completed", "movie:other");
    await attempt(value, 11, "completed", value.ref, randomUUID());
    expect((await outcome(value.id)).json()).toMatchObject({ outcome: "no_results", attemptCount: 1, resultCount: 0, sentCount: 0 });
    await attempt(value, 1);
    expect((await outcome(value.id)).json()).toMatchObject({ outcome: "unconfirmed", resultCount: 1 });
  });

  it.each(["legacy", "provider-error", "not-dispatched", "skipped"] as const)("keeps %s federation evidence unconfirmed despite a completed zero-count row", async kind => {
    const receipt = complete();
    const slot = receipt.perSlot[0]!;
    if (kind === "legacy") Reflect.deleteProperty(slot, "searchComplete");
    if (kind === "provider-error") slot.searchComplete = false;
    const value = await job({ result: receipt }); await attempt(value);
    if (kind === "not-dispatched") await context.handle.db.updateTable("search_attempts").set({ dispatched_count: 0 }).where("correlation_id", "=", value.correlation).execute();
    if (kind === "skipped") await context.handle.db.updateTable("search_attempts").set({ skipped_count: 1 }).where("correlation_id", "=", value.correlation).execute();
    expect((await outcome(value.id)).json().outcome).toBe("unconfirmed");
  });

  it.each(["outer", "slot", "book"] as const)("never reports budget-deferred %s work as an empty search", async shape => {
    const deferred = { pendingUntil: "2026-11-08T12:00:00.000Z", deferredBy: "indexer_budget" };
    const result = shape === "book" ? { grabbed: false, format: "epub", winnerTitle: null, searchComplete: true, reason: "no acceptable candidate", ...deferred }
      : shape === "outer" ? { ...complete(), ...deferred }
      : { grabbed: false, perSlot: [{ ...complete().perSlot[0], ...deferred }] };
    const value = await job({ ...(shape === "book" ? { ref: "book-work:deferred" } : {}), result });
    await attempt(value);
    expect((await outcome(value.id, value.ref)).json()).toMatchObject({ outcome: "unconfirmed", attemptCount: 1, resultCount: 0 });
  });

  it.each(["failed", "cancelled"] as const)("does not turn a %s search into no_results", async status => {
    const value = await job(); await attempt(value, 0, status);
    expect((await outcome(value.id)).json().outcome).toBe("unconfirmed");
  });

  it.each(["pending", "dispatching", "dispatch_unknown", "failed", "abandoned", "reconciliation_required", "sent", "downloading", "completed", "imported"] as const)("does not claim no_results when any %s intent exists", async status => {
    const value = await job(); await attempt(value); await grab(value, status);
    expect((await outcome(value.id)).json().outcome).toBe("unconfirmed");
  });

  it("requires known suppression structure and matching durable evidence without exposing its raw reason", async () => {
    const value = await job({ result: { grabbed: false, suppressed: "PRIVATE https://secret.invalid/?token=hidden" } });
    expect((await outcome(value.id)).json().outcome).toBe("unconfirmed");
    await context.handle.db.insertInto("events").values({ id: randomUUID(), type: "acquire.suppressed", occurred_at: new Date().toISOString(), correlation_id: value.correlation,
      resource_ref: value.ref, job_id: value.id, payload: JSON.stringify({ reason: "PRIVATE https://secret.invalid" }) }).execute();
    const response = await outcome(value.id);
    expect(response.json()).toMatchObject({ outcome: "suppressed", sentCount: 0 });
    expect(response.body).not.toContain("PRIVATE"); expect(response.body).not.toContain("secret.invalid");
  });

  it("keeps pending, failed, malformed, legacy-incomplete and contradictory results conservative", async () => {
    for (const status of ["queued", "running"] as const) {
      const value = await job({ status, result: complete(true) });
      expect((await outcome(value.id)).json()).toMatchObject({ jobStatus: status, outcome: "pending" });
    }
    for (const status of ["failed", "cancelled"] as const) {
      const value = await job({ status }); await attempt(value);
      expect((await outcome(value.id)).json().outcome).toBe("unconfirmed");
    }
    for (const result of [null, { grabbed: false }, { grabbed: true, perSlot: [{ slot: "default", grabbed: false, reason: "no acceptable candidate" }] },
      { grabbed: false, perSlot: [{ slot: "default", grabbed: false, reason: "client failure or filtered result" }] }]) {
      const value = await job({ result }); await attempt(value);
      expect((await outcome(value.id)).json().outcome).toBe("unconfirmed");
    }
    const malformed = await job(); await attempt(malformed);
    await context.handle.db.updateTable("jobs").set({ result: "invalid JSON PRIVATE https://secret.invalid" }).where("id", "=", malformed.id).execute();
    expect((await outcome(malformed.id)).json().outcome).toBe("unconfirmed");
  });

  it("recognises the distinct books.acquire result shape and binds legacy-null rows exactly", async () => {
    const value = await job({ ref: "book-work:reviewed", rowRef: null, result: { grabbed: false, format: "epub", winnerTitle: null, searchComplete: true, reason: "no acceptable candidate" } });
    await attempt(value);
    expect((await outcome(value.id, value.ref)).json().outcome).toBe("no_results");
    expect((await outcome(value.id, "book-work:other")).statusCode).toBe(404);
    const sent = await job({ ref: "book-work:sent", result: { grabbed: true, format: "epub", winnerTitle: "Recorded title", reason: null } });
    await grab(sent, "sent");
    expect((await outcome(sent.id, sent.ref)).json().outcome).toBe("sent");
  });

  it("does not expose mismatched job types, row refs or payload refs", async () => {
    for (const options of [{ rowRef: "movie:other" }, { payload: { resourceRef: "movie:other" } }, { type: "books.acquire" }, { payload: {} }]) {
      const value = await job(options);
      const response = await outcome(value.id);
      expect(response.statusCode, response.body).toBe(404);
      expect(response.body).not.toContain("movie:other");
    }
    expect((await outcome("nonexistent-legacy-job-id")).statusCode).toBe(404);
  });

  it("uses current Adult permission and raw enabled flag, including private correlations, and requires admin", async () => {
    const db = context.handle.db;
    const value = await job({ ref: "adult-movie:private" });
    expect((await outcome(value.id, value.ref)).statusCode).toBe(404);
    const actor = await db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow();
    await db.insertInto("user_permissions").values({ user_id: actor.id, permission: "adult", granted_by: actor.id, granted_at: new Date().toISOString() }).execute();
    await db.insertInto("app_settings").values({ key: "adult.enabled", value: "1", updated_at: new Date().toISOString() })
      .onConflict(conflict => conflict.column("key").doUpdateSet({ value: "1" })).execute();
    expect((await outcome(value.id, value.ref)).statusCode).toBe(200);
    await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "adult.enabled").execute();
    expect((await outcome(value.id, value.ref)).statusCode).toBe(404);
    const publicJob = await job(); await registerPrivateCorrelation(db, publicJob.correlation);
    expect((await outcome(publicJob.id)).statusCode).toBe(404);
    await db.updateTable("app_settings").set({ value: "1" }).where("key", "=", "adult.enabled").execute();
    await db.deleteFrom("user_permissions").where("user_id", "=", actor.id).where("permission", "=", "adult").execute();
    expect((await outcome(value.id, value.ref)).statusCode).toBe(404);
    await db.updateTable("users").set({ role: "operator" }).where("id", "=", actor.id).execute();
    expect((await outcome(publicJob.id)).statusCode).toBe(403);
  });

  it("performs no runtime effects and returns only whitelisted fields", async () => {
    const value = await job(); await attempt(value);
    const enqueue = vi.spyOn(runtime.engine, "enqueue"), prepare = vi.spyOn(runtime, "prepareIndexers"), acquire = vi.spyOn(runtime.orchestrator, "acquireItem");
    const before = await context.handle.db.selectFrom("jobs").selectAll().execute();
    const response = await outcome(value.id);
    expect(response.statusCode, response.body).toBe(200);
    expect(Object.keys(response.json()).sort()).toEqual(["jobId", "resourceRef", "jobStatus", "outcome", "sentCount", "attemptCount", "resultCount"].sort());
    expect(recoveryRehuntOutcomeSchema.safeParse({ ...response.json<Record<string, unknown>>(), result: { raw: "not permitted" } }).success).toBe(false);
    expect(recoveryRehuntOutcomeSchema.safeParse({ ...response.json<Record<string, unknown>>(), jobId: "legacy-job-id" }).success).toBe(true);
    expect(enqueue).not.toHaveBeenCalled(); expect(prepare).not.toHaveBeenCalled(); expect(acquire).not.toHaveBeenCalled();
    expect(await context.handle.db.selectFrom("jobs").selectAll().execute()).toEqual(before);
  });
});

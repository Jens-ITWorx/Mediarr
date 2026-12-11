import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, SecretBox } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { Outbox } from "@mediarr/jobs";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { SecretsKeyService } from "./services/secretsKey.js";
import { COMPLETION_WEBHOOK_KEY, readCompletionWebhook, saveCompletionWebhook, queueCompletionWebhooks, deliverCompletionWebhook } from "./services/completionWebhook.js";

const url = "https://monitor.example/private-heartbeat-id";
const box = new SecretBox("ab".repeat(32));
async function fixture() {
  const ctx = await createSqliteTestDb(), db = ctx.handle.db;
  const directory = mkdtempSync(path.join(tmpdir(), "mediarr-completion-monitor-"));
  const runtime = createRuntime(db, { dataDir: directory, masterKey: "ab".repeat(32) });
  await runtime.scheduler.define("nightly-fixture", "backup.create", { kind: "interval", everyMs: 24 * 60 * 60_000 });
  const targets = [{ id: randomUUID(), scheduleName: "nightly-fixture", endpoint: url }];
  const input = { expectedRevision: null, enabled: true, targets };
  return { ctx, db, directory, runtime, input, cleanup: async () => { await runtime.stop(); await ctx.cleanup(); rmSync(directory, { recursive: true, force: true }); } };
}
const ack = () => ({ statusCode: 200, headers: {}, body: Buffer.from("OK"), url, text: () => "OK", json: () => ({}) });
describe("external completion monitoring", () => {
  it("queues only fresh scheduler-owned successful completions once and sends through a current gated outbox", async () => {
    const f = await fixture();
    try {
      await f.runtime.mode.setObserve(false);
      await saveCompletionWebhook(f.db, f.input, box, async () => {});
      const create = async (status: "failed" | "succeeded", scheduled: boolean) => {
        const id = await f.runtime.engine.enqueue("backup.create", {}, scheduled ? { idempotencyKey: "schedule:nightly-fixture", actorUserId: null } : { actorUserId: randomUUID() });
        await f.db.updateTable("jobs").set({ status, finished_at: nowIso() }).where("id", "=", id).execute(); return id;
      };
      await create("failed", true); await create("succeeded", false);
      const own = await create("succeeded", true);
      const fence = vi.fn(async () => {});
      expect(await queueCompletionWebhooks(f.db, fence)).toEqual({ queued: 1, incomplete: false });
      expect(fence).toHaveBeenCalledTimes(1);
      expect(await queueCompletionWebhooks(f.db, fence)).toEqual({ queued: 0, incomplete: false });
      const rows = await f.db.selectFrom("outbox").selectAll().execute();
      expect(rows).toHaveLength(1); expect(rows[0]!.payload).not.toContain("private-heartbeat-id");
      expect(JSON.parse(rows[0]!.payload).jobId).toBe(own);
      const http = { request: vi.fn(async () => ack()) }, outbox = new Outbox(f.db, { deniedRetryMs: 1 });
      outbox.registerDeliverer("operations.completion-ping", async (_kind, payload) => deliverCompletionWebhook(f.db, http, box, payload));
      outbox.setAuthorizer(async () => f.runtime.effectBroker.authorize("EXTERNAL_MUTATION", "outbox:operations.completion-ping"));
      await f.runtime.mode.setObserve(true);
      expect(await outbox.dispatchOnce()).toBe(0); expect(http.request).not.toHaveBeenCalled();
      await f.runtime.mode.setObserve(false);
      await f.db.updateTable("outbox").set({ next_attempt_at: nowIso() }).execute();
      expect(await outbox.dispatchOnce()).toBe(1);
      expect(http.request).toHaveBeenCalledExactlyOnceWith(url, { method: "GET", maxResponseBytes: 4096 });
      expect(await queueCompletionWebhooks(f.db, fence)).toEqual({ queued: 0, incomplete: false });
    } finally { await f.cleanup(); }
  });
  it("holds changed targets, stale completions and provider rejection; encrypted URLs rotate with the existing key lifecycle", async () => {
    const f = await fixture();
    try {
      await f.runtime.mode.setObserve(false);
      const saved = await saveCompletionWebhook(f.db, f.input, box, async () => {});
      const stored = (await f.db.selectFrom("app_settings").select("value").where("key", "=", COMPLETION_WEBHOOK_KEY).executeTakeFirstOrThrow()).value;
      expect(stored).not.toContain("private-heartbeat-id"); expect(JSON.stringify(await readCompletionWebhook(f.db))).not.toContain("private-heartbeat-id");
      const fresh = new SecretBox("cd".repeat(32), ["ab".repeat(32)]);
      await new SecretsKeyService(f.db, fresh).rotate();
      const currentOnly = new SecretBox("cd".repeat(32));
      expect((await new SecretsKeyService(f.db, currentOnly).validate()).state).toBe("ok");
      const id = await f.runtime.engine.enqueue("backup.create", {}, { idempotencyKey: "schedule:nightly-fixture", actorUserId: null });
      await f.db.updateTable("jobs").set({ status: "succeeded", finished_at: nowIso() }).where("id", "=", id).execute();
      await queueCompletionWebhooks(f.db, async () => {});
      const row = await f.db.selectFrom("outbox").select("payload").executeTakeFirstOrThrow(), proof = JSON.parse(row.payload);
      const http = { request: vi.fn(async () => ({ ...ack(), body: Buffer.from("OK (not found)") })) };
      await expect(deliverCompletionWebhook(f.db, http, currentOnly, proof)).rejects.toThrow("acknowledged");
      http.request.mockClear();
      expect(await deliverCompletionWebhook(f.db, http, currentOnly, { ...proof, finishedAt: new Date(Date.now() - 11 * 60_000).toISOString() })).toEqual({ notSent: "completion-proof-expired" });
      await f.db.deleteFrom("job_schedules").where("name", "=", "nightly-fixture").execute();
      await saveCompletionWebhook(f.db, { ...f.input, expectedRevision: saved.revision, enabled: false, targets: f.input.targets.map(({ id: targetId, scheduleName }) => ({ id: targetId, scheduleName })) }, undefined, async () => {});
      expect(await deliverCompletionWebhook(f.db, http, currentOnly, proof)).toEqual({ notSent: "completion-target-changed" });
      expect(http.request).not.toHaveBeenCalled();
    } finally { await f.cleanup(); }
  });
  it("requires current administrator and mode authority for secret writes; readback never exposes the URL", async () => {
    const f = await fixture();
    const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: f.directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: f.ctx.handle, runtime: f.runtime });
    try {
      const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
      const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
      const endpoint = "/api/v1/system/completion-monitor";
      expect((await app.inject({ url: endpoint })).statusCode).toBe(401);
      // Explicit Observe fixture: migration 0319 initializes fresh databases in normal mode.
      await f.runtime.mode.setObserve(true);
      expect((await app.inject({ method: "PUT", url: endpoint, headers: { cookie }, payload: f.input })).statusCode).toBe(503);
      await f.runtime.mode.setObserve(false);
      const saved = await app.inject({ method: "PUT", url: endpoint, headers: { cookie }, payload: f.input });
      expect(saved.statusCode, saved.body).toBe(200); expect(saved.body).not.toContain("private-heartbeat-id");
      expect((await app.inject({ method: "PUT", url: endpoint, headers: { cookie }, payload: f.input })).statusCode).toBe(409);
      const read = await app.inject({ url: endpoint, headers: { cookie } });
      expect(read.statusCode).toBe(200); expect(read.body).not.toContain("private-heartbeat-id");
      await f.db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
      expect((await app.inject({ url: endpoint, headers: { cookie } })).statusCode).toBe(403);
    } finally { await app.close(); await f.cleanup(); }
  });
});

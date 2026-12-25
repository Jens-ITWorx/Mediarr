import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { attentionRevision } from "./services/attentionActions.js";
import { registerPrivateCorrelation } from "./services/adultScope.js";

for (const dialect of await testDialects()) {
  it(`requires current public Deluge evidence and an explicit admin review under Observe or Shadow [${dialect.name}]`, async () => {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    const dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-deluge-review-"));
    const runtime = createRuntime(db, { dataDir, pollMs: 10_000 });
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dataDir, MEDIARR_LOG_LEVEL: "error" });
    const app = await buildApp({ config, runtime, dbHandle: ctx.handle, webDistDir: path.join(dataDir, "no-web") });
    try {
      const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" } });
      const headers = { cookie: `mediarr_session=${setup.cookies.find(row => row.name === "mediarr_session")!.value}` };
      const grabId = randomUUID(), clientId = randomUUID(), resourceRef = `movie:${randomUUID()}`, correlationId = randomUUID();
      const at = new Date(Date.now() - 3_600_000).toISOString();
      const reason = "dispatch_unknown_unprovable_absence";
      const id = await runtime.attention.raise({
        kind: "download-reconciliation", severity: "critical", title: "Test incident", detail: reason,
        fingerprint: `activity:grab:${grabId}:${reason}`, source: "download-recovery",
        affected: { activityId: `grab:${grabId}`, grabId, resourceRef, correlationId }, actions: ["resolve"],
      });
      const incident = () => db.selectFrom("attention_incidents").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      await db.updateTable("attention_incidents").set({ first_seen_at: at, last_seen_at: at }).where("id", "=", id).execute();
      await db.insertInto("download_clients").values({
        id: clientId, name: "fixture", kind: "deluge", enabled: 1, priority: 1, host: "fixture",
        port: 8112, use_ssl: 0, url_base: null, username: null, password: null, api_key: null,
        category: null, settings: "{}", created_at: at, updated_at: at,
      }).execute();
      await db.insertInto("grabs").values({
        id: grabId, release_title: "Fixture", resource_ref: resourceRef, indexer_id: null,
        download_client_id: clientId, external_client_job_id: null, status: "failed",
        grabbed_at: at, completed_at: nowIso(), import_plan_id: null, correlation_id: correlationId,
        stall_strikes: 0, last_progress: null, last_progress_at: null, failure_reason: "deluge_url_fetch_rate_limited",
        output_path: null, representation_slot: null, representation_slot_id: null,
        representation_slot_key: null, idempotency_key: null,
      }).execute();
      const grab = () => db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();
      const before = await grab();
      const base = `/api/v1/operations/attention/${id}`;
      const url = `${base}/resolve-deluge-rejection`;
      const body = { expectedRevision: attentionRevision(await incident()), operationId: randomUUID(), confirm: true };
      const review = (payload: Record<string, unknown> = body) => app.inject({ method: "POST", url, headers, payload });
      await runtime.mode.setObserve(false);
      expect((await review()).statusCode).toBe(503);
      await runtime.mode.setObserve(true);
      expect((await app.inject({ method: "POST", url: base + "/resolve", headers })).statusCode).toBe(503);
      expect((await app.inject({ method: "POST", url: base + "/action", headers,
        payload: { action: "resolve", operationId: randomUUID(), expectedRevision: body.expectedRevision } })).statusCode).toBe(503);
      expect((await review({ ...body, confirm: false })).statusCode).toBe(400);
      expect((await review({ ...body, action: "retest" })).statusCode).toBe(400);
      expect((await review({ ...body, expectedRevision: "0".repeat(64) })).statusCode).toBe(409);
      await db.updateTable("users").set({ role: "operator" }).where("username", "=", "admin").execute();
      expect((await review()).statusCode).toBe(403);
      await db.updateTable("users").set({ role: "admin" }).where("username", "=", "admin").execute();

      for (const patch of [
        { status: "reconciliation_required" as const },
        { failure_reason: "client_reported_failure" },
        { completed_at: at },
        { external_client_job_id: "job" },
        { import_plan_id: "plan" },
        { resource_ref: "movie:other" },
        { correlation_id: randomUUID() },
      ]) {
        await db.updateTable("grabs").set(patch).where("id", "=", grabId).execute();
        expect((await review()).statusCode).toBe(409);
        await db.updateTable("grabs").set(before).where("id", "=", grabId).execute();
      }
      await db.updateTable("download_clients").set({ enabled: 0 }).where("id", "=", clientId).execute();
      expect((await review()).statusCode).toBe(409);
      await db.updateTable("download_clients").set({ enabled: 1 }).where("id", "=", clientId).execute();
      await registerPrivateCorrelation(db, correlationId);
      expect((await review()).statusCode).toBe(409);
      await db.deleteFrom("privacy_correlations").where("correlation_id", "=", correlationId).execute();
      const original = await incident();
      await db.updateTable("attention_incidents").set({ privacy_scope: "adult" }).where("id", "=", id).execute();
      expect((await review()).statusCode).toBe(404);
      await db.updateTable("attention_incidents").set({ privacy_scope: null, kind: "other" }).where("id", "=", id).execute();
      expect((await review()).statusCode).toBe(409);
      await db.updateTable("attention_incidents").set({ kind: original.kind }).where("id", "=", id).execute();
      const stage = async (mode: string) => {
        const key = "migration.takeover.state", value = JSON.stringify({ mode, version: 1 });
        await db.insertInto("app_settings").values({ key, value, updated_at: nowIso() })
          .onConflict(oc => oc.column("key").doUpdateSet({ value })).execute();
      };
      await stage("partial");
      expect((await review()).statusCode).toBe(503);
      expect(await incident()).toEqual(original);
      const jobs = await db.selectFrom("jobs").selectAll().execute();
      await stage("shadow");
      const resolved = await review();
      expect(resolved.statusCode, resolved.body).toBe(200);
      expect(resolved.json()).toMatchObject({ action: "resolve", outcome: "resolved", jobId: null, incidentId: id });
      expect((await review()).json()).toEqual(resolved.json());
      expect((await review({ ...body, operationId: randomUUID() })).statusCode).toBe(409);
      expect((await incident()).state).toBe("resolved");
      expect(await grab()).toEqual(before);
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
      const events = await db.selectFrom("events").select("payload").where("resource_ref", "=", `attention:${id}`)
        .where("type", "=", "attention.action.executed").execute();
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0]!.payload)).toMatchObject({ receipt: resolved.json(),
        proof: { grabId, reason: "deluge_url_fetch_rate_limited", completedAt: before.completed_at } });
    } finally {
      await app.close();
      await runtime.stop();
      await ctx.cleanup();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

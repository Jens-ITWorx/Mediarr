import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { createBackup, recordRestoreDrill, restoreDrill } from "./backup.js";
import { registerPrivateCorrelation } from "./adultScope.js";
import { MigrationTakeoverService } from "./migrationTakeover.js";
import { AttentionInbox } from "./operations.js";

/** Everything else is ready, including a healthy client that reports zero active jobs. */
async function seedReadiness(db: Db, now: string) {
  const donor = {
    source_app: "radarr", source_location: "http://donor.fixture", source_version: "5.0",
    created_at: now, plan_hash: null, result: JSON.stringify({ failed: [] }),
  };
  const configurationId = randomUUID(), fileId = randomUUID();
  await db.insertInto("migration_reports").values([
    { ...donor, id: configurationId, mode: "apply", plan: JSON.stringify({ connections: [] }) },
    { ...donor, id: fileId, mode: "files-apply", plan: JSON.stringify({
      counts: { donorFiles: 1, verified: 1, unverifiable: 0, missingOnDisk: 0, unmatchedItem: 0,
        unmatchedEpisode: 0, unmatchedTrack: 0, markedMissing: 0, sizeMismatch: 0 },
      unmountedRoots: [],
    }) },
  ]).execute();
  await db.insertInto("download_clients").values({
    id: "client", name: "fixture", kind: "qbittorrent", enabled: 1, priority: 1, host: "fixture",
    port: 8080, use_ssl: 0, url_base: null, username: null, password: null, api_key: null,
    category: null, settings: "{}", created_at: now, updated_at: now,
  }).execute();
  await db.insertInto("download_client_health").values({
    client_id: "client", state: "healthy", version: "5", last_test_at: now, last_ok_at: now,
    last_error: null, job_count: 0, updated_at: now,
  }).execute();
  return { configurationReportIds: [configurationId], fileReportIds: [fileId] };
}

it("rechecks unresolved download dispatches before Full even when the observed queue is empty", async () => {
  const ctx = await createSqliteTestDb();
  const dataDir = mkdtempSync(path.join(tmpdir(), "mediarr-takeover-incidents-"));
  try {
    const db = ctx.handle.db;
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dataDir });
    const inbox = new AttentionInbox(db);
    const incident = {
      fingerprint: "activity:grab:g1:dispatch_unknown_unprovable_absence",
      kind: "download-reconciliation", severity: "critical", title: "Private release title",
      source: "download-recovery", affected: { grabId: "g1", resourceRef: "movie:m1" },
    } as const;
    let duringCheck: (() => Promise<void>) | undefined;
    const service = new MigrationTakeoverService(db, config, async () => {
      await duringCheck?.();
      return { verdict: "ok", summary: "Fixture paths", mappings: [], observed: [], jobsInspected: 0,
        observedTruncated: false, mappingListRejected: false };
    });
    const shadow = await service.preview("shadow");
    await service.transition(shadow.reportId, 0, "enter-shadow");
    const now = nowIso();
    const reports = await seedReadiness(db, now);
    const backup = await createBackup(db, config);
    const drill = await restoreDrill(config, backup.name);
    expect(drill.ok, drill.detail).toBe(true);
    recordRestoreDrill(config, backup.name, drill);
    const evidence = { ...reports, backupName: backup.name, donorsStopped: true };
    const preview = () => service.preview("full", evidence);
    // A legacy unknown dispatch can later receive a definitive Deluge rejection while the
    // original incident still needs an operator's review.
    await db.insertInto("grabs").values({
      id: "g1", release_title: incident.title, resource_ref: "movie:m1", indexer_id: null,
      download_client_id: "client", external_client_job_id: null, status: "failed",
      grabbed_at: now, completed_at: now, import_plan_id: null, correlation_id: "c1", stall_strikes: 0,
      last_progress: null, last_progress_at: null, failure_reason: "deluge_url_fetch_rate_limited",
      output_path: null, representation_slot: null, representation_slot_id: null,
      representation_slot_key: null, idempotency_key: null,
    }).execute();
    const clear = await preview();
    expect(clear.blockers).toEqual([]);

    // The incident appears after the initial review, while paths are being revalidated.
    let id = "";
    duringCheck = async () => { id = await inbox.raise(incident); };
    await expect(service.transition(clear.reportId, 1, "late-incident")).rejects.toThrow(/critical download/i);
    duringCheck = undefined;
    expect((await service.state()).mode).toBe("shadow");
    expect((await preview()).blockers).toEqual([expect.stringMatching(/critical download/i)]);
    await inbox.snooze(id, new Date(Date.now() + 3_600_000).toISOString());
    const snoozed = await preview();
    expect(snoozed.blockers).toEqual([expect.stringMatching(/critical download/i)]);
    expect(JSON.stringify(snoozed)).not.toContain(incident.title);
    await inbox.resolve(id);

    // Closing a notification does not prove that the client did or did not receive this grab.
    for (const status of ["dispatch_unknown", "reconciliation_required"] as const) {
      await db.updateTable("grabs").set({ status, failure_reason: "dispatch_unknown_unprovable_absence" })
        .where("id", "=", "g1").execute();
      expect((await preview()).blockers).toEqual([expect.stringMatching(/unreconciled download/i)]);
      await expect(service.transition(clear.reportId, 1, "late-grab")).rejects.toThrow(/unreconciled download/i);
    }
    await db.updateTable("grabs").set({ resource_ref: "adult-scene:private" }).where("id", "=", "g1").execute();
    expect((await preview()).blockers).toEqual([]);
    await registerPrivateCorrelation(db, "private-correlation");
    await db.updateTable("grabs").set({ resource_ref: null, correlation_id: "private-correlation" })
      .where("id", "=", "g1").execute();
    expect((await preview()).blockers).toEqual([]);
    await db.updateTable("grabs").set({ status: "failed", failure_reason: "proven_absent_by_external_id" })
      .where("id", "=", "g1").execute();
    await inbox.raise({ ...incident, fingerprint: "warning", severity: "warning" });
    await inbox.raise({ ...incident, fingerprint: "private", affected: { resourceRef: "adult-scene:private" } });
    const ready = await preview();
    expect(ready.blockers).toEqual([]);
    expect((await service.transition(ready.reportId, 1, "reconciled")).mode).toBe("full");
  } finally {
    await ctx.cleanup();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

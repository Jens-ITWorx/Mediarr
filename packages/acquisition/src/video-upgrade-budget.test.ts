import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, FileAssetRepository } from "@mediarr/domain";
import { OwnershipGraph, statIdentity } from "@mediarr/storage";
import { VIDEO_UPGRADE_BUDGET_KEY, readVideoUpgradeBudget, reserveVideoUpgradeBudget, proveVideoUpgradeBudget, recordUpgradeBudgetObservations, releaseRejectedVideoUpgradeBudget } from "./video-upgrade-budget.js";
import { videoAssetFingerprint, videoCandidateDigest, type VideoUpgradeAdmission } from "./video-upgrade-admission.js";

let ctx: TestDbContext, dir: string;
const now = new Date("2026-11-16T12:00:00.000Z");
const candidate = { groupKey: "upgrade", title: "Film.2026.1080p.BluRay", sizeBytes: 60, quality: "Bluray-1080p" as const, formatScore: 0, protocol: "torrent" as const };
const witness = (ref: string): VideoUpgradeAdmission => ({ version: 1, resourceRef: ref, slotKey: "default", representationId: null, capturedAt: now.toISOString(),
  policyDigest: "c".repeat(64), profileId: "fixture", candidateDigest: videoCandidateDigest(candidate), targetDigest: "a".repeat(64), grabBindingDigest: null,
  oldQuality: "WEBDL-720p", newQuality: "Bluray-1080p", oldScore: null, newScore: 0, oldRank: 1, newRank: 2, cutoffRank: 2,
  upgradesAllowed: true, revisionSafe: false, strictRevisionUpgrade: false, reason: "quality_upgrade", baseline: [] });
beforeEach(async () => { ctx = await createSqliteTestDb(); dir = mkdtempSync(path.join(tmpdir(), "mediarr-upgrade-budget-")); });
afterEach(async () => { await ctx.cleanup(); rmSync(dir, { recursive: true, force: true }); });
async function enable(bytes = 100) {
  await ctx.handle.db.insertInto("app_settings").values({ key: VIDEO_UPGRADE_BUDGET_KEY,
    value: JSON.stringify({ weeklyLimitBytes: bytes, enabledAt: "2026-11-16T00:00:00.000Z" }), updated_at: now.toISOString() }).execute();
}
async function grab() {
  const db = ctx.handle.db, movie = await new MovieRepository(db).create({ title: `Fixture ${randomUUID()}` }), id = randomUUID();
  await db.insertInto("grabs").values({ id, resource_ref: `movie:${movie}`, release_title: candidate.title, indexer_id: null, download_client_id: null,
    external_client_job_id: null, status: "dispatching", grabbed_at: now.toISOString(), completed_at: null, import_plan_id: null, correlation_id: randomUUID(),
    stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null,
    representation_slot_id: null, representation_slot_key: null, idempotency_key: randomUUID() }).execute();
  return { id, movie, proof: { kind: "upgrade" as const, witness: witness(`movie:${movie}`) } };
}
it("serializes parallel upgrade admissions, preserves restart/idempotent reservations and lets proven new slots through without bytes", async () => {
  const db = ctx.handle.db; await enable(); const a = await grab(), b = await grab();
  const results = await Promise.all([a, b].map(g => reserveVideoUpgradeBudget(db, { grabId: g.id, sizeBytes: 60, prove: async () => g.proof, now })));
  expect(results.filter(result => result.admitted)).toHaveLength(1); expect(results.find(result => !result.admitted)?.reason).toBe("weekly-limit");
  const admitted = results[0]!.admitted ? a : b;
  expect((await reserveVideoUpgradeBudget(db, { grabId: admitted.id, sizeBytes: 60, prove: async () => ({ ...admitted.proof, witness: { ...admitted.proof.witness, capturedAt: new Date().toISOString() } }), now })).admitted).toBe(true);
  expect((await readVideoUpgradeBudget(db, now)).chargedBytes).toBe(60);
  expect((await reserveVideoUpgradeBudget(db, { grabId: b.id, sizeBytes: null, prove: async () => ({ kind: "new" }), now })).reason).toBe("new-slot");
  expect((await reserveVideoUpgradeBudget(db, { grabId: b.id, sizeBytes: null, prove: async () => b.proof, now })).reason).toBe("unknown-size");
  expect(await releaseRejectedVideoUpgradeBudget(db, admitted.id, candidate)).toBe(false);
  await db.updateTable("grabs").set({ status: "dispatch_unknown", failure_reason: "transport lost" }).where("id", "=", admitted.id).execute();
  expect(await releaseRejectedVideoUpgradeBudget(db, admitted.id, candidate)).toBe(false);
  await db.updateTable("grabs").set({ status: "failed", failure_reason: "client_rejected: proven refusal" }).where("id", "=", admitted.id).execute();
  expect(await releaseRejectedVideoUpgradeBudget(db, admitted.id, candidate)).toBe(true);
  expect((await readVideoUpgradeBudget(db, now)).chargedBytes).toBe(0);
});
it("carries only ongoing/this-week completions, holds pre-activation unknown work and retains overshoot with monotonic exact observations", async () => {
  const db = ctx.handle.db; await enable(); const g = await grab();
  await reserveVideoUpgradeBudget(db, { grabId: g.id, sizeBytes: 60, prove: async () => g.proof, now });
  await db.updateTable("video_upgrade_budget_reservations").set({ week_start: "2026-11-09T00:00:00.000Z", observed_bytes: 120 }).where("grab_id", "=", g.id).execute();
  expect(await readVideoUpgradeBudget(db, now)).toMatchObject({ chargedBytes: 120, remainingBytes: 0, exhausted: true });
  await db.updateTable("grabs").set({ status: "imported", completed_at: "2026-11-15T12:00:00.000Z" }).where("id", "=", g.id).execute();
  expect((await readVideoUpgradeBudget(db, now)).chargedBytes).toBe(0);
  await db.updateTable("grabs").set({ completed_at: now.toISOString() }).where("id", "=", g.id).execute(); expect((await readVideoUpgradeBudget(db, now)).chargedBytes).toBe(120);
  const legacy = await grab(); await db.updateTable("grabs").set({ grabbed_at: "2026-11-15T00:00:00.000Z" }).where("id", "=", legacy.id).execute();
  expect((await readVideoUpgradeBudget(db, now)).legacyActiveUnaccounted).toBe(true);
  const clientId = randomUUID(), at = now.toISOString();
  await db.insertInto("download_clients").values({ id: clientId, name: "Fixture", kind: "qbittorrent", enabled: 1, priority: 0, host: "fixture", port: 1,
    use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: at, updated_at: at }).execute();
  await db.updateTable("grabs").set({ download_client_id: clientId, external_client_job_id: "known", grabbed_at: at }).where("id", "=", g.id).execute();
  await db.insertInto("download_client_observed_jobs").values({ id: randomUUID(), client_id: clientId, external_id: "known", name: "Fixture", state: "downloading",
    progress: 0.5, size_bytes: 150, downloaded_bytes: 130, uploaded_bytes: null, ratio: null, seeding: 0, category: null, tags: null, save_path: null,
    content_path: null, error_message: null, ownership: "mediarr", grab_id: g.id, first_seen_at: at, last_seen_at: at, gone_at: null }).execute();
  await recordUpgradeBudgetObservations(db, clientId, at, "a".repeat(64));
  expect((await db.selectFrom("video_upgrade_budget_reservations").selectAll().where("grab_id", "=", g.id).executeTakeFirstOrThrow()).observed_bytes).toBe(130);
  await db.updateTable("download_client_observed_jobs").set({ downloaded_bytes: 10 }).where("grab_id", "=", g.id).execute();
  await recordUpgradeBudgetObservations(db, clientId, at, "b".repeat(64));
  expect(await db.selectFrom("video_upgrade_budget_reservations").selectAll().where("grab_id", "=", g.id).executeTakeFirstOrThrow()).toMatchObject({ observed_bytes: 130, observation_binding: "a".repeat(64) });
});
it("requires the exact canonical baseline, live physical claim and current registered-root containment before classifying an upgrade", async () => {
  const db = ctx.handle.db, g = await grab(), file = path.join(dir, "old.mkv"); writeFileSync(file, "old fixture bytes");
  const stat = await statIdentity(file), asset = await new FileAssetRepository(db).upsertByPath({ path: file, ...stat, importQuality: "WEBDL-720p" });
  const edition = (await new MovieRepository(db).get(g.movie))!.editions[0]!; await new MovieRepository(db).attachFile(edition.id, asset.id);
  const proof = { ...g.proof.witness, baseline: [{ id: asset.id, fingerprint: videoAssetFingerprint(asset), formatEvidenceDigest: null }] };
  const input = { resourceRef: `movie:${g.movie}`, representationId: null, slotKey: null, candidate, witness: proof, rootPath: dir };
  expect((await proveVideoUpgradeBudget(db, input)).kind).toBe("unknown");
  await new OwnershipGraph(db).observeFile(file, { ownerKind: "library", ownerRef: asset.id });
  expect((await proveVideoUpgradeBudget(db, input)).kind).toBe("upgrade");
  expect((await proveVideoUpgradeBudget(db, { ...input, rootPath: path.join(dir, "other") })).kind).toBe("unknown");
  writeFileSync(file, "changed object bytes"); expect((await proveVideoUpgradeBudget(db, input)).kind).toBe("unknown");
});

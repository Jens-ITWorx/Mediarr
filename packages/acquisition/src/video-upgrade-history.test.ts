import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso, type Db, type GrabsTable } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { ImportExecutor, type ImportPlan } from "@mediarr/storage";
import { JobEngine } from "@mediarr/jobs";
import { persistVideoUpgradeAdmission, videoSubjectAssets, videoCandidateDigest, videoAssetFingerprint, type VideoUpgradeAdmission } from "./video-upgrade-admission.js";
import { prepareVideoUpgradeHistory, observeVideoRetirement, finalizeVideoUpgradeHistory, resumeVideoUpgradeFinalization } from "./video-upgrade-history.js";

/** DB-only journal fixtures: never executes a plan or touches a real path/provider/client. */
async function fixture(db: Db, mode: "movie" | "series" = "movie") {
  const movies = new MovieRepository(db), series = new SeriesRepository(db);
  const parentId = mode === "movie" ? await movies.create({ title: "Synthetic upgrade owner" }) : await series.create({ title: "Synthetic upgrade owner" });
  if (mode === "series") await series.addSeason(parentId, 1);
  const itemId = mode === "movie" ? parentId : await series.addEpisode(parentId, { seasonNumber: 1, episodeNumber: 1, title: "Exact first episode", airDate: "2020-01-01" });
  const editionId = mode === "movie" ? (await movies.get(parentId))!.editions[0]!.id : null;
  const oldId = randomUUID(), newId = randomUUID(), grabId = randomUUID(), planId = randomUUID(), correlation = randomUUID(), oldPath = `/synthetic/${oldId}.mkv`, newPath = `/synthetic/${newId}.mkv`;
  const makeAsset = (id: string, path: string, quality: string, inode: string, hash: string, size: number) => ({ id, path, size_bytes: size, mtime: "2026-11-07T00:00:00.000Z", media_info: null, discovered_at: nowIso(), verified_at: nowIso(), missing_since: null, created_at: nowIso(), updated_at: nowIso(), device_id: "1", inode, link_count: 1, quick_hash: hash, import_quality: quality, import_revision: null, post_processing_until: null });
  const old = makeAsset(oldId, oldPath, "WEBDL-720p", "10", "a".repeat(64), 2048), next = makeAsset(newId, newPath, "Bluray-1080p", "20", "b".repeat(64), 4096);
  await db.insertInto("file_assets").values(old).execute();
  if (editionId) await movies.attachFile(editionId, oldId); else await series.mapFileToEpisodes(oldId, [itemId]);
  const grab: GrabsTable = { id: grabId, actor_user_id: null, release_title: "Synthetic.1080p.Bluray.NEW", resource_ref: `${mode === "movie" ? "movie" : "episode"}:${itemId}`, indexer_id: null, download_client_id: null, external_client_job_id: null, status: "completed", grabbed_at: nowIso(), completed_at: nowIso(), import_plan_id: null, correlation_id: correlation, stall_strikes: null, last_progress: 1, last_progress_at: nowIso(), failure_reason: null, output_path: null, representation_slot: null, representation_slot_id: null, representation_slot_key: null, idempotency_key: null };
  const indexerId = randomUUID();
  await db.insertInto("indexers").values({ id: indexerId, name: "Synthetic history indexer", protocol: "torznab", enabled: 1, priority: 0, url: "http://synthetic.invalid", api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null, seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso() }).execute();
  grab.indexer_id = indexerId;
  await db.insertInto("grabs").values(grab).execute();
  const selected = { candidate: { groupKey: "synthetic-selected-group", title: grab.release_title, sizeBytes: 4096, quality: "Bluray-1080p" as const, formatScore: 0, protocol: "torrent" as const }, group: { key: "synthetic-selected-group", title: grab.release_title, sizeBytes: 4096 }, sourceIndexerId: indexerId };
  const witness: VideoUpgradeAdmission = { version: 1, resourceRef: grab.resource_ref!, slotKey: "default", representationId: null, capturedAt: nowIso(), policyDigest: "c".repeat(64), profileId: "recorded-policy", candidateDigest: videoCandidateDigest(selected.candidate), targetDigest: "f".repeat(64), grabBindingDigest: null, oldQuality: old.import_quality, newQuality: next.import_quality, oldScore: null, newScore: 0, oldRank: 1, newRank: 2, cutoffRank: 3, upgradesAllowed: true, revisionSafe: false, strictRevisionUpgrade: false, reason: "quality_upgrade", baseline: [{ id: oldId, fingerprint: videoAssetFingerprint(old), formatEvidenceDigest: null }] };
  const plan: ImportPlan = { id: planId, correlationId: correlation, files: [{ sourcePath: `/synthetic/download/${newId}.mkv`, targetPath: newPath, sizeBytes: next.size_bytes, sourceQuickHash: next.quick_hash, sourceDevice: "1", sourceInode: "20", sourceType: "file", targetDevice: "1", strategy: "hardlink", crossDevice: false, role: "media" }], collisions: [], requiredBytes: 0, targetVolumeRoot: "/synthetic", volumeReservations: [], minFreeBytes: 0, preserveSource: true, permissions: { mode: null }, warnings: [] };
  const mapping = { targetPath: newPath, quality: next.import_quality, replaces: [oldPath], auditOwnership: [{ kind: mode, parentId, itemId, editionId, slotKey: "default" }] };
  const prepare = async (admission: VideoUpgradeAdmission | null = witness) => {
    await persistVideoUpgradeAdmission(db, grabId, grab.resource_ref!, null, admission, correlation, selected);
    await new ImportExecutor(db, { authorizeWrite: async () => { throw new Error("DB-only fixture must never request filesystem authority"); } }).createPlan(plan, async transaction => {
      const trx = transaction as unknown as Db;
      await prepareVideoUpgradeHistory(trx, grab, plan, [mapping]);
      await trx.updateTable("grabs").set({ import_plan_id: planId }).where("id", "=", grabId).execute();
    });
  };
  const materialize = async (attach = true) => {
    await db.insertInto("file_assets").values(next).execute();
    if (attach) { if (editionId) await movies.attachFile(editionId, newId); else await series.mapFileToEpisodes(newId, [itemId]); }
    const at = nowIso();
    await db.updateTable("file_operations").set({ state: "done", attempt: 1, started_at: at, finished_at: at }).where("plan_id", "=", planId).execute();
    await db.updateTable("import_plans").set({ status: "completed", completed_at: at, updated_at: at }).where("id", "=", planId).execute();
  };
  const retire = async (observation = true) => {
    const id = randomUUID(), at = nowIso(), recyclePath = `/synthetic/recycle/${id}.mkv`, reason = `replaced by upgrade: ${grab.release_title}`;
    await db.insertInto("recycle_intents").values({ id, original_path: oldPath, recycle_path: recyclePath, expected: JSON.stringify({ source: { deviceId: old.device_id, inode: old.inode, sizeBytes: old.size_bytes, type: "file" } }), sha256: "d".repeat(64), reason, created_at: at, state: "completed" }).execute();
    await db.insertInto("recycle_items").values({ id, original_path: oldPath, recycle_path: recyclePath, size_bytes: old.size_bytes, reason, deleted_at: at, retention_until: new Date(Date.now() + 30 * 86_400_000).toISOString(), restored_at: null, purged_at: null }).execute();
    await db.deleteFrom("movie_edition_files").where("file_asset_id", "=", oldId).execute();
    await db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", oldId).execute();
    await db.updateTable("file_assets").set({ missing_since: at }).where("id", "=", oldId).execute();
    if (observation) await observeVideoRetirement(db, grabId, planId, oldPath, "retired");
  };
  const rows = () => db.selectFrom("video_upgrade_history").selectAll().where("grab_id", "=", grabId).where("entry_kind", "=", "replacement").execute();
  return { db, parentId, itemId, editionId, oldId, newId, grabId, planId, correlation, oldPath, newPath, old, next, grab, plan, mapping, witness, prepare, materialize, retire, rows };
}

describe.each(await testDialects())("FS068/072 durable video history [$name]", ({ create, name }) => {
  for (const variant of ["valid", "malformed", "wrong-source", "conflicting-receipt", "unknown-field"] as const) it(`placement metadata receipt is validated without becoming content authority: ${variant}`, async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(); await f.retire();
      const step = await f.db.selectFrom("file_operations").selectAll().where("plan_id", "=", f.planId).where("kind", "=", "hardlink").executeTakeFirstOrThrow();
      const at = nowIso(), ns = String(BigInt(Date.parse(at)) * 1_000_000n);
      const placement = { version: variant === "malformed" ? 2 : 1, type: "file", deviceId: "1", inode: variant === "wrong-source" ? "999" : "20", sizeBytes: 4096, mtime: at, mtimeNs: ns, ctimeNs: ns };
      const expected = { ...JSON.parse(step.expected), placementIdentity: placement,
        ...(variant === "conflicting-receipt" ? { targetReceipt: { type: "file", deviceId: "1", inode: "999", sizeBytes: 4096, sha256: "b".repeat(64) } } : {}),
        ...(variant === "unknown-field" ? { unreviewedReceipt: true } : {}),
      };
      await f.db.updateTable("file_operations").set({ expected: JSON.stringify(expected) }).where("id", "=", step.id).execute();
      expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(true);
      expect((await f.rows())[0]!.verdict).toBe(variant === "valid" ? "upgraded" : "replacement_unconfirmed");
      expect(JSON.parse((await f.rows())[0]!.completion!).verification).toBe("journal-recorded");
    } finally { await context.cleanup(); }
  });
  for (const mode of ["movie", "series"] as const) it(`${mode}: prepared preimage precedes effects and proven retirement finalizes atomically`, async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db, mode); await f.prepare();
      expect((await f.rows())[0]!.state).toBe("prepared"); expect((await f.rows())[0]!.commit_sequence).toBeNull();
      expect(await f.db.selectFrom("file_assets").select("id").where("id", "=", f.newId).executeTakeFirst()).toBeUndefined();
      await f.materialize(); await f.retire();
      const result = await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true });
      expect(result.completed).toBe(true); expect(result.events).toHaveLength(1);
      const row = (await f.rows())[0]!; expect(row.verdict).toBe("upgraded"); expect(row.commit_sequence).not.toBeNull();
      expect(JSON.parse(row.completion!).verification).toBe("journal-recorded"); expect(JSON.parse(row.completion!).before.quality).toBe("WEBDL-720p");
      expect(JSON.parse(row.completion!).replacement).toEqual({ status: "recorded",
        oldFiles: [{ assetId: f.oldId, fileName: `${f.oldId}.mkv`, quality: "WEBDL-720p", disposition: "recycled" }],
        newFile: { assetId: f.newId, fileName: `${f.newId}.mkv`, quality: "Bluray-1080p" } });
      expect((await f.db.selectFrom("grabs").select("status").where("id", "=", f.grabId).executeTakeFirst())?.status).toBe("imported");
    } finally { await context.cleanup(); }
  });
  it("legacy preimages without capture-time names remain unknown instead of hydrating current filenames", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.prepare();
      const row = (await f.rows())[0]!, preimage = JSON.parse(row.preimage);
      delete preimage.targetFileName; for (const old of preimage.old) delete old.fileName;
      await f.db.updateTable("video_upgrade_history").set({ preimage: JSON.stringify(preimage) }).where("id", "=", row.id).execute();
      await f.materialize(); await f.retire();
      expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(true);
      expect(JSON.parse((await f.rows())[0]!.completion!).replacement).toEqual({ status: "unknown" });
    } finally { await context.cleanup(); }
  });
  it("unrelated Movie editions cannot contribute admission baseline files", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db), movies = new MovieRepository(f.db), other = await movies.addEdition(f.parentId, "Alternate edition");
      await f.db.insertInto("file_assets").values(f.next).execute(); await movies.attachFile(other, f.newId);
      expect((await videoSubjectAssets(f.db, f.grab.resource_ref!, null)).map(asset => asset.id)).toEqual([f.oldId]);
      expect(await videoSubjectAssets(f.db, f.grab.resource_ref!, "1080p", null)).toEqual([]);
      expect(await videoSubjectAssets(f.db, f.grab.resource_ref!, "1080p", randomUUID())).toEqual([]);
    } finally { await context.cleanup(); }
  });
  for (const change of ["indexer", "title", "idempotency"] as const) it(`admission cannot be replayed onto a changed immutable grab ${change}`, async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.prepare();
      if (change === "indexer") await f.db.updateTable("grabs").set({ indexer_id: null }).where("id", "=", f.grabId).execute();
      if (change === "title") await f.db.updateTable("grabs").set({ release_title: "Same-target.different-release.1080p" }).where("id", "=", f.grabId).execute();
      if (change === "idempotency") await f.db.updateTable("grabs").set({ idempotency_key: "different-release-key" }).where("id", "=", f.grabId).execute();
      await f.materialize(); await f.retire(); expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(true);
      const completion = JSON.parse((await f.rows())[0]!.completion!); expect(completion.outcome).toBe("replacement_unconfirmed"); expect(completion.before.formatScore).toBeNull(); expect(completion.after.formatScore).toBeNull();
    } finally { await context.cleanup(); }
  });
  it("same-path metadata overwrite preserves prepared old facts and remains unconfirmed", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); f.mapping.targetPath = f.oldPath; f.plan.files[0]!.targetPath = f.oldPath; await f.prepare();
      const at = nowIso(); await f.db.updateTable("file_assets").set({ import_quality: f.next.import_quality, size_bytes: f.next.size_bytes, quick_hash: f.next.quick_hash, inode: f.next.inode }).where("id", "=", f.oldId).execute();
      await f.db.updateTable("file_operations").set({ state: "done", attempt: 1, started_at: at, finished_at: at }).where("plan_id", "=", f.planId).execute(); await f.db.updateTable("import_plans").set({ status: "completed", completed_at: at, updated_at: at }).where("id", "=", f.planId).execute();
      await observeVideoRetirement(f.db, f.grabId, f.planId, f.oldPath, "same_target"); expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(true);
      const row = (await f.rows())[0]!; expect(JSON.parse(row.preimage).old[0].quality).toBe("WEBDL-720p"); expect(JSON.parse(row.completion!).before.quality).toBe("WEBDL-720p"); expect(JSON.parse(row.completion!).after.quality).toBe("Bluray-1080p"); expect(row.verdict).toBe("replacement_unconfirmed");
    } finally { await context.cleanup(); }
  });
  it("absent target quick hash matches generic reconciliation and does not strand recorded upgrade proof", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.prepare(); await f.materialize();
      await f.db.updateTable("file_assets").set({ quick_hash: null }).where("id", "=", f.newId).execute(); await f.retire();
      expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(true);
      const row = (await f.rows())[0]!; expect(row.verdict).toBe("upgraded"); expect(JSON.parse(row.completion!).verification).toBe("journal-recorded");
    } finally { await context.cleanup(); }
  });
  it("a known target quick-hash contradiction still fails closed", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(); await f.retire();
      await f.db.updateTable("file_assets").set({ quick_hash: "e".repeat(64) }).where("id", "=", f.newId).execute();
      expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(false); expect((await f.rows())[0]!.state).toBe("prepared");
    } finally { await context.cleanup(); }
  });
  it("a missing admission remains a valid successful import with unconfirmed history", async () => {
    const context = await create(); try { const f = await fixture(context.handle.db); await f.prepare(null); await f.materialize(); await f.retire(); expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(true); expect((await f.rows())[0]!.verdict).toBe("replacement_unconfirmed"); } finally { await context.cleanup(); }
  });
  for (const mutation of ["old-quality", "missing-stored-quality", "candidate", "slot", "score", "malformed-preimage"] as const) it(`${mutation} evidence cannot fabricate a positive or strand valid materialization`, async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db), witness = structuredClone(f.witness);
      if (mutation === "old-quality") witness.oldQuality = "DVD";
      if (mutation === "missing-stored-quality") await f.db.updateTable("file_assets").set({ import_quality: null }).where("id", "=", f.oldId).execute();
      if (mutation === "candidate") witness.candidateDigest = "e".repeat(64);
      if (mutation === "slot") witness.slotKey = "different";
      if (mutation === "score") { witness.reason = "format_score_upgrade"; witness.oldScore = 100; witness.newScore = 50; }
      await f.prepare(witness); if (mutation === "malformed-preimage") await f.db.updateTable("video_upgrade_history").set({ preimage: "{}" }).where("grab_id", "=", f.grabId).where("entry_kind", "=", "replacement").execute();
      await f.materialize(); await f.retire(); expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(true); expect((await f.rows())[0]!.verdict).not.toBe("upgraded");
      if (mutation === "missing-stored-quality") expect(JSON.parse((await f.rows())[0]!.completion!).before).toMatchObject({ quality: null, qualitySource: "unknown" });
    } finally { await context.cleanup(); }
  });
  for (const outcome of ["held", "suppressed", "reconciliation_required"] as const) it(`${outcome} keeps the old version and cannot enter the recent-upgrades set`, async () => {
    const context = await create(); try { const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(); await observeVideoRetirement(f.db, f.grabId, f.planId, f.oldPath, outcome); expect((await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true })).completed).toBe(true); expect((await f.rows())[0]!.verdict).toBe("old_retained"); } finally { await context.cleanup(); }
  });
  it("a prepared incomplete journal remains pending, without finalization or a fabricated upgrade", async () => {
    const context = await create(); try { const f = await fixture(context.handle.db); await f.prepare(); expect((await resumeVideoUpgradeFinalization(f.db, f.grabId)).handled).toBe(false); expect((await f.rows())[0]!.state).toBe("prepared"); } finally { await context.cleanup(); }
  });
  it("a completed journal with partial attachment never replays effects or falsely completes", async () => {
    const context = await create(); try { const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(false); const before = await f.db.selectFrom("file_operations").selectAll().where("plan_id", "=", f.planId).execute(); const result = await resumeVideoUpgradeFinalization(f.db, f.grabId); expect(result.handled).toBe(true); expect(result.completed).toBe(false); expect(await f.db.selectFrom("file_operations").selectAll().where("plan_id", "=", f.planId).execute()).toEqual(before); expect((await f.rows())[0]!.state).toBe("prepared"); } finally { await context.cleanup(); }
  });
  it("crash after retirement but before observation/final commit resumes by proof reads only", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(); await f.retire(false);
      const before = await f.db.selectFrom("file_operations").selectAll().where("plan_id", "=", f.planId).execute();
      expect((await resumeVideoUpgradeFinalization(f.db, f.grabId)).completed).toBe(true); expect((await f.rows())[0]!.verdict).toBe("upgraded");
      const row = (await f.rows())[0]!, counter = await f.db.selectFrom("video_upgrade_admissions").select("sequence_value").where("record_kind", "=", "sequence").executeTakeFirst();
      expect((await resumeVideoUpgradeFinalization(f.db, f.grabId)).completed).toBe(true); expect((await f.rows())[0]).toEqual(row);
      expect(await f.db.selectFrom("file_operations").selectAll().where("plan_id", "=", f.planId).execute()).toEqual(before);
      expect(await f.db.selectFrom("video_upgrade_admissions").select("sequence_value").where("record_kind", "=", "sequence").executeTakeFirst()).toEqual(counter);
    } finally { await context.cleanup(); }
  });
  it("final fence failure rolls audit, grab and event back together; later exact retry is idempotent", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(); await f.retire(); let calls = 0;
      await expect(finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true, assertActive: async () => { if (++calls === 3) throw new Error("Synthetic generation lost at final commit"); } })).rejects.toThrow("generation lost");
      expect((await f.rows())[0]!.state).toBe("prepared"); expect((await f.db.selectFrom("grabs").select("status").where("id", "=", f.grabId).executeTakeFirst())?.status).toBe("completed");
      expect(await f.db.selectFrom("events").select("id").where("type", "=", "import.completed").where("correlation_id", "=", f.correlation).execute()).toEqual([]);
      expect((await resumeVideoUpgradeFinalization(f.db, f.grabId)).completed).toBe(true);
    } finally { await context.cleanup(); }
  });
  for (const drift of ["cancel", "generation"] as const) it(`real JobEngine ${drift} fence cannot finalize stale history`, async () => {
    const context = await create(), worker = new JobEngine(context.handle.db, { pollMs: 10 });
    try {
      const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(); await f.retire();
      let finished!: () => void; const refused = new Promise<void>(resolve => { finished = resolve; });
      worker.registerHandler("fixture.video-audit", async ctx => {
        const current = await worker.get(ctx.jobId);
        if (drift === "cancel") await f.db.updateTable("jobs").set({ cancel_requested: 1 }).where("id", "=", ctx.jobId).execute();
        else await f.db.updateTable("jobs").set({ execution_generation: (current!.execution_generation ?? 0) + 1 }).where("id", "=", ctx.jobId).execute();
        expect(typeof ctx.assertActive).toBe("function");
        try { await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true, assertActive: ctx.assertActive! }); }
        finally { finished(); }
      });
      await worker.enqueue("fixture.video-audit", null, { resourceRef: f.grab.resource_ref!, maxAttempts: 1 }); await worker.start();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([refused, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Synthetic worker fence timeout")), 7000); })]); }
      finally { if (timer) clearTimeout(timer); }
      expect((await f.rows())[0]!.state).toBe("prepared"); expect((await f.db.selectFrom("grabs").select("status").where("id", "=", f.grabId).executeTakeFirst())?.status).toBe("completed");
    } finally { await worker.stop(); await context.cleanup(); }
  });
  it("generic event/decision pruning cannot delete dedicated completed history or its witness", async () => {
    const context = await create(); try { const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(); await f.retire(); await finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true }); await f.db.deleteFrom("events").execute(); await f.db.deleteFrom("decision_snapshots").execute(); expect((await f.rows())[0]!.verdict).toBe("upgraded"); expect((await f.db.selectFrom("video_upgrade_admissions").select("witness").where("grab_id", "=", f.grabId).executeTakeFirst())?.witness).not.toBeNull(); } finally { await context.cleanup(); }
  });
  if (name === "postgres") for (const change of ["delete-mapping", "insert-new-owner"] as const) it(`PG ${change} waits behind the final proof fence until metadata commit`, async () => {
    const context = await create();
    let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
    try {
      const f = await fixture(context.handle.db); await f.prepare(); await f.materialize(); await f.retire();
      const repository = new MovieRepository(f.db), otherId = await repository.create({ title: "Unrelated synthetic owner" }), otherEdition = (await repository.get(otherId))!.editions[0]!.id;
      let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; }); let assertions = 0;
      const finalize = finalizeVideoUpgradeHistory(f.db, f.grabId, f.plan, { liveCompleted: true, assertActive: async () => { if (++assertions === 2) { entered(); await held; } } });
      await ready;
      let changed = false;
      const concurrent = (change === "delete-mapping" ? f.db.deleteFrom("movie_edition_files").where("file_asset_id", "=", f.newId).execute() : repository.attachFile(otherEdition, f.newId)).then(() => { changed = true; });
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(changed).toBe(false); expect((await f.rows())[0]!.state).toBe("prepared");
      release(); expect((await finalize).completed).toBe(true); await concurrent; expect(changed).toBe(true);
      expect((await f.rows())[0]!.verdict).toBe("upgraded");
    } finally { release(); await context.cleanup(); }
  });
});

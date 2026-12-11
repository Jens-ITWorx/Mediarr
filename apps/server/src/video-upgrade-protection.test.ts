import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { nowIso, sql, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository, FileAssetRepository, MovieRepresentationRepository, EpisodeRepresentationRepository, RepresentationProfileRepository, RootFolderRepository, assertVideoUpgradePlanAllowed, videoUpgradeDispatchProtected, videoUpgradeTagProtected, readVideoUpgradeProtectionRow, protectedVideoItems, lockVideoUpgradeParents, type VideoUpgradeOwner } from "@mediarr/domain";
import { ImportExecutor, type ImportPlan } from "@mediarr/storage";
import { JobEngine } from "@mediarr/jobs";
import { prepareVideoUpgradeHistory } from "../../../packages/acquisition/src/video-upgrade-history.js";
import { lockVideoUpgradePrivacyGraph, readVideoUpgradeProtection, setVideoUpgradeProtection } from "./services/videoUpgradeProtection.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { listWanted } from "./services/wanted.js";
import { collectHuntTargets } from "./services/huntDomainScanners.js";
import { loadConfig } from "@mediarr/config";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

const authorize = async (db: Db) => { if (!db.isTransaction) throw new Error("Fixture requires owning transaction"); };
const privacy = async () => {};
async function fixture(db: Db, kind: "movie" | "series" = "movie") {
  const movies = new MovieRepository(db), series = new SeriesRepository(db);
  const parent = kind === "movie" ? await movies.create({ title: "Protected recorded movie", status: "released" }) : await series.create({ title: "Protected series" });
  if (kind === "series") await series.addSeason(parent, 1);
  const item = kind === "movie" ? parent : await series.addEpisode(parent, { seasonNumber: 1, episodeNumber: 1, title: "First", airDate: "2020-01-01" });
  const edition = kind === "movie" ? (await movies.get(parent))!.editions[0]!.id : null;
  const owner: VideoUpgradeOwner = { kind, parentId: parent, itemId: item, editionId: edition, slotKey: "default" };
  const resourceRef = `${kind === "movie" ? "movie" : "episode"}:${item}`;
  async function pin(protectedValue = true, operationId = randomUUID()) {
    const before = await readVideoUpgradeProtection(db, kind, parent);
    return setVideoUpgradeProtection(db, kind, parent, { protected: protectedValue, expectedRevision: before.revision, operationId }, "fixture-admin", authorize, privacy);
  }
  async function occupy(target = owner, quality: string | null = null) {
    const asset = await new FileAssetRepository(db).upsertByPath({ path: `/synthetic/${randomUUID()}.mkv`, sizeBytes: 1024, deviceId: "1", inode: randomUUID(), ...(quality ? { importQuality: quality } : {}) });
    if (target.kind === "movie") await movies.attachFile(target.editionId!, asset.id); else await series.mapFileToEpisodes(asset.id, [target.itemId]);
    return asset;
  }
  async function admit(ref = resourceRef, owners = [owner]) {
    const id = randomUUID(), planId = randomUUID(), correlation = randomUUID(), at = nowIso();
    await db.insertInto("grabs").values({ id, actor_user_id: null, release_title: "Synthetic.1080p", resource_ref: ref, indexer_id: null, download_client_id: null, external_client_job_id: null, status: "completed", grabbed_at: at, completed_at: at, import_plan_id: null, correlation_id: correlation, stall_strikes: null, last_progress: null, last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null, representation_slot_id: null, representation_slot_key: owners[0]?.slotKey === "default" ? null : owners[0]?.slotKey ?? null, idempotency_key: null }).execute();
    const grab = await db.selectFrom("grabs").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    const plan: ImportPlan = { id: planId, correlationId: correlation, files: [{ sourcePath: `/synthetic/source/${id}.mkv`, targetPath: `/synthetic/target/${id}.mkv`, sourceDevice: "1", sourceInode: id, sourceType: "file", sourceQuickHash: "a".repeat(64), targetDevice: "1", sizeBytes: 1024, strategy: "hardlink", crossDevice: false, role: "media" }], collisions: [], requiredBytes: 0, targetVolumeRoot: "/synthetic", volumeReservations: [], minFreeBytes: 0, preserveSource: true, permissions: { mode: null }, warnings: [] };
    const mappings = [{ targetPath: plan.files[0]!.targetPath, quality: "Bluray-1080p", replaces: [] as string[], auditOwnership: owners }];
    const persist = () => new ImportExecutor(db, { authorizeWrite: async () => { throw new Error("DB-only fixture must never execute filesystem work"); } }).createPlan(plan, async transaction => {
      const trx = transaction as unknown as Db; await assertVideoUpgradePlanAllowed(trx, grab, mappings); await prepareVideoUpgradeHistory(trx, grab, plan, mappings);
      await trx.updateTable("grabs").set({ import_plan_id: planId }).where("id", "=", id).execute();
    });
    return { id, planId, grab, plan, mappings, persist };
  }
  return { db, kind, parent, item, edition, owner, resourceRef, movies, series, pin, occupy, admit };
}

describe.each(await testDialects())("FS069 title upgrade protection [$name]", ({ create, name }) => {
  it("initial reads are pure and false, and CAS/replay retain exact reviewed intent", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db), initial = await readVideoUpgradeProtection(f.db, "movie", f.parent);
      expect(initial).toMatchObject({ protected: false, updatedAt: null, activationState: "available" }); expect((await sql`select * from video_upgrade_protection`.execute(f.db)).rows).toEqual([]);
      const operationId = randomUUID(), request = { protected: true, expectedRevision: initial.revision, operationId };
      const first = await setVideoUpgradeProtection(f.db, "movie", f.parent, request, "fixture-admin", authorize, privacy);
      expect(first).toMatchObject({ operationId, reviewedRevision: initial.revision, snapshot: { protected: true } });
      expect(await setVideoUpgradeProtection(f.db, "movie", f.parent, request, "fixture-admin", authorize, privacy)).toEqual(first);
      await expect(setVideoUpgradeProtection(f.db, "movie", f.parent, { ...request, operationId: randomUUID() }, "fixture-admin", authorize, privacy)).rejects.toMatchObject({ statusCode: 409 });
      await expect(setVideoUpgradeProtection(f.db, "movie", f.parent, { ...request, protected: false }, "fixture-admin", authorize, privacy)).rejects.toMatchObject({ statusCode: 409 });
      expect((await f.pin(false)).snapshot.protected).toBe(false); expect((await f.movies.get(f.parent))!.monitored).toBe(true);
    } finally { await context.cleanup(); }
  });
  for (const kind of ["movie", "series"] as const) for (const quality of [null, "WEBDL-720p"] as const) it(`${kind} occupied ${quality ?? "unknown quality"} is protected, missing first fill remains allowed`, async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db, kind); await f.pin(); expect(await videoUpgradeDispatchProtected(f.db, f.resourceRef, null)).toBe(false);
      const asset = await f.occupy(f.owner, quality); expect(await videoUpgradeDispatchProtected(f.db, f.resourceRef, null)).toBe(true);
      await f.db.updateTable("file_assets").set({ missing_since: nowIso() }).where("id", "=", asset.id).execute(); expect(await videoUpgradeDispatchProtected(f.db, f.resourceRef, null)).toBe(false);
    } finally { await context.cleanup(); }
  });
  it("alternate-edition presence does not occupy the canonical selected Movie edition", async () => {
    const context = await create(); try { const f = await fixture(context.handle.db); const alternate = await f.movies.addEdition(f.parent, "Alternate"); await f.occupy({ ...f.owner, editionId: alternate }); await f.pin(); expect(await videoUpgradeDispatchProtected(f.db, f.resourceRef, null)).toBe(false); } finally { await context.cleanup(); }
  });
  it("client-tag resolution uses the assigned slot and selected default edition, never an alternate edition", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await ensureDefaultPolicies(f.db); const quality = await f.db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow();
      const root = await new RootFolderRepository(f.db).create({ domain: "movie", path: "/synthetic/movie-root", label: "Fixture" });
      const profile = await new RepresentationProfileRepository(f.db).create({ domain: "movie", name: "Exact edition fixture", slots: [{ key: "main", label: "Main", clientTag: "hd", qualityProfileId: quality.id, rootFolderId: root, required: true }] });
      await f.db.updateTable("movies").set({ representation_profile_id: profile }).where("identity_id", "=", f.parent).execute();
      const alternate = await f.movies.addEdition(f.parent, "Alternate"), asset = await f.occupy({ ...f.owner, editionId: alternate }), reps = new MovieRepresentationRepository(f.db);
      const other = await reps.ensureSlot({ editionId: alternate, slotKey: "main", rootFolderId: root }); await reps.attachFile(other, asset.id); await f.pin();
      expect(await videoUpgradeTagProtected(f.db, f.resourceRef, "hd")).toBe(false);
      const current = await reps.ensureSlot({ editionId: f.edition!, slotKey: "main", rootFolderId: root }); await reps.attachFile(current, asset.id);
      expect(await videoUpgradeTagProtected(f.db, f.resourceRef, "hd")).toBe(true);
    } finally { await context.cleanup(); }
  });
  for (const kind of ["movie", "series"] as const) it(`${kind} exact missing representation can fill while a sibling is occupied`, async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db, kind), asset = await f.occupy();
      if (kind === "movie") {
        const reps = new MovieRepresentationRepository(f.db), other = await reps.ensureSlot({ editionId: f.edition!, slotKey: "other", rootFolderId: null, monitored: true }); await reps.attachFile(other, asset.id);
      } else {
        const reps = new EpisodeRepresentationRepository(f.db), other = await reps.ensureSlot({ episodeIdentityId: f.item, slotKey: "other", rootFolderId: null, monitored: true }); await reps.attachFile(other, asset.id);
      }
      await f.pin(); expect(await videoUpgradeDispatchProtected(f.db, f.resourceRef, "main")).toBe(false); expect(await videoUpgradeDispatchProtected(f.db, f.resourceRef, "other")).toBe(true);
      const admitted = await f.admit(f.resourceRef, [{ ...f.owner, slotKey: "main" }]); await admitted.persist(); expect((await readVideoUpgradeProtection(f.db, kind, f.parent)).activationState).not.toBe("available");
    } finally { await context.cleanup(); }
  });
  for (const resourceKind of ["movie", "episode", "season", "seasons", "series"] as const) it(`${resourceKind} prepared canonical plan blocks activation until truthfully finalized`, async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db, resourceKind === "movie" ? "movie" : "series"), ref = resourceKind === "movie" || resourceKind === "episode" ? f.resourceRef : `${resourceKind}:${f.parent}${resourceKind === "season" ? ":1" : resourceKind === "seasons" ? ":1,2" : ""}`;
      const admission = await f.admit(ref); await admission.persist();
      expect((await f.db.selectFrom("video_upgrade_history").select("id").where("grab_id", "=", admission.id).where("entry_kind", "=", "plan").execute())).toHaveLength(1);
      await expect(f.pin()).rejects.toMatchObject({ statusCode: 409 }); expect(await readVideoUpgradeProtectionRow(f.db, f.kind, f.parent)).toBeNull();
      // Neither cancelled/absent job state nor completed journal alone clears an admitted marker.
      await f.db.updateTable("import_plans").set({ status: "completed", completed_at: nowIso() }).where("id", "=", admission.planId).execute();
      await expect(f.pin()).rejects.toMatchObject({ statusCode: 409 }); expect((await readVideoUpgradeProtection(f.db, f.kind, f.parent)).activationState).toBe("review_required");
    } finally { await context.cleanup(); }
  });
  it("pin commits first: occupied replacement rolls plan/journal/audit preparation back", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.occupy(); await f.pin(); const admission = await f.admit();
      await expect(admission.persist()).rejects.toMatchObject({ statusCode: 409, details: { reason: "upgrade_protected" } });
      expect(await f.db.selectFrom("import_plans").select("id").where("id", "=", admission.planId).execute()).toEqual([]);
      expect(await f.db.selectFrom("file_operations").select("id").where("plan_id", "=", admission.planId).execute()).toEqual([]);
      expect(await f.db.selectFrom("video_upgrade_history").select("id").where("grab_id", "=", admission.id).execute()).toEqual([]);
    } finally { await context.cleanup(); }
  });
  it("unknown or foreign owner identity is review-required, never a guessed empty first fill", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.pin(); const invalid = await f.admit(f.resourceRef, [{ ...f.owner, itemId: randomUUID() }]);
      await expect(invalid.persist()).rejects.toMatchObject({ statusCode: 409, details: { reason: "review_required" } });
      expect(await f.db.selectFrom("import_plans").select("id").where("id", "=", invalid.planId).execute()).toEqual([]);
    } finally { await context.cleanup(); }
  });
  it("protected first-fill marker serializes even disjoint episode owners without a new lease", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db, "series"); await f.pin(); const first = await f.admit(); await first.persist();
      const secondEpisode = await f.series.addEpisode(f.parent, { seasonNumber: 1, episodeNumber: 2, title: "Second" }), next = await f.admit(`episode:${secondEpisode}`, [{ ...f.owner, itemId: secondEpisode }]);
      await expect(next.persist()).rejects.toMatchObject({ statusCode: 409 }); expect(await f.db.selectFrom("import_plans").select("id").where("id", "=", next.planId).execute()).toEqual([]);
    } finally { await context.cleanup(); }
  });
  it("the same grab cannot replan around its own unfinished protected first-fill marker", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.pin(); const first = await f.admit(); await first.persist();
      const secondPlan = { ...first.plan, id: randomUUID() }; let filesystemRequests = 0;
      await expect(new ImportExecutor(f.db, { authorizeWrite: async () => { filesystemRequests++; throw new Error("No filesystem execution authorized"); } }).createPlan(secondPlan, async transaction => { await assertVideoUpgradePlanAllowed(transaction as unknown as Db, first.grab, first.mappings); })).rejects.toMatchObject({ statusCode: 409 });
      expect(filesystemRequests).toBe(0); expect(await f.db.selectFrom("import_plans").select("id").where("id", "=", secondPlan.id).execute()).toEqual([]);
      expect(await f.db.selectFrom("file_operations").select("id").where("plan_id", "=", secondPlan.id).execute()).toEqual([]);
      expect(await f.db.selectFrom("video_upgrade_history").select("id").where("grab_id", "=", first.id).where("entry_kind", "=", "plan").execute()).toHaveLength(1);
    } finally { await context.cleanup(); }
  });
  it("legacy import plans/jobs without an audit marker cannot be mistaken for quiescence", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db), admission = await f.admit(), worker = new JobEngine(f.db);
      await worker.enqueue("import.grab", { grabId: admission.id }, { resourceRef: `grab:${admission.id}` });
      expect((await readVideoUpgradeProtection(f.db, f.kind, f.parent)).activationState).toBe("review_required"); await expect(f.pin()).rejects.toMatchObject({ statusCode: 409 });
      expect(await readVideoUpgradeProtectionRow(f.db, f.kind, f.parent)).toBeNull();
    } finally { await context.cleanup(); }
  });
  it("same-grab legacy plan without a marker is never excluded as merely the current import job", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db); await f.pin(); const admission = await f.admit();
      const executor = new ImportExecutor(f.db, { authorizeWrite: async () => { throw new Error("No filesystem execution"); } }); await executor.createPlan(admission.plan);
      await f.db.updateTable("grabs").set({ import_plan_id: admission.planId }).where("id", "=", admission.id).execute();
      await expect(f.db.transaction().execute(trx => assertVideoUpgradePlanAllowed(trx, admission.grab, admission.mappings))).rejects.toMatchObject({ statusCode: 409, details: { reason: "review_required" } });
      expect(await f.db.selectFrom("video_upgrade_history").select("id").where("grab_id", "=", admission.id).execute()).toEqual([]);
    } finally { await context.cleanup(); }
  });
  it("protection batch is exact Movie/episode ownership and does not suppress missing queries", async () => {
    const context = await create(); try { const movie = await fixture(context.handle.db), series = await fixture(context.handle.db, "series"); await movie.pin(); await series.pin(); expect(await protectedVideoItems(context.handle.db, [movie.parent], [series.item])).toEqual(new Set([`movie:${movie.parent}`, `series:${series.item}`])); expect(await videoUpgradeDispatchProtected(context.handle.db, movie.resourceRef, null)).toBe(false); } finally { await context.cleanup(); }
  });
  it("canonical Wanted and Hunt remove occupied upgrade goals but preserve protected missing first fills", async () => {
    const context = await create(); try {
      const db = context.handle.db; await ensureDefaultPolicies(db); const installed = await fixture(db), missing = await fixture(db);
      await db.updateTable("movies").set({ minimum_availability: "legacy_status" }).where("identity_id", "in", [installed.parent, missing.parent]).execute();
      await installed.occupy(installed.owner, "WEBDL-720p");
      expect((await listWanted(db, { domain: "movie", state: "cutoff" })).items.some(item => item.id === installed.parent)).toBe(true);
      for (const type of ["cutoff", "upgrade"] as const) expect((await collectHuntTargets(db, { domain: "movie", type }, null, 50)).targets.some(target => target.resourceRef === installed.resourceRef)).toBe(true);
      await installed.pin(); await missing.pin();
      expect((await listWanted(db, { domain: "movie", state: "cutoff" })).items.some(item => item.id === installed.parent)).toBe(false);
      for (const type of ["cutoff", "upgrade"] as const) expect((await collectHuntTargets(db, { domain: "movie", type }, null, 50)).targets.some(target => target.resourceRef === installed.resourceRef)).toBe(false);
      expect((await listWanted(db, { domain: "movie", state: "missing" })).items.some(item => item.id === missing.parent)).toBe(true);
      expect((await collectHuntTargets(db, { domain: "movie", type: "missing" }, null, 50)).targets.some(target => target.resourceRef === missing.resourceRef)).toBe(true);
    } finally { await context.cleanup(); }
  });
  it("a failed current-authority/privacy fence rolls pin and durable receipt back", async () => {
    const context = await create(); try {
      const f = await fixture(context.handle.db), before = await readVideoUpgradeProtection(f.db, f.kind, f.parent); let checks = 0;
      await expect(setVideoUpgradeProtection(f.db, f.kind, f.parent, { protected: true, expectedRevision: before.revision, operationId: randomUUID() }, "fixture-admin", authorize, async () => { if (++checks === 2) throw new Error("Synthetic current privacy revoked"); })).rejects.toThrow("privacy revoked");
      expect(await readVideoUpgradeProtectionRow(f.db, f.kind, f.parent)).toBeNull(); expect((await sql`select * from video_upgrade_protection_operations`.execute(f.db)).rows).toEqual([]);
    } finally { await context.cleanup(); }
  });
  it("native HTTP permits scoped Observe reads but requires current admin and Observe-off for every write/replay", async () => {
    const context = await create(), directory = mkdtempSync(path.join(realpathSync(tmpdir()), "mediarr-upgrade-protection-"));
    const runtime = createRuntime(context.handle.db, { dataDir: directory, pollMs: 10000 });
    const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: context.handle, runtime, webDistDir: path.join(directory, "absent-web") });
    try {
      const f = await fixture(context.handle.db), setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } }), cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
      const url = `/api/v1/library/movie/${f.parent}/upgrade-protection`, read = await app.inject({ method: "GET", url, headers: { cookie } }); expect(read.statusCode, read.body).toBe(200);
      const jobsBefore = await f.db.selectFrom("jobs").select("id").execute();
      const body = { protected: true, expectedRevision: read.json().revision, operationId: randomUUID() };
      await f.db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() }).onConflict(conflict => conflict.column("key").doUpdateSet({ value: "1" })).execute();
      expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(200);
      expect((await app.inject({ method: "PUT", url, headers: { cookie }, payload: body })).statusCode).toBe(503); expect(await readVideoUpgradeProtectionRow(f.db, f.kind, f.parent)).toBeNull();
      await f.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
      await f.db.updateTable("users").set({ role: "operator" }).execute(); expect((await app.inject({ method: "PUT", url, headers: { cookie }, payload: body })).statusCode).toBe(403);
      await f.db.updateTable("users").set({ role: "admin" }).execute(); const receipt = await app.inject({ method: "PUT", url, headers: { cookie }, payload: body }); expect(receipt.statusCode, receipt.body).toBe(200); expect(receipt.json()).toMatchObject({ operationId: body.operationId, reviewedRevision: body.expectedRevision, snapshot: { protected: true } });
      await f.db.updateTable("users").set({ role: "user" }).execute(); expect((await app.inject({ method: "PUT", url, headers: { cookie }, payload: body })).statusCode).toBe(403);
      expect((await app.inject({ method: "GET", url, headers: { cookie } })).statusCode).toBe(200); expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual(jobsBefore);
    } finally { await app.close(); await runtime.stop(); const resolved = realpathSync(directory); if (path.dirname(resolved) !== realpathSync(tmpdir()) || !path.basename(resolved).startsWith("mediarr-upgrade-protection-")) throw new Error("Unsafe fixture cleanup"); rmSync(resolved, { recursive: true, force: true }); await context.cleanup(); }
  });
  if (name === "postgres") it("held parent lock refuses concurrent prepare, without changing pin state or journal", async () => {
    const context = await create(); let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const f = await fixture(context.handle.db); let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
      const held = f.db.transaction().execute(async trx => { await lockVideoUpgradeParents(trx, [f.owner]); entered(); await gate; }); await ready;
      const admission = await f.admit(); await expect(admission.persist()).rejects.toMatchObject({ statusCode: 409, details: { reason: "import_in_progress" } });
      expect(await f.db.selectFrom("import_plans").select("id").where("id", "=", admission.planId).execute()).toEqual([]); release(); await held;
    } finally { release(); await context.cleanup(); }
  });
  if (name === "postgres") for (const kind of ["movie", "series"] as const) it(`${kind} privacy negative predicate is fenced against concurrent Adult/owner graph writes`, async () => {
    const context = await create(); let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const f = await fixture(context.handle.db, kind); let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
      const locked = f.db.transaction().execute(async trx => { await lockVideoUpgradePrivacyGraph(trx, kind, "fixture-admin"); entered(); await gate; }); await ready;
      let adultWrote = false, graphWrote = false;
      const adult = sql`update adult_scenes set file_asset_id=file_asset_id where 1=0`.execute(f.db).then(() => { adultWrote = true; });
      const graph = (kind === "movie" ? sql`update movie_edition_files set file_asset_id=file_asset_id where 1=0` : sql`update episodes set series_identity_id=series_identity_id where 1=0`).execute(f.db).then(() => { graphWrote = true; });
      await new Promise(resolve => setTimeout(resolve, 40)); expect(adultWrote).toBe(false); expect(graphWrote).toBe(false);
      release(); await locked; await Promise.all([adult, graph]); expect(adultWrote).toBe(true); expect(graphWrote).toBe(true);
    } finally { release(); await context.cleanup(); }
  });
  if (name === "postgres") it("privacy table-lock contention returns409 and no pin/receipt, rather than stale public success", async () => {
    const context = await create(); let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    try {
      const f = await fixture(context.handle.db); let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
      const writer = f.db.transaction().execute(async trx => { await sql`update adult_scenes set file_asset_id=file_asset_id where 1=0`.execute(trx); entered(); await gate; }); await ready;
      const before = await readVideoUpgradeProtection(f.db, f.kind, f.parent);
      await expect(setVideoUpgradeProtection(f.db, f.kind, f.parent, { protected: true, expectedRevision: before.revision, operationId: randomUUID() }, "fixture-admin", authorize, trx => lockVideoUpgradePrivacyGraph(trx, f.kind, "fixture-admin"))).rejects.toMatchObject({ statusCode: 409 });
      expect(await readVideoUpgradeProtectionRow(f.db, f.kind, f.parent)).toBeNull(); expect((await sql`select * from video_upgrade_protection_operations`.execute(f.db)).rows).toEqual([]); release(); await writer;
    } finally { release(); await context.cleanup(); }
  });
});

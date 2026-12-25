import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { createBackup, recordRestoreDrill, restoreDrill, verifyBackup } from "./services/backup.js";
import { writeConflictReviews } from "./services/migrationConflictReviews.js";
import type { ClientPathValidation } from "./services/clientPathValidation.js";
import {
  MigrationTakeoverService,
  sourceTakeoverBlockers,
  type TakeoverEvidence,
} from "./services/migrationTakeover.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import {
  MovieRepository,
  SeriesRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
const workingPaths: ClientPathValidation = {
  verdict: "ok", summary: "Fixture paths are reachable", mappings: [], observed: [],
  jobsInspected: 0, observedTruncated: false, mappingListRejected: false,
};

async function fixture(sourceApp = "radarr", validateClient = async () => workingPaths) {
  const ctx = await createSqliteTestDb();
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-takeover-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: dir,
    MEDIARR_LOG_LEVEL: "error",
  });
  const db = ctx.handle.db;
  const service = new MigrationTakeoverService(db, config, validateClient);
  const enter = await service.preview("shadow");
  await service.transition(enter.reportId, 0, "fixture-enter");
  const now = nowIso();
  const configurationId = randomUUID();
  const fileId = randomUUID();
  const source = {
    source_app: sourceApp,
    source_location: "http://donor.fixture",
    source_version: "5.0",
    created_at: now,
    plan_hash: null,
  };
  await db
    .insertInto("migration_reports")
    .values({
      ...source,
      id: configurationId,
      mode: "apply",
      plan: JSON.stringify({ connections: [] }),
      result: JSON.stringify({ failed: [], created: 1 }),
    })
    .execute();
  await db
    .insertInto("migration_reports")
    .values({
      ...source,
      id: fileId,
      mode: "files-apply",
      plan: JSON.stringify({
        counts: {
          donorFiles: 3,
          verified: 3,
          unverifiable: 0,
          missingOnDisk: 0,
          unmatchedItem: 0,
          unmatchedEpisode: 0,
          unmatchedTrack: 0,
          markedMissing: 0,
          sizeMismatch: 0,
        },
        unmountedRoots: [],
      }),
      result: JSON.stringify({ failed: [] }),
    })
    .execute();
  await db
    .insertInto("download_clients")
    .values({
      id: "client",
      name: "fixture",
      kind: "qbittorrent",
      enabled: 1,
      priority: 1,
      host: "fixture",
      port: 8080,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("download_client_health")
    .values({
      client_id: "client",
      state: "healthy",
      version: "5",
      last_test_at: now,
      last_ok_at: now,
      last_error: null,
      job_count: 0,
      updated_at: now,
    })
    .execute();
  const backup = await createBackup(db, config);
  const drill = await restoreDrill(config, backup.name);
  expect(drill.ok, drill.detail).toBe(true);
  recordRestoreDrill(config, backup.name, drill);
  const evidence: TakeoverEvidence = {
    configurationReportIds: [configurationId],
    fileReportIds: [fileId],
    backupName: backup.name,
    donorsStopped: true,
  };
  return { db, service, evidence, configurationId, fileId, config, handle: ctx.handle };
}

describe("migration takeover control", () => {
  it("holds Full when a donor media server update is missing or unknown", async () => {
    const f = await fixture();
    const setPlan = async (plan: object) => f.db.updateTable("migration_reports")
      .set({ plan: JSON.stringify(plan) }).where("id", "=", f.configurationId).execute();
    await setPlan({});
    expect((await f.service.preview("full", f.evidence)).blockers).toContain(
      "Refresh donor configuration imports to check media server updates before Full takeover");
    await setPlan({ connections: [{ kind: "plex", host: "plex.fixture:32400", onImport: true }] });
    expect((await f.service.preview("full", f.evidence)).blockers).toContain(
      "Configure and test the matching media server integrations before Full takeover");
  });

  it("rechecks the library before Full and rejects changed credentials during the final check", async () => {
    const f = await fixture();
    const now = nowIso();
    await f.db.updateTable("migration_reports").set({ plan: JSON.stringify({
      connections: [{ kind: "plex", host: "plex.fixture:32400", onImport: true }],
    }) }).where("id", "=", f.configurationId).execute();
    const url = "http://plex.fixture:32400";
    await f.db.insertInto("integrations").values({
      id: randomUUID(), kind: "plex", enabled: 1, name: "fixture", settings: JSON.stringify({ url }),
      updated_at: now, created_at: now, last_health: null, last_health_at: null,
    }).execute();
    let checks = 0;
    const service = new MigrationTakeoverService(f.db, f.config, async () => workingPaths, async () => {
      if (++checks === 2) await f.db.updateTable("integrations")
        .set({ settings: JSON.stringify({ url, token: "changed" }) }).execute();
      return true;
    });
    const preview = await service.preview("full", f.evidence);
    expect(preview.blockers).toEqual([]);
    await expect(service.transition(preview.reportId, 1, "review")).rejects.toThrow(/media server/);
    expect(checks).toBe(2);
    expect((await service.state()).mode).toBe("shadow");
  });

  it("requires complete versioned Sonarr episode identity evidence in Full and source readiness", async () => {
    const f = await fixture("sonarr");
    const read = (id: string) => f.db
      .selectFrom("migration_reports").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    const config = await read(f.configurationId);
    const original = await read(f.fileId);
    const plan = JSON.parse(original.plan);
    const assertBlocked = async () => {
      expect(sourceTakeoverBlockers("sonarr", config, await read(f.fileId)).map((row) => row.code))
        .toEqual(["files_apply_incomplete"]);
      const preview = await f.service.preview("full", f.evidence);
      expect(preview.blockers).toEqual([
        `File report ${f.fileId} contains unresolved or incomplete filesystem evidence`,
      ]);
      expect((await f.service.state()).mode).toBe("shadow");
    };
    // Historical Sonarr plans can have zero raw unmatched counters with incorrect coordinate links.
    await assertBlocked();
    for (const sonarrIdentity of [
      { version: 2, retained: 2, linked: 1, held: 0 },
      { version: 1, retained: 2, linked: 1, held: 1 },
      { version: 1, retained: 1, linked: 1, held: 0 },
      { version: 1, retained: 2, linked: 1, held: 0 },
      { version: 1, retained: 4, linked: -1, held: 0 },
      { version: 1, retained: 1.5, linked: 1.5, held: 0 },
      { version: 1, retained: 2, linked: "1", held: 0 },
    ]) {
      await f.db.updateTable("migration_reports").set({ plan: JSON.stringify({ ...plan, sonarrIdentity }) })
        .where("id", "=", f.fileId).execute();
      expect(sourceTakeoverBlockers("sonarr", config, await read(f.fileId)).map((row) => row.code))
        .toEqual(["files_apply_incomplete"]);
    }
    const identity = { version: 1, retained: 3, linked: 0, held: 0 };
    await f.db.updateTable("migration_reports").set({ plan: JSON.stringify({ ...plan, sonarrIdentity: identity }) })
      .where("id", "=", f.fileId).execute();
    expect(sourceTakeoverBlockers("sonarr", config, await read(f.fileId))).toEqual([]);
    const ready = await f.service.preview("full", f.evidence);
    expect(ready.blockers).toEqual([]);
    await f.db.updateTable("migration_reports").set({ plan: original.plan })
      .where("id", "=", f.fileId).execute();
    await expect(f.service.transition(ready.reportId, 1, "sonarr-evidence-drift")).rejects.toThrow(
      "unresolved or incomplete filesystem evidence"
    );
    expect((await f.service.state()).mode).toBe("shadow");
  });

  it("creates distinct recovery artifacts even when snapshots share a timestamp", async () => {
    const f = await fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const a = await createBackup(f.db, f.config);
      const b = await createBackup(f.db, f.config);
      expect(a.name).not.toBe(b.name);
      expect((await verifyBackup(f.config, a.name)).ok).toBe(true);
      expect((await verifyBackup(f.config, b.name)).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("legacy Observe controls cannot bypass a governed Shadow and enabling Observe updates the takeover ledger", async () => {
    const f = await fixture();
    const runtime = createRuntime(f.db, { pollMs: 25, dataDir: f.config.dataDir });
    const app = await buildApp({
      config: f.config,
      dbHandle: f.handle,
      runtime,
      webDistDir: path.join(f.config.dataDir, "no-web"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
    });
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const beforeJobs = await f.db.selectFrom("jobs").selectAll().execute();
    const beforeGrabs = await f.db.selectFrom("grabs").selectAll().execute();
    const snapshot = await app.inject({
      method: "POST",
      url: "/api/v1/migration/takeover/backup",
      headers: { cookie },
    });
    expect(snapshot.statusCode, snapshot.body).toBe(200);
    expect((await verifyBackup(f.config, snapshot.json().name)).ok).toBe(true);
    expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual(beforeJobs);
    expect(await f.db.selectFrom("grabs").selectAll().execute()).toEqual(beforeGrabs);
    expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
    expect((await runtime.mode.observeStatus()).observe).toBe(true);
    expect(
      (await app.inject({ method: "POST", url: "/api/v1/system/backups", headers: { cookie } }))
        .statusCode
    ).toBe(503);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/system/backups/prune",
          headers: { cookie },
        })
      ).statusCode
    ).toBe(503);
    const disable = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: false },
    });
    expect(disable.statusCode).toBe(409);
    expect((await runtime.mode.observeStatus()).observe).toBe(true);
    const enable = await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: true },
    });
    expect(enable.statusCode).toBe(200);
    expect(await f.service.state()).toMatchObject({ mode: "observe", version: 2 });
  });

  it("rejects a forged config-bundle naming map without overwriting takeover controls", async () => {
    const f = await fixture();
    const preview = await f.service.preview("full", f.evidence);
    await f.service.transition(preview.reportId, 1, "fixture-full");
    const runtime = createRuntime(f.db, { pollMs: 25, dataDir: f.config.dataDir });
    const app = await buildApp({
      config: f.config,
      dbHandle: f.handle,
      runtime,
      webDistDir: path.join(f.config.dataDir, "no-web"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
    });
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/config/import",
      headers: { cookie },
      payload: {
        bundle: {
          version: 1,
          naming: {
            "naming.movieFile": "{MovieTitle}",
            "migration.takeover.state": "{}",
            "runtime.denyAllSideEffects": "1",
          },
        },
      },
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(await f.service.state()).toMatchObject({ mode: "full", version: 2 });
    expect(
      (
        await f.db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirst()
      )?.value
    ).toBe("0");
    expect(
      await f.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "naming.movieFile")
        .executeTakeFirst()
    ).toBeUndefined();
  });

  it("requires validated preview, persists Full transition, and rolls back to Observe without media changes", async () => {
    const f = await fixture();
    const preview = await f.service.preview("full", f.evidence);
    expect(preview.blockers).toEqual([]);
    const observedAt = new Date().toISOString();
    await f.db.insertInto("download_client_observed_jobs").values({
      id: "client:live", client_id: "client", external_id: "live", name: "Active download",
      state: "downloading", progress: 0.5, size_bytes: null, downloaded_bytes: null, uploaded_bytes: null,
      ratio: null, seeding: 0, category: null, tags: null, save_path: null, content_path: null,
      error_message: null, ownership: "donor", grab_id: null,
      first_seen_at: observedAt, last_seen_at: observedAt, gone_at: null,
    }).execute();
    await f.db.updateTable("download_client_health").set({ job_count: 1, last_test_at: observedAt })
      .where("client_id", "=", "client").execute();
    await expect(f.service.transition(preview.reportId, 1, "foreign")).rejects.toThrow(/donor-owned|unadopted/);
    await f.db.updateTable("download_client_observed_jobs").set({ ownership: "mediarr", grab_id: "owned" })
      .where("id", "=", "client:live").execute();
    await f.db.insertInto("source_links").values({
      id: "11111111-1111-4111-8111-111111111111", app: "radarr", location: "http://radarr:7878",
      api_key: "enc:v1:sealed", created_at: observedAt, updated_at: observedAt,
      last_run_at: null, last_status: null, last_detail: null,
    }).execute();
    const full = await f.service.transition(preview.reportId, 1, "cutover");
    expect(full).toMatchObject({ mode: "full", version: 2 });
    // Full takeover ends the source sync: every kept key is forgotten in the same transaction.
    expect(await f.db.selectFrom("source_links").select("id").execute()).toEqual([]);
    expect(
      (
        await f.db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirst()
      )?.value
    ).toBe("0");
    const rollback = await f.service.rollback(2, "rollback");
    expect(rollback).toMatchObject({ mode: "observe", version: 3 });
    expect(
      (
        await f.db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirst()
      )?.value
    ).toBe("1");
    const audit = await f.db
      .selectFrom("migration_reports")
      .select("result")
      .where("id", "=", rollback.reportId!)
      .executeTakeFirstOrThrow();
    expect(JSON.parse(audit.result!)).toMatchObject({ mediaMutated: false, donorMutated: false });
    expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
    await expect(f.service.transition(preview.reportId, 1, "replay")).rejects.toThrow(
      "state changed"
    );
  });

  it("blocks Partial without reviewed scope and recovery evidence", async () => {
    const f = await fixture();
    const preview = await f.service.preview("partial");
    expect(preview.blockers.join("; ")).toContain("Select a movie or series domain");
    await expect(f.service.transition(preview.reportId, 1, "partial")).rejects.toThrow(
      "Select a movie or series domain"
    );
    expect((await f.service.state()).mode).toBe("shadow");
  });

  it("pins Partial scope on the server, detects a replaced root, and keeps the global deny flag", async () => {
    const f = await fixture();
    const rootPath = path.join(f.config.dataDir, "library");
    mkdirSync(rootPath);
    const rootId = await new RootFolderRepository(f.db).create({
      domain: "movie",
      path: rootPath,
      label: "Scoped",
    });
    const evidence = {
      ...f.evidence,
      scope: { domain: "movie" as const, rootFolderIds: [rootId] },
    };
    const preview = await f.service.preview("partial", evidence);
    expect(preview.blockers).toEqual([]);
    expect(preview.scope?.roots[0]).toMatchObject({ id: rootId });
    renameSync(rootPath, `${rootPath}-original`);
    mkdirSync(rootPath);
    await expect(f.service.transition(preview.reportId, 1, "replaced-root")).rejects.toThrow(
      "evidence changed"
    );
    const refreshed = await f.service.preview("partial", evidence);
    const state = await f.service.transition(refreshed.reportId, 1, "partial");
    expect(state).toMatchObject({ mode: "partial", version: 2, scope: refreshed.scope });
    expect(
      (
        await f.db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirst()
      )?.value
    ).toBe("1");
    expect(await f.service.rollback(2, "stop")).not.toHaveProperty("scope");
  });

  it("exposes only scoped representations and gates the narrow HTTP acquisition control after rollback", async () => {
    const f = await fixture();
    const rootPath = path.join(f.config.dataDir, "library");
    mkdirSync(rootPath);
    const rootId = await new RootFolderRepository(f.db).create({
      domain: "movie",
      path: rootPath,
      label: "Scoped",
    });
    await new RepresentationProfileRepository(f.db).create({
      domain: "movie",
      name: "Scoped",
      isDefault: true,
      slots: [
        {
          key: "hd",
          label: "HD",
          rootFolderId: rootId,
          qualityProfileId: null,
          clientTag: null,
          required: true,
        },
      ],
    });
    const id = await new MovieRepository(f.db).create({ title: "Scoped fixture" });
    const runtime = createRuntime(f.db, { pollMs: 25, dataDir: f.config.dataDir });
    const app = await buildApp({
      config: f.config,
      dbHandle: f.handle,
      runtime,
      webDistDir: path.join(f.config.dataDir, "no-web"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
    });
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const payload = { resourceRef: `movie:${id}`, representationSlot: "hd" };
    const siblingId = await new MovieRepository(f.db).create({ title: "Unselected sibling" });
    const beforeCandidates = await f.db.selectFrom("jobs").selectAll().execute();
    const candidates = await app.inject({
      method: "GET",
      url: `/api/v1/migration/takeover/resources?domain=movie&roots=${rootId}&q=Scoped`,
      headers: { cookie },
    });
    expect(candidates.statusCode).toBe(200);
    expect(candidates.json().items).toEqual([expect.objectContaining(payload)]);
    expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual(beforeCandidates);
    // The first scanned page may contain no eligible slots; later episodes must remain reachable.
    const seriesRoot = await new RootFolderRepository(f.db).create({
      domain: "series",
      path: rootPath,
      label: "Episodes",
    });
    await new RepresentationProfileRepository(f.db).create({
      domain: "series",
      name: "Episodes",
      isDefault: true,
      slots: [
        {
          key: "hd",
          label: "HD",
          rootFolderId: seriesRoot,
          qualityProfileId: null,
          clientTag: null,
          required: true,
        },
      ],
    });
    const seriesRepo = new SeriesRepository(f.db);
    const showId = await seriesRepo.create({ title: "Long running series" });
    await seriesRepo.addSeason(showId, 1);
    await seriesRepo.addSeason(showId, 2);
    for (let number = 1; number <= 100; number++)
      await seriesRepo.addEpisode(showId, { seasonNumber: 1, episodeNumber: number });
    const laterEpisode = await seriesRepo.addEpisode(showId, { seasonNumber: 2, episodeNumber: 1 });
    await f.db
      .updateTable("seasons")
      .set({ monitored: 0 })
      .where("series_identity_id", "=", showId)
      .where("season_number", "=", 1)
      .execute();
    // season packs list only the monitored season, as one explicit pack (2026-10-26 decision)
    const packList = await app.inject({
      method: "GET",
      url: `/api/v1/migration/takeover/resources?domain=series&roots=${seriesRoot}&q=Long&packs=1`,
      headers: { cookie },
    });
    expect(packList.statusCode, packList.body).toBe(200);
    expect(packList.json()).toEqual({
      items: [
        expect.objectContaining({
          resourceRef: `season:${showId}:2`,
          representationSlot: "hd",
          title: expect.stringContaining("Season 2 pack (1 episodes)"),
        }),
      ],
      nextOffset: null,
    });
    const pageUrl = `/api/v1/migration/takeover/resources?domain=series&roots=${seriesRoot}&q=Long`;
    const firstPage = await app.inject({ method: "GET", url: pageUrl, headers: { cookie } });
    expect(firstPage.statusCode, firstPage.body).toBe(200);
    expect(firstPage.json()).toEqual({ items: [], nextOffset: 100 });
    const secondPage = await app.inject({
      method: "GET",
      url: `${pageUrl}&offset=100`,
      headers: { cookie },
    });
    expect(secondPage.statusCode, secondPage.body).toBe(200);
    expect(secondPage.json()).toEqual({
      items: [
        expect.objectContaining({
          resourceRef: `episode:${laterEpisode}`,
          representationSlot: "hd",
        }),
      ],
      nextOffset: null,
    });
    expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual(beforeCandidates);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/migration/takeover/acquire",
          headers: { cookie },
          payload: { resourceRef: `episode:${laterEpisode}`, representationSlot: "hd" },
        })
      ).statusCode
    ).toBe(503);

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/migration/takeover/acquire",
          headers: { cookie },
          payload,
        })
      ).statusCode
    ).toBe(503);
    const preview = await f.service.preview("partial", {
      ...f.evidence,
      scope: {
        version: 2,
        domain: "movie",
        rootFolderIds: [rootId],
        selections: [{ resourceRef: `movie:${id}`, slotKey: "hd" }],
      },
    });
    await f.service.transition(preview.reportId, 1, "partial");
    const choices = await app.inject({
      method: "GET",
      url: "/api/v1/migration/takeover/resources",
      headers: { cookie },
    });
    expect(choices.json().items).toEqual([expect.objectContaining(payload)]);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/migration/takeover/acquire",
          headers: { cookie },
          payload: { resourceRef: `movie:${siblingId}`, representationSlot: "hd" },
        })
      ).statusCode
    ).toBe(503);
    const failed = {
      release_title: "Scoped.Fixture.2160p",
      resource_ref: `movie:${id}`,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: "a".repeat(40),
      status: "failed" as const,
      grabbed_at: nowIso(),
      completed_at: nowIso(),
      import_plan_id: null,
      correlation_id: randomUUID(),
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: "proven_absent_by_external_id",
      output_path: null,
      representation_slot: "hd",
      representation_slot_id: null,
      representation_slot_key: "hd",
      idempotency_key: null,
    };
    const [reviewedId, foreignId, activeId, otherSlotId] = [randomUUID(),randomUUID(),randomUUID(),randomUUID()];
    await f.db.insertInto("grabs").values([
      { ...failed, id: reviewedId },
      { ...failed, id: foreignId, resource_ref: `movie:${siblingId}` },
      { ...failed, id: activeId, status: "dispatch_unknown", completed_at: null },
      { ...failed, id: otherSlotId, representation_slot: "uhd", representation_slot_key: "uhd" },
    ]).execute();
    const retry = (skipFailedGrabId: string) => app.inject({
      method: "POST",
      url: "/api/v1/migration/takeover/acquire",
      headers: { cookie },
      payload: { ...payload, skipFailedGrabId },
    });
    for (const grabId of [foreignId, activeId, otherSlotId, randomUUID()]) {
      expect((await retry(grabId)).statusCode).toBe(409);
    }
    expect(await f.db.selectFrom("release_blocklist").selectAll().execute()).toEqual([]);
    const retried = await retry(reviewedId);
    expect(retried.statusCode, retried.body).toBe(200);
    expect(retried.json()).toMatchObject({ enqueued: true, skippedRelease: { created: true } });
    const [block] = await f.db.selectFrom("release_blocklist").selectAll().execute();
    expect(block).toMatchObject({
      resource_ref: payload.resourceRef,
      release_title: failed.release_title,
      grab_id: reviewedId,
      source: "manual",
    });
    expect(Date.parse(block!.expires_at!) - Date.parse(block!.created_at)).toBeCloseTo(86_400_000, -3);
    const acquired = await app.inject({
      method: "POST",
      url: "/api/v1/migration/takeover/acquire",
      headers: { cookie },
      payload,
    });
    expect(acquired.statusCode, acquired.body).toBe(200);
    expect(acquired.json()).toMatchObject({ enqueued: true });
    const wrong = await app.inject({
      method: "POST",
      url: "/api/v1/migration/takeover/acquire",
      headers: { cookie },
      payload: { ...payload, representationSlot: "unknown" },
    });
    expect(wrong.statusCode).toBe(503);
    await f.service.rollback(2, "stop");
    expect((await retry(reviewedId)).statusCode).toBe(503);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/migration/takeover/acquire",
          headers: { cookie },
          payload,
        })
      ).statusCode
    ).toBe(503);
  });

  it("rechecks revoked observation and stale file evidence at transition time", async () => {
    const f = await fixture();
    const preview = await f.service.preview("full", f.evidence);
    await f.db
      .updateTable("download_client_health")
      .set({ state: "failed" })
      .where("client_id", "=", "client")
      .execute();
    await expect(f.service.transition(preview.reportId, 1, "revoked")).rejects.toThrow(
      "fresh healthy queue observation"
    );
    await f.db
      .updateTable("migration_reports")
      .set({ created_at: "2000-01-01T00:00:00.000Z" })
      .where("id", "=", f.fileId)
      .execute();
    expect(
      (await f.service.preview("full", f.evidence)).blockers.some((reason) =>
        reason.includes("stale")
      )
    ).toBe(true);
  });

  it("uses the current path validation before committing a Full transition", async () => {
    let paths = workingPaths;
    const f = await fixture("radarr", async () => paths);
    const ready = await f.service.preview("full", f.evidence);
    expect(ready.blockers).toEqual([]);
    paths = { ...paths, verdict: "problems", summary: "The save folder is unreachable" };
    await expect(f.service.transition(ready.reportId, 1, "path-revoked")).rejects.toThrow("Download client paths");
    expect(await f.service.state()).toMatchObject({ mode: "shadow", version: 1 });
  });

  it("rechecks the same retained restore proof as the readiness checklist", async () => {
    const f = await fixture();
    const preview = await f.service.preview("full", f.evidence);
    expect(preview.blockers).toEqual([]);
    recordRestoreDrill(f.config, f.evidence.backupName, { ok: false, detail: "fixture failed", counts: {} });
    await expect(f.service.transition(preview.reportId, preview.expectedVersion, "failed-drill"))
      .rejects.toThrow(/restore drill/i);
    expect((await f.service.preview("full", f.evidence)).blockers).toEqual([
      "A retained backup must have passed a disposable restore drill",
    ]);
    expect((await f.service.state()).mode).toBe("shadow");
  });

  it("requires a governed observation stage before previewing Full", async () => {
    const f = await fixture();
    await f.service.rollback(1, "observe");
    expect((await f.service.preview("full", f.evidence)).blockers).toContain(
      "Enter Shadow or Partial before Full takeover"
    );
  });

  it("does not allow cherry-picking a healthy donor while omitting another imported source", async () => {
    const f = await fixture();
    await f.db
      .insertInto("migration_reports")
      .values({
        id: randomUUID(),
        source_app: "sonarr",
        source_location: "http://series.fixture",
        source_version: "4.0",
        mode: "apply",
        plan: "{}",
        result: JSON.stringify({ failed: [{ reason: "incomplete" }] }),
        created_at: nowIso(),
        plan_hash: null,
      })
      .execute();
    const preview = await f.service.preview("full", f.evidence);
    expect(preview.blockers.some((reason) => reason.includes("sonarr"))).toBe(true);
    await expect(f.service.transition(preview.reportId, 1, "omission")).rejects.toThrow(
      "latest configuration apply"
    );
  });

  it("requires the same exact conflict review at Full preview and transition", async () => {
    const f = await fixture();
    const sourceLocation = "http://donor.fixture";
    const id = randomUUID();
    const note = { area: "quality-profile", name: "Ultra-HD", reason: "Profile differs" };
    await f.db.insertInto("migration_reports").values({
      id,
      source_app: "radarr",
      source_location: sourceLocation,
      source_version: "5.0",
      mode: "preview",
      created_at: nowIso(),
      plan: JSON.stringify({ conflicts: [note] }),
      result: null,
      plan_hash: null,
    }).execute();

    expect((await f.service.preview("full", f.evidence)).blockers).toContain(
      "Review 1 open migration conflict(s) for radarr:http://donor.fixture"
    );
    await writeConflictReviews(f.db, sourceLocation, [note], "handled", null);
    const ready = await f.service.preview("full", f.evidence);
    expect(ready.blockers).toEqual([]);
    await writeConflictReviews(f.db, sourceLocation, [note], "later", null);
    await expect(f.service.transition(ready.reportId, 1, "review-revoked")).rejects.toThrow("open migration conflict");
    expect(await f.service.state()).toMatchObject({ mode: "shadow", version: 1 });
  });

  it("requires fresh Prowlarr reconciliation after an indexer-only apply", async () => {
    const f = await fixture();
    const source = {
      source_app: "prowlarr",
      source_location: "http://indexer.fixture",
      source_version: "1.0",
      plan_hash: null,
    };
    const stale = new Date(Date.now() - 60_000).toISOString();
    await f.db.insertInto("migration_reports").values([
      { ...source, id: randomUUID(), mode: "indexers-apply", created_at: new Date(Date.now() - 2_000).toISOString(), plan: "{}", result: '{"created":[]}' },
      { ...source, id: randomUUID(), mode: "indexers-preview", created_at: stale, plan: '{"counts":{"missingInMediarr":0}}', result: null },
    ]).execute();
    expect((await f.service.preview("full", f.evidence)).blockers).toContain(
      "Run a fresh Prowlarr reconciliation after the latest apply for prowlarr:http://indexer.fixture"
    );
    const current = nowIso();
    await f.db.insertInto("migration_reports").values({
      ...source, id: randomUUID(), mode: "indexers-preview", created_at: current,
      plan: '{"counts":{"missingInMediarr":1}}', result: null,
    }).execute();
    expect((await f.service.preview("full", f.evidence)).blockers).toContain(
      "Resolve 1 missing indexer(s) for prowlarr:http://indexer.fixture"
    );
    await f.db.updateTable("migration_reports")
      .set({ plan: '{"counts":{"missingInMediarr":0}}' })
      .where("mode", "=", "indexers-preview").where("created_at", "=", current).execute();
    expect((await f.service.preview("full", f.evidence)).blockers).toEqual([]);
  });

  it("requires explicit donor-stop acknowledgement and rejects mutated immutable previews", async () => {
    const f = await fixture();
    expect(
      (await f.service.preview("full", { ...f.evidence, donorsStopped: false })).blockers.some(
        (reason) => reason.includes("acknowledgement")
      )
    ).toBe(true);
    const preview = await f.service.preview("observe");
    await f.db
      .updateTable("migration_reports")
      .set({ plan: JSON.stringify({ ...preview, target: "full" }) })
      .where("id", "=", preview.reportId)
      .execute();
    await expect(f.service.transition(preview.reportId, 1, "tamper")).rejects.toThrow("changed");
  });

  it("rejects healthy connection evidence with an incomplete queue inventory", async () => {
    const f = await fixture();
    await f.db
      .updateTable("download_client_health")
      .set({ job_count: 1 })
      .where("client_id", "=", "client")
      .execute();
    const preview = await f.service.preview("full", f.evidence);
    expect(
      preview.blockers.some((reason) => reason.includes("queue inventory is incomplete"))
    ).toBe(true);
  });

  it("rejects an old healthy file report when a newer reconciliation failed", async () => {
    const f = await fixture();
    const before = await f.service.preview("full", f.evidence);
    expect(before.blockers).toEqual([]);
    await f.db
      .insertInto("migration_reports")
      .values({
        id: randomUUID(),
        source_app: "radarr",
        source_location: "http://donor.fixture",
        source_version: "5.0",
        mode: "files-apply",
        plan: "{}",
        result: JSON.stringify({ failed: [{ reason: "unmounted" }] }),
        created_at: new Date(Date.now() + 1).toISOString(),
        plan_hash: null,
      })
      .execute();
    expect(
      (await f.service.preview("full", f.evidence)).blockers.some((reason) =>
        reason.includes("latest file reconciliation")
      )
    ).toBe(true);
    await expect(f.service.transition(before.reportId, 1, "stale-files")).rejects.toThrow(
      "latest file reconciliation"
    );
  });

  it("requires file reconciliation after the latest configuration apply", async () => {
    const f = await fixture();
    await f.db
      .updateTable("migration_reports")
      .set({ created_at: new Date(Date.now() - 60_000).toISOString() })
      .where("id", "=", f.fileId)
      .execute();
    expect(
      (await f.service.preview("full", f.evidence)).blockers.some((reason) =>
        reason.includes("after its latest configuration apply")
      )
    ).toBe(true);
  });

  it("rechecks evidence inside the committing transaction after a health change at transaction entry", async () => {
    const f = await fixture();
    const preview = await f.service.preview("full", f.evidence);
    const original = f.db.transaction.bind(f.db);
    const spy = vi.spyOn(f.db, "transaction").mockImplementation(() => {
      const builder = original();
      const execute: typeof builder.execute = async (callback) => {
        await f.db
          .updateTable("download_client_health")
          .set({ state: "failed" })
          .where("client_id", "=", "client")
          .execute();
        return builder.execute(callback);
      };
      return new Proxy(builder, {
        get: (target, key, receiver) =>
          key === "execute" ? execute : Reflect.get(target, key, receiver),
      });
    });
    try {
      await expect(f.service.transition(preview.reportId, 1, "entry-race")).rejects.toThrow(
        "fresh healthy queue observation"
      );
      expect((await f.service.state()).mode).toBe("shadow");
      expect(
        (
          await f.db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirst()
        )?.value
      ).toBe("1");
    } finally {
      spy.mockRestore();
    }
  });
});

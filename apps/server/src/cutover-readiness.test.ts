import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createBackup, recordRestoreDrill } from "./services/backup.js";
import type { ClientPathValidation } from "./services/clientPathValidation.js";
import {
  ARR_APPS,
  cutoverChecklist,
  sourceReadiness,
  type EnabledClient,
} from "./services/cutoverReadiness.js";
import { MigrationTakeoverService, sourceTakeoverBlockers } from "./services/migrationTakeover.js";
import { createRuntime } from "./services/runtime.js";
import { AttentionInbox } from "./services/operations.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const ctx = await createSqliteTestDb();
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-cutover-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: dir,
    MEDIARR_LOG_LEVEL: "error",
  });
  return { db: ctx.handle.db, config, handle: ctx.handle };
}

const CLEAN_FILES = JSON.stringify({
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
});

async function report(
  db: Db,
  values: {
    app: string;
    mode: string;
    at?: string;
    plan?: unknown;
    result?: unknown;
    location?: string;
    version?: string;
  }
): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto("migration_reports")
    .values({
      id,
      source_app: values.app,
      source_version: values.version ?? "5.0",
      source_location: values.location ?? `http://${values.app}.fixture`,
      mode: values.mode as never,
      plan: typeof values.plan === "string" ? values.plan : JSON.stringify(values.plan ?? {}),
      result: values.result === undefined ? null : JSON.stringify(values.result),
      created_at: values.at ?? nowIso(),
      plan_hash: null,
    })
    .execute();
  return id;
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const row = (at: string, result: unknown, plan: unknown = {}) => ({
  id: randomUUID(),
  created_at: at,
  result: JSON.stringify(result),
  plan: JSON.stringify(plan),
});

describe("sourceTakeoverBlockers (shared Full-takeover rules per donor source)", () => {
  it("accepts a fresh successful configuration apply followed by complete file evidence", () => {
    const config = row(minutesAgo(10), { failed: [] });
    const files = { ...row(minutesAgo(2), { failed: [] }), plan: CLEAN_FILES };
    expect(sourceTakeoverBlockers("radarr", config, files)).toEqual([]);
    // Readarr is a configuration donor: no file reconciliation is required.
    expect(sourceTakeoverBlockers("readarr", config, null)).toEqual([]);
  });

  it("names every missing, failed, stale, incomplete or out-of-order piece of evidence", () => {
    expect(sourceTakeoverBlockers("sonarr", null, null).map((b) => b.code)).toEqual([
      "config_apply_missing",
      "files_apply_missing",
    ]);
    const failedOld = row(minutesAgo(26 * 60), { failed: [{ name: "x" }] });
    const files = {
      ...row(minutesAgo(30 * 60), { failed: [] }),
      plan: JSON.stringify({ counts: { unverifiable: 2 }, unmountedRoots: [] }),
    };
    expect(sourceTakeoverBlockers("lidarr", failedOld, files).map((b) => b.code)).toEqual([
      "config_apply_failed",
      "config_apply_stale",
      "files_apply_incomplete",
      "files_apply_stale",
      "files_before_config",
    ]);
    const malformed = { ...row(minutesAgo(1), null), result: "{not json" };
    expect(sourceTakeoverBlockers("readarr", malformed, null).map((b) => b.code)).toEqual([
      "report_malformed",
    ]);
  });
});

describe("GET /migration/source-readiness (ST115/ST116)", () => {
  it("reports Sonarr identity holds even when every donor file is physically verified", async () => {
    const f = await fixture();
    await report(f.db, { app: "sonarr", mode: "apply", at: minutesAgo(5), result: { failed: [] } });
    const reportId = await report(f.db, {
      app: "sonarr", mode: "files-apply", at: minutesAgo(1), result: { failed: [] },
      plan: { ...JSON.parse(CLEAN_FILES), sonarrIdentity: { version: 1, retained: 2, linked: 0, held: 1 } },
    });

    const sonarr = (await sourceReadiness(f.db)).apps.find((app) => app.app === "sonarr");
    expect(sonarr).toMatchObject({
      verdict: "not_ready",
      instances: [{
        blockers: [expect.objectContaining({ code: "files_apply_incomplete" })],
        filesApply: { reportId, counts: { verified: 3, sonarrRetained: 2, sonarrHeld: 1 } },
      }],
    });
  });

  it("never shows an app without migration reports as ready", async () => {
    const f = await fixture();
    const summary = await sourceReadiness(f.db);
    expect(summary.apps.map((app) => app.app)).toEqual([...ARR_APPS]);
    expect(summary.apps.every((app) => app.verdict === "not_started")).toBe(true);
    expect(summary.apps.every((app) => app.downloadsChecked === false)).toBe(true);
    expect(summary.seerr.personas.radarr.tokenIssued).toBe(false);
    expect(summary.seerr.personas.sonarr.tokenIssued).toBe(false);
  });

  it("recognizes library-scoped Seerr tokens for migrated single-copy Radarr and Sonarr", async () => {
    const f = await fixture();
    const now = nowIso();
    const userId = randomUUID();
    await f.db.insertInto("users").values({
      id: userId,
      username: "admin",
      password_hash: "test-hash",
      role: "admin",
      created_at: now,
      updated_at: now,
    }).execute();
    await f.db.insertInto("api_tokens").values([
      {
        id: randomUUID(),
        user_id: userId,
        name: "Seerr Radarr Library",
        token_hash: randomUUID(),
        scopes: JSON.stringify(["compat:radarr-library"]),
        created_at: now,
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
      },
      {
        id: randomUUID(),
        user_id: userId,
        name: "Seerr Sonarr Library",
        token_hash: randomUUID(),
        scopes: JSON.stringify(["compat:sonarr-library"]),
        created_at: now,
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
      },
    ]).execute();
    const summary = await sourceReadiness(f.db);
    expect(summary.seerr.personas.radarr).toEqual({ urlBase: "/compat/radarr-library", tokenIssued: true });
    expect(summary.seerr.personas.sonarr).toEqual({ urlBase: "/compat/sonarr-library", tokenIssued: true });
  });

  it("summarises the latest reports per app and applies the takeover rules per donor instance", async () => {
    const f = await fixture();
    // Radarr: an older failed apply is superseded by a fresh successful one plus clean files.
    await report(f.db, { app: "radarr", mode: "apply", at: minutesAgo(60), result: { failed: [{ name: "x" }] } });
    await report(f.db, {
      app: "radarr",
      mode: "preview",
      at: minutesAgo(31),
      plan: {
        items: [{}, {}],
        unsupported: [],
        conflicts: [
          { area: "root-folder", name: "/movies", reason: "verify" },
        ],
      },
    });
    await report(f.db, { app: "radarr", mode: "apply", at: minutesAgo(30), result: { failed: [], created: 4, merged: 1, skipped: 0 } });
    await report(f.db, { app: "radarr", mode: "files-apply", at: minutesAgo(5), plan: CLEAN_FILES, result: { failed: [] } });
    await report(f.db, {
      app: "radarr",
      mode: "shadow-decision-comparison",
      at: minutesAgo(3 * 24 * 60),
      result: { compared: 5, counts: { same_release: 4, different_release: 1 } },
    });
    // Sonarr: only a preview with an open conflict.
    await report(f.db, {
      app: "sonarr",
      mode: "preview",
      plan: { items: [], unsupported: [], conflicts: [{ area: "naming", name: "naming templates", reason: "x" }] },
    });
    // Prowlarr: applied, but the reconcile still lists indexers missing in Mediarr.
    await report(f.db, { app: "prowlarr", mode: "apply", result: { failed: [] } });
    await report(f.db, {
      app: "prowlarr",
      mode: "indexers-preview",
      plan: { counts: { prowlarr: 3, mediarr: 1, matched: 1, withDifferences: 0, missingInMediarr: 2, extraInMediarr: 0 } },
    });
    // A Config Studio bundle is not a donor migration; Mediarr's own takeover rows are not either.
    await report(f.db, { app: "aonarr", mode: "apply", version: "config-bundle-1", result: { failed: [] } });
    await report(f.db, { app: "mediarr", mode: "takeover-preview" });

    const summary = await sourceReadiness(f.db);
    const app = (name: string) => summary.apps.find((entry) => entry.app === name)!;
    expect(summary.apps.some((entry) => entry.app === "aonarr" || entry.app === "mediarr")).toBe(false);

    const radarr = app("radarr");
    expect(radarr.verdict).toBe("ready");
    expect(radarr.instances).toHaveLength(1);
    expect(radarr.instances[0]).toMatchObject({
      location: "http://radarr.fixture",
      configApply: { counts: { created: 4, merged: 1, skipped: 0, failed: 0 } },
      filesApply: { counts: { verified: 3, missingOnDisk: 0 } },
      lastPreview: { counts: { items: 2, conflicts: 0, rootFolderNotes: 1 } },
      shadowComparison: { counts: { compared: 5, same_release: 4, different_release: 1 } },
      openConflicts: [],
      blockers: [],
    });
    expect(Date.parse(radarr.lastActivityAt!)).toBeGreaterThan(Date.now() - 10 * 60_000);

    // A preview alone does not opt Sonarr in: it is optional and never holds up the cutover.
    const sonarr = app("sonarr");
    expect(sonarr.verdict).toBe("optional");
    expect(sonarr.instances[0]!.optedIn).toBe(false);
    expect(sonarr.instances[0]!.blockers.map((b) => b.code)).toEqual([
      "config_apply_missing",
      "files_apply_missing",
    ]);
    expect(sonarr.instances[0]!.openConflicts).toEqual([{ area: "naming", name: "naming templates" }]);

    const prowlarr = app("prowlarr");
    expect(prowlarr.verdict).toBe("not_ready");
    expect(prowlarr.instances[0]!.blockers).toEqual([
      expect.objectContaining({ code: "prowlarr_indexers_missing", count: 2 }),
    ]);
    expect(app("mylar").verdict).toBe("not_started");
    expect(app("bazarr").verdict).toBe("not_started");
  });

  it("requires exact current reconciliation for enabled Prowlarr proxies with no donor Apply", async () => {
    const f = await fixture();
    const location = "http://prowlarr.fixture";
    const id = randomUUID();
    const configuredAt = minutesAgo(12);
    await f.db.insertInto("indexers").values({
      id, protocol: "torznab", name: "Active proxy", url: `${location}/12/api`,
      enabled: 1, priority: 1, api_key: null, categories: "[]", definition_id: null, settings: "{}",
      request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: null,
      grab_limit_per_day: null, minimum_seeders: null, seed_ratio: null, seed_time_minutes: null,
      pack_seed_time_minutes: null, proxy: null, created_at: configuredAt, updated_at: configuredAt,
    }).execute();
    const compare = (at: string, matched: unknown[]) => report(f.db, {
      app: "prowlarr", mode: "indexers-preview", location, at,
      plan: { counts: { matched: matched.length, missingInMediarr: 0 }, dependencies: { enabledMissing: 0 }, matched },
    });
    const savedMatch = { mediarrId: id, prowlarrId: 12, route: "proxy", prowlarr: { enable: true, protocol: "torrent" } };
    const read = async () => (await sourceReadiness(f.db)).apps.find((app) => app.app === "prowlarr")!;
    expect(await read()).toMatchObject({ verdict: "not_ready", instances: [{
      optedIn: true, location, blockers: [{ code: "prowlarr_reconcile_missing" }],
    }] });
    await compare(minutesAgo(10), [{ ...savedMatch, route: "unverified" }]);
    expect(await read()).toMatchObject({ verdict: "not_ready", instances: [{
      optedIn: true, blockers: [{ code: "prowlarr_reconcile_missing" }],
    }] });
    await compare(minutesAgo(9), [savedMatch]);
    expect(await read()).toMatchObject({ verdict: "ready", instances: [{
      optedIn: true, activeProxyIndexers: [{ id, configuredAt }], blockers: [],
    }] });
    await compare(minutesAgo(8), [savedMatch, { ...savedMatch, mediarrId: "disabled-peer", prowlarrId: 17 }]);
    expect(await read()).toMatchObject({ verdict: "not_ready" });
    await compare(minutesAgo(7), [savedMatch]);
    expect(await read()).toMatchObject({ verdict: "ready" });
    await f.db.updateTable("indexers").set({ updated_at: minutesAgo(1) }).where("id", "=", id).execute();
    expect(await read()).toMatchObject({ verdict: "not_ready" });
    await f.db.updateTable("indexers").set({ enabled: 0 }).where("id", "=", id).execute();
    expect(await read()).toMatchObject({ verdict: "optional" });
  });

  it("reports a failed Mylar apply before judging the library against that import", async () => {
    const f = await fixture();
    await report(f.db, { app: "bazarr", mode: "apply", location: "http://bazarr", result: { failed: [] } });
    await report(f.db, { app: "mylar", mode: "apply", location: "http://mylar", result: { failed: [{ name: "series" }] } });
    const summary = await sourceReadiness(f.db);
    const app = (name: string) => summary.apps.find((entry) => entry.app === name)!;
    expect(app("bazarr")).toMatchObject({ verdict: "ready", instances: [{ optedIn: true, blockers: [] }] });
    expect(app("mylar").verdict).toBe("not_ready");
    expect(app("mylar").instances[0]!.blockers.map((b) => b.code)).toEqual(["config_apply_failed"]);
  });

  it("blocks an apparently successful Mylar migration with missing issue evidence", async () => {
    const f = await fixture();
    await report(f.db, { app: "mylar", mode: "apply", location: "http://mylar", result: { failed: [] },
      plan: { items: [{ kind: "comic-series", payload: { comicVineId: "123", issues: [] } }] } });
    const summary = await sourceReadiness(f.db);
    expect(summary.apps.find(row => row.app === "mylar")).toMatchObject({
      verdict: "not_ready", instances: [{ blockers: [{ code: "mylar_issues_incomplete", count: 1 }] }],
    });
  });

  it("keeps donor instances apart: one unready opted-in instance makes the app unready", async () => {
    const f = await fixture();
    await report(f.db, { app: "readarr", mode: "apply", location: "http://a", result: { failed: [] } });
    await report(f.db, { app: "readarr", mode: "apply", location: "http://b", result: { failed: [{ name: "x" }] } });
    const readarr = (await sourceReadiness(f.db)).apps.find((entry) => entry.app === "readarr")!;
    expect(readarr.instances.map((instance) => [instance.location, instance.ready])).toEqual([
      ["http://a", true],
      ["http://b", false],
    ]);
    expect(readarr.verdict).toBe("not_ready");
  });

  it("is opt-in per instance: a previewed-only instance never makes an applied app unready", async () => {
    const f = await fixture();
    await report(f.db, { app: "readarr", mode: "apply", location: "http://a", result: { failed: [] } });
    await report(f.db, { app: "readarr", mode: "preview", location: "http://b", plan: { conflicts: [] } });
    const readarr = (await sourceReadiness(f.db)).apps.find((entry) => entry.app === "readarr")!;
    expect(readarr.instances.map((instance) => [instance.location, instance.optedIn])).toEqual([
      ["http://a", true],
      ["http://b", false],
    ]);
    expect(readarr.verdict).toBe("ready");
  });
});

describe("GET /migration/cutover-checklist (ST117)", () => {
  const okClient = async (): Promise<ClientPathValidation> => ({
    mappings: [],
    observed: [{ remotePath: "/downloads", jobs: 1, check: "ok", mappedTo: "/data" }],
    jobsInspected: 1,
    observedTruncated: false,
    mappingListRejected: false,
    verdict: "ok",
    summary: "All 1 folder(s) the client reported map to reachable local folders.",
  });

  async function readyFixture() {
    const f = await fixture();
    const service = new MigrationTakeoverService(f.db, f.config);
    const enter = await service.preview("shadow");
    await service.transition(enter.reportId, 0, "fixture-enter");
    await report(f.db, { app: "readarr", mode: "preview", at: minutesAgo(20), plan: { items: [], unsupported: [], conflicts: [] } });
    await report(f.db, { app: "readarr", mode: "apply", at: minutesAgo(10), result: { failed: [] } });
    const now = nowIso();
    await f.db
      .insertInto("download_clients")
      .values({
        id: "client",
        name: "Fixture client",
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
    return { ...f, service };
  }

  it("fails closed on a fresh install and names where each condition is fixed", async () => {
    const f = await fixture();
    const list = await cutoverChecklist(f.db, f.config, okClient);
    expect(list.ready).toBe(false);
    expect(list.conditions.map((c) => [c.id, c.status, c.fixAt])).toEqual([
      ["backup", "fail", "/system#backup-restore"],
      ["client_paths", "fail", "/settings#download-clients"],
      ["download_incidents", "pass", "/operations#attention"],
      ["source_apps", "fail", "/migration#source-readiness"],
      ["connections", "pass", "/integrations#media-servers"],
      ["conflicts", "fail", "/migration#migration-source"],
      ["takeover_mode", "fail", "/migration#takeover"],
    ]);
  });

  it("holds the checklist for a critical incident even after a transfer leaves the queue", async () => {
    const f = await readyFixture();
    const backup = await createBackup(f.db, f.config);
    recordRestoreDrill(f.config, backup.name, { ok: true, detail: "fixture", counts: {} });
    await new AttentionInbox(f.db).raise({
      fingerprint: "test:unknown-dispatch", kind: "download-reconciliation", severity: "critical",
      title: "Private release title", source: "download-recovery", affected: { grabId: "private-id" },
    });
    const result = await cutoverChecklist(f.db, f.config, okClient);
    expect(result.ready).toBe(false);
    expect(result.conditions.filter(c => c.status !== "pass")).toEqual([{
      id: "download_incidents", status: "fail", fixAt: "/operations#attention",
      detail: { criticalIncidents: 1, unreconciledGrabs: 0 },
    }]);
  });

  it("requires a Mediarr media-server integration for every donor library update on import", async () => {
    const f = await fixture();
    const connections = (rows: unknown[]) => ({ items: [], unsupported: [], conflicts: [], connections: rows });
    const connectionsCondition = async () =>
      (await cutoverChecklist(f.db, f.config, okClient)).conditions.find((c) => c.id === "connections")!;
    // An import from before this check has no Connect evidence: unknown, never "nothing to do".
    await report(f.db, { app: "sonarr", mode: "apply", at: new Date(Date.now() - 60_000).toISOString(),
      plan: { items: [], unsupported: [], conflicts: [] }, result: { failed: [] } });
    expect(await connectionsCondition()).toMatchObject({
      status: "unknown", detail: { notChecked: [{ app: "sonarr", location: "http://sonarr.fixture" }] },
    });
    await report(f.db, { app: "radarr", mode: "apply", result: { failed: [] }, plan: connections([
      { name: "Plex", implementation: "PlexServer", kind: "plex", host: "192.0.2.5:32400", onImport: true },
      { name: "Dashboard", implementation: "Webhook", kind: "webhook", host: "192.0.2.5:1211", onImport: true },
      { name: "Old Emby", implementation: "MediaBrowser", kind: "emby", host: null, onImport: false },
    ]) });
    await report(f.db, { app: "sonarr", mode: "apply", plan: connections([]), result: { failed: [] } });
    expect(await connectionsCondition()).toMatchObject({
      status: "fail",
      detail: {
        mediaServers: [{ app: "radarr", name: "Plex", kind: "plex", host: "192.0.2.5:32400", replaced: false }],
        otherConnections: [{ app: "radarr", name: "Dashboard", implementation: "Webhook", host: "192.0.2.5:1211" }],
        notChecked: [],
      },
    });
    const now = nowIso();
    const integration = { id: "plex-fixture", kind: "jellyfin" as const, name: "Media", settings: "{}", enabled: 1,
      last_health: null, last_health_at: null, created_at: now, updated_at: now };
    // Only a Plex integration replaces a Plex library update.
    await f.db.insertInto("integrations").values(integration).execute();
    expect((await connectionsCondition()).status).toBe("fail");
    await f.db.updateTable("integrations").set({ kind: "plex", enabled: 0 }).execute();
    expect((await connectionsCondition()).status).toBe("fail");
    const url = "http://192.0.2.5:32400";
    await f.db.updateTable("integrations").set({ enabled: 1, settings: JSON.stringify({ url }) }).execute();
    expect((await connectionsCondition()).status).toBe("fail");
    const checked = async (probe: () => Promise<boolean>) =>
      (await cutoverChecklist(f.db, f.config, okClient, Date.now(), probe))
        .conditions.find(c => c.id === "connections")!.status;
    expect(await checked(async () => true)).toBe("pass");
    await f.db.updateTable("integrations").set({ last_health_at: now, last_health: '{"ok":false}' }).execute();
    expect((await connectionsCondition()).status).toBe("fail");
    await f.db.updateTable("integrations").set({
      last_health: '{"ok":true}', settings: JSON.stringify({ url: "http://other.fixture:32400" }),
    }).execute();
    expect((await connectionsCondition()).status).toBe("fail");
    await f.db.updateTable("integrations").set({
      settings: JSON.stringify({ url }), last_health_at: minutesAgo(1),
    }).execute();
    expect((await connectionsCondition()).status).toBe("fail");
    await f.db.updateTable("integrations").set({ last_health_at: now }).execute();
    expect(await connectionsCondition()).toMatchObject({
      status: "pass", detail: { mediaServers: [{ name: "Plex", replaced: true }] },
    });
    expect(await checked(async () => { throw new Error("offline"); })).toBe("fail");
    await f.db.updateTable("integrations").set({ settings: JSON.stringify({ url: "https://plex.fixture:443" }) }).execute();
    await f.db.updateTable("migration_reports").set({ plan: JSON.stringify(connections([
      { kind: "plex", name: "Plex", host: "plex.fixture:443", onImport: true },
    ])) }).where("source_app", "=", "radarr").execute();
    expect(await checked(async () => true)).toBe("pass");
  });

  it("goes green only when every condition holds, and never changes the takeover state", async () => {
    const f = await readyFixture();
    const notDrilled = await cutoverChecklist(f.db, f.config, okClient);
    expect(notDrilled.conditions.filter((c) => c.status !== "pass").map((c) => c.id)).toEqual(["backup"]);
    const backup = await createBackup(f.db, f.config);
    recordRestoreDrill(f.config, backup.name, { ok: true, detail: "fixture", counts: {} });
    const before = await f.service.state();
    const reports = await f.db.selectFrom("migration_reports").select("id").execute();

    const list = await cutoverChecklist(f.db, f.config, okClient);
    expect(list.ready).toBe(true);
    expect(list.conditions.every((c) => c.status === "pass")).toBe(true);
    expect(list.conditions.find((c) => c.id === "takeover_mode")!.detail).toMatchObject({ mode: "shadow" });
    expect(await f.service.state()).toEqual(before);
    expect(await f.db.selectFrom("migration_reports").select("id").execute()).toHaveLength(reports.length);

    // Opt-in: previewing Bazarr (with an open conflict) does not drag it into the cutover.
    await report(f.db, {
      app: "bazarr",
      mode: "preview",
      plan: { items: [], unsupported: [], conflicts: [{ area: "language-profile", name: "Dutch", reason: "x" }] },
    });
    const withPreviewOnly = await cutoverChecklist(f.db, f.config, okClient);
    expect(withPreviewOnly.ready).toBe(true);
    expect(withPreviewOnly.conditions.find((c) => c.id === "source_apps")!.detail).toMatchObject({
      optional: ["bazarr"],
    });

    // A client without proof, or one that cannot be reached, is never a pass.
    const noEvidence = await cutoverChecklist(f.db, f.config, async () => ({
      ...(await okClient()),
      observed: [],
      verdict: "no_evidence",
    }));
    expect(noEvidence.ready).toBe(false);
    const unreachable = await cutoverChecklist(f.db, f.config, async (_client: EnabledClient) => {
      throw new Error("connection refused");
    });
    expect(unreachable.conditions.find((c) => c.id === "client_paths")).toMatchObject({
      status: "fail",
      detail: { clients: [{ id: "client", name: "Fixture client", verdict: "unreachable" }] },
    });

    // An open conflict in the latest preview, or Observe mode, blocks the cutover again.
    await report(f.db, {
      app: "readarr",
      mode: "preview",
      plan: { conflicts: [{ area: "custom-format", name: "x", reason: "y" }] },
    });
    const conflicted = await cutoverChecklist(f.db, f.config, okClient);
    expect(conflicted.conditions.find((c) => c.id === "conflicts")).toMatchObject({
      status: "fail",
      detail: { open: 1 },
    });
    await f.service.rollback(before.version, "fixture-rollback");
    const observed = await cutoverChecklist(f.db, f.config, okClient);
    expect(observed.conditions.find((c) => c.id === "takeover_mode")).toMatchObject({
      status: "fail",
      detail: { mode: "observe" },
    });
  });

  it("uses fresh complete empty evidence from the same client and keeps partial or failed evidence blocked", async () => {
    const f = await readyFixture();
    const now = Date.now();
    const observedAt = new Date(now).toISOString();
    const empty: ClientPathValidation = {
      ...(await okClient()),
      mappings: [{ remotePrefix: "/downloads", localPrefix: "/data", local: "ok" }],
      observed: [],
      jobsInspected: 0,
      completeInventory: true,
      verdict: "no_evidence",
    };
    const check = async (paths: () => Promise<ClientPathValidation> = async () => empty) =>
      (await cutoverChecklist(f.db, f.config, paths, now)).conditions.find((condition) => condition.id === "client_paths")!;
    expect((await check()).status).toBe("fail");

    const client = await f.db.selectFrom("download_clients").selectAll().where("id", "=", "client").executeTakeFirstOrThrow();
    await f.db.insertInto("download_clients").values({ ...client, id: "other", name: "Other fixture client", enabled: 0 }).execute();
    const health = {
      client_id: "other", state: "healthy" as const, version: "fixture", last_error: null,
      last_ok_at: observedAt, last_test_at: observedAt, job_count: 0, updated_at: observedAt,
      account_expires_at: null,
    };
    await f.db.insertInto("download_client_health").values(health).execute();
    expect((await check()).status).toBe("fail");

    await f.db.insertInto("download_client_health").values({ ...health, client_id: "client" }).execute();
    expect(await check()).toMatchObject({
      status: "pass",
      detail: { clients: [{ id: "client", verdict: "ok" }] },
    });

    const update = (patch: { state?: "healthy" | "failed"; last_test_at?: string | null; job_count?: number | null }) => f.db.updateTable("download_client_health")
      .set(patch).where("client_id", "=", "client").execute();
    for (const date of [new Date(now - 16 * 60_000).toISOString(), new Date(now + 60_000).toISOString(), null]) {
      await update({ last_test_at: date });
      expect((await check()).status).toBe("fail");
    }
    for (const count of [1, null]) {
      await update({ last_test_at: observedAt, job_count: count });
      expect((await check()).status).toBe("fail");
    }
    await update({ job_count: 0, state: "failed" });
    expect((await check()).status).toBe("fail");
    await update({ state: "healthy", job_count: 0 });

    await f.db.insertInto("download_client_observed_jobs").values({
      id: "job", client_id: "client", external_id: "fixture-job", name: "Fixture job",
      state: "paused", progress: 0, size_bytes: null, downloaded_bytes: null, uploaded_bytes: null,
      ratio: null, seeding: 0, category: null, tags: null, save_path: null, content_path: null,
      error_message: null, ownership: "donor", grab_id: null,
      first_seen_at: observedAt, last_seen_at: observedAt, gone_at: null,
    }).execute();
    expect((await check()).status).toBe("fail");
    await f.db.updateTable("download_client_observed_jobs").set({ gone_at: observedAt })
      .where("id", "=", "job").execute();
    expect((await check()).status).toBe("pass");

    for (const result of [
      { ...empty, mappings: [] },
      { ...empty, mappings: [{ ...empty.mappings[0]!, local: "missing" as const }], verdict: "problems" as const },
      { ...empty, completeInventory: false },
      { ...empty, observedTruncated: true },
      { ...empty, mappingListRejected: true },
      { ...empty, jobsInspected: 1 },
    ]) {
      expect((await check(async () => result)).status).toBe("fail");
    }
    expect((await check(async () => { throw new Error("client offline"); })).status).toBe("fail");

    await f.db.updateTable("download_clients").set({ updated_at: new Date(now + 1_000).toISOString() })
      .where("id", "=", "client").execute();
    expect((await check()).status).toBe("fail");
  });

  it("serves both reads to administrators only and performs no mutation", async () => {
    const f = await readyFixture();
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
    for (const url of ["/api/v1/migration/source-readiness", "/api/v1/migration/cutover-checklist"])
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    const jobs = await f.db.selectFrom("jobs").select("id").execute();

    const readiness = await app.inject({ method: "GET", url: "/api/v1/migration/source-readiness", headers: { cookie } });
    expect(readiness.statusCode, readiness.body).toBe(200);
    expect(readiness.json().apps.find((entry: { app: string }) => entry.app === "readarr")).toMatchObject({
      verdict: "ready",
      downloadsChecked: false,
    });

    const checklist = await app.inject({ method: "GET", url: "/api/v1/migration/cutover-checklist", headers: { cookie } });
    expect(checklist.statusCode, checklist.body).toBe(200);
    const body = checklist.json() as { ready: boolean; conditions: { id: string; status: string }[] };
    expect(body.ready).toBe(false);
    // The fixture client host does not exist, so its paths cannot be proven.
    expect(body.conditions.find((c) => c.id === "client_paths")!.status).toBe("fail");
    expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual(jobs);
    expect((await new MigrationTakeoverService(f.db, f.config).state()).mode).toBe("shadow");
  }, 60_000);
});

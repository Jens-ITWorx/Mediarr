import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { capabilityTable, domainCategoryKey, AdapterRegistry, ClientRouter, DownloadPoller, type ClientJob, type DownloadClientAdapter } from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { ComicRepository } from "@mediarr/comics";
import { AcquisitionOrchestrator, type OrchestratorDeps } from "./orchestrator.js";
import { IndexerAdmission, indexerBudgetTrackingKey } from "@mediarr/indexers";
import { mintTestCapability } from "@mediarr/effects/testing";

/**
 * M23.1 — Comics travel the FULL shared acquisition pipeline (no comics-specific engine):
 * wanted issue → federated search → comic identity matching → decision → grab → completion →
 * journaled import → archive validation → naming → issue fulfilled. Runs with NO ComicVine
 * (provider-degraded): matching uses local identity + the release's own evidence.
 */
let dbCtx: TestDbContext;
let tmp: string;
let releases: RawRelease[] = [];
let fake: FakeClientAdapter;
let orchestrator: AcquisitionOrchestrator;
let poller: DownloadPoller;
let comics: ComicRepository;
let indexerId: string;
let acquisitionDeps: OrchestratorDeps;

class FakeClientAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = capabilityTable("torrent", { supportsPause: true, supportsRemove: true, reportsOutputPath: true, supportsSeedingState: true, supportsAddPaused: true });
  jobs = new Map<string, ClientJob>();
  categories: (string | undefined)[] = [];
  async testConnection() {
    return { ok: true };
  }
  async add(_cap: unknown, _c: unknown, input: { releaseTitle?: string; category?: string }) {
    this.categories.push(input.category);
    const externalId = randomUUID();
    this.jobs.set(externalId, { externalId, name: input.releaseTitle ?? "?", state: "downloading", progress: 0.1, sizeBytes: 1000, uploadedBytes: 0, ratio: 0, seedingTimeSeconds: 0, etaSeconds: null, category: null, savePath: null, contentPath: null, seeding: false, errorMessage: null });
    return { externalId };
  }
  async getJobs(): Promise<ClientJob[]> {
    return [...this.jobs.values()];
  }
  complete(externalId: string, contentPath: string): void {
    const job = this.jobs.get(externalId)!;
    this.jobs.set(externalId, { ...job, state: "completed", progress: 1, contentPath, seeding: true });
  }
}

function release(title: string, overrides: Partial<RawRelease> = {}): RawRelease {
  return {
    indexerId, indexerName: "FakeIdx", title, guid: randomUUID(),
    downloadUrl: `https://idx.example/dl/${encodeURIComponent(title)}.torrent`,
    magnetUrl: null, infohash: randomUUID().replace(/-/g, "").slice(0, 40),
    sizeBytes: 30 * 1024 ** 2, publishDate: new Date(Date.now() - 86_400_000).toISOString(),
    seeders: 50, leechers: 3, categories: [7030], flags: [], ...overrides,
  };
}

const POLICY: DecisionPolicy = {
  profileId: "comics", allowedQualities: [], cutoff: "WEBDL-1080p", upgradesAllowed: true,
  minFormatScore: 0, cutoffFormatScore: null, formatScores: {}, sizeLimits: {}, minimumSeeders: 1,
  delay: { preferredProtocol: "either", torrentDelayMinutes: 0, usenetDelayMinutes: 0, bypassAboveFormatScore: null }, formats: [],
};

function makeCbzBytes(pages = 3): Buffer {
  const zip = new AdmZip();
  for (let i = 1; i <= pages; i++) zip.addFile(`p${String(i).padStart(3, "0")}.jpg`, Buffer.from(`img-${i}`));
  return zip.toBuffer();
}

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-comic-acq-"));
  dbCtx = await createSqliteTestDb();
  const db = dbCtx.handle.db;
  await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
  comics = new ComicRepository(db);
  indexerId = randomUUID();
  const indexerRow: IndexersTable = {
    id: indexerId, name: "FakeIdx", protocol: "torznab", enabled: 1, priority: 0, url: "http://fake.invalid/api",
    api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null,
    query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null, seed_ratio: 1.5, seed_time_minutes: 60,
    pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso(),
  };
  await db.insertInto("indexers").values(indexerRow).execute();
  const scripted: IndexerClient = {
    async fetchCapabilities() {
      return { search: { available: true, params: ["q"] }, tvSearch: { available: false, params: [] }, movieSearch: { available: false, params: [] }, musicSearch: { available: false, params: [] }, bookSearch: { available: true, params: ["q"] }, categories: [7000, 7030] };
    },
    async search() {
      return releases;
    },
  };
  const planner = new SearchPlanner(db, () => scripted);
  fake = new FakeClientAdapter();
  const registry = new AdapterRegistry();
  registry.register(fake);
  const router = new ClientRouter(db, registry);
  await db.insertInto("download_clients").values({ id: "client1", name: "fake-client", kind: "fake", enabled: 1, priority: 0, host: "localhost", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: nowIso(), updated_at: nowIso() }).execute();
  poller = new DownloadPoller(db, router);
  acquisitionDeps = {
    db,
    acquisitionCapability: async () => mintTestCapability("ACQUISITION", "test.dispatch", "normal"),
    filesystemWriteCapability: async () => mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal"), planner, clientRouter: router, events: new EventLog(db),
    domainImportMetadataCapability: async () => mintTestCapability("DB_MUTATE", "test.comic-completion", "normal"),
    resolveDownloadOutputPath: async (_clientId, reportedPath) => ({ path: reportedPath, root: path.join(tmp, "downloads") }),
    libraryRoots: { movie: path.join(tmp, "library", "movies"), series: path.join(tmp, "library", "tv"), comic: path.join(tmp, "library", "comics") },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    recycleBin: testRecycler(new RecycleBin(db, path.join(tmp, "recycle"))),
  };
  orchestrator = new AcquisitionOrchestrator(acquisitionDeps);
  await fsp.mkdir(path.join(tmp, "downloads"), { recursive: true });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/** materialize a completed download (a real .cbz) and run the poller so the grab transitions */
async function completeWithCbz(grabId: string, fileName: string, bytes: Buffer): Promise<void> {
  const grab = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirstOrThrow();
  const outDir = path.join(tmp, "downloads", grab.release_title.slice(0, 60).replace(/[^A-Za-z0-9. -]/g, "_"));
  await fsp.mkdir(outDir, { recursive: true });
  await fsp.writeFile(path.join(outDir, fileName), bytes);
  fake.complete(grab.external_client_job_id!, path.join(outDir, fileName));
  const outcomes = await poller.pollOnce();
  expect(outcomes.find((o) => o.grabId === grabId)!.transition).toBe("completed");
}

describe("individual comic issue acquisition (provider-degraded)", () => {
  it("broker refusal reserves no grab quota or release bytes and retains its abandoned client intent", async () => {
    const series = await comics.createSeries({ title: "Observed Budget", startYear: 2025 });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    releases = [release("Observed Budget 001 (2025) (Digital)")];
    const fetch = vi.fn(async () => new Uint8Array());
    const guarded = new AcquisitionOrchestrator({ ...acquisitionDeps, acquisitionPreflight: async () => false, acquisitionCapability: async () => null, fetchReleaseFile: fetch });
    expect((await guarded.acquire(`comic-issue:${issue}`, POLICY)).grabbed).toBe(false);
    expect(fetch).not.toHaveBeenCalled(); expect(fake.jobs.size).toBe(0);
    expect(await dbCtx.handle.db.selectFrom("grabs").select(["status", "failure_reason"]).execute()).toEqual([{ status: "abandoned", failure_reason: "dispatch_suppressed_by_mode" }]);
    expect(await dbCtx.handle.db.selectFrom("indexer_events").select("id").where("kind", "in", ["grab", "grab_reserved"]).execute()).toEqual([]);
    expect(await dbCtx.handle.db.selectFrom("app_settings").select("key").where("key", "=", indexerBudgetTrackingKey(indexerId, "grab")).executeTakeFirst()).toBeUndefined();
  });

  it("exhausted grab quota prevents both release-file retrieval and client dispatch", async () => {
    await dbCtx.handle.db.updateTable("indexers").set({ grab_limit_per_day: 1 }).where("id", "=", indexerId).execute();
    await new IndexerAdmission(dbCtx.handle.db).reserve("grab", indexerId);
    const series = await comics.createSeries({ title: "Limited Budget", startYear: 2025 });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    releases = [release("Limited Budget 001 (2025) (Digital)")];
    const fetch = vi.fn(async () => new Uint8Array());
    const guarded = new AcquisitionOrchestrator({ ...acquisitionDeps, acquisitionPreflight: async () => true, fetchReleaseFile: fetch });
    const result = await guarded.acquire(`comic-issue:${issue}`, POLICY);
    expect(result).toMatchObject({ grabbed: false, deferredBy: "indexer_budget", reason: "no acceptable candidate" });
    expect(Date.parse(result.pendingUntil!)).toBeGreaterThan(Date.now());
    const delayed = await dbCtx.handle.db.selectFrom("acquisition_delays").selectAll().where("resource_ref", "=", `comic-issue:${issue}`).executeTakeFirstOrThrow();
    expect(delayed).toMatchObject({ state: "pending", attempts: 0, next_at: result.pendingUntil, reason: "indexer budget pacing" });
    expect(await dbCtx.handle.db.selectFrom("grabs").select(["status", "failure_reason"]).execute()).toEqual([
      expect.objectContaining({ status: "abandoned", failure_reason: expect.stringContaining("indexer_budget:") }),
    ]);
    expect(fetch).not.toHaveBeenCalled(); expect(fake.jobs.size).toBe(0);
    expect(await dbCtx.handle.db.selectFrom("indexer_events").select("id").where("kind", "in", ["grab", "grab_reserved"]).execute()).toHaveLength(1);
  });

  it("defers an 80-percent query budget durably without pretending a provider search ran", async () => {
    await dbCtx.handle.db.updateTable("indexers").set({ query_limit_per_day: 10 }).where("id", "=", indexerId).execute();
    const admission = new IndexerAdmission(dbCtx.handle.db);
    for (let n = 0; n < 8; n++) await admission.reserve("search", indexerId);
    const series = await comics.createSeries({ title: "Paced Query", startYear: 2025 });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    releases = [release("Paced Query 001 (2025) (Digital)")];
    const result = await orchestrator.acquire(`comic-issue:${issue}`, POLICY);
    expect(result).toMatchObject({ grabbed: false, deferredBy: "indexer_budget", searchComplete: false });
    const attempt = await dbCtx.handle.db.selectFrom("search_attempts").select("dispatched_count").where("id", "=", result.attemptId!).executeTakeFirstOrThrow();
    expect(attempt.dispatched_count).toBe(0);
    expect(await dbCtx.handle.db.selectFrom("acquisition_delays").select(["next_at", "attempts", "state"]).where("resource_ref", "=", `comic-issue:${issue}`).executeTakeFirstOrThrow()).toEqual({ next_at: result.pendingUntil, attempts: 0, state: "pending" });
    expect(fake.jobs.size).toBe(0);
  });

  it("preserves physical search completeness on a genuine empty acquisition result", async () => {
    const series = await comics.createSeries({ title: "Empty Evidence", startYear: 2025 });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    releases = [];
    expect(await orchestrator.acquire(`comic-issue:${issue}`, POLICY)).toMatchObject({ grabbed: false, searchComplete: true, reason: "no acceptable candidate" });
  });

  it("an uncertain client attempt consumes grab quota and is not dispatched again for another issue", async () => {
    await dbCtx.handle.db.updateTable("indexers").set({ grab_limit_per_day: 1 }).where("id", "=", indexerId).execute();
    const series = await comics.createSeries({ title: "Uncertain Budget", startYear: 2025 });
    const first = await comics.upsertIssue(series, { issueIdentifier: "1" }), second = await comics.upsertIssue(series, { issueIdentifier: "2" });
    const add = vi.spyOn(fake, "add").mockRejectedValue(new Error("synthetic lost response"));
    releases = [release("Uncertain Budget 001 (2025) (Digital)")];
    await orchestrator.acquire(`comic-issue:${first}`, POLICY);
    releases = [release("Uncertain Budget 002 (2025) (Digital)")];
    expect((await orchestrator.acquire(`comic-issue:${second}`, POLICY)).grabbed).toBe(false);
    expect(add).toHaveBeenCalledTimes(1);
    const events = await dbCtx.handle.db.selectFrom("indexer_events").select(["kind", "ok"]).where("kind", "in", ["grab", "grab_reserved"]).execute();
    expect(events).toEqual([{ kind: "grab", ok: 0 }]);
  });
  it("requires reviewed Wanted and recorded missing evidence before reacquiring a linked issue", async () => {
    const db = dbCtx.handle.db;
    const seriesId = await comics.createSeries({ title: "Review Comic", startYear: 2025 });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });
    const assetId = randomUUID();
    const now = nowIso();
    await db.insertInto("file_assets").values({
      id: assetId, path: "/synthetic/review-comic.cbz", size_bytes: 100,
      mtime: null, media_info: null, discovered_at: now, verified_at: now,
      missing_since: now, created_at: now, updated_at: now, device_id: null,
      inode: null, link_count: null, quick_hash: null, import_quality: null,
      post_processing_until: null,
    }).execute();
    await comics.linkIssueFile(issueId, assetId);
    releases = [release("Review Comic 001 (2025) (Digital)")];

    const unreviewed = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(unreviewed.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);

    await db.updateTable("comic_issues").set({ wanted: 1 }).where("identity_id", "=", issueId).execute();
    const grabCall = vi.spyOn(orchestrator, "grab");
    const reviewed = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(reviewed.grabbed).toBe(true);
    expect(fake.jobs.size).toBe(1);

    await db.updateTable("file_assets").set({ missing_since: null }).where("id", "=", assetId).execute();
    const reappeared = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(reappeared.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(1);
    const [winner, groups, resourceRef, indexers, correlationId, representationTag, durableSlot] = grabCall.mock.calls[0]!;
    const direct = await orchestrator.grab(winner, groups, resourceRef, indexers, correlationId, representationTag, durableSlot);
    expect(direct).toBeNull();
  });

  it("rechecks a linked issue if reviewed Wanted is revoked after search", async () => {
    const db = dbCtx.handle.db;
    const seriesId = await comics.createSeries({ title: "Race Comic", startYear: 2025 });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });
    const assetId = randomUUID();
    const now = nowIso();
    await db.insertInto("file_assets").values({
      id: assetId, path: "/synthetic/race-comic.cbz", size_bytes: 100,
      mtime: null, media_info: null, discovered_at: now, verified_at: now,
      missing_since: now, created_at: now, updated_at: now, device_id: null,
      inode: null, link_count: null, quick_hash: null, import_quality: null,
      post_processing_until: null,
    }).execute();
    await comics.linkIssueFile(issueId, assetId);
    await db.updateTable("comic_issues").set({ wanted: 1 }).where("identity_id", "=", issueId).execute();
    releases = [release("Race Comic 001 (2025) (Digital)")];

    const result = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY, {
      beforeGrab: async () => {
        await db.updateTable("comic_issues").set({ wanted: 0 }).where("identity_id", "=", issueId).execute();
        return true;
      },
    });
    expect(result.grabbed).toBe(false);
    expect(fake.jobs.size).toBe(0);
    expect(await db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });

  it("wanted issue → search → match → grab → import → fulfilled", async () => {
    const seriesId = await comics.createSeries({ title: "Saga", startYear: 2012 });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });

    releases = [
      release("Paper Girls 001 (2015) (Digital)"), // wrong series → rejected by comic matcher
      release("Saga 002 (2012) (Digital)"), // wrong issue → rejected
      release("Saga 001 (2012) (Digital) (Empire)"), // the match
    ];
    const res = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(res.grabbed).toBe(true);
    expect(res.winnerTitle).toBe("Saga 001 (2012) (Digital) (Empire)");

    await completeWithCbz(res.grabId!, "Saga 001.cbz", makeCbzBytes());
    const imp = await orchestrator.importCompleted(res.grabId!);
    expect(imp.status).toBe("imported");
    expect(imp.importedFiles[0]).toMatch(/Saga \(2012\)[\\/].*001.*\.cbz$/);

    // issue is fulfilled: file linked, no longer wanted
    const issue = await comics.getIssue(issueId);
    expect(issue?.fileAssetId).toBeTruthy();
    expect((await comics.recomputeWanted(seriesId)).map((w) => w.issueIdentifier)).toEqual([]);
  });

  it("reuses the same grab and original journal after comic placement but before domain/grab completion", async () => {
    const seriesId = await comics.createSeries({ title: "Saga", startYear: 2012 });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });
    releases = [release("Saga 001 (2012) (Digital)")];
    const grabbed = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(grabbed.grabbed).toBe(true);
    await completeWithCbz(grabbed.grabId!, "Saga 001.cbz", makeCbzBytes());
    const original = ComicRepository.prototype.linkIssueFile;
    const fail = vi.spyOn(ComicRepository.prototype, "linkIssueFile").mockImplementationOnce(async function (this: ComicRepository, id, file, facts) {
      await original.call(this, id, file, facts); throw new Error("crash after comic metadata write");
    });
    const first = await orchestrator.importCompleted(grabbed.grabId!);
    expect(first.status).toBe("needs_review");
    const context = await dbCtx.handle.db.selectFrom("domain_import_completions").select("plan_id").executeTakeFirstOrThrow();
    expect(first.reason).toContain(context.plan_id);
    expect((await comics.getIssue(issueId))!.fileAssetId).toBeNull();
    expect((await dbCtx.handle.db.selectFrom("grabs").select("status").where("id", "=", grabbed.grabId!).executeTakeFirstOrThrow()).status).toBe("completed");
    const resumed = await orchestrator.importCompleted(grabbed.grabId!);
    expect(resumed.status).toBe("imported");
    expect(fake.jobs.size).toBe(1);
    expect(await dbCtx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: context.plan_id }]);
    expect((await dbCtx.handle.db.selectFrom("grabs").select("status").where("id", "=", grabbed.grabId!).executeTakeFirstOrThrow()).status).toBe("imported");
    fail.mockRestore();
  });

  it("matches a decimal issue identifier without integer coercion", async () => {
    const seriesId = await comics.createSeries({ title: "The Sandman", startYear: 1989 });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1.5" });
    releases = [release("The Sandman #1 (1989)"), release("The Sandman #1.5 (1989)")];
    const res = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(res.grabbed).toBe(true);
    expect(res.winnerTitle).toBe("The Sandman #1.5 (1989)");
  });

  it("files the grab under the client's own category for the comic domain (ST055)", async () => {
    expect(fake.categories).toEqual([]);
    const seriesId = await comics.createSeries({ title: "Saga", startYear: 2012 });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: domainCategoryKey("client1"), value: JSON.stringify({ comic: "strips" }), updated_at: nowIso() })
      .execute();
    releases = [release("Saga #1 (2012)")];
    const res = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(res.grabbed).toBe(true);
    expect(fake.categories).toEqual(["strips"]);
  });
});

describe("failure handling + blocklist (no re-acquire loop)", () => {
  it("does not follow a comic archive through a symlinked download directory", async () => {
    const seriesId = await comics.createSeries({ title: "Contained", startYear: 2026 });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });
    releases = [release("Contained 001 (2026) (Digital)")];
    const acquired = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    const grab = await dbCtx.handle.db.selectFrom("grabs").selectAll().where("id", "=", acquired.grabId!).executeTakeFirstOrThrow();
    const outside = path.join(tmp, "outside-comics");
    const output = path.join(tmp, "downloads", "linked-release");
    await fsp.mkdir(outside, { recursive: true });
    await fsp.mkdir(output, { recursive: true });
    await fsp.writeFile(path.join(outside, "Contained 001.cbz"), makeCbzBytes());
    await fsp.symlink(outside, path.join(output, "peer-controlled"), process.platform === "win32" ? "junction" : "dir");
    fake.complete(grab.external_client_job_id!, output);
    await poller.pollOnce();

    const result = await orchestrator.importCompleted(acquired.grabId!);
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/no comic archives/);
  });

  it("a corrupt archive fails closed, is blocklisted, and the next search picks another candidate", async () => {
    const seriesId = await comics.createSeries({ title: "Saga", startYear: 2012 });
    const issueId = await comics.upsertIssue(seriesId, { issueIdentifier: "1" });

    const bad = release("Saga 001 (2012) (BADRIP)");
    const good = release("Saga 001 (2012) (Digital)");
    releases = [bad, good];

    // first search selects one of them (higher-scored/first); complete it with a CORRUPT archive
    const first = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(first.grabbed).toBe(true);
    await completeWithCbz(first.grabId!, "corrupt.cbz", Buffer.from("not a real zip archive"));
    const badImport = await orchestrator.importCompleted(first.grabId!);
    expect(badImport.status).toBe("failed"); // integrity gate — fails closed

    // the failed release is blocklisted; a re-search must NOT pick it again
    const second = await orchestrator.acquire(`comic-issue:${issueId}`, POLICY);
    expect(second.grabbed).toBe(true);
    expect(second.winnerTitle).not.toBe(first.winnerTitle); // different candidate

    await completeWithCbz(second.grabId!, "good.cbz", makeCbzBytes());
    expect((await orchestrator.importCompleted(second.grabId!)).status).toBe("imported");
    expect((await comics.getIssue(issueId))?.fileAssetId).toBeTruthy();
  });
});

describe("whole-volume / pack acquisition", () => {
  it("accepts a complete pack and rejects an incomplete one (coverage persisted in the snapshot)", async () => {
    const seriesId = await comics.createSeries({ title: "Invincible", startYear: 2003 });
    for (const n of ["1", "2", "3", "4"]) await comics.upsertIssue(seriesId, { issueIdentifier: n });

    // incomplete pack only → rejected for automation
    releases = [release("Invincible 001-003 (2003) (Digital)")];
    const rejected = await orchestrator.acquire(`comic-volume:${seriesId}`, POLICY);
    expect(rejected.grabbed).toBe(false);
    // the decision snapshot explains coverage
    const snap = await dbCtx.handle.db.selectFrom("decision_snapshots").select(["candidates"]).where("resource_ref", "=", `comic-volume:${seriesId}`).executeTakeFirstOrThrow();
    const candidates = JSON.parse(snap.candidates) as { evidence?: { coverage?: { wantedCoverage: string } } }[];
    expect(candidates[0]?.evidence?.coverage?.wantedCoverage).toBe("3/4");

    // a complete pack → accepted
    releases = [release("Invincible 001-004 (2003) (Digital)")];
    const accepted = await orchestrator.acquire(`comic-volume:${seriesId}`, POLICY);
    expect(accepted.grabbed).toBe(true);
    expect(accepted.winnerTitle).toBe("Invincible 001-004 (2003) (Digital)");
  });
});

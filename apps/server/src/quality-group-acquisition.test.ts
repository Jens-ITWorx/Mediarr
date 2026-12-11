import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type CampaignsTable } from "@mediarr/database";
import { MovieRepository, SeriesRepository, RepresentationProfileRepository, MovieRepresentationRepository, EpisodeRepresentationRepository } from "@mediarr/domain";
import { AcquisitionDelays, AcquisitionOrchestrator } from "@mediarr/acquisition";
import { AdapterRegistry, ClientRouter, capabilityTable, type DownloadClientAdapter, type ClientJob } from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { QUALITIES, type QualityGroups } from "@mediarr/release-engine";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./services/policy.js";
import { resumeAcquisitionDelays } from "./services/acquisition-delays.js";
import { listHuntTargets } from "./services/huntTargets.js";

let ctx: TestDbContext;
let orchestrator: AcquisitionOrchestrator;
let releases: RawRelease[];
let adapter: FixtureAdapter;
class FixtureAdapter implements DownloadClientAdapter {
  readonly kind = "quality-fixture";
  readonly capabilities = capabilityTable("torrent", {});
  titles: string[] = [];
  async testConnection() { return { ok: true }; }
  async add(_cap: unknown, _config: unknown, input: { releaseTitle?: string }) { this.titles.push(input.releaseTitle!); return { externalId: randomUUID() }; }
  async getJobs(): Promise<ClientJob[]> { return []; }
}
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  await ensureDefaultPolicies(db);
  const global = await loadDefaultPolicy(db);
  // Global policy rejects the source; the slot policy permits it and ranks WEB-DL above BluRay.
  await db.updateTable("quality_profiles").set({ items: JSON.stringify(["DVD"]), cutoff: "DVD" }).where("id", "=", global.profileId).execute();
  const groups: QualityGroups = QUALITIES.filter(q => q !== "WEBDL-1080p").map(q => [q]); groups.push(["WEBDL-1080p"]);
  await db.insertInto("quality_profiles").values({ id: "slot-quality", name: "Slot", items: JSON.stringify(["WEBDL-1080p", "Bluray-1080p"]), quality_groups: JSON.stringify(groups), cutoff: "WEBDL-1080p", upgrades_allowed: 1, min_format_score: 0, cutoff_format_score: null, format_scores: "{}", size_limits: "{}", created_at: nowIso(), updated_at: nowIso() }).execute();
  await db.insertInto("indexers").values({ id: "fixture-indexer", name: "Fixture", protocol: "torznab", enabled: 1, priority: 0, url: "https://fixture.invalid/api", api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null, seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso() }).execute();
  adapter = new FixtureAdapter();
  await db.insertInto("download_clients").values({ id: "fixture-client", name: "Fixture", kind: adapter.kind, enabled: 1, priority: 0, host: "fixture.invalid", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: nowIso(), updated_at: nowIso() }).execute();
  const client: IndexerClient = {
    async fetchCapabilities() { return { search: { available: true, params: ["q"] }, movieSearch: { available: true, params: ["q"] }, tvSearch: { available: true, params: ["q", "season", "ep"] }, musicSearch: { available: false, params: [] }, bookSearch: { available: false, params: [] }, categories: [2000, 5000] }; },
    async search() { return releases; },
  };
  const registry = new AdapterRegistry(); registry.register(adapter);
  orchestrator = new AcquisitionOrchestrator({ db, planner: new SearchPlanner(db, () => client), clientRouter: new ClientRouter(db, registry), events: new EventLog(db),
    acquisitionCapability: async () => mintTestCapability("ACQUISITION", "fixture.dispatch", "normal"),
    filesystemWriteCapability: async () => { throw Error("No import expected"); }, resolveDownloadOutputPath: async () => { throw Error("No import expected"); },
    libraryRoots: { movie: "/unused/movie", series: "/unused/series" }, importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, recycleBin: testRecycler(new RecycleBin(db, "/unused/recycle")), loadPolicyForProfile: (id, policyDb = db) => loadPolicyById(policyDb, id),
  });
  releases = [];
});
afterEach(async () => { await ctx.cleanup(); });

async function target(domain: "movie" | "series", key = "custom", withFiles = true) {
  const db = ctx.handle.db;
  await new RepresentationProfileRepository(db).create({ name: "Fixture", domain, isDefault: true, slots: [{ key, label: "Custom", clientTag: key, qualityProfileId: "slot-quality", rootFolderId: null, required: true }] });
  let ref: string; let attach: (file: string) => Promise<void>; let slotId: string;
  if (domain === "movie") {
    const repo = new MovieRepository(db); const id = await repo.create({ title: "Dune", year: 2021, status: "released" });
    const edition = (await repo.get(id))!.editions[0]!; const reps = new MovieRepresentationRepository(db);
    slotId = await reps.ensureSlot({ editionId: edition.id, slotKey: key, qualityProfileId: "slot-quality", monitored: true });
    attach = async file => { await reps.attachFile(slotId, file); await repo.attachFile(edition.id, file); }; ref = `movie:${id}`;
  } else {
    const repo = new SeriesRepository(db); const id = await repo.create({ title: "Dune", year: 2021 }); await repo.addSeason(id, 1);
    const ep = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1, title: "Pilot", airDate: "2020-01-01" }); const reps = new EpisodeRepresentationRepository(db);
    slotId = await reps.ensureSlot({ episodeIdentityId: ep, slotKey: key, qualityProfileId: "slot-quality", monitored: true });
    attach = async file => { await reps.attachFile(slotId, file); await repo.mapFileToEpisodes(file, [ep]); }; ref = `episode:${ep}`;
  }
  if (withFiles) for (const quality of ["Bluray-1080p", "WEBDL-1080p"]) {
    const id = randomUUID(); const now = nowIso();
    await db.insertInto("file_assets").values({ id, path: `/unused/${id}.mkv`, size_bytes: 100, mtime: null, media_info: null, discovered_at: now, verified_at: now, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: quality, post_processing_until: null }).execute(); await attach(id);
  }
  const title = domain === "movie" ? "Dune.2021.1080p.WEBDL-GRP" : "Dune.S01E01.1080p.WEBDL-GRP";
  releases = [{ indexerId: "fixture-indexer", indexerName: "Fixture", title, guid: randomUUID(), downloadUrl: null, magnetUrl: `magnet:?xt=urn:btih:${"ab".repeat(20)}`, infohash: "ab".repeat(20), sizeBytes: 1000, publishDate: "2020-01-01T00:00:00.000Z", seeders: 10, leechers: 0, categories: [2000, 5000], flags: [], protocol: "torrent" }];
  return { ref, slotId, key };
}

it.each(["movie", "series"] as const)("selects best current %s file under slot ranking, matching Hunt and interactive cutoff", async domain => {
  const { ref } = await target(domain);
  const db = ctx.handle.db; const policy = await loadPolicyById(db, "slot-quality");
  expect((await orchestrator.resolveTarget(ref, "custom", policy))?.target.currentQuality).toBe("WEBDL-1080p");
  expect((await orchestrator.resolveTarget(ref, null, policy))?.target.currentQuality).toBe("WEBDL-1080p");
  const now = nowIso(); const campaign: CampaignsTable = { id: "fixture", name: "Fixture", type: "cutoff", domain, state: "active", batch_size: 10, cooldown_hours: 24, max_queue_depth: 10, cursor: null, last_serviced_at: null, items_searched: 0, items_found: 0, created_at: now, updated_at: now };
  expect(await listHuntTargets(db, campaign, null, 10)).toEqual([]);
  const result = await orchestrator.acquire(ref, policy, { representationTag: "custom", trigger: "interactive" });
  expect(result.grabbed).toBe(false); expect(adapter.titles).toEqual([]);
  await db.updateTable("quality_profiles").set({ quality_groups: null }).where("id", "=", "slot-quality").execute();
  // With legacy cutoff WEBDL, Bluray also satisfies cutoff. Change cutoff to Remux to prove live reevaluation.
  await db.updateTable("quality_profiles").set({ cutoff: "Remux-1080p", items: JSON.stringify(["WEBDL-1080p", "Bluray-1080p", "Remux-1080p"]) }).where("id", "=", "slot-quality").execute();
  expect((await listHuntTargets(db, campaign, null, 10)).map(t => t.resourceRef)).toEqual([ref]);
});

it.each(["custom", "default"])("RSS loads %s slot policy before rejecting against global settings", async key => {
  await target("movie", key, false);
  expect((await orchestrator.rssSyncOnce(await loadDefaultPolicy(ctx.handle.db), { feedCatchup: true })).grabbed).toBe(1);
  expect(adapter.titles).toEqual([releases[0]!.title]);
});

it.each(["custom", "default"])("durable retry preserves %s slot groups and cannot replace a file at grouped cutoff", async key => {
  const { ref, slotId } = await target("movie", key);
  const db = ctx.handle.db;
  await new AcquisitionDelays(db).defer({ resourceRef: ref, ...(key === "custom" ? { representationSlotId: slotId, representationSlotKey: key, representationTag: key } : {}) }, await loadPolicyById(db, "slot-quality"), "2020-01-01T00:00:00.000Z", "fixture");
  await resumeAcquisitionDelays(db, orchestrator, async () => true);
  expect(adapter.titles).toEqual([]);
  const decision = await db.selectFrom("decision_snapshots").selectAll().executeTakeFirstOrThrow();
  expect(JSON.parse(decision.candidates)[0].rejections).toContain("cutoff WEBDL-1080p already met");
  expect(JSON.parse(decision.candidates)[0].scoreTuple[0]).toBe(QUALITIES.length - 1);
});

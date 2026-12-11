import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository, FileAssetRepository, IdentityRepository, RootFolderRepository, RepresentationProfileRepository } from "@mediarr/domain";
import { capabilityTable, type ClientJob, type DownloadClientAdapter } from "@mediarr/download-clients";
import { type IndexerClient, type RawRelease } from "@mediarr/indexers";
import type { VideoComparison, VideoComparisonQuery } from "@mediarr/contracts";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";
import { InteractiveSearchService } from "./services/interactive-search.js";
import * as comparison from "./services/videoComparison.js";

class FixtureClient implements DownloadClientAdapter {
  readonly kind = "video-comparison-fixture";
  readonly capabilities = capabilityTable("torrent", {});
  additions = 0;
  async testConnection() { return { ok: true }; }
  async add() { this.additions++; return { externalId: randomUUID() }; }
  async getJobs(): Promise<ClientJob[]> { return []; }
}
const gate = () => { let release!: () => void; const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };

describe.each(await testDialects())("FS070/071 real search/comparison/manual admission [$name]", ({ create, name }) => {
  // Both profile-name readers cap at 200 bytes. Boundary+1 reaches that guard while
  // fitting PostgreSQL's UNIQUE name indexes; SQLite retains the large hydration fixture.
  const oversizedProfileName = "x".repeat(name === "postgres" ? 201 : 262145);
  async function fixture(kind: "movie" | "episode" = "movie", configured = false) {
    const ctx = await create(), db = ctx.handle.db, dir = mkdtempSync(path.join(tmpdir(), "mediarr-comparison-"));
    await ensureDefaultPolicies(db);
    const indexerId = randomUUID(), client = new FixtureClient(); let providerCalls = 0;
    const release: RawRelease = { indexerId, indexerName: "Synthetic only", title: kind === "movie" ? "Recorded.Movie.2020.1080p.WEB-DL.NL-GRP" : "Recorded.Series.S01E01.1080p.WEB-DL.NL-GRP", guid: randomUUID(), downloadUrl: null, magnetUrl: `magnet:?xt=urn:btih:${"ab".repeat(20)}`, infohash: "ab".repeat(20), sizeBytes: 2 * 1024 ** 3, publishDate: new Date(Date.now() - 86_400_000).toISOString(), seeders: 100, leechers: 0, categories: [kind === "movie" ? 2000 : 5000], flags: [], protocol: "torrent" };
    const indexer: IndexerClient = {
      async fetchCapabilities() { return { search: { available: true, params: ["q"] }, movieSearch: { available: true, params: ["q"] }, tvSearch: { available: true, params: ["q", "season", "ep"] }, musicSearch: { available: false, params: [] }, bookSearch: { available: false, params: [] }, categories: [2000, 5000] }; },
      async search() { providerCalls++; return [release]; },
    };
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(db, { dataDir: dir, appConfig: config, testIndexerClient: indexer, testDownloadAdapter: client });
    const app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "comparison-fixture-password" } });
    expect(setup.statusCode, setup.body).toBe(200);
    const cookie = `mediarr_session=${setup.cookies.find(value => value.name === "mediarr_session")!.value}`;
    const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    await db.insertInto("indexers").values({ id: indexerId, name: "Synthetic only", protocol: "torznab", enabled: 1, priority: 0, url: "https://synthetic.invalid/api", api_key: null, categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: null, grab_limit_per_day: null, minimum_seeders: null, seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso() }).execute();
    await db.insertInto("download_clients").values({ id: randomUUID(), name: "Synthetic only", kind: client.kind, enabled: 1, priority: 0, host: "synthetic.invalid", port: 1, use_ssl: 0, url_base: null, username: null, password: null, api_key: null, category: null, settings: "{}", created_at: nowIso(), updated_at: nowIso() }).execute();
    await db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value: "0" })).execute();
    const movies = new MovieRepository(db), series = new SeriesRepository(db);
    const parent = kind === "movie" ? await movies.create({ title: "Recorded Movie", year: 2020, status: "released" }) : await series.create({ title: "Recorded Series" });
    if (kind === "episode") await series.addSeason(parent, 1);
    const item = kind === "movie" ? parent : await series.addEpisode(parent, { seasonNumber: 1, episodeNumber: 1, title: "First", airDate: "2020-01-01" });
    const edition = kind === "movie" ? (await movies.get(parent))!.editions[0]!.id : null;
    let root: string | null = null;
    if (configured) {
      root = await new RootFolderRepository(db).create({ domain: kind === "movie" ? "movie" : "series", path: dir, label: "Disposable fixture root" });
      const profile = await new RepresentationProfileRepository(db).create({ domain: kind === "movie" ? "movie" : "series", name: "Fixture slot", slots: [{ key: "main", label: "Main", clientTag: "hd", rootFolderId: root, qualityProfileId: null, required: true }] });
      await db.updateTable(kind === "movie" ? "movies" : "series").set({ representation_profile_id: profile }).where("identity_id", "=", parent).execute();
    }
    const resourceRef = `${kind}:${item}`, tag = configured ? { representationTag: "hd", representationSlotKey: "main" } : {};
    const searched = await new InteractiveSearchService(db, runtime).search(resourceRef, await loadDefaultPolicy(db), { fresh: true, correlationId: randomUUID(), ...tag });
    if (!searched || !searched.attemptId || !("decision" in searched)) throw new Error("Synthetic canonical search did not finish");
    const candidate = searched.decision.candidates.find(value => value.accepted);
    expect(candidate, JSON.stringify(searched.decision.candidates)).toBeTruthy();
    const q: VideoComparisonQuery = { resourceRef, attemptId: searched.attemptId, snapshotId: searched.decision.snapshotId, configFingerprint: searched.decision.configFingerprint, ...tag };
    const read = () => app.inject({ method: "GET", url: `/api/v1/search/video-comparison?${new URLSearchParams(Object.entries(q).filter((entry):entry is [string,string]=>entry[1]!==undefined))}`, headers: { cookie } });
    async function baseline() { const response = await read(); expect(response.statusCode, response.body).toBe(200); return response.json<VideoComparison>(); }
    const prepare = vi.spyOn(runtime, "prepareIndexers").mockResolvedValue(undefined);
    const post = (value: VideoComparison) => app.inject({ method: "POST", url: "/api/v1/search/acquire-candidate", headers: { cookie }, payload: { resourceRef, attemptId: q.attemptId, groupKey: candidate!.groupKey, ...tag, videoComparisonReview: { snapshotId: q.snapshotId, configFingerprint: q.configFingerprint, fingerprint: value.fingerprint } } });
    async function occupy() { const asset = await new FileAssetRepository(db).upsertByPath({ path: path.join(dir, `${randomUUID()}.mkv`), sizeBytes: 1024, deviceId: "fixture", inode: randomUUID(), importQuality: "WEBDL-720p" }); if (kind === "movie") await movies.attachFile(edition!, asset.id); else await series.mapFileToEpisodes(asset.id, [item]); return asset; }
    return { db, runtime, app, client, actor, parent, item, edition, root, q, read, baseline, post, occupy, movies, series, prepare, calls: () => providerCalls, async close() { vi.restoreAllMocks(); await runtime.stop(); await app.close(); await ctx.cleanup(); rmSync(dir, { recursive: true, force: true }); } };
  }

  for (const kind of ["movie", "episode"] as const) it(`${kind}: actual immutable search ticket -> baseline -> manual POST; no provider call during GET`, async () => {
    const f = await fixture(kind); try {
      const before = f.calls(), value = await f.baseline(); expect(value.state).toBe("missing"); expect(value.fingerprint).toMatch(/^[a-f0-9]{64}$/); expect(value.size.bytes).toBe(0); expect(f.calls()).toBe(before); expect(f.client.additions).toBe(0);
      const response = await f.post(value); expect(response.statusCode, response.body).toBe(200); expect(response.json()).toMatchObject({ status: "grabbed" }); expect(f.client.additions).toBe(1);
    } finally { await f.close(); }
  });

  for (const kind of ["movie", "episode"] as const) it(`${kind}: actual ensureSlot materialization preserves reviewed empty logical intent`, async () => {
    const f = await fixture(kind, true); try {
      const before = await f.baseline(); expect(before.selection?.representationId).toBeNull(); expect(before.fingerprint).not.toBeNull();
      const response = await f.post(before); expect(response.statusCode, response.body).toBe(200); expect(response.json()).toMatchObject({ status: "grabbed" }); expect(f.client.additions).toBe(1);
      const after = await f.baseline(); expect(after.selection?.representationId).toBeTruthy(); expect(after.fingerprint).toBe(before.fingerprint);
    } finally { await f.close(); }
  });

  for (const drift of ["file", "root", "quality"] as const) it(`fresh ${drift} drift rejects reviewed dispatch`, async () => {
    const f = await fixture("movie", drift === "root"); try {
      const value = await f.baseline(); expect(value.fingerprint).not.toBeNull();
      if (drift === "file") await f.occupy();
      else if (drift === "root") await f.db.updateTable("root_folders").set({ path: path.join(tmpdir(), "changed-root") }).where("id", "=", f.root!).execute();
      else await f.db.updateTable("quality_profiles").set({ min_format_score: 999 }).where("id", "=", (await loadDefaultPolicy(f.db)).profileId).execute();
      const response = await f.post(value); expect(response.statusCode, response.body).toBe(409); expect(f.client.additions).toBe(0);
    } finally { await f.close(); }
  });

  for (const revoked of ["role", "adult"] as const) it(`held LAST comparison callback after final mint fences ${revoked} revocation`, async () => {
    const f = await fixture(); const entered = gate(), held = gate(); try {
      if (revoked === "adult") { await f.db.insertInto("app_settings").values({ key: "adult.enabled", value: "1", updated_at: nowIso() }).onConflict(c => c.column("key").doUpdateSet({ value: "1" })).execute(); await f.db.insertInto("user_permissions").values({ user_id: f.actor.id, permission: "adult", granted_by: null, granted_at: nowIso() }).execute(); }
      const value = await f.baseline(), original = comparison.readVideoComparisonResult; let reads = 0;
      const deps = (f.runtime.orchestrator as unknown as { deps: { acquisitionCapability: (...args: unknown[]) => Promise<unknown> } }).deps;
      const mint = vi.spyOn(deps, "acquisitionCapability");
      vi.spyOn(comparison, "readVideoComparisonResult").mockImplementation(async (...args) => { const result = await original(...args); if (++reads === 4) { entered.release(); await held.promise; } return result; });
      const pending = Promise.resolve(f.post(value)); await entered.promise;
      expect(mint.mock.calls.filter(args => typeof args[3] === "string")).toHaveLength(1); expect(f.client.additions).toBe(0);
      if (revoked === "role") await f.db.updateTable("users").set({ role: "user" }).where("id", "=", f.actor.id).execute(); else await f.db.deleteFrom("user_permissions").where("user_id", "=", f.actor.id).where("permission", "=", "adult").execute();
      held.release(); const response = await pending; expect(response.statusCode, response.body).not.toBe(200); expect(f.client.additions).toBe(0);
    } finally { held.release(); await f.close(); }
  }, 30_000);

  it("withPlugin preserves the owning transaction and GET is metadata-read-only", async () => {
    const f = await fixture(); try {
      await f.db.transaction().execute(async trx => { const queries: string[] = []; const bounded = trx.withPlugin({ transformQuery: ({ node }) => { queries.push(node.kind==="RawNode"?`RawNode:${(node as {sqlFragments:readonly string[]}).sqlFragments[0]}`:node.kind); return node; }, transformResult: async ({ result }) => result }); expect(bounded.isTransaction).toBe(true); const result = await comparison.readVideoComparison(bounded, f.runtime, f.q, { key: "fixture", adult: false }); expect(result.fingerprint).toBeTruthy(); expect(queries.length).toBeGreaterThan(5); expect(queries.every(kind => kind === "SelectQueryNode" || /^RawNode:\s*select\b/i.test(kind))).toBe(true); });
    } finally { await f.close(); }
  });

  for (const kind of ["movie", "episode"] as const) it(`${kind}: never loads aggregate parent files/episodes or another edition's probe`, async () => {
    const f = await fixture(kind); try {
      if (kind === "movie") { const alternate = await f.movies.addEdition(f.parent, "Huge alternate"); for (let i = 0; i < 70; i++) { const asset = await new FileAssetRepository(f.db).upsertByPath({ path: path.join(tmpdir(), `${randomUUID()}.mkv`), sizeBytes: 1 }); await f.db.updateTable("file_assets").set({ media_info: "x".repeat(262145) }).where("id", "=", asset.id).execute(); await f.movies.attachFile(alternate, asset.id); } }
      else for (let i = 2; i <= 90; i++) await f.series.addEpisode(f.parent, { seasonNumber: 1, episodeNumber: i, title: `Other ${i}`, airDate: "2020-01-01" });
      vi.spyOn(MovieRepository.prototype, "get").mockRejectedValue(new Error("Aggregate Movie hydration forbidden")); vi.spyOn(SeriesRepository.prototype, "get").mockRejectedValue(new Error("Aggregate Series hydration forbidden"));
      const value = await f.baseline(); expect(value.state).toBe("missing"); expect(value.files).toEqual([]); expect(value.fingerprint).toBeTruthy();
    } finally { await f.close(); }
  });

  it("oversized canonical policy fails closed before selectAll hydration; no writes", async () => {
    const f = await fixture(); try {
      const profile = await loadDefaultPolicy(f.db); await f.db.updateTable("quality_profiles").set({ name: oversizedProfileName }).where("id", "=", profile.profileId).execute();
      const nodes: string[] = []; const db = f.db.withPlugin({ transformQuery: ({ node }) => { nodes.push(node.kind==="RawNode"?`RawNode:${(node as {sqlFragments:readonly string[]}).sqlFragments[0]}`:node.kind); return node; }, transformResult: async ({ result }) => { for (const row of result.rows) for (const value of Object.values(row as Record<string, unknown>)) if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(262144); return result; } });
      const value = await comparison.readVideoComparison(db, f.runtime, f.q, { key: "fixture", adult: false }); expect(value.fingerprint).toBeNull(); expect(nodes.every(kind => kind === "SelectQueryNode" || /^RawNode:\s*select\b/i.test(kind))).toBe(true);
    } finally { await f.close(); }
  });

  it("an outsider realized quality override is not hydrated or silently normalized", async () => {
    const f = await fixture("movie", true); try {
      const source = await f.db.selectFrom("quality_profiles").selectAll().where("id", "=", (await loadDefaultPolicy(f.db)).profileId).executeTakeFirstOrThrow(), outsider = randomUUID();
      await f.db.insertInto("quality_profiles").values({ ...source, id: outsider, name: oversizedProfileName, created_at: new Date(Date.parse(source.created_at)+60_000).toISOString() }).execute();
      await f.db.insertInto("movie_representations").values({ id: randomUUID(), edition_id: f.edition!, slot_key: "main", root_folder_id: f.root, quality_profile_id: outsider, monitored: 1, status: "wanted", created_at: nowIso(), updated_at: nowIso() }).execute();
      const db = f.db.withPlugin({ transformQuery: ({ node }) => node, transformResult: async ({ result }) => { for (const row of result.rows) for (const value of Object.values(row as Record<string, unknown>)) if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(262144); return result; } });
      const value = await comparison.readVideoComparison(db, f.runtime, f.q, { key: "fixture", adult: false }); expect(value.fingerprint).toBeNull(); expect(value.reasons).toContain("selection_changed");
      expect((await f.db.selectFrom("movie_representations").select("quality_profile_id").where("edition_id", "=", f.edition!).executeTakeFirstOrThrow()).quality_profile_id).toBe(outsider);
    } finally { await f.close(); }
  });

  it("pruned legacy search witness is unknown rather than reconstructed", async () => {
    const f = await fixture(); try { await f.db.deleteFrom("events").where("resource_ref", "=", f.q.resourceRef).where("type", "=", "search.interactive_evaluated").execute(); const value = await f.baseline(); expect(value.fingerprint).toBeNull(); expect(value.reasons).toContain("legacy_binding"); expect(f.client.additions).toBe(0); } finally { await f.close(); }
  });

  it("a later nonselected delay row cannot cross the canonical executeTakeFirst hydration boundary unbounded",async()=>{
    const f=await fixture();try{
      await f.db.deleteFrom("app_settings").where("key","=","delay.activeProfileId").execute();
      const first=await f.db.selectFrom("delay_profiles").selectAll().orderBy("created_at").orderBy("id").executeTakeFirstOrThrow();
      await f.db.insertInto("delay_profiles").values({...first,id:randomUUID(),name:oversizedProfileName,created_at:new Date(Date.parse(first.created_at)+60_000).toISOString()}).execute();
      const context=vi.spyOn(f.runtime.orchestrator,"resolveCurrentDecisionContext"),db=f.db.withPlugin({transformQuery:({node})=>node,transformResult:async({result})=>{for(const row of result.rows)for(const value of Object.values(row as Record<string,unknown>))if(typeof value==="string")expect(value.length).toBeLessThanOrEqual(262144);return result;}});
      const value=await comparison.readVideoComparison(db,f.runtime,f.q,{key:"fixture",adult:false});expect(value).toMatchObject({state:"unknown",fingerprint:null,files:[],reasons:["invalid_snapshot"]});expect(context).not.toHaveBeenCalled();expect(f.client.additions).toBe(0);
    }finally{await f.close();}
  });

  it("all equally-old default policy candidates are bounded before canonical selectAll, independent of tied row choice",async()=>{
    const f=await fixture();try{
      const source=await f.db.selectFrom("quality_profiles").selectAll().where("id","=",(await loadDefaultPolicy(f.db)).profileId).executeTakeFirstOrThrow();
      await f.db.insertInto("quality_profiles").values({...source,id:randomUUID(),name:oversizedProfileName}).execute();
      const context=vi.spyOn(f.runtime.orchestrator,"resolveCurrentDecisionContext");
      const db=f.db.withPlugin({transformQuery:({node})=>node,transformResult:async({result})=>{for(const row of result.rows)for(const value of Object.values(row as Record<string,unknown>))if(typeof value==="string")expect(value.length).toBeLessThanOrEqual(262144);return result;}});
      const value=await comparison.readVideoComparison(db,f.runtime,f.q,{key:"fixture",adult:false});expect(value).toMatchObject({state:"unknown",fingerprint:null,files:[],reasons:["invalid_snapshot"]});expect(context).not.toHaveBeenCalled();expect(f.client.additions).toBe(0);
    }finally{await f.close();}
  });

  it("65 selected present assets are critical unknown, never a silently truncated positive baseline", async () => {
    const f = await fixture(); try { for (let i = 0; i < 65; i++) await f.occupy(); const value = await f.baseline(); expect(value.state).toBe("unknown"); expect(value.fingerprint).toBeNull(); expect(value.files.length).toBeLessThanOrEqual(64); expect(f.client.additions).toBe(0); } finally { await f.close(); }
  });

  for(const kind of ["movie","episode"] as const) for(const phase of ["snapshot","final visibility"] as const) it(`${kind}: Adult ownership beyond the65file cap remains private at ${phase}`,async()=>{
    const f=await fixture(kind),entered=gate(),held=gate();try{
      const ids:string[]=[];for(let i=0;i<66;i++)ids.push((await f.occupy()).id);ids.sort();const last=ids[65]!;
      const makePrivate=async()=>{const scene=await new IdentityRepository(f.db).create("scene");await f.db.insertInto("adult_scenes").values({identity_id:scene,title:"Private synthetic owner",studio:null,site:null,release_date:null,performers:null,monitored:1,file_asset_id:last}).execute();};
      if(phase==="snapshot"){await makePrivate();const response=await f.read();expect(response.statusCode,response.body).toBe(404);expect(response.body).not.toContain(last);}
      else{const original=comparison.readVideoComparisonResult;vi.spyOn(comparison,"readVideoComparisonResult").mockImplementation(async(...args)=>{const result=await original(...args);expect(result.comparison).toMatchObject({state:"unknown",fingerprint:null,files:[]});entered.release();await held.promise;return result;});const pending=Promise.resolve(f.read());await entered.promise;await makePrivate();held.release();const response=await pending;expect(response.statusCode,response.body).toBe(404);expect(response.body).not.toContain(last);}
      expect(f.client.additions).toBe(0);
    }finally{held.release();await f.close();}
  },30_000);

  it("GET after-read current role confirmation hides already-read facts", async () => {
    const f = await fixture(); const entered = gate(), held = gate(); try {
      await f.occupy(); const original = comparison.readVideoComparisonResult;
      vi.spyOn(comparison, "readVideoComparisonResult").mockImplementation(async (...args) => { const result = await original(...args); entered.release(); await held.promise; return result; });
      const pending = Promise.resolve(f.read()); await entered.promise; await f.db.updateTable("users").set({ role: "user" }).where("id", "=", f.actor.id).execute(); held.release(); const response = await pending; expect(response.statusCode, response.body).toBe(403); expect(response.body).not.toContain("WEBDL-720p");
    } finally { held.release(); await f.close(); }
  }, 30_000);

  it("abort after held SQL result prevents every later hydration query (cooperative cancellation)", async () => {
    const f = await fixture(); const entered = gate(), held = gate(), controller = new AbortController(); try {
      let results = 0, reads = 0; const db = f.db.withPlugin({ transformQuery: ({ node }) => { reads++; return node; }, transformResult: async ({ result }) => { if (++results === 4) { entered.release(); await held.promise; } return result; } });
      const pending = comparison.readVideoComparison(db, f.runtime, f.q, { key: "fixture", adult: false }, controller.signal); const rejected = expect(pending).rejects.toThrow(); await entered.promise; const before = reads; controller.abort(new Error("fixture disconnected")); held.release(); await rejected; expect(reads).toBe(before); expect(f.client.additions).toBe(0);
    } finally { held.release(); await f.close(); }
  });
});

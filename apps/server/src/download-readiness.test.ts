import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nowIso, type GrabsTable } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, MovieRepresentationRepository, RepresentationProfileRepository, RootFolderRepository } from "@mediarr/domain";
import { AdapterRegistry, QBittorrentAdapter, domainCategoryKey } from "@mediarr/download-clients";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { observeDownloadClients } from "./services/downloadObservation.js";
import { categoryDrift, downloadCategoryDrifts, plannedDownloadDestinations } from "./services/downloadReadiness.js";
import * as readiness from "./services/downloadReadiness.js";
import type { RegisteredRoot } from "@mediarr/storage";

let ctx: TestDbContext, directory: string, library: string, rootId: string, clientId: string, grab: GrabsTable, roots: RegisteredRoot[];
let category: string | undefined = "other", jobReads = 0, during: (() => Promise<void>) | undefined;
const registry = () => {
  const registry = new AdapterRegistry();
  registry.register(new QBittorrentAdapter({ request: async (raw: string | URL): Promise<SafeResponse> => {
    const url = String(raw), login = url.includes("/auth/login"), version = url.includes("/app/version");
    if (!login && !version) { jobReads++; await during?.(); }
    const value = [{ hash: grab.external_client_job_id, name: grab.release_title, state: "downloading", progress: 0.2, ...(category !== undefined ? { category } : {}) }];
    const text = login ? "Ok." : version ? "v5.0.0" : JSON.stringify(value);
    return { statusCode: 200, headers: login ? { "set-cookie": "SID=fixture" } : {}, body: Buffer.from(text), url, text: () => text, json: () => value };
  } } as unknown as SafeHttpClient));
  return registry;
};
beforeEach(async () => {
  ctx = await createSqliteTestDb(); const db = ctx.handle.db;
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-destination-")); library = path.join(directory, "movies"); mkdirSync(library);
  roots = [{ id: "library:movie", kind: "library", domain: "movie", path: library, writable: true }];
  rootId = await new RootFolderRepository(db).create({ domain: "movie", path: library, label: "Films" });
  const movieId = await new MovieRepository(db).create({ title: "Planned Movie", year: 2021 });
  const profile = await new RepresentationProfileRepository(db).create({ name: "Planned", domain: "movie", slots: [{ key: "hd", label: "HD", qualityProfileId: null,
    rootFolderId: rootId, clientTag: "hd", required: true }] });
  await db.updateTable("movies").set({ representation_profile_id: profile }).where("identity_id", "=", movieId).execute();
  const editionId = (await new MovieRepository(db).get(movieId))!.editions.find(edition => edition.isDefault)!.id;
  const repId = await new MovieRepresentationRepository(db).ensureSlot({ editionId, slotKey: "hd", qualityProfileId: null, rootFolderId: rootId });
  clientId = randomUUID(); const at = nowIso();
  await db.insertInto("download_clients").values({ id: clientId, name: "Fixture", kind: "qbittorrent", enabled: 1, priority: 0, host: "fixture.example", port: 8080,
    use_ssl: 0, url_base: null, username: "fixture", password: null, api_key: null, category: "client-default", settings: "{}", created_at: at, updated_at: at }).execute();
  await db.insertInto("app_settings").values({ key: domainCategoryKey(clientId), value: JSON.stringify({ movie: "movies-{representation}" }), updated_at: at }).execute();
  grab = { id: randomUUID(), resource_ref: `movie:${movieId}`, release_title: "Planned.Movie.2021.1080p.WEB-DL", indexer_id: null, download_client_id: clientId,
    external_client_job_id: "a".repeat(40), status: "downloading", grabbed_at: at, completed_at: null, import_plan_id: null, correlation_id: randomUUID(), stall_strikes: null,
    last_progress: 0.2, last_progress_at: at, failure_reason: null, output_path: null, representation_slot: "hd", representation_slot_id: repId, representation_slot_key: "hd", idempotency_key: null };
  await db.insertInto("grabs").values(grab).execute(); category = "other"; during = undefined; jobReads = 0;
});
afterEach(async () => { await ctx.cleanup(); rmSync(directory, { recursive: true, force: true }); });
async function observe() { return observeDownloadClients(ctx.handle.db, registry(), undefined, { safeMessage: () => "fixture error" }); }
async function project() {
  const db = ctx.handle.db, observed = await db.selectFrom("download_client_observed_jobs").selectAll().execute();
  return (await downloadCategoryDrifts(db, [grab], observed)).get(grab.id)!;
}

it("shows the registered canonical title-folder before completion, without creating a plan or exposing a host path", async () => {
  const db = ctx.handle.db;
  const result = (await plannedDownloadDestinations(db, [grab], { roots, libraryRoots: { movie: library, series: library } })).get(grab.id)!;
  expect(result).toEqual({ state: "planned", scope: "title-folder", rootLabel: "Films", relativeFolder: "Planned Movie (2021)", source: "current-canonical-policy", reason: null });
  expect(JSON.stringify(result)).not.toContain(directory); expect(JSON.stringify(result)).not.toContain(".mkv");
  expect(await db.selectFrom("import_plans").select("id").execute()).toHaveLength(0);
  expect((await plannedDownloadDestinations(db, [{ ...grab, resource_ref: "season:fixture:1" }], { roots, libraryRoots: { movie: library, series: library } })).get(grab.id)?.reason).toBe("multi-target");
  expect((await plannedDownloadDestinations(db, [{ ...grab, representation_slot_id: null }], { roots, libraryRoots: { movie: library, series: library } })).get(grab.id)?.reason).toBe("slot-unbound");
  expect((await plannedDownloadDestinations(db, [grab], { roots: [], libraryRoots: { movie: library, series: library } })).get(grab.id)?.reason).toBe("root-unavailable");
  expect((await plannedDownloadDestinations(db, [grab], { roots: [...roots, { id: "library:adult", kind: "library", domain: "adult", writable: true,
    path: path.join(library, "Planned Movie (2021)") }], libraryRoots: { movie: library, series: library } })).get(grab.id)?.reason).toBe("root-unavailable");
  await db.insertInto("app_settings").values({ key: "naming.movieFolder", value: "{MovieTitle} {ReleaseGroup}", updated_at: nowIso() }).execute();
  expect((await plannedDownloadDestinations(db, [grab], { roots, libraryRoots: { movie: library, series: library } })).get(grab.id)?.reason).toBe("naming-unknown");
});

it("records native category evidence and compares the current per-domain/representation setting using only cached reads", async () => {
  await observe(); const before = jobReads;
  expect(await project()).toMatchObject({ state: "changed", expected: "movies-hd", reported: "other", reason: null });
  expect(jobReads).toBe(before);
  category = "movies-hd"; await observe(); expect((await project()).state).toBe("match");
  category = ""; await observe(); expect(await project()).toMatchObject({ state: "changed", reported: "" });
  category = undefined; await observe(); expect(await project()).toMatchObject({ state: "unknown", reason: "not-reported" });
});

it("holds stale, failed-client, wrong-owner and changed-config observations instead of inventing category drift", async () => {
  const db = ctx.handle.db; await observe();
  const observation = await db.selectFrom("download_client_observed_jobs").selectAll().executeTakeFirstOrThrow();
  const client = await db.selectFrom("download_clients").selectAll().where("id", "=", clientId).executeTakeFirstOrThrow();
  expect(categoryDrift({ grab, observation: { ...observation, last_seen_at: "2020-01-01T00:00:00.000Z" }, client, rawDomainCategories: null, healthy: true }).reason).toBe("stale");
  const rawDomainCategories = (await db.selectFrom("app_settings").select("value").where("key", "=", domainCategoryKey(clientId)).executeTakeFirstOrThrow()).value;
  expect(categoryDrift({ grab, observation: { ...observation, last_seen_at: "2000-01-01T00:00:00.000Z" }, client, rawDomainCategories, healthy: true }).reason).toBe("stale");
  expect(categoryDrift({ grab, observation: { ...observation, external_id: "foreign-job" }, client, rawDomainCategories, healthy: true }).reason).toBe("identity-unproven");
  expect(categoryDrift({ grab, observation, client, rawDomainCategories, healthy: false }).reason).toBe("client-unhealthy");
  await db.updateTable("download_clients").set({ host: "different-client.example" }).where("id", "=", clientId).execute();
  expect((await project()).reason).toBe("configuration-changed");
});

it("projects both facts through the authenticated cached Downloads API without contacting the client or exposing native proof/config paths", async () => {
  const [{ createRuntime }, { buildApp }, { loadConfig }] = await Promise.all([import("./services/runtime.js"), import("./app.js"), import("@mediarr/config")]);
  const db = ctx.handle.db, runtime = createRuntime(db, { dataDir: directory, libraryRoots: { movie: library, series: library } });
  const app = await buildApp({ config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }), dbHandle: ctx.handle, runtime });
  try {
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "download-admin", password: "correct-horse-battery" } });
    const cookie = `mediarr_session=${setup.cookies.find(value => value.name === "mediarr_session")!.value}`;
    await observe(); const before = jobReads;
    const response = await app.inject({ url: "/api/v1/downloads?state=active", headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().downloads[0]).toMatchObject({ id: grab.id, plannedDestination: { state: "planned", relativeFolder: "Planned Movie (2021)", rootLabel: "Films" },
      categoryDrift: { state: "changed", expected: "movies-hd", reported: "other" } });
    expect(response.body).not.toContain(directory); expect(response.body).not.toContain("configBinding"); expect(response.body).not.toContain("native_category_evidence");
    expect(jobReads).toBe(before);
    const original = plannedDownloadDestinations;
    const planner = vi.spyOn(readiness, "plannedDownloadDestinations").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      await db.updateTable("users").set({ role: "user" }).where("username", "=", "download-admin").execute();
      return result;
    });
    try {
      const revoked = await app.inject({ url: "/api/v1/downloads?state=active", headers: { cookie } });
      expect(revoked.statusCode, revoked.body).toBe(403);
      expect(revoked.body).not.toContain("Planned Movie");
    } finally { planner.mockRestore(); }
  } finally { await app.close(); await runtime.stop(); }
}, 60_000);

it("discards category evidence if client routing changes while a recorded observation is in flight", async () => {
  during = async () => { await ctx.handle.db.updateTable("download_clients").set({ category: "new-default" }).where("id", "=", clientId).execute(); };
  await observe();
  expect((await project()).reason).toBe("not-reported");
  expect((await ctx.handle.db.selectFrom("download_client_observed_jobs").select("native_category_evidence").executeTakeFirstOrThrow()).native_category_evidence).toBeNull();
});

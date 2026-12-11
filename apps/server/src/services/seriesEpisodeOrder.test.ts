import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SeriesRepository, IdentityRepository, FileAssetRepository, bindTmdbEpisodeOrderIdentity, readEpisodeNumbering } from "@mediarr/domain";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
import { getSeriesEpisodeOrder, previewSeriesEpisodeOrder, saveSeriesEpisodeOrder, type SeriesEpisodeOrderProvider } from "./seriesEpisodeOrder.js";
import type { ProviderEpisodeOrder } from "@mediarr/domain";
import { RenamePreviewService } from "./renamePreview.js";
import { renameBindings } from "./renameEvidence.js";
import { RenameEvidenceService } from "./renameEvidence.js";
import { RenameOperationsService } from "./renameOperations.js";
import { statIdentity } from "@mediarr/storage";
const detail: ProviderEpisodeOrder = { id: "dvd-fixture", name: "Provider DVD order", type: 3, episodeCount: 2, groupCount: 1, groups: [{ id: "disc-1", name: "Season 1", order: 1, episodes: [{ id: "102", season: 1, episode: 2, order: 0 }, { id: "101", season: 1, episode: 1, order: 1 }] }] };
let ctx: TestDbContext | undefined, directory: string | undefined;
afterEach(async () => { vi.restoreAllMocks(); await ctx?.cleanup(); ctx = undefined; if (directory) await rm(directory, { recursive: true, force: true }); directory = undefined; });
async function fixture() {
  ctx = await createSqliteTestDb(); const db = ctx.handle.db;
  directory = await mkdtemp(path.join(os.tmpdir(), "mediarr-episode-order-"));
  const series = new SeriesRepository(db), identities = new IdentityRepository(db);
  const id = await series.create({ title: "Provider Show" }); await series.addSeason(id, 1);
  await identities.setExternalAlias(id, { provider: "tmdb", namespace: "series", value: "1399" });
  const episodes = [];
  for (let n = 1; n <= 2; n++) {
    const episodeId = await series.addEpisode(id, { seasonNumber: 1, episodeNumber: n, title: "Identical titles are not identity evidence" });
    await bindTmdbEpisodeOrderIdentity(db, { seriesId: id, episodeId, tmdbSeriesId: "1399", providerEpisodeId: String(100 + n), season: 1, episode: n }, async () => undefined);
    episodes.push(episodeId);
  }
  const source = path.join(directory, "old.S01E01.mkv"); await writeFile(source, "synthetic retained media bytes");
  const physical = await statIdentity(source);
  const asset = await new FileAssetRepository(db).upsertByPath({ path: source, ...physical, importQuality: "WEBDL-1080p" }); await series.mapFileToEpisodes(asset.id, [episodes[0]!]);
  const provider: SeriesEpisodeOrderProvider = { list: vi.fn(async () => [{ id: detail.id, name: detail.name, type: detail.type, episodeCount: 2, groupCount: 1 }]), details: vi.fn(async () => detail) };
  return { db, id, episodes, asset, source, provider };
}
it("selects provider-bound DVD numbering without changing canonical episodes, mappings or bytes and holds catalog drift", async () => {
  const f = await fixture();
  const before = await f.db.selectFrom("episodes").selectAll().where("series_identity_id", "=", f.id).orderBy("identity_id").execute();
  const mapping = await f.db.selectFrom("episode_file_mappings").selectAll().execute();
  const oldBindings = await renameBindings(f.db, f.asset.id, `series:${f.id}`);
  const runtime = createRuntime(f.db, { dataDir: directory!, libraryRoots: { movie: path.join(directory!, "movies"), series: directory! } });
  const oldReview = await new RenameEvidenceService(f.db, runtime, () => runtime.workbench.roots()).review(`series:${f.id}`, f.asset.id);
  const preview = await previewSeriesEpisodeOrder(f.db, f.id, { kind: "dvd", providerOrderId: detail.id }, "actor-scope", f.provider);
  expect(preview).toMatchObject({ canApply: true, counts: { episodes: 2, mapped: 2, changed: 2, unmapped: 0 } });
  expect(preview.examples.find((row) => row.episodeId === f.episodes[0])).toMatchObject({ from: { season: 1, episode: 1 }, to: { season: 1, episode: 2 } });
  await saveSeriesEpisodeOrder(f.db, f.id, preview, "actor-scope", "actor", async () => undefined);
  expect(await readEpisodeNumbering(f.db, f.id, f.episodes[0]!)).toMatchObject({ kind: "dvd", season: 1, episode: 2 });
  const projected = await new SeriesRepository(f.db).get(f.id);
  expect(projected!.seasons[0]!.episodes[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 1, selectedOrder: { kind: "dvd", season: 1, episode: 2 } });
  expect(await renameBindings(f.db, f.asset.id, `series:${f.id}`)).not.toBe(oldBindings);
  const rename = await new RenamePreviewService(f.db, runtime).preview(`series:${f.id}`);
  expect(rename!.rows.find((row) => row.fileAssetId === f.asset.id)?.proposedPath).toContain("S01E02");
  await expect(new RenameOperationsService(f.db, runtime).prepare(`series:${f.id}`, f.asset.id, oldReview.token, null)).rejects.toThrow();
  expect(await f.db.selectFrom("file_operations").selectAll().execute()).toEqual([]);
  expect(await f.db.selectFrom("episodes").selectAll().where("series_identity_id", "=", f.id).orderBy("identity_id").execute()).toEqual(before);
  expect(await f.db.selectFrom("episode_file_mappings").selectAll().execute()).toEqual(mapping);
  expect(await readFile(f.source, "utf8")).toBe("synthetic retained media bytes");
  await f.db.deleteFrom("episodes").where("identity_id", "=", f.episodes[1]!).execute();
  expect((await getSeriesEpisodeOrder(f.db, f.id)).status).toBe("needs_review");
  expect((await new SeriesRepository(f.db).get(f.id))!.seasons[0]!.episodes[0]!.selectedOrder).toBeNull();
  await expect(renameBindings(f.db, f.asset.id, `series:${f.id}`)).rejects.toThrow(/renewed review/);
  await expect(readEpisodeNumbering(f.db, f.id, f.episodes[0]!)).rejects.toThrow(/renewed review/);
  expect(await f.db.selectFrom("series_episode_order_members").select("episode_identity_id").where("series_identity_id", "=", f.id).execute()).toHaveLength(2);
});
it("refuses aliased/cut identities, stale actor tokens and provider identities changing during preview", async () => {
  const f = await fixture(); const preview = await previewSeriesEpisodeOrder(f.db, f.id, { kind: "dvd", providerOrderId: detail.id }, "actor-scope", f.provider);
  await expect(saveSeriesEpisodeOrder(f.db, f.id, preview, "other-actor", "actor", async () => undefined)).rejects.toThrow(/evidence changed/);
  await expect(bindTmdbEpisodeOrderIdentity(f.db, { seriesId: f.id, episodeId: f.episodes[0]!, tmdbSeriesId: "1399", providerEpisodeId: "999", season: 1, episode: 1 }, async () => undefined)).rejects.toThrow(/renewed review/);
  await f.db.updateTable("external_aliases").set({ value: "999" }).where("identity_id", "=", f.episodes[0]!).where("namespace", "=", "episode").execute();
  await expect(saveSeriesEpisodeOrder(f.db, f.id, preview, "actor-scope", "actor", async () => undefined)).rejects.toThrow(/evidence changed/);
  const blocked = await previewSeriesEpisodeOrder(f.db, f.id, { kind: "dvd", providerOrderId: detail.id }, "actor-scope", f.provider);
  expect(blocked.canApply).toBe(false);
});
it("uses actual admin API with read-only Observe previews and a mode/session/CAS fenced selection", async () => {
  const f = await fixture();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory!, MEDIARR_LOG_LEVEL: "error" });
  const runtime = createRuntime(f.db, { dataDir: config.dataDir }); runtime.seriesEpisodeOrders = f.provider;
  const app = await buildApp({ config, dbHandle: ctx!.handle, runtime });
  try {
    await app.ready(); const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-episode-order-password" } });
    const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`, url = `/api/v1/series/${f.id}/episode-order`;
    const view = await app.inject({ method: "GET", url, headers: { cookie } }); expect(view.statusCode, view.body).toBe(200); expect(f.provider.list).not.toHaveBeenCalled();
    await runtime.mode.setObserve(true);
    const options = await app.inject({ method: "POST", url: `${url}/options`, headers: { cookie }, payload: {} }); expect(options.statusCode, options.body).toBe(200);
    const preview = await app.inject({ method: "POST", url: `${url}/preview`, headers: { cookie }, payload: { kind: "dvd", providerOrderId: detail.id } }); expect(preview.statusCode, preview.body).toBe(200); expect(preview.json().canApply).toBe(true);
    expect(await f.db.selectFrom("series_episode_order_selections").selectAll().execute()).toEqual([]);
    const body = { expectedRevision: preview.json().expectedRevision, previewToken: preview.json().previewToken };
    expect([403, 503]).toContain((await app.inject({ method: "PUT", url, headers: { cookie }, payload: body })).statusCode);
    await runtime.mode.setObserve(false);
    const saved = await app.inject({ method: "PUT", url, headers: { cookie }, payload: body }); expect(saved.statusCode, saved.body).toBe(200); expect(saved.json().selected.kind).toBe("dvd");
    expect((await app.inject({ method: "PUT", url, headers: { cookie }, payload: body })).statusCode).toBe(409);
    expect(await readFile(f.source, "utf8")).toBe("synthetic retained media bytes");
    vi.mocked(f.provider.list).mockImplementationOnce(async () => {
      await f.db.updateTable("users").set({ role: "user" }).where("username", "=", "admin").execute();
      return [{ id: detail.id, name: detail.name, type: detail.type, episodeCount: 2, groupCount: 1 }];
    });
    expect((await app.inject({ method: "POST", url: `${url}/options`, headers: { cookie }, payload: {} })).statusCode).toBe(403);
  } finally { await app.close(); }
});

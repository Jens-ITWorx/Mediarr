import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { SeriesRepository, EpisodeRepresentationRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { numericIdFor } from "./services/compat.js";
import { activateSeriesRepresentation } from "./services/compatRepresentation.js";

/**
 * C3/H6 (F11) — Series/Episode multi-representation. HD and UHD coexist for ONE logical episode with
 * independent files; the Sonarr (HD) and Sonarr-4K (UHD) personas report and act on their own
 * representation only. Acquiring/deleting UHD never touches HD.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let hdKey: string;
let uhdKey: string;
let seriesId: string;
let episodeId: string;
let seriesCompatId: number;

async function issueToken(scopes: string[]): Promise<string> {
  const res = await app.inject({ method: "POST", url: "/api/v1/tokens", headers: { cookie }, payload: { name: `t-${randomUUID()}`, scopes } });
  return res.json().token as string;
}

/** attach a real on-disk file to an episode's representation slot */
async function fillSlot(slotKey: string, label: string): Promise<string> {
  const reps = new EpisodeRepresentationRepository(dbCtx.handle.db);
  const repId = await reps.ensureSlot({ episodeIdentityId: episodeId, slotKey, monitored: true });
  const filePath = path.join(tmp, "library", `S01E01.${label}.mkv`);
  writeFileSync(filePath, Buffer.from(`bytes-${label}`));
  const assetId = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db.insertInto("file_assets").values({ id: assetId, path: filePath, size_bytes: 10, mtime: null, media_info: null, discovered_at: now, verified_at: null, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null, post_processing_until: null }).execute();
  await dbCtx.handle.db.insertInto("episode_file_mappings").values({ episode_identity_id: episodeId, file_asset_id: assetId }).execute();
  await reps.attachFile(repId, assetId);
  return filePath;
}

const episodeHasFile = async (personaKey: string): Promise<boolean> => {
  const res = await app.inject({ method: "GET", url: `/compat/sonarr${personaKey}/api/v3/episode?seriesId=${seriesCompatId}`, headers: { "x-api-key": personaKey === "-4k" ? uhdKey : hdKey } });
  const eps = res.json() as { hasFile: boolean }[];
  return eps[0]?.hasFile ?? false;
};

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-srep-"));
  mkdirSync(path.join(tmp, "library"), { recursive: true });
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await runtime.start(); // seeds the built-in "Servarr HD+UHD" representation profile + roots
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  hdKey = await issueToken(["compat:sonarr"]);
  uhdKey = await issueToken(["compat:sonarr-4k"]);

  const series = new SeriesRepository(dbCtx.handle.db);
  seriesId = await series.create({ title: "Severance", year: 2022 });
  await series.addSeason(seriesId, 1);
  episodeId = await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "Good News" });
  seriesCompatId = await numericIdFor(dbCtx.handle.db, `series:${seriesId}`);
  // both personas activate their representation slot (assigns the HD+UHD profile, monitors each slot)
  await activateSeriesRepresentation(dbCtx.handle.db, seriesId, { slotKey: "1080p", label: "HD" });
  await activateSeriesRepresentation(dbCtx.handle.db, seriesId, { slotKey: "2160p", label: "UHD" });
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Sonarr HD/UHD persona semantics (F11)", () => {
  it("HD present, UHD missing → Sonarr fulfilled, Sonarr-4K missing", async () => {
    await fillSlot("1080p", "HD"); // HD acquired
    expect(await episodeHasFile("")).toBe(true); // Sonarr (HD) → fulfilled
    expect(await episodeHasFile("-4k")).toBe(false); // Sonarr-4K (UHD) → missing
  });

  it("acquiring UHD fills the UHD slot and leaves HD untouched", async () => {
    const hdPath = path.join(tmp, "library", "S01E01.HD.mkv");
    const uhdPath = await fillSlot("2160p", "UHD"); // UHD acquired
    expect(await episodeHasFile("")).toBe(true); // HD still fulfilled
    expect(await episodeHasFile("-4k")).toBe(true); // UHD now fulfilled
    expect(existsSync(hdPath)).toBe(true); // HD file untouched
    expect(existsSync(uhdPath)).toBe(true);
    // the two representations hold DISTINCT files
    const reps = await new EpisodeRepresentationRepository(dbCtx.handle.db).slotsForEpisode(episodeId);
    expect(reps.map((r) => r.slot_key).sort()).toEqual(["1080p", "2160p"]);
  });

  it("deleting through the UHD persona removes only UHD; HD is preserved", async () => {
    const hdPath = path.join(tmp, "library", "S01E01.HD.mkv");
    const uhdPath = path.join(tmp, "library", "S01E01.UHD.mkv");
    const res = await app.inject({ method: "DELETE", url: `/compat/sonarr-4k/api/v3/series/${seriesCompatId}?deleteFiles=true`, headers: { "x-api-key": uhdKey } });
    expect(res.statusCode).toBe(200);
    expect(existsSync(uhdPath)).toBe(false); // UHD recycled
    expect(existsSync(hdPath)).toBe(true); // HD PRESERVED
    // the series entity survives; HD persona still reports fulfilled, UHD now missing
    expect(await dbCtx.handle.db.selectFrom("series").selectAll().where("identity_id", "=", seriesId).executeTakeFirst()).toBeTruthy();
    expect(await episodeHasFile("")).toBe(true);
    expect(await episodeHasFile("-4k")).toBe(false);
  });
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { capabilityTable, DownloadPoller } from "@mediarr/download-clients";
import {
  EpisodeRepresentationRepository,
  FileAssetRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { captureMigrationScope } from "./services/migrationScope.js";
import { createRuntime } from "./services/runtime.js";
import { DownloadAdoptionBatchService } from "./services/downloadAdoptionBatch.js";

/**
 * Ledger #219 x #218 — an adopted multi-season pack, end to end: batch propose → apply → Partial
 * import. One gate: the grab's reviewed adoption pin must be self-consistent, the Partial import
 * context must be exactly that pack, and the reviewed scope must cover every pinned episode.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const RELEASE = "Packshow.S01-S02.1080p.WEB-DL-GRP";

async function fixture(files: string[]) {
  const ctx = await createSqliteTestDb();
  const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-adopted-multiseason-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });
  const db = ctx.handle.db;
  const rootPath = path.join(tmp, "library");
  mkdirSync(rootPath);
  const rootId = await new RootFolderRepository(db).create({
    domain: "series",
    path: rootPath,
    label: "Series",
  });
  await new RepresentationProfileRepository(db).create({
    domain: "series",
    name: "Scoped",
    isDefault: true,
    slots: [
      {
        key: "hd",
        label: "HD",
        rootFolderId: rootId,
        qualityProfileId: null,
        clientTag: "video-hd",
        required: true,
      },
    ],
  });
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Packshow" });
  const bySeason: Record<number, string[]> = {};
  for (const season of [1, 2, 3]) {
    await series.addSeason(seriesId, season);
    bySeason[season] = [];
    for (const episodeNumber of [1, 2])
      bySeason[season]!.push(
        await series.addEpisode(seriesId, { seasonNumber: season, episodeNumber })
      );
  }
  const downloads = path.join(tmp, "downloads");
  const content = path.join(downloads, RELEASE);
  mkdirSync(content, { recursive: true });
  for (const name of files) writeFileSync(path.join(content, name), `pack bytes ${name}`);
  const now = nowIso();
  await db
    .insertInto("download_clients")
    .values({
      id: "donor",
      name: "donor-qbit",
      kind: "qbittorrent",
      enabled: 1,
      priority: 0,
      host: "fixture.invalid",
      port: 1,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: JSON.stringify({
        pathMappings: [{ remotePrefix: downloads, localPrefix: downloads }],
      }),
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("download_client_health")
    .values({
      client_id: "donor",
      state: "healthy",
      version: "5",
      last_test_at: now,
      last_ok_at: now,
      last_error: null,
      job_count: 1,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("download_client_observed_jobs")
    .values({
      id: "donor:PACK",
      client_id: "donor",
      external_id: "PACK",
      name: RELEASE,
      state: "completed",
      progress: 1,
      size_bytes: 100,
      downloaded_bytes: 100,
      uploaded_bytes: 0,
      ratio: 0,
      seeding: 1,
      category: "sonarr",
      tags: "[]",
      save_path: downloads,
      content_path: content,
      error_message: null,
      ownership: "donor",
      grab_id: null,
      first_seen_at: now,
      last_seen_at: now,
      gone_at: null,
    })
    .execute();
  const packRef = `seasons:${seriesId}:1-2`;
  const runtime = createRuntime(db, {
    dataDir: tmp,
    libraryRoots: { movie: path.join(tmp, "movies"), series: rootPath },
  });
  cleanups.push(async () => runtime.stop());
  return { db, rootId, rootPath, seriesId, bySeason, packRef, runtime, content };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function enterPartial(f: Fixture, mode: "partial" | "full" = "partial") {
  const scope = await captureMigrationScope(f.db, {
    version: 3,
    domain: "series",
    rootFolderIds: [f.rootId],
    selections: [{ resourceRef: f.packRef, slotKey: "hd" }],
  });
  await f.db
    .insertInto("app_settings")
    .values({
      key: "migration.takeover.state",
      value: JSON.stringify({ mode, version: 1, scope }),
      updated_at: nowIso(),
    })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: (eb) => eb.ref("excluded.value") }))
    .execute();
}

async function adopt(f: Fixture, afterProposal?: () => Promise<void>): Promise<string> {
  const batches = new DownloadAdoptionBatchService(f.db);
  const batch = await batches.propose("admin");
  expect(batch.items).toEqual([
    expect.objectContaining({ state: "proposed", resourceRef: f.packRef, slotKey: "hd" }),
  ]);
  await afterProposal?.();
  const applied = await batches.apply(batch.id, undefined, "adopt");
  const grabId = applied.results[0]!.grabId!;
  expect(grabId).toEqual(expect.any(String));
  // the poller would observe completion; adoption itself never enqueues or imports
  expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual([]);
  if (!afterProposal)
    await f.db.updateTable("grabs").set({ status: "completed" }).where("id", "=", grabId).execute();
  return grabId;
}

const importUnderPartial = (f: Fixture, grabId: string) =>
  f.runtime.migrationExecution.runJob("import.grab", { grabId }, () =>
    f.runtime.orchestrator.importCompleted(grabId, { allowDestructive: false })
  );
const mappedEpisodes = async (f: Fixture) =>
  (await f.db.selectFrom("episode_file_mappings").select("episode_identity_id").execute())
    .map((row) => row.episode_identity_id)
    .sort();

const PACK_FILES = [
  "Packshow.S01E01.1080p.WEB-DL.mkv",
  "Packshow.S01E02.1080p.WEB-DL.mkv",
  "Packshow.S02E01.1080p.WEB-DL.mkv",
  "Packshow.S02E02.1080p.WEB-DL.mkv",
];

it("adopts a progressing pack, detects completion once and imports from its final path under Partial", async () => {
  const f = await fixture(PACK_FILES);
  const inFlightPath = path.join(path.dirname(f.content), "incomplete", RELEASE);
  await f.db.updateTable("download_clients").set({ kind: "fixture-deluge" }).where("id", "=", "donor").execute();
  await f.db.updateTable("download_client_observed_jobs").set({
    state: "downloading", progress: 0.3, downloaded_bytes: 30, seeding: 0, content_path: inFlightPath,
  }).where("id", "=", "donor:PACK").execute();
  f.runtime.clientRegistry.register({
    kind: "fixture-deluge",
    capabilities: capabilityTable("torrent"),
    async testConnection() { return { ok: true }; },
    async add() { throw new Error("An adopted download must never be added again"); },
    async getJobs(_client, filter) {
      expect(filter?.externalIds).toEqual(["PACK"]);
      return [{
        externalId: "PACK", name: RELEASE, state: "completed", progress: 1,
        sizeBytes: 100, uploadedBytes: 0, ratio: 0, seedingTimeSeconds: null,
        etaSeconds: null, category: "sonarr", savePath: path.dirname(f.content),
        contentPath: f.content, seeding: true, errorMessage: null,
      }];
    },
  });
  const grabId = await adopt(f, async () => {
    await f.db.updateTable("download_client_observed_jobs").set({
      progress: 0.8, downloaded_bytes: 80, last_seen_at: nowIso(),
    }).where("id", "=", "donor:PACK").execute();
  });
  const registered = await f.db.selectFrom("grabs").select(["last_progress", "output_path"])
    .where("id", "=", grabId).executeTakeFirstOrThrow();
  expect(registered).toEqual({ last_progress: 0.8, output_path: inFlightPath });
  await enterPartial(f);
  const poller = new DownloadPoller(f.db, f.runtime.clientRouter);
  expect(await poller.pollOnce()).toEqual([{ grabId, transition: "completed", outputPath: f.content }]);
  expect(await poller.pollOnce()).toEqual([]);
  const result = await importUnderPartial(f, grabId);
  expect(result.status, JSON.stringify(result)).toBe("imported");
  expect(await mappedEpisodes(f)).toEqual([...f.bySeason[1]!, ...f.bySeason[2]!].sort());
  expect(readFileSync(path.join(f.content, PACK_FILES[0]!), "utf8")).toBe(`pack bytes ${PACK_FILES[0]}`);
  const operations = await f.db.selectFrom("file_operations").selectAll().execute();
  expect(operations.some((op) => op.kind === "recycle" || op.kind === "unlink")).toBe(false);
});

it("refuses an adopted pack whose reviewed pin was tampered with", async () => {
  const f = await fixture(PACK_FILES);
  const grabId = await adopt(f);
  await f.db
    .updateTable("migration_reports")
    .set({ plan_hash: "0".repeat(64) })
    .where("mode", "=", "adoption-pack-pin")
    .execute();
  await enterPartial(f);
  const result = await importUnderPartial(f, grabId);
  expect(result.status).toBe("failed");
  expect(result.reason).toMatch(/no self-consistent reviewed episode pin/);
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
});

it("refuses when the reviewed Partial scope no longer covers the whole adoption pin", async () => {
  const f = await fixture(PACK_FILES);
  const grabId = await adopt(f);
  // reviewed after adoption with one pinned episode unmonitored: scope ⊉ pin
  await f.db
    .updateTable("episodes")
    .set({ monitored: 0 })
    .where("identity_id", "=", f.bySeason[2]![1]!)
    .execute();
  await enterPartial(f);
  const result = await importUnderPartial(f, grabId);
  expect(result.status).toBe("failed");
  expect(result.reason).toMatch(
    /only under Partial with a scope matching its reviewed episode pin/
  );
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
});

it("imports an adopted pack in Full mode on its pin alone, keeping an occupied episode", async () => {
  const f = await fixture(PACK_FILES);
  const grabId = await adopt(f);
  // after adoption the operator placed S02E02 themselves: an adopted pack never replaces it
  const existingEpisode = f.bySeason[2]![1]!;
  const existingPath = path.join(f.rootPath, "existing", "Packshow.S02E02.mkv");
  mkdirSync(path.dirname(existingPath), { recursive: true });
  writeFileSync(existingPath, "existing episode bytes");
  const existing = await new FileAssetRepository(f.db).upsertByPath({
    path: existingPath,
    sizeBytes: 22,
    mtime: nowIso(),
  });
  await new SeriesRepository(f.db).mapFileToEpisodes(existing.id, [existingEpisode]);
  const repId = await new EpisodeRepresentationRepository(f.db).ensureSlot({
    episodeIdentityId: existingEpisode,
    slotKey: "hd",
    rootFolderId: f.rootId,
    monitored: true,
  });
  await new EpisodeRepresentationRepository(f.db).attachFile(repId, existing.id);
  await enterPartial(f, "full");
  const result = await f.runtime.orchestrator.importCompleted(grabId, { allowDestructive: true });
  expect(result.status, JSON.stringify(result)).toBe("imported");
  const mapped = await mappedEpisodes(f);
  for (const episode of [...f.bySeason[1]!, f.bySeason[2]![0]!]) expect(mapped).toContain(episode);
  expect(
    await f.db
      .selectFrom("episode_file_mappings")
      .select("file_asset_id")
      .where("episode_identity_id", "=", existingEpisode)
      .execute()
  ).toEqual([{ file_asset_id: existing.id }]);
  expect(readFileSync(existingPath, "utf8")).toBe("existing episode bytes");
  const operations = await f.db.selectFrom("file_operations").selectAll().execute();
  expect(operations.some((op) => op.kind === "recycle" || op.kind === "unlink")).toBe(false);
});

it("never imports a released adoption, and fences a release that lands before planning", async () => {
  const f = await fixture(PACK_FILES);
  const grabId = await adopt(f);
  await enterPartial(f, "full");
  // the adoption is released while the import is already running: the pre-planning fence refuses
  const orchestrator = f.runtime.orchestrator as unknown as {
    deps: { verifyImportResources?: ((refs: string[]) => Promise<boolean>) | undefined };
  };
  const original = orchestrator.deps.verifyImportResources;
  let released = false;
  orchestrator.deps.verifyImportResources = async (refs) => {
    if (!released) {
      released = true;
      await f.db
        .updateTable("grabs")
        .set({ status: "abandoned" })
        .where("id", "=", grabId)
        .execute();
    }
    return original ? original(refs) : true;
  };
  const fenced = await f.runtime.orchestrator.importCompleted(grabId, { allowDestructive: false });
  orchestrator.deps.verifyImportResources = original;
  expect(released).toBe(true);
  expect(fenced.status).toBe("failed");
  expect(fenced.reason).toMatch(/abandoned or released before planning/);
  // a grab already abandoned never starts importing
  const again = await f.runtime.orchestrator.importCompleted(grabId, { allowDestructive: false });
  expect(again.reason).toMatch(/abandoned or released; nothing is imported/);
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  expect(await mappedEpisodes(f)).toEqual([]);
});

it("refuses the whole adopted pack when a file maps outside the pin", async () => {
  const f = await fixture([...PACK_FILES, "Packshow.S03E01.1080p.WEB-DL.mkv"]);
  const grabId = await adopt(f);
  await enterPartial(f);
  const result = await importUnderPartial(f, grabId);
  expect(result.status).not.toBe("imported");
  expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  expect(await mappedEpisodes(f)).toEqual([]);
});

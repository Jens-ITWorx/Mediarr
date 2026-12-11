import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { AdapterRegistry, ClientRouter } from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { AcquisitionOrchestrator } from "./orchestrator.js";
import { ADOPTION_PACK_PIN_MODE, adoptionPackPinPlan } from "./adoption-pack-pin.js";

/** Ledger #219 — import gating for an adopted season pack (its reviewed pin + Partial scope). */
let dbCtx: TestDbContext;
let tmp: string;

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-adopted-pack-"));
  dbCtx = await createSqliteTestDb();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("download_clients")
    .values({
      id: "c1",
      name: "donor",
      kind: "fake",
      enabled: 1,
      priority: 0,
      host: "localhost",
      port: 1,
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
  await fsp.mkdir(path.join(tmp, "downloads"), { recursive: true });
});

afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function orchestrator(allowed?: (refs: string[]) => Promise<boolean>) {
  const db = dbCtx.handle.db;
  const scripted: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] },
        tvSearch: { available: true, params: ["q"] },
        movieSearch: { available: true, params: ["q"] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: false, params: [] },
        categories: [5000],
      };
    },
    async search() {
      return [];
    },
  };
  return new AcquisitionOrchestrator({
    db,
    acquisitionCapability: async () => mintTestCapability("ACQUISITION", "test.dispatch", "normal"),
    filesystemWriteCapability: async () =>
      mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal"),
    planner: new SearchPlanner(db, () => scripted),
    clientRouter: new ClientRouter(db, new AdapterRegistry()),
    events: new EventLog(db),
    resolveDownloadOutputPath: async (_clientId, reportedPath) => ({
      path: reportedPath,
      root: path.join(tmp, "downloads"),
    }),
    libraryRoots: {
      movie: path.join(tmp, "library", "movies"),
      series: path.join(tmp, "library", "tv"),
    },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    recycleBin: testRecycler(new RecycleBin(db, path.join(tmp, "recycle"))),
    ...(allowed
      ? {
          allowsAdoptedPack: async (resourceRef: string, pinned: string[]) =>
            resourceRef.startsWith("season") && (await allowed(pinned)),
        }
      : {}),
  });
}

async function adoptedPack(options: { pin: "reviewed" | "none"; files: string[] }) {
  const db = dbCtx.handle.db;
  const rootId = await new RootFolderRepository(db).create({
    domain: "series",
    path: path.join(tmp, "library", "tv"),
    label: "TV",
  });
  await new RepresentationProfileRepository(db).create({
    name: "Single",
    domain: "series",
    isDefault: true,
    slots: [
      {
        key: "1080p",
        label: "1080p",
        qualityProfileId: null,
        rootFolderId: rootId,
        clientTag: null,
        required: true,
      },
    ],
  });
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Pin Show", year: 2024 });
  await series.addSeason(seriesId, 1);
  const episodes = [];
  for (const number of [1, 2, 3])
    episodes.push(
      await series.addEpisode(seriesId, {
        seasonNumber: 1,
        episodeNumber: number,
        title: `Episode ${number}`,
      })
    );
  const reviewed = [`episode:${episodes[0]}`, `episode:${episodes[1]}`];
  const outDir = path.join(tmp, "downloads", "Pin.Show.S01.1080p.WEB-DL-GRP");
  await fsp.mkdir(outDir, { recursive: true });
  for (const file of options.files) await fsp.writeFile(path.join(outDir, file), "x".repeat(2000));
  const grabId = randomUUID();
  const now = nowIso();
  const resourceRef = `season:${seriesId}:1`;
  await db
    .insertInto("grabs")
    .values({
      id: grabId,
      release_title: "Pin.Show.S01.1080p.WEB-DL-GRP",
      resource_ref: resourceRef,
      indexer_id: null,
      download_client_id: "c1",
      external_client_job_id: "DONOR-PACK",
      status: "completed",
      grabbed_at: now,
      completed_at: now,
      import_plan_id: null,
      correlation_id: `adoption-batch-item:${grabId}`,
      stall_strikes: 0,
      last_progress: 1,
      last_progress_at: now,
      failure_reason: null,
      output_path: outDir,
      representation_slot: "1080p",
      representation_slot_key: "1080p",
      representation_slot_id: null,
      idempotency_key: `adoption-batch:${grabId}`,
    })
    .execute();
  await db
    .insertInto("seed_contracts")
    .values({
      id: randomUUID(),
      grab_id: grabId,
      min_ratio: null,
      min_seed_time_seconds: null,
      pack_min_seed_time_seconds: null,
      source: "migration-adoption",
      created_at: now,
      satisfied_at: null,
    })
    .execute();
  if (options.pin === "reviewed") {
    const pin = adoptionPackPinPlan(grabId, resourceRef, "1080p", reviewed);
    await db
      .insertInto("migration_reports")
      .values({
        id: randomUUID(),
        source_app: "mediarr",
        source_version: "download-adoption-v1",
        source_location: `grab:${grabId}`,
        mode: ADOPTION_PACK_PIN_MODE,
        plan: JSON.stringify(pin.plan),
        result: null,
        created_at: now,
        plan_hash: pin.planHash,
      })
      .execute();
  }
  return { grabId, reviewed: [...reviewed].sort(), outDir };
}

const files = ["Pin.Show.S01E01.1080p.WEB-DL.mkv", "Pin.Show.S01E02.1080p.WEB-DL.mkv"];

describe("adopted season pack import gating", () => {
  it("refuses an adopted pack without a recorded reviewed pin", async () => {
    const { grabId } = await adoptedPack({ pin: "none", files });
    const result = await orchestrator(async () => true).importCompleted(grabId);
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/packs require separate review/);
    expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it.each([
    ["denies", async () => false],
    ["is not wired", undefined],
  ] as const)("refuses an adopted pack when the Partial check %s", async (_label, allowed) => {
    const { grabId } = await adoptedPack({ pin: "reviewed", files });
    const result = await orchestrator(allowed).importCompleted(grabId);
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/only under Partial/);
    expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("imports exactly the reviewed episodes when Partial confirms the whole pin", async () => {
    const { grabId, reviewed, outDir } = await adoptedPack({ pin: "reviewed", files });
    const seen: string[][] = [];
    const result = await orchestrator(async (refs) => {
      seen.push(refs);
      return true;
    }).importCompleted(grabId);
    expect(result.status).toBe("imported");
    expect(result.importedFiles).toHaveLength(2);
    expect(seen).toEqual([reviewed]);
    // adopted sources are held (donor seeding obligations are unknown)
    for (const file of files) await expect(fsp.stat(path.join(outDir, file))).resolves.toBeTruthy();
  });

  it("fails closed when the payload carries an episode outside the reviewed pin", async () => {
    const { grabId } = await adoptedPack({
      pin: "reviewed",
      files: [...files, "Pin.Show.S01E03.1080p.WEB-DL.mkv"],
    });
    const result = await orchestrator(async () => true).importCompleted(grabId);
    expect(result.status).toBe("failed");
    expect(result.reason).toMatch(/does not match its exact reviewed resource/);
    expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("treats a released adoption hold as adopted (fail closed) and never imports an abandoned grab", async () => {
    const { grabId } = await adoptedPack({ pin: "none", files });
    await dbCtx.handle.db
      .updateTable("seed_contracts")
      .set({ source: "migration-adoption-released" })
      .where("grab_id", "=", grabId)
      .execute();
    const released = await orchestrator(async () => true).importCompleted(grabId);
    expect(released.status).toBe("failed");
    expect(released.reason).toMatch(/packs require separate review/);
    await dbCtx.handle.db
      .updateTable("grabs")
      .set({ status: "abandoned" })
      .where("id", "=", grabId)
      .execute();
    const abandoned = await orchestrator(async () => true).importCompleted(grabId);
    expect(abandoned.reason).toMatch(/abandoned or released/);
    expect(await dbCtx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });
});

import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { MovieRepository } from "@mediarr/domain";
import {
  capabilityTable,
  AdapterRegistry,
  ClientRouter,
  infohashFromTorrentFile,
  type ClientJob,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { AcquisitionOrchestrator } from "./orchestrator.js";
import { mintTestCapability } from "@mediarr/effects/testing";

/**
 * V4-A1 (Deluge-specific crash recovery) — the orchestrator must persist a DETERMINISTIC infohash on
 * the grab BEFORE it dispatches, computed from the fetched .torrent bytes even when the indexer gave no
 * hash. Then a crash DURING add() leaves a row the poller can reconcile by that id (adopt-or-prove-
 * absent) instead of an unprovable-absence stall. Here the adapter throws a transport error (a lost
 * response), so the grab never advances to `sent` and we can assert the durable pre-computed id survived.
 */

/** Minimal valid single-file .torrent + its v1 infohash. */
function buildTorrent(name = "mediarr-a1.bin"): { bytes: Buffer; infohash: string } {
  const bstr = (s: string): string => `${s.length}:${s}`;
  const infoDict = Buffer.concat([
    Buffer.from(
      `d${bstr("length")}i16384e${bstr("name")}${bstr(name)}${bstr("piece length")}i16384e${bstr("pieces")}20:`
    ),
    Buffer.alloc(20, 7),
    Buffer.from("e"),
  ]);
  const bytes = Buffer.concat([
    Buffer.from(`d${bstr("announce")}${bstr("http://t.invalid/a")}${bstr("info")}`),
    infoDict,
    Buffer.from("e"),
  ]);
  return { bytes, infohash: createHash("sha1").update(infoDict).digest("hex") };
}

let dbCtx: TestDbContext;
let tmp: string;
let torrent: { bytes: Buffer; infohash: string };

class ThrowingAdapter implements DownloadClientAdapter {
  readonly kind = "fake";
  readonly capabilities = capabilityTable("torrent", {
    supportsPause: true,
    supportsRemove: true,
    reportsOutputPath: true,
    supportsSeedingState: true,
    supportsAddPaused: true,
  });
  async testConnection() {
    return { ok: true };
  }
  async add(): Promise<{ externalId: string | null }> {
    // a transport error AFTER the request may have reached the client — a lost response, NOT a rejection
    throw new Error("ECONNRESET mid-add");
  }
  async getJobs(): Promise<ClientJob[]> {
    return [];
  }
}

const POLICY: DecisionPolicy = {
  profileId: "p1",
  allowedQualities: ["Bluray-1080p", "WEBDL-1080p"],
  cutoff: "WEBDL-1080p",
  upgradesAllowed: true,
  minFormatScore: 0,
  cutoffFormatScore: null,
  formatScores: {},
  sizeLimits: {},
  minimumSeeders: 1,
  delay: {
    preferredProtocol: "either",
    torrentDelayMinutes: 0,
    usenetDelayMinutes: 0,
    bypassAboveFormatScore: null,
  },
  formats: [],
};

beforeEach(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-a1-"));
  dbCtx = await createSqliteTestDb();
  torrent = buildTorrent();
});

afterEach(async () => {
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

type FetchReleaseFile = NonNullable<
  ConstructorParameters<typeof AcquisitionOrchestrator>[0]["fetchReleaseFile"]
>;

async function runAcquire(adapter: DownloadClientAdapter, fetchReleaseFile: FetchReleaseFile) {
  const db = dbCtx.handle.db;
  const indexerId = randomUUID();
  const ix: IndexersTable = {
    id: indexerId,
    name: "Idx",
    protocol: "torznab",
    enabled: 1,
    priority: 0,
    url: "http://x/api",
    api_key: null,
    categories: "[]",
    definition_id: null,
    settings: "{}",
    request_delay_ms: null,
    rate_limit_per_hour: null,
    query_limit_per_day: null,
    grab_limit_per_day: null,
    minimum_seeders: null,
    seed_ratio: null,
    seed_time_minutes: null,
    pack_seed_time_minutes: null,
    proxy: null,
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  await db.insertInto("indexers").values(ix).execute();
  // a torrent release with NO indexer-provided infohash, but a downloadUrl we can fetch bytes from
  const rel: RawRelease = {
    indexerId,
    indexerName: "Idx",
    title: "Dune.2021.1080p.BluRay.x264-GRP",
    guid: randomUUID(),
    downloadUrl: "https://idx.example/dune.torrent",
    magnetUrl: null,
    infohash: null,
    sizeBytes: 8 * 1024 ** 3,
    publishDate: new Date(Date.now() - 86_400_000).toISOString(),
    seeders: 100,
    leechers: 3,
    categories: [2000],
    flags: [],
  };
  const scripted: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] },
        tvSearch: { available: false, params: [] },
        movieSearch: { available: true, params: ["q"] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: false, params: [] },
        categories: [2000],
      };
    },
    async search() {
      return [rel];
    },
  };
  const planner = new SearchPlanner(db, () => scripted);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const router = new ClientRouter(db, registry);
  await db
    .insertInto("download_clients")
    .values({
      id: "c1",
      name: "fake",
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
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  const movieId = await new MovieRepository(db).create({
    title: "Dune",
    year: 2021,
    status: "released",
  });

  const orch = new AcquisitionOrchestrator({
    db,
    acquisitionCapability: async () => mintTestCapability("ACQUISITION", "test.dispatch", "normal"),
    filesystemWriteCapability: async () =>
      mintTestCapability("FILESYSTEM_WRITE", "test.import", "normal"),
    planner,
    clientRouter: router,
    events: new EventLog(db),
    resolveDownloadOutputPath: async (_clientId, reportedPath) => ({
      path: reportedPath,
      root: path.join(tmp, "downloads"),
    }),
    libraryRoots: { movie: path.join(tmp, "movies"), series: path.join(tmp, "tv") },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
    recycleBin: testRecycler(new RecycleBin(db, path.join(tmp, "recycle"))),
    fetchReleaseFile,
  });

  await orch.acquire(`movie:${movieId}`, POLICY, { trigger: "auto" });
  return db;
}

class CountingAdapter extends ThrowingAdapter {
  adds = 0;
  override async add(): Promise<{ externalId: string | null }> {
    this.adds++;
    return { externalId: null };
  }
}

describe("V4-A1 deterministic infohash pre-computation", () => {
  it("rejects a grab the indexer refused during prefetch without handing the URL to the client", async () => {
    const adapter = new CountingAdapter();
    const db = await runAcquire(adapter, async () => ({
      rejected: "The indexer refused the release download (HTTP 429); no torrent was added.",
    }));
    const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    expect(grab.status).toBe("failed");
    expect(grab.failure_reason).toBe(
      "client_rejected: The indexer refused the release download (HTTP 429); no torrent was added."
    );
    expect(adapter.adds).toBe(0);
  });

  it("still hands the URL to the client when the prefetch itself could not connect", async () => {
    const adapter = new CountingAdapter();
    const db = await runAcquire(adapter, async () => {
      throw new Error("ECONNREFUSED");
    });
    expect(adapter.adds).toBe(1);
    expect((await db.selectFrom("grabs").select("status").executeTakeFirstOrThrow()).status).toBe(
      "sent"
    );
  });

  it("persists the computed infohash as the grab's external id when the indexer provided none", async () => {
    const db = await runAcquire(new ThrowingAdapter(), async () => new Uint8Array(torrent.bytes));

    const grab = await db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
    // the add() threw a transport error → dispatch_unknown, but the DURABLE id was already persisted…
    expect(grab.status).toBe("dispatch_unknown");
    // …and it equals the deterministic infohash of the fetched torrent — so a poll can adopt/prove-absent
    expect(grab.external_client_job_id).toBe(torrent.infohash);
    expect(grab.external_client_job_id).toBe(infohashFromTorrentFile(torrent.bytes));
  });
});

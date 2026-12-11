import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { AcquisitionOrchestrator, AcquisitionDelays } from "@mediarr/acquisition";
import {
  AdapterRegistry,
  ClientRouter,
  capabilityTable,
  type DownloadClientAdapter,
  type ClientJob,
} from "@mediarr/download-clients";
import { SearchPlanner, type IndexerClient, type RawRelease } from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { RecycleBin } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { ensureDefaultPolicies, loadDefaultPolicy, loadPolicyById } from "./services/policy.js";
import { resumeAcquisitionDelays } from "./services/acquisition-delays.js";
import { endAcquisitionHold, heldAcquisitionsFor, listHeldAcquisitions } from "./services/acquisitionHolds.js";

let ctx: TestDbContext;
let releases: RawRelease[];
let searches: number;
let allowed: boolean;
let fetched: number;
let revokeDuringFetch: boolean;
let adapter: LocalAdapter;
const past = "2020-01-01T00:00:00.000Z";

class LocalAdapter implements DownloadClientAdapter {
  readonly kind = "delay-fixture";
  readonly capabilities = capabilityTable("torrent", {});
  titles: string[] = [];
  async testConnection() {
    return { ok: true };
  }
  async add(_cap: unknown, _config: unknown, input: { releaseTitle?: string }) {
    this.titles.push(input.releaseTitle ?? "");
    return { externalId: randomUUID() };
  }
  async getJobs(): Promise<ClientJob[]> {
    return [];
  }
}

function release(title: string, publishDate = past): RawRelease {
  return {
    indexerId: "fixture-indexer",
    indexerName: "Fixture",
    title,
    guid: randomUUID(),
    downloadUrl: "https://fixture.invalid/release.torrent",
    magnetUrl: null,
    infohash: randomUUID().replaceAll("-", "").padEnd(40, "0"),
    sizeBytes: 4 * 1024 ** 3,
    publishDate,
    seeders: 100,
    leechers: 0,
    categories: [2000],
    flags: [],
    protocol: "torrent",
  };
}

function freshOrchestrator() {
  const db = ctx.handle.db;
  const client: IndexerClient = {
    async fetchCapabilities() {
      return {
        search: { available: true, params: ["q"] },
        movieSearch: { available: true, params: ["q"] },
        tvSearch: { available: false, params: [] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: false, params: [] },
        categories: [2000],
      };
    },
    async search() {
      searches++;
      return releases;
    },
  };
  const registry = new AdapterRegistry();
  registry.register(adapter);
  return new AcquisitionOrchestrator({
    db,
    planner: new SearchPlanner(db, () => client),
    clientRouter: new ClientRouter(db, registry),
    events: new EventLog(db),
    loadPolicyForProfile: (id, tx) => loadPolicyById(tx ?? db, id),
    acquisitionCapability: async () =>
      mintTestCapability("ACQUISITION", "fixture.dispatch", "normal"),
    filesystemWriteCapability: async () => {
      throw new Error("No filesystem effects in delay tests");
    },
    resolveDownloadOutputPath: async () => {
      throw new Error("No imports in delay tests");
    },
    libraryRoots: { movie: "/unused/movies", series: "/unused/series" },
    importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    recycleBin: testRecycler(new RecycleBin(db, "/unused/recycle")),
    fetchReleaseFile: async () => {
      fetched++;
      if (revokeDuringFetch) allowed = false;
      return new Uint8Array();
    },
  });
}

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  searches = 0;
  fetched = 0;
  allowed = true;
  revokeDuringFetch = false;
  adapter = new LocalAdapter();
  const db = ctx.handle.db;
  await ensureDefaultPolicies(db);
  await db
    .insertInto("indexers")
    .values({
      id: "fixture-indexer",
      name: "Fixture",
      protocol: "torznab",
      enabled: 1,
      priority: 0,
      url: "https://fixture.invalid/api",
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
    })
    .execute();
  await db
    .insertInto("download_clients")
    .values({
      id: "fixture-client",
      name: "Fixture",
      kind: adapter.kind,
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
      settings: "{}",
      created_at: nowIso(),
      updated_at: nowIso(),
    })
    .execute();
  await new MovieRepository(db).create({ title: "Dune", year: 2021, status: "released" });
  releases = [release("Dune.2021.1080p.BluRay.x264-ORIGINAL", new Date().toISOString())];
  const policy = await loadDefaultPolicy(db);
  const first = await freshOrchestrator().rssSyncOnce(
    {
      ...policy,
      delay: { ...policy.delay, torrentDelayMinutes: 60 },
    },
    { feedCatchup: true }
  );
  expect(first.grabbed).toBe(0);
  expect(await db.selectFrom("acquisition_delays").selectAll().execute()).toHaveLength(1);
  expect(await db.selectFrom("feed_seen").selectAll().execute()).toHaveLength(1);
  await db.updateTable("acquisition_delays").set({ next_at: past }).execute();
  releases = [release("Dune.2021.1080p.BluRay.x265-FRESH")];
});
afterEach(async () => {
  await ctx.cleanup();
});

it("ST041: Grab now ends a delay hold and the normal resume path grabs; never while suppressed", async () => {
  const db = ctx.handle.db;
  await db.updateTable("delay_profiles").set({ torrent_delay_minutes: 60 }).execute();
  releases = [release("Dune.2021.1080p.BluRay.x265-FRESH", new Date().toISOString())];
  await resumeAcquisitionDelays(db, freshOrchestrator(), async () => allowed);
  expect(adapter.titles).toEqual([]);
  const row = await db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow();
  expect(row.state).toBe("pending");
  expect(row.reason).toMatch(/delay window/);
  const movie = await db.selectFrom("movies").select("identity_id").executeTakeFirstOrThrow();
  const [held] = await heldAcquisitionsFor(db, { movieId: movie.identity_id });
  expect(held).toMatchObject({ id: row.id, kind: "delay", canGrabNow: true, label: "Dune (2021)" });
  expect((await listHeldAcquisitions(db, { adult: false })).map((hold) => hold.id)).toEqual([row.id]);

  const ended = await endAcquisitionHold(db, row.id, "admin-1");
  expect(ended.ended).toBe(true);
  expect(await endAcquisitionHold(db, row.id, "admin-1")).toEqual({ ended: false, reason: "already_ended" });
  const marked = await db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow();
  expect(marked).toMatchObject({ hold_ended_by: "admin-1", state: "pending" });

  // Observe/deny-all: the ended hold waits; nothing is searched or grabbed
  allowed = false;
  await resumeAcquisitionDelays(db, freshOrchestrator(), async () => allowed);
  expect(adapter.titles).toEqual([]);
  await db.updateTable("acquisition_delays").set({ next_at: past }).execute();
  allowed = true;
  await resumeAcquisitionDelays(db, freshOrchestrator(), async () => allowed);
  expect(adapter.titles).toEqual(["Dune.2021.1080p.BluRay.x265-FRESH"]);
  expect(
    (await db.selectFrom("acquisition_delays").select("state").executeTakeFirstOrThrow()).state
  ).toBe("completed");
  const snapshot = await db
    .selectFrom("decision_snapshots")
    .select("policy")
    .orderBy("decided_at", "desc")
    .executeTakeFirstOrThrow();
  expect(JSON.parse(snapshot.policy!)).toMatchObject({ delayHoldEndedByOperator: true });
});

it("ST041: only a pending delay-profile hold on a video target can be ended", async () => {
  const db = ctx.handle.db;
  const row = await db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow();
  await db.updateTable("acquisition_delays").set({ reason: "indexer budget pacing" }).execute();
  expect(await endAcquisitionHold(db, row.id, "a")).toEqual({ ended: false, reason: "not_a_delay" });
  await db.updateTable("acquisition_delays").set({ state: "running", reason: "delay window active" }).execute();
  expect(await endAcquisitionHold(db, row.id, "a")).toEqual({ ended: false, reason: "not_pending" });
  expect(await endAcquisitionHold(db, "missing", "a")).toEqual({ ended: false, reason: "not_found" });
});

it("resumes acknowledged RSS through reconstructed real service and planner with one fresh dispatch", async () => {
  await resumeAcquisitionDelays(ctx.handle.db, freshOrchestrator(), async () => allowed);
  expect(adapter.titles).toEqual(["Dune.2021.1080p.BluRay.x265-FRESH"]);
  expect(
    (await ctx.handle.db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow())
      .state
  ).toBe("completed");
  await resumeAcquisitionDelays(ctx.handle.db, freshOrchestrator(), async () => allowed);
  expect(adapter.titles).toHaveLength(1);
});

it("recovers dispatch before ledger settlement without selecting a different fresh candidate", async () => {
  const db = ctx.handle.db;
  await resumeAcquisitionDelays(db, freshOrchestrator(), async () => allowed);
  expect(adapter.titles).toHaveLength(1);
  // Reconstruct the durable state left by process death after dispatch but before ledger settlement.
  await db
    .updateTable("acquisition_delays")
    .set({ state: "running", lease_until: past, next_at: past })
    .execute();
  releases = [release("Dune.2021.2160p.BluRay.x265-DIFFERENT")];
  const before = searches;
  await resumeAcquisitionDelays(db, freshOrchestrator(), async () => allowed);
  expect(searches).toBe(before);
  expect(adapter.titles).toHaveLength(1);
  expect(await db.selectFrom("grabs").selectAll().execute()).toHaveLength(1);
  expect(
    (await db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow()).reason
  ).toContain("existing acquisition");
});

it("revocation during release-file fetch prevents dispatch after the initial beforeGrab passed", async () => {
  revokeDuringFetch = true;
  await resumeAcquisitionDelays(ctx.handle.db, freshOrchestrator(), async () => allowed);
  expect(fetched).toBe(1);
  expect(allowed).toBe(false);
  expect(adapter.titles).toHaveLength(0);
  const grab = await ctx.handle.db.selectFrom("grabs").selectAll().executeTakeFirstOrThrow();
  expect(grab.status).toBe("abandoned");
  expect(grab.failure_reason).toContain("authority changed");
  expect(
    (await ctx.handle.db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow())
      .state
  ).toBe("pending");
});

it.each(["default", "1080p"])(
  "delayed %s RSS intent refuses existing placement drift before dispatch",
  async (key) => {
    const db = ctx.handle.db;
    await db.deleteFrom("acquisition_delays").execute();
    const storedMovie = await db
      .selectFrom("movies")
      .select("identity_id")
      .executeTakeFirstOrThrow();
    const movie = (await new MovieRepository(db).get(storedMovie.identity_id))!;
    const rootId = await new RootFolderRepository(db).create({
      domain: "movie",
      path: "/unused/configured",
      label: "Fixture",
    });
    const policy = await loadDefaultPolicy(db);
    const profileId = await new RepresentationProfileRepository(db).create({
      name: "Delayed fixture",
      domain: "movie",
      slots: [
        {
          key,
          label: key,
          clientTag: key === "default" ? null : "hd",
          qualityProfileId: policy.profileId,
          rootFolderId: rootId,
          required: true,
        },
      ],
    });
    await db
      .updateTable("movies")
      .set({ representation_profile_id: profileId })
      .where("identity_id", "=", movie.identityId)
      .execute();
    const edition = (await new MovieRepository(db).get(movie.identityId))!.editions[0]!;
    const repId = await new MovieRepresentationRepository(db).ensureSlot({
      editionId: edition.id,
      slotKey: key,
      qualityProfileId: policy.profileId,
      rootFolderId: rootId,
    });
    await new AcquisitionDelays(db).defer(
      {
        resourceRef: `movie:${movie.identityId}`,
        representationSlotKey: key,
        representationTag: key === "default" ? "default" : "hd",
      },
      policy,
      past,
      "delayed-setup-fixture"
    );
    // A read-only RSS selector can retain a key before any durable row is pinned.
    await db
      .updateTable("movie_representations")
      .set({ root_folder_id: null })
      .where("id", "=", repId)
      .execute();
    const before = await db.selectFrom("movie_representations").selectAll().execute();
    await resumeAcquisitionDelays(db, freshOrchestrator(), async () => allowed);
    expect(adapter.titles).toEqual([]);
    expect(await db.selectFrom("grabs").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("movie_representations").selectAll().execute()).toEqual(before);
  }
);

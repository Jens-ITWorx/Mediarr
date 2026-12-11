import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { nowIso, sql, type Db, type IndexersTable } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  AudiobookRepository,
  readAudiobookAcquisitionMaterial,
  type AudiobookDesiredAssignmentDescriptor,
} from "@mediarr/audiobooks";
import {
  AdapterRegistry,
  ClientRouter,
  capabilityTable,
  type DownloadClientAdapter,
} from "@mediarr/download-clients";
import {
  ReleaseDeduper,
  SearchPlanner,
  type IndexerClient,
  type RawRelease,
} from "@mediarr/indexers";
import { EventLog } from "@mediarr/jobs";
import { mintTestCapability } from "@mediarr/effects/testing";
import {
  DecisionEngine,
  createAudiobookDomainMatcher,
  type DecisionPolicy,
} from "@mediarr/release-engine";
import { AcquisitionOrchestrator } from "./index.js";

describe.each(await testDialects())("Audiobook acquisition [$name]", ({ create, name }) => {
  let ctx: TestDbContext, db: Db, ref: string;
  let orchestrator: AcquisitionOrchestrator,
    row: IndexersTable,
    release: RawRelease,
    policy: DecisionPolicy;
  let dispatch: Mock<DownloadClientAdapter["add"]>, searches: number;
  let contextLibraryRoot: string;
  let desiredAssignment: AudiobookDesiredAssignmentDescriptor | undefined;
  let desiredApproved: boolean, desiredChecks: number;
  let fetchBoundary: (() => Promise<void>) | undefined,
    dispatchBoundary: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    searches = 0;
    contextLibraryRoot = path.resolve("fixture-audio-library");
    desiredAssignment = undefined;
    desiredApproved = false;
    desiredChecks = 0;
    fetchBoundary = undefined;
    dispatchBoundary = undefined;
    const repo = new AudiobookRepository(db);
    const author = await repo.findOrCreateAuthor({ name: "Fixture Author" });
    const work = await repo.findOrCreateWork(author, { title: "Fixture Audio" });
    const edition = await repo.createEdition({ workIdentityId: work });
    ref = `audiobook-edition:${edition}`;
    const stamp = nowIso(),
      profileId = randomUUID();
    policy = {
      profileId,
      allowedQualities: [],
      cutoff: "WEBDL-1080p",
      upgradesAllowed: true,
      minFormatScore: 0,
      cutoffFormatScore: null,
      formatScores: {},
      sizeLimits: {},
      minimumSeeders: 1,
      formats: [],
      delay: {
        preferredProtocol: "either",
        torrentDelayMinutes: 0,
        usenetDelayMinutes: 0,
        bypassAboveFormatScore: null,
      },
      audioPolicy: { version: 1, target: { version: 1, tier: "lossy", codec: "aac" } },
    };
    await db
      .insertInto("quality_profiles")
      .values({
        id: profileId,
        name: "Audio acquisition profile",
        items: "[]",
        cutoff: "WEBDL-1080p",
        upgrades_allowed: 1,
        quality_groups: null,
        min_format_score: 0,
        cutoff_format_score: null,
        format_scores: "{}",
        size_limits: "{}",
        audio_policy: JSON.stringify(policy.audioPolicy),
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    row = {
      id: randomUUID(),
      name: "Fixture indexer",
      protocol: "torznab",
      enabled: 1,
      priority: 0,
      url: "https://fixture.invalid",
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
      created_at: stamp,
      updated_at: stamp,
    };
    await db.insertInto("indexers").values(row).execute();
    release = {
      indexerId: row.id,
      indexerName: row.name,
      title: "Fixture Author - Fixture Audio AAC",
      guid: randomUUID(),
      downloadUrl: "https://fixture.invalid/audio.torrent",
      magnetUrl: null,
      infohash: "a".repeat(40),
      sizeBytes: 12345678,
      publishDate: stamp,
      seeders: 20,
      leechers: 0,
      protocol: "torrent",
      categories: [3030],
      flags: [],
    };
    const client: IndexerClient = {
      fetchCapabilities: async () => ({
        search: { available: true, params: ["q"] },
        tvSearch: { available: false, params: [] },
        movieSearch: { available: false, params: [] },
        musicSearch: { available: false, params: [] },
        bookSearch: { available: true, params: ["q"] },
        categories: [3030],
      }),
      search: async () => {
        searches++;
        return [release];
      },
    };
    dispatch = vi.fn<DownloadClientAdapter["add"]>(async () => ({
      externalId: "fixture-audio-download",
    }));
    const adapter: DownloadClientAdapter = {
      kind: "audio-fixture",
      capabilities: capabilityTable("torrent"),
      testConnection: async () => ({ ok: true }),
      add: dispatch,
      getJobs: async () => [],
    };
    const registry = new AdapterRegistry();
    registry.register(adapter);
    await db
      .insertInto("download_clients")
      .values({
        id: "client",
        name: "Audio client",
        kind: adapter.kind,
        enabled: 1,
        priority: 0,
        host: null,
        port: null,
        use_ssl: 0,
        url_base: null,
        username: null,
        password: null,
        api_key: null,
        category: null,
        settings: "{}",
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    orchestrator = new AcquisitionOrchestrator({
      db,
      planner: new SearchPlanner(db, () => client),
      clientRouter: new ClientRouter(db, registry),
      events: new EventLog(db),
      resolveAudiobookIntent: async (trx, resource) => {
        const material = await readAudiobookAcquisitionMaterial(
          trx,
          resource.slice("audiobook-edition:".length)
        );
        return {
          ...material,
          policy,
          fingerprint: createHash("sha256")
            .update(JSON.stringify({ material, policy }))
            .digest("hex"),
          libraryRoot: contextLibraryRoot,
          ...(desiredAssignment ? { desiredAssignment } : {}),
          target: { resourceRef: resource, domain: "audiobook", title: "Fixture Audio" },
          intent: {
            domain: "audiobook",
            granularity: "item",
            title: "Fixture Author Fixture Audio",
          },
          matcher: createAudiobookDomainMatcher(() => ({ ok: true })),
        };
      },
      verifyAudiobookDesiredScope: async (trx, original) => {
        expect(trx.isTransaction).toBe(true);
        expect(original.version).toBe(2);
        desiredChecks++;
        return desiredApproved;
      },
      audiobookImportMetadataCapability: async () => mintTestCapability("DB_MUTATE"),
      fetchReleaseFile: async () => {
        await fetchBoundary?.();
        return new Uint8Array();
      },
      acquisitionCapability: async () => {
        await dispatchBoundary?.();
        return mintTestCapability("ACQUISITION");
      },
      filesystemWriteCapability: async () => null,
      resolveDownloadOutputPath: async () => null,
      libraryRoots: {
        movie: "/unused",
        series: "/unused",
        audiobook: path.resolve("fixture-audio-library"),
      },
      importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.cleanup();
  });
  const acquire = () =>
    orchestrator.acquireAudiobook(ref, { manual: true, authorize: async () => {} });
  const durable = async () => ({
    grabs: await db.selectFrom("grabs").selectAll().execute(),
    intents: await db.selectFrom("audiobook_acquisition_intents").selectAll().execute(),
  });

  it("acquires through the shared planner/client with one original intent and idempotent repeated selection", async () => {
    const first = await acquire();
    expect(first.grabbed, first.reason ?? "").toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const retained = await durable();
    expect(retained.grabs).toHaveLength(1);
    expect(retained.intents).toHaveLength(1);
    expect(retained.intents[0]).toMatchObject({
      grab_id: first.grabId,
      edition_identity_id: ref.split(":")[1],
      status: "pending",
      plan_id: null,
    });
    expect(JSON.parse(retained.intents[0]!.payload)).toMatchObject({
      manual: true,
      audioTarget: policy.audioPolicy!.target,
      libraryRoot: path.resolve("fixture-audio-library"),
    });
    const repeated = await acquire();
    expect(repeated.grabId).toBe(first.grabId);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await durable()).intents).toEqual(retained.intents);
  });
  it("refuses direct generic Audio acquire without issued pre-selection scope", async () => {
    expect((await orchestrator.acquire(ref, policy)).grabbed).toBe(false);
    expect(searches).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await durable()).toEqual({ grabs: [], intents: [] });
  });
  it("captures and durably admits a V2 selected subroot only through the desired-scope callback", async () => {
    desiredAssignment = {
      sequence: 7,
      assignmentSha256: "b".repeat(64),
      rootAuthoritySha256: "c".repeat(64),
    };
    contextLibraryRoot = path.join(contextLibraryRoot, "selected");
    desiredApproved = true;
    const first = await acquire();
    expect(first.grabbed, first.reason ?? "").toBe(true);
    expect(desiredChecks).toBeGreaterThan(2);
    const records = await durable();
    expect(JSON.parse(records.intents[0]!.payload)).toMatchObject({
      version: 2,
      desiredAssignment,
      libraryRoot: contextLibraryRoot,
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each(["capture", "durable-admission"] as const)(
    "holds V2 desired-scope refusal at %s",
    async (phase) => {
      desiredAssignment = {
        sequence: 7,
        assignmentSha256: "b".repeat(64),
        rootAuthoritySha256: "c".repeat(64),
      };
      desiredApproved = phase === "durable-admission";
      if (phase === "durable-admission")
        fetchBoundary = async () => {
          desiredApproved = false;
        };
      expect((await acquire()).grabbed).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await durable()).toEqual({ grabs: [], intents: [] });
    }
  );
  it("refuses a resolved Audio destination that is not the current registered domain root", async () => {
    contextLibraryRoot = path.resolve("other-audio-library");
    expect((await acquire()).grabbed).toBe(false);
    expect(searches).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await durable()).toEqual({ grabs: [], intents: [] });
  });
  it.each(["material", "policy", "client", "indexer"] as const)(
    "refuses %s drift during release fetch without durable intent or dispatch",
    async (what) => {
      fetchBoundary = async () => {
        if (what === "material")
          await db
            .updateTable("audiobook_editions")
            .set({ publisher: "Changed publisher" })
            .where("identity_id", "=", ref.split(":")[1]!)
            .execute();
        if (what === "policy") policy = { ...policy, minFormatScore: 20 };
        if (what === "client")
          await db
            .updateTable("download_clients")
            .set({ category: "changed-client-scope" })
            .execute();
        if (what === "indexer")
          await db
            .updateTable("indexers")
            .set({ url: "https://changed.fixture.invalid" })
            .execute();
      };
      expect((await acquire()).grabbed).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await durable()).toEqual({ grabs: [], intents: [] });
    }
  );
  it("retains a reconcilable original intent after a lost client acknowledgement and does not dispatch twice", async () => {
    dispatch.mockRejectedValue(new Error("synthetic lost client response"));
    const first = await acquire();
    expect(first.grabbed).toBe(true);
    expect((await durable()).grabs[0]!.status).toBe("dispatch_unknown");
    expect((await acquire()).grabId).toBe(first.grabId);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each(["edition", "profile"] as const)(
    "holds a %s removed during release fetch without throwing or dispatching",
    async (what) => {
      fetchBoundary = async () => {
        if (what === "edition")
          await db
            .deleteFrom("audiobook_editions")
            .where("identity_id", "=", ref.split(":")[1]!)
            .execute();
        else await db.deleteFrom("quality_profiles").where("id", "=", policy.profileId).execute();
      };
      await expect(acquire()).resolves.toMatchObject({ grabbed: false });
      expect(dispatch).not.toHaveBeenCalled();
      expect(await durable()).toEqual({ grabs: [], intents: [] });
    }
  );
  it("refuses changed policy after the external capability grant while retaining reviewable history", async () => {
    dispatchBoundary = async () => {
      policy = { ...policy, minFormatScore: 50 };
    };
    expect((await acquire()).grabbed).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    const retained = await durable();
    expect(retained.grabs).toHaveLength(1);
    expect(retained.intents).toHaveLength(1);
    expect(retained.grabs[0]!.status).toBe("abandoned");
  });
  it("does not create a second active Edition claim when the same source is renamed", async () => {
    expect((await acquire()).grabbed).toBe(true);
    release = {
      ...release,
      title: "Fixture Author - Fixture Audio AAC Different",
      infohash: "b".repeat(40),
      guid: randomUUID(),
    };
    expect((await acquire()).grabbed).toBe(false);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect((await durable()).grabs).toHaveLength(1);
  });

  it("refuses a valid direct grab without the server-issued Audio witness", async () => {
    const deduper = new ReleaseDeduper();
    deduper.add(release);
    const groups = deduper.groups();
    const decision = await new DecisionEngine(db).evaluateCurrent(
      groups,
      { resourceRef: ref, domain: "audiobook", title: "Fixture Audio" },
      policy,
      createAudiobookDomainMatcher(() => ({ ok: true }))
    );
    const selected = decision.candidates.find(
      (candidate) => candidate.accepted && !candidate.pending
    );
    expect(selected).toBeDefined();
    expect(await orchestrator.grab(selected!, groups, ref, [row], randomUUID())).toBeNull();
    expect(dispatch).not.toHaveBeenCalled();
    expect(await durable()).toEqual({ grabs: [], intents: [] });
  });
  it.each(["grabs", "audiobook_acquisition_intents"] as const)(
    "rolls back canonical drift inside actual %s insertion before dispatch",
    async (table) => {
      const edition = ref.split(":")[1]!;
      if (name === "postgres") {
        await sql
          .raw(
            `create function audio_material_drift() returns trigger language plpgsql as $$
        begin
          update audiobook_editions set publisher = 'Changed inside durable insertion' where identity_id = '${edition}';
          return new;
        end;
      $$`
          )
          .execute(db);
        await sql
          .raw(
            `create trigger audio_material_drift before insert on ${table}
        for each row execute function audio_material_drift()`
          )
          .execute(db);
      } else {
        await sql
          .raw(
            `create trigger audio_material_drift before insert on ${table} begin update audiobook_editions set publisher = 'Changed inside durable insertion' where identity_id = '${edition}'; end`
          )
          .execute(db);
      }
      expect((await acquire()).grabbed).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await durable()).toEqual({ grabs: [], intents: [] });
      expect(
        (
          await db
            .selectFrom("audiobook_editions")
            .select("publisher")
            .where("identity_id", "=", edition)
            .executeTakeFirstOrThrow()
        ).publisher
      ).toBeNull();
    }
  );
  it.each(["client", "indexer"] as const)(
    "holds original durable history after %s drift at the dispatch grant",
    async (what) => {
      dispatchBoundary = async () => {
        if (what === "client")
          await db
            .updateTable("download_clients")
            .set({ category: "changed-after-grant" })
            .execute();
        else await db.updateTable("indexers").set({ enabled: 0 }).execute();
      };
      expect((await acquire()).grabbed).toBe(false);
      expect(dispatch).not.toHaveBeenCalled();
      const retained = await durable();
      expect(retained.grabs).toHaveLength(1);
      expect(retained.intents).toHaveLength(1);
      expect(retained.grabs[0]!.status).toBe("abandoned");
    }
  );
  it("never infers a missing child intent from a retained active legacy grab", async () => {
    const original = await acquire();
    expect(original.grabbed).toBe(true);
    await db.deleteFrom("audiobook_acquisition_intents").execute();
    const before = (await durable()).grabs;
    expect((await acquire()).grabbed).toBe(false);
    expect((await durable()).grabs).toEqual(before);
    expect((await durable()).intents).toEqual([]);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])(
    "never reacquires an unresolved dispatch outcome (different release=%s)",
    async (different) => {
      const original = await acquire();
      expect(original.grabbed).toBe(true);
      await db
        .updateTable("grabs")
        .set({ status: "reconciliation_required" })
        .where("id", "=", original.grabId!)
        .execute();
      const before = await durable();
      if (different) {
        release = {
          ...release,
          guid: randomUUID(),
          infohash: "c".repeat(40),
          magnetUrl: `magnet:?xt=urn:btih:${"c".repeat(40)}`,
          title: `${release.title} Alternate`,
        };
      }
      expect((await acquire()).grabbed).toBe(false);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(await durable()).toEqual(before);
    }
  );
  it("reuses the one pending claim while its first external add is still outstanding, without holding SQL", async () => {
    let entered = () => {},
      release = () => {};
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    dispatch.mockImplementation(async () => {
      entered();
      await gate;
      return { externalId: "one-pending-audio-download" };
    });
    const first = acquire();
    try {
      await Promise.race([
        ready,
        first.then(() => {
          throw new Error("Acquire ended before its external client barrier");
        }),
      ]);
      const retained = await durable();
      expect(retained.grabs[0]!.status).toBe("dispatching");
      const second = await acquire();
      expect(second.grabId).toBe(retained.grabs[0]!.id);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect((await durable()).intents).toEqual(retained.intents);
    } finally {
      release();
      await first;
    }
  });
});

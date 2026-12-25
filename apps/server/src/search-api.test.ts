import http from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  FileAssetRepository,
  AcquisitionExclusionRepository,
  MovieRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";
import {
  InteractiveSearchAbortedError,
  InteractiveSearchService,
} from "./services/interactive-search.js";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let baseUrl: string;
let mockIndexer: http.Server;
let mockIndexerUrl: string;
let interstellarRef: string;
let duneRef: string;

beforeAll(async () => {
  // a real Torznab-speaking mock on localhost
  mockIndexer = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.searchParams.has("download")) {
      res
        .writeHead(200, { "content-type": "application/x-bittorrent" })
        .end("test torrent descriptor");
    } else if (url.searchParams.get("t") === "caps") {
      res.writeHead(200).end(`<?xml version="1.0"?><caps>
        <searching><search available="yes" supportedParams="q"/><movie-search available="yes" supportedParams="q,imdbid"/></searching>
        <categories><category id="2000" name="Movies"/></categories></caps>`);
    } else {
      res.writeHead(200).end(`<?xml version="1.0"?>
<rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel>
<item>
  <title>Interstellar.2014.2160p.REMUX-GRP</title>
  <guid>mock-1</guid>
  <link>${mockIndexerUrl}?download=1</link>
  <torznab:attr name="size" value="60000000000"/>
  <torznab:attr name="seeders" value="42"/>
  <torznab:attr name="peers" value="50"/>
  <torznab:attr name="infohash" value="do-not-leak-secret"/>
  <torznab:attr name="infohash" value="do-not-leak-secret"/>
</item>
<item>
    <title>Interstellar.2014.1080p.WEB-DL-GRP2</title>
    <guid>mock-2</guid>
    <link>${mockIndexerUrl}?download=2</link>
    <torznab:attr name="size" value="12000000000"/>
    <torznab:attr name="seeders" value="10"/>
    <torznab:attr name="peers" value="13"/>
</item>
</channel></rss>`);
    }
  });
  await new Promise<void>((r) => mockIndexer.listen(0, "127.0.0.1", r));
  mockIndexerUrl = `http://127.0.0.1:${(mockIndexer.address() as AddressInfo).port}/api`;

  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-searchapi-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 50, appConfig: config });
  await ensureDefaultPolicies(dbCtx.handle.db);
  const movies = new MovieRepository(dbCtx.handle.db);
  interstellarRef = `movie:${await movies.create({ title: "Interstellar", year: 2014, status: "released" })}`;
  duneRef = `movie:${await movies.create({ title: "Dune", year: 2021, status: "released" })}`;
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "none"),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;

  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "search-api-test" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((r) => mockIndexer.close(() => r()));
  rmSync(tmp, { recursive: true, force: true });
});

describe("indexer + search API", () => {
  let indexerId: string;

  it("keeps reviewed pilot acquisition and ordinary acquisition closed during Observe", async () => {
    const body = { resourceRef: interstellarRef, groupKey: "reviewed", attemptId: randomUUID() };
    await runtime.mode.setObserve(true);
    try {
      const ready = await app.inject({
        method: "GET",
        url: `/api/v1/search/captain-pilot?resourceRef=${encodeURIComponent(interstellarRef)}&slot=default`,
        headers: { cookie },
      });
      expect(ready.statusCode, ready.body).toBe(200);
      expect(ready.json()).toEqual({ available: false });
      for (const url of ["/api/v1/search/acquire-candidate", "/api/v1/migration/takeover/acquire-candidate"]) {
        const denied = await app.inject({ method: "POST", url, headers: { cookie }, payload: body });
        expect(denied.statusCode, denied.body).toBe(503);
      }
    } finally {
      await runtime.mode.setObserve(false);
    }
  });

  it("shows pre-provenance snapshots as unknown instead of repeating a guessed transport", async () => {
    const id = randomUUID();
    await dbCtx.handle.db
      .insertInto("decision_snapshots")
      .values({
        id,
        resource_ref: duneRef,
        search_attempt_id: null,
        profile_id: null,
        config_fingerprint: "legacy",
        winner_title: "Legacy",
        decided_at: new Date().toISOString(),
        correlation_id: randomUUID(),
        candidates: JSON.stringify([
          { title: "Legacy", protocol: "usenet", provenance: [{ indexerId: "old" }] },
        ]),
      })
      .execute();
    const response = await app.inject({
      method: "GET",
      url: `/api/v1/decisions?resourceRef=${encodeURIComponent(duneRef)}`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const snapshot = (
      response.json() as { decisions: { id: string; candidates: { protocol: string }[] }[] }
    ).decisions.find((decision) => decision.id === id);
    expect(snapshot?.candidates[0]?.protocol).toBe("unknown");
  });

  it("creates and tests a torznab indexer", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/indexers",
      headers: { cookie },
      payload: { name: "MockNab", protocol: "torznab", url: mockIndexerUrl, apiKey: "k" },
    });
    expect(created.statusCode).toBe(200);
    indexerId = created.json().id;

    const test = await app.inject({
      method: "POST",
      url: `/api/v1/indexers/${indexerId}/test`,
      headers: { cookie },
    });
    expect(test.statusCode).toBe(200);
    expect(test.json().ok).toBe(true);
    expect(test.json().capabilities.movieSearch.params).toContain("imdbid");

    const list = await app.inject({ method: "GET", url: "/api/v1/indexers", headers: { cookie } });
    expect(list.json().indexers[0]).toMatchObject({ name: "MockNab", hasApiKey: true });
    expect(JSON.stringify(list.json())).not.toContain('"k"'); // secret never echoed

    // Successful-import contribution is derived from the grab ledger (last 30 days).
    const now = new Date().toISOString();
    const grab = (status: string, grabbedAt = now) => ({
      id: randomUUID(),
      release_title: `Contribution ${status}`,
      resource_ref: null,
      indexer_id: indexerId,
      download_client_id: null,
      external_client_job_id: null,
      status,
      grabbed_at: grabbedAt,
      completed_at: status === "imported" ? now : null,
      import_plan_id: null,
      correlation_id: randomUUID(),
    });
    await dbCtx.handle.db
      .insertInto("grabs")
      .values([
        grab("imported"),
        grab("imported"),
        grab("failed"),
        grab("imported", new Date(Date.now() - 60 * 86_400_000).toISOString()),
      ] as never)
      .execute();
    const withContribution = (
      await app.inject({ method: "GET", url: "/api/v1/indexers", headers: { cookie } })
    ).json().indexers[0];
    expect(withContribution.contribution).toMatchObject({
      windowDays: 30,
      grabs: 3,
      imported: 2,
      failed: 1,
      lastImportedAt: now,
    });
    await dbCtx.handle.db.deleteFrom("grabs").where("indexer_id", "=", indexerId).execute();

    const watchDir = path.join(tmp, "blackhole-watch");
    const outputDir = path.join(tmp, "blackhole-output");
    mkdirSync(watchDir);
    mkdirSync(outputDir);
    const client = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients",
      headers: { cookie },
      payload: {
        name: "Test Blackhole",
        kind: "blackhole",
        enabled: true,
        priority: 0,
        settings: { watchDir, outputDir },
      },
    });
    expect(client.statusCode).toBe(201);
  });

  it("no longer serves the raw federated search stream (D1)", async () => {
    const res = await fetch(
      `${baseUrl}/api/v1/search/stream?domain=movie&title=Interstellar&year=2014&imdb=tt0816692`,
      { headers: { cookie } }
    );
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).not.toContain("?download=");
    expect(body).not.toContain("do-not-leak-secret");
    expect(body).not.toContain("mock-1");
  });

  it("records the attempt ledger and honors fresh=false on the interactive stream", async () => {
    const url = `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(duneRef)}`;
    const first = await fetch(`${url}&fresh=true`, { headers: { cookie } });
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("text/event-stream");
    const body = await first.text();
    expect(body).toContain("event: planned");
    expect(body).toContain("event: results");
    expect(body).toContain("event: indexer-done");
    expect(body).toContain('"fromCache":false');
    // Group keys intentionally carry the infohash (manual acquire binds to them); URLs, guids
    // and indexer credentials never reach the browser.
    for (const secret of ["?download=", "mock-1", "mock-2", "apikey", '"downloadUrl"']) {
      expect(body).not.toContain(secret);
    }

    const cached = await fetch(`${url}&fresh=false`, { headers: { cookie } });
    expect(cached.status).toBe(200);
    expect(await cached.text()).toContain('"fromCache":true');

    const attempts = await app.inject({
      method: "GET",
      url: `/api/v1/search/attempts?resourceRef=${encodeURIComponent(duneRef)}`,
      headers: { cookie },
    });
    expect(attempts.json().attempts.length).toBeGreaterThanOrEqual(1);
    expect(attempts.json().attempts[0].results).toBe(2);
    expect(attempts.json().attempts[0].plan.length).toBeGreaterThanOrEqual(1);
  });

  it("streams a resource-bound Decision Inspector without exposing release URLs", async () => {
    const res = await fetch(
      `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(interstellarRef)}&fresh=true`,
      { headers: { cookie } }
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("event: evaluated");
    expect(body).toContain('"accepted":true');
    expect(body).toContain('"quality":"Remux-2160p"');
    expect(body).toContain('"indexerName":"MockNab"');
    expect(body).toContain('"leechers":8');
    expect(body).not.toContain("?download=1");
    expect(body).not.toContain('"downloadUrl"');
    expect(body).not.toContain('"magnetUrl"');
    expect(body).not.toContain('"infohash"');
  });

  it("keeps interactive search cache entries isolated by representation tag", async () => {
    const db = dbCtx.handle.db;
    const profiles = new RepresentationProfileRepository(db);
    const movieId = interstellarRef.slice("movie:".length);
    const movie = await db
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const profileId = await profiles.create({
      name: `Interactive Cache Slots ${randomUUID()}`,
      domain: "movie",
      slots: [
        {
          key: "interactive-cache-hd",
          label: "Cache HD",
          clientTag: "interactive-cache-hd",
          qualityProfileId: null,
          rootFolderId: null,
          required: true,
        },
        {
          key: "interactive-cache-uhd",
          label: "Cache UHD",
          clientTag: "interactive-cache-uhd",
          qualityProfileId: null,
          rootFolderId: null,
          required: true,
        },
      ],
    });

    const stream = async (representationTag: string, fresh: boolean): Promise<string> => {
      const res = await fetch(
        `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(interstellarRef)}&fresh=${fresh}&representationTag=${representationTag}`,
        { headers: { cookie } }
      );
      expect(res.status).toBe(200);
      return res.text();
    };

    try {
      await db
        .updateTable("movies")
        .set({ representation_profile_id: profileId })
        .where("identity_id", "=", movieId)
        .execute();
      const hd = await stream("interactive-cache-hd", true);
      const uhd = await stream("interactive-cache-uhd", true);
      const hdAgain = await stream("interactive-cache-hd", false);

      expect(hd).toContain('"fromCache":false');
      expect(uhd).toContain('"fromCache":false');
      expect(hdAgain).toContain('"fromCache":true');
      const attempts = await db
        .selectFrom("search_attempts")
        .select("representation_slot")
        .where("representation_slot", "in", ["interactive-cache-hd", "interactive-cache-uhd"])
        .orderBy("started_at")
        .execute();
      expect(attempts.map((attempt) => attempt.representation_slot)).toEqual([
        "interactive-cache-hd",
        "interactive-cache-uhd",
      ]);
    } finally {
      await db
        .updateTable("movies")
        .set({ representation_profile_id: movie.representation_profile_id })
        .where("identity_id", "=", movieId)
        .execute();
      await profiles.remove(profileId);
    }
  });

  it("rechecks a newly saved Reject at click time and dispatches no client transfer", async () => {
    const stream = await fetch(
      `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(interstellarRef)}&fresh=true`,
      { headers: { cookie } }
    );
    const line = (await stream.text())
      .split("\n")
      .find((entry) => entry.startsWith("data: ") && entry.includes('"candidates"'));
    const evaluated = JSON.parse(line!.slice(6)) as {
      attemptId: string;
      candidates: { groupKey: string; title: string; accepted: boolean }[];
    };
    const candidate = evaluated.candidates.find((entry) => entry.accepted)!;
    expect(candidate).toBeTruthy();
    const repo = new ReleaseRestrictionRepository(dbCtx.handle.db);
    const restriction = await repo.create({
      name: "Changed after search",
      enabled: true,
      mode: "reject",
      scope: { type: "global", id: null },
      alternatives: [{ type: "phrase", value: candidate.title }],
      preferenceScore: 0,
    });
    const before = await dbCtx.handle.db.selectFrom("grabs").select("id").execute();
    const descriptors = readdirSync(path.join(tmp, "blackhole-watch"));
    try {
      const selected = await app.inject({
        method: "POST",
        url: "/api/v1/search/acquire-candidate",
        headers: { cookie },
        payload: {
          resourceRef: interstellarRef,
          groupKey: candidate.groupKey,
          attemptId: evaluated.attemptId,
        },
      });
      expect(selected.statusCode).toBe(409);
      expect(selected.json()).toMatchObject({ code: "CONFLICT", details: { status: "rejected" } });
      expect(selected.body).toContain("Changed after search");
      expect(await dbCtx.handle.db.selectFrom("grabs").select("id").execute()).toEqual(before);
      expect(readdirSync(path.join(tmp, "blackhole-watch"))).toEqual(descriptors);
    } finally {
      await repo.remove(restriction.id, 1);
    }
  });

  it("uses the selected movie representation profile in manual search and acquire", async () => {
    const db = dbCtx.handle.db;
    const profiles = new RepresentationProfileRepository(db);
    const restrictions = new ReleaseRestrictionRepository(db);
    const movieId = interstellarRef.slice("movie:".length);
    const movie = await db
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const sourceQualityProfile = await db
      .selectFrom("quality_profiles")
      .selectAll()
      .orderBy("created_at")
      .executeTakeFirstOrThrow();
    const selectedQualityProfileId = randomUUID();
    const timestamp = new Date().toISOString();
    const selectedProfileName = "Interstellar Selected HD";
    const changedRuleName = "Selected HD now rejects 2160p";
    let representationProfileId: string | null = null;
    let restrictionId: string | null = null;
    let restrictionVersion = 1;

    try {
      await db
        .insertInto("quality_profiles")
        .values({
          ...sourceQualityProfile,
          id: selectedQualityProfileId,
          name: selectedProfileName,
          created_at: timestamp,
          updated_at: timestamp,
        })
        .execute();
      representationProfileId = await profiles.create({
        name: "Interstellar Selected HD Representation",
        domain: "movie",
        slots: [
          {
            key: "selected-hd",
            label: "Selected HD",
            clientTag: "selected-hd",
            qualityProfileId: selectedQualityProfileId,
            rootFolderId: null,
            required: true,
          },
        ],
      });
      await db
        .updateTable("movies")
        .set({ representation_profile_id: representationProfileId })
        .where("identity_id", "=", movieId)
        .execute();

      const conflictingLabProfile = await app.inject({
        method: "POST",
        url: "/api/v1/policy/release-lab",
        headers: { cookie },
        payload: {
          profileId: sourceQualityProfile.id,
          resourceRef: interstellarRef,
          representationTag: "selected-hd",
          candidates: [
            { title: "Interstellar.2014.2160p.REMUX-GRP", protocol: "torrent", seeders: 42 },
          ],
        },
      });
      expect(conflictingLabProfile.statusCode).toBe(400);

      const restriction = await restrictions.create({
        name: "Selected HD rejects Interstellar releases",
        enabled: true,
        mode: "reject",
        scope: { type: "profile", id: selectedQualityProfileId },
        alternatives: [{ type: "phrase", value: "Interstellar" }],
        preferenceScore: 0,
      });
      restrictionId = restriction.id;

      const search = await fetch(
        `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(interstellarRef)}&fresh=true&representationTag=selected-hd&representationSlotKey=selected-hd`,
        { headers: { cookie } }
      );
      expect(search.status).toBe(200);
      const searchBody = await search.text();
      expect(searchBody).toContain("event: evaluated");
      const evaluatedLine = searchBody
        .split("\n")
        .find((line) => line.startsWith("data: ") && line.includes('"candidates"'));
      const evaluated = JSON.parse(evaluatedLine!.slice("data: ".length)) as {
        attemptId: string;
        snapshotId: string;
        candidates: {
          groupKey: string;
          title: string;
          accepted: boolean;
          rejections: string[];
        }[];
      };
      expect(evaluated.candidates).toHaveLength(2);
      expect(evaluated.candidates.map((candidate) => candidate.accepted)).toEqual([false, false]);
      for (const candidate of evaluated.candidates) {
        expect(candidate.rejections.join(" ")).toContain(restriction.spec!.name);
      }

      const noHintSearch = await fetch(
        `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(interstellarRef)}&fresh=false`,
        { headers: { cookie } }
      );
      expect(noHintSearch.status).toBe(200);
      const noHintBody = await noHintSearch.text();
      const noHintLine = noHintBody
        .split("\n")
        .find((line) => line.startsWith("data: ") && line.includes('"candidates"'));
      const noHintEvaluation = JSON.parse(noHintLine!.slice("data: ".length)) as {
        attemptId: string;
        snapshotId: string;
        fromCache: boolean;
      };
      expect(noHintEvaluation.fromCache).toBe(true);
      expect(noHintEvaluation.attemptId).toBe(evaluated.attemptId);
      const snapshot = await db
        .selectFrom("decision_snapshots")
        .select("profile_id")
        .where("id", "=", noHintEvaluation.snapshotId)
        .executeTakeFirstOrThrow();
      expect(snapshot.profile_id).toBe(selectedQualityProfileId);
      const cachedAttempt = await db
        .selectFrom("search_attempts")
        .select("representation_slot")
        .where("id", "=", noHintEvaluation.attemptId)
        .executeTakeFirstOrThrow();
      expect(cachedAttempt.representation_slot).toBe("selected-hd");

      const remux = evaluated.candidates.find((candidate) => candidate.title.includes("2160p"))!;
      const updatedRestriction = await restrictions.update(restriction.id, restriction.version, {
        name: changedRuleName,
        enabled: true,
        mode: "reject",
        scope: { type: "profile", id: selectedQualityProfileId },
        alternatives: [{ type: "phrase", value: "2160p" }],
        preferenceScore: 0,
      });
      expect(updatedRestriction).toBeTruthy();
      restrictionVersion = updatedRestriction!.version;

      const grabsBefore = await db.selectFrom("grabs").select("id").execute();
      const watchFolderBefore = readdirSync(path.join(tmp, "blackhole-watch"));
      const selected = await app.inject({
        method: "POST",
        url: "/api/v1/search/acquire-candidate",
        headers: { cookie },
        payload: {
          resourceRef: interstellarRef,
          groupKey: remux.groupKey,
          attemptId: evaluated.attemptId,
          representationTag: "selected-hd",
          representationSlotKey: "selected-hd",
        },
      });
      expect(selected.statusCode).toBe(409);
      expect(selected.json()).toMatchObject({
        code: "CONFLICT",
        details: { status: "rejected" },
      });
      expect(JSON.stringify(selected.json())).toContain(changedRuleName);
      expect(await db.selectFrom("grabs").select("id").execute()).toEqual(grabsBefore);
      expect(readdirSync(path.join(tmp, "blackhole-watch"))).toEqual(watchFolderBefore);
    } finally {
      if (restrictionId) await restrictions.remove(restrictionId, restrictionVersion);
      await db
        .updateTable("movies")
        .set({ representation_profile_id: movie.representation_profile_id })
        .where("identity_id", "=", movieId)
        .execute();
      if (representationProfileId) await profiles.remove(representationProfileId);
      await db.deleteFrom("quality_profiles").where("id", "=", selectedQualityProfileId).execute();
    }
  });

  it("fails closed for invalid or ambiguous movie representation selections", async () => {
    const db = dbCtx.handle.db;
    const profiles = new RepresentationProfileRepository(db);
    const movieId = interstellarRef.slice("movie:".length);
    const movie = await db
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const qualityProfileId = await db
      .selectFrom("quality_profiles")
      .select("id")
      .orderBy("created_at")
      .executeTakeFirstOrThrow()
      .then((row) => row.id);
    const suffix = randomUUID();
    const singleProfileId = await profiles.create({
      name: `Invalid Context Single ${suffix}`,
      domain: "movie",
      slots: [
        {
          key: "selected-hd",
          label: "Selected HD",
          clientTag: "selected-hd",
          qualityProfileId,
          rootFolderId: null,
          required: true,
        },
      ],
    });
    const deletedProfileId = await profiles.create({
      name: `Invalid Context Deleted ${suffix}`,
      domain: "movie",
      slots: [
        {
          key: "selected-hd",
          label: "Selected HD",
          clientTag: "selected-hd",
          qualityProfileId,
          rootFolderId: null,
          required: true,
        },
      ],
    });
    const multiProfileId = await profiles.create({
      name: `Invalid Context Multi ${suffix}`,
      domain: "movie",
      slots: [
        {
          key: "hd",
          label: "HD",
          clientTag: "hd",
          qualityProfileId,
          rootFolderId: null,
          required: true,
        },
        {
          key: "uhd",
          label: "UHD",
          clientTag: "uhd",
          qualityProfileId,
          rootFolderId: null,
          required: true,
        },
      ],
    });
    const sharedTagProfileId = await profiles.create({
      name: `Invalid Context Shared Alias ${suffix}`,
      domain: "movie",
      slots: [
        {
          key: "first-hd",
          label: "First HD",
          clientTag: "shared-hd",
          qualityProfileId,
          rootFolderId: null,
          required: true,
        },
        {
          key: "second-hd",
          label: "Second HD",
          clientTag: "shared-hd",
          qualityProfileId,
          rootFolderId: null,
          required: true,
        },
      ],
    });
    const crossAliasProfileId = await profiles.create({
      name: `Invalid Context Cross Alias ${suffix}`,
      domain: "movie",
      slots: [
        {
          key: "hd",
          label: "HD",
          clientTag: "uhd",
          qualityProfileId,
          rootFolderId: null,
          required: true,
        },
        {
          key: "uhd",
          label: "UHD",
          clientTag: "other-uhd",
          qualityProfileId,
          rootFolderId: null,
          required: true,
        },
      ],
    });
    const grabsBefore = await db.selectFrom("grabs").select("id").execute();
    const watchFolderBefore = readdirSync(path.join(tmp, "blackhole-watch"));

    const expectRejectedContext = async (selection: {
      representationTag?: string;
      representationSlotKey?: string;
    }) => {
      const query = new URLSearchParams({ resourceRef: interstellarRef, fresh: "true" });
      if (selection.representationTag) query.set("representationTag", selection.representationTag);
      if (selection.representationSlotKey)
        query.set("representationSlotKey", selection.representationSlotKey);
      const search = await fetch(
        `${baseUrl}/api/v1/search/interactive/stream?${query.toString()}`,
        { headers: { cookie } }
      );
      expect(search.status).toBe(200);
      const searchBody = await search.text();
      expect(searchBody).toContain("event: failed");
      expect(searchBody).not.toContain("event: evaluated");

      const payload = {
        resourceRef: interstellarRef,
        groupKey: "server-issued-invalid-context-key",
        attemptId: randomUUID(),
        ...selection,
      };
      const selected = await app.inject({
        method: "POST",
        url: "/api/v1/search/acquire-candidate",
        headers: { cookie },
        payload,
      });
      expect(selected.statusCode).not.toBe(200);
      expect(selected.json().details?.status).not.toBe("stale");
      expect(await db.selectFrom("grabs").select("id").execute()).toEqual(grabsBefore);
      expect(readdirSync(path.join(tmp, "blackhole-watch"))).toEqual(watchFolderBefore);
    };

    try {
      await db
        .updateTable("movies")
        .set({ representation_profile_id: singleProfileId })
        .where("identity_id", "=", movieId)
        .execute();
      await expectRejectedContext({
        representationTag: "missing-slot",
        representationSlotKey: "missing-slot",
      });
      await expectRejectedContext({
        representationTag: "selected-hd",
        representationSlotKey: "other-slot",
      });

      await db
        .updateTable("movies")
        .set({ representation_profile_id: deletedProfileId })
        .where("identity_id", "=", movieId)
        .execute();
      // Inject a dangling assignment explicitly; public/repository deletion now refuses it.
      await db.deleteFrom("representation_profiles").where("id", "=", deletedProfileId).execute();
      await expectRejectedContext({
        representationTag: "selected-hd",
        representationSlotKey: "selected-hd",
      });

      await db
        .updateTable("movies")
        .set({ representation_profile_id: multiProfileId })
        .where("identity_id", "=", movieId)
        .execute();
      await expectRejectedContext({});

      await db
        .updateTable("movies")
        .set({ representation_profile_id: sharedTagProfileId })
        .where("identity_id", "=", movieId)
        .execute();
      await expectRejectedContext({
        representationTag: "shared-hd",
        representationSlotKey: "first-hd",
      });

      await db
        .updateTable("movies")
        .set({ representation_profile_id: crossAliasProfileId })
        .where("identity_id", "=", movieId)
        .execute();
      await expectRejectedContext({
        representationTag: "hd",
        representationSlotKey: "hd",
      });
    } finally {
      await db
        .updateTable("movies")
        .set({ representation_profile_id: movie.representation_profile_id })
        .where("identity_id", "=", movieId)
        .execute();
      await profiles.remove(singleProfileId);
      await profiles.remove(deletedProfileId);
      await profiles.remove(multiProfileId);
      await profiles.remove(sharedTagProfileId);
      await profiles.remove(crossAliasProfileId);
    }
  });

  it("uses a default-only slot profile while keeping an unhinted search unscoped", async () => {
    const db = dbCtx.handle.db;
    const profiles = new RepresentationProfileRepository(db);
    const restrictions = new ReleaseRestrictionRepository(db);
    const previousDefault = await profiles.defaultFor("movie");
    const movieId = interstellarRef.slice("movie:".length);
    const movie = await db
      .selectFrom("movies")
      .select("representation_profile_id")
      .where("identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const sourceQualityProfile = await db
      .selectFrom("quality_profiles")
      .selectAll()
      .orderBy("created_at")
      .executeTakeFirstOrThrow();
    const selectedQualityProfileId = randomUUID();
    const timestamp = new Date().toISOString();
    const profileName = `Default Slot Policy ${selectedQualityProfileId}`;
    let representationProfileId: string | null = null;
    let restrictionId: string | null = null;
    const restrictionVersion = 1;

    try {
      await db
        .insertInto("quality_profiles")
        .values({
          ...sourceQualityProfile,
          id: selectedQualityProfileId,
          name: profileName,
          created_at: timestamp,
          updated_at: timestamp,
        })
        .execute();
      representationProfileId = await profiles.create({
        name: `Default Only Movie Profile ${selectedQualityProfileId}`,
        domain: "movie",
        isDefault: true,
        slots: [
          {
            key: "default",
            label: "Default",
            clientTag: null,
            qualityProfileId: selectedQualityProfileId,
            rootFolderId: null,
            required: true,
          },
        ],
      });
      const restriction = await restrictions.create({
        name: `Default Slot rejects ${selectedQualityProfileId}`,
        enabled: true,
        mode: "reject",
        scope: { type: "profile", id: selectedQualityProfileId },
        alternatives: [{ type: "phrase", value: "Interstellar" }],
        preferenceScore: 0,
      });
      restrictionId = restriction.id;

      const grabsBefore = await db.selectFrom("grabs").select("id").execute();
      const watchFolderBefore = readdirSync(path.join(tmp, "blackhole-watch"));
      const search = await fetch(
        `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(interstellarRef)}&fresh=true`,
        { headers: { cookie } }
      );
      expect(search.status).toBe(200);
      const body = await search.text();
      const evaluatedLine = body
        .split("\n")
        .find((line) => line.startsWith("data: ") && line.includes('"candidates"'));
      const evaluated = JSON.parse(evaluatedLine!.slice("data: ".length)) as {
        attemptId: string;
        snapshotId: string;
        candidates: {
          accepted: boolean;
          rejections: string[];
        }[];
      };
      expect(evaluated.candidates).toHaveLength(2);
      expect(evaluated.candidates.map((candidate) => candidate.accepted)).toEqual([false, false]);
      for (const candidate of evaluated.candidates) {
        expect(candidate.rejections.join(" ")).toContain(restriction.spec!.name);
      }
      const snapshot = await db
        .selectFrom("decision_snapshots")
        .select("profile_id")
        .where("id", "=", evaluated.snapshotId)
        .executeTakeFirstOrThrow();
      expect(snapshot.profile_id).toBe(selectedQualityProfileId);
      const attempt = await db
        .selectFrom("search_attempts")
        .select("representation_slot")
        .where("id", "=", evaluated.attemptId)
        .executeTakeFirstOrThrow();
      expect(attempt.representation_slot).toBeNull();
      expect(await db.selectFrom("grabs").select("id").execute()).toEqual(grabsBefore);
      expect(readdirSync(path.join(tmp, "blackhole-watch"))).toEqual(watchFolderBefore);
    } finally {
      if (restrictionId) await restrictions.remove(restrictionId, restrictionVersion);
      if (previousDefault) await profiles.update(previousDefault.id, { isDefault: true });
      else if (representationProfileId)
        await profiles.update(representationProfileId, { isDefault: false });
      if (representationProfileId) await profiles.remove(representationProfileId);
      await db
        .updateTable("movies")
        .set({ representation_profile_id: movie.representation_profile_id })
        .where("identity_id", "=", movieId)
        .execute();
      await db.deleteFrom("quality_profiles").where("id", "=", selectedQualityProfileId).execute();
    }
  });

  it("binds manual selection to the exact attempt and never trusts a client URL", async () => {
    const stream = await fetch(
      `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(interstellarRef)}&fresh=true`,
      { headers: { cookie } }
    );
    const body = await stream.text();
    const evaluatedLine = body
      .split("\n")
      .find((line) => line.startsWith("data: ") && line.includes('"candidates"'));
    const evaluated = JSON.parse(evaluatedLine!.slice("data: ".length)) as {
      attemptId: string;
      candidates: { groupKey: string; title: string }[];
    };
    const manuallySelected = evaluated.candidates.at(-1)!;

    const untrusted = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie },
      payload: {
        resourceRef: interstellarRef,
        groupKey: manuallySelected.groupKey,
        attemptId: evaluated.attemptId,
        downloadUrl: "https://attacker.invalid/payload.torrent",
      },
    });
    expect(untrusted.statusCode).toBe(400);

    const stale = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie },
      payload: {
        resourceRef: interstellarRef,
        groupKey: manuallySelected.groupKey,
        attemptId: "00000000-0000-4000-8000-000000000000",
      },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ code: "CONFLICT", details: { status: "stale" } });
    expect(await dbCtx.handle.db.selectFrom("grabs").select("id").execute()).toHaveLength(0);

    const selected = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie },
      payload: {
        resourceRef: interstellarRef,
        groupKey: manuallySelected.groupKey,
        attemptId: evaluated.attemptId,
      },
    });
    expect(selected.statusCode).toBe(200);
    const selectedBody = selected.json() as {
      status: string;
      groupKey: string;
      snapshotId: string;
    };
    expect(selectedBody).toMatchObject({ status: "grabbed", groupKey: manuallySelected.groupKey });
    expect(await dbCtx.handle.db.selectFrom("grabs").select("id").execute()).toHaveLength(1);
    const manualSnapshot = await dbCtx.handle.db
      .selectFrom("decision_snapshots")
      .select("winner_title")
      .where("id", "=", selectedBody.snapshotId)
      .executeTakeFirstOrThrow();
    expect(manualSnapshot.winner_title).toBe(manuallySelected.title);
  });

  it("refuses a manually selected candidate rejected by the active policy", async () => {
    const grabsBefore = await dbCtx.handle.db.selectFrom("grabs").select("id").execute();
    const stream = await fetch(
      `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(duneRef)}&fresh=true`,
      { headers: { cookie } }
    );
    const body = await stream.text();
    const evaluatedLine = body
      .split("\n")
      .find((line) => line.startsWith("data: ") && line.includes('"candidates"'));
    const evaluated = JSON.parse(evaluatedLine!.slice("data: ".length)) as {
      attemptId: string;
      candidates: { groupKey: string; accepted: boolean; rejections: string[] }[];
    };
    expect(evaluated.candidates[0]).toMatchObject({ accepted: false });
    expect(evaluated.candidates[0]!.rejections.join(" ")).toContain("does not match");

    const selected = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie },
      payload: {
        resourceRef: duneRef,
        groupKey: evaluated.candidates[0]!.groupKey,
        attemptId: evaluated.attemptId,
      },
    });
    expect(selected.statusCode).toBe(409);
    expect(selected.json()).toMatchObject({ code: "CONFLICT", details: { status: "rejected" } });
    expect(await dbCtx.handle.db.selectFrom("grabs").select("id").execute()).toHaveLength(
      grabsBefore.length
    );

    // "Grab anyway" only holds for the exact reasons the operator saw.
    const wrongReasons = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie },
      payload: {
        resourceRef: duneRef,
        groupKey: evaluated.candidates[0]!.groupKey,
        attemptId: evaluated.attemptId,
        override: { reasons: ["some other reason"] },
      },
    });
    expect(wrongReasons.statusCode).toBe(409);
    expect(await dbCtx.handle.db.selectFrom("grabs").select("id").execute()).toHaveLength(grabsBefore.length);

    const anyway = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie },
      payload: {
        resourceRef: duneRef,
        groupKey: evaluated.candidates[0]!.groupKey,
        attemptId: evaluated.attemptId,
        override: { reasons: evaluated.candidates[0]!.rejections },
      },
    });
    expect(anyway.statusCode).toBe(200);
    expect(anyway.json()).toMatchObject({ status: "grabbed" });
    expect(await dbCtx.handle.db.selectFrom("grabs").select("id").execute()).toHaveLength(grabsBefore.length + 1);
    const recorded = await dbCtx.handle.db.selectFrom("events").select("payload")
      .where("type", "=", "search.interactive_override").execute();
    expect(recorded).toHaveLength(1);
    expect(JSON.parse(recorded[0]!.payload).reasons).toEqual(evaluated.candidates[0]!.rejections);
  });

  it("surfaces an active acquisition fence in interactive search and refuses selection", async () => {
    const repo = new AcquisitionExclusionRepository(dbCtx.handle.db);
    const fence = await repo.record({
      scopeType: "item",
      resourceRef: interstellarRef,
      title: "Interstellar",
      reason: "operator review",
    });
    try {
      const res = await fetch(
        `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(interstellarRef)}&fresh=true`,
        { headers: { cookie } }
      );
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("event: blocked");
      expect(body).toContain('"code":"ACQUISITION_BLOCKED"');
      expect(body).not.toContain("event: evaluated");

      const selected = await app.inject({
        method: "POST",
        url: "/api/v1/search/acquire-candidate",
        headers: { cookie },
        payload: {
          resourceRef: interstellarRef,
          groupKey: "server-issued-key",
          attemptId: "00000000-0000-4000-8000-000000000000",
        },
      });
      expect(selected.statusCode).toBe(409);
      expect(selected.json()).toMatchObject({
        code: "CONFLICT",
        details: { status: "blocked", blockId: fence.id },
      });
    } finally {
      await repo.clear(fence.id, "test-cleanup");
    }
  });

  it("keeps manual acquire default-closed in SHADOW_OBSERVE", async () => {
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({
        key: "runtime.denyAllSideEffects",
        value: "1",
        updated_at: new Date().toISOString(),
      })
      .onConflict((oc) =>
        oc.column("key").doUpdateSet({ value: "1", updated_at: new Date().toISOString() })
      )
      .execute();
    const denied = await app.inject({
      method: "POST",
      url: "/api/v1/search/acquire-candidate",
      headers: { cookie },
      payload: {
        resourceRef: interstellarRef,
        groupKey: "server-issued-key",
        attemptId: "00000000-0000-4000-8000-000000000000",
      },
    });
    expect(denied.statusCode).toBe(503);
    expect(denied.json().code).toBe("EFFECT_DENIED");
    await dbCtx.handle.db
      .updateTable("app_settings")
      .set({ value: "0", updated_at: new Date().toISOString() })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
  });

  it("imports a definition with provenance via the API", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/indexers/definitions/import",
      headers: { cookie },
      payload: {
        yaml: `id: api-def\nname: API Def\nlanguage: en-US\ntype: public\nlinks: [https://x.example]\ncaps:\n  categorymappings: []\n  modes: {search: [q]}\nsearch:\n  paths: [{path: /s}]\n  inputs: {}\n  rows: {selector: rows}\n  fields:\n    title: {selector: t}\n    download: {selector: d}\n`,
        sourceUrl: "https://defs.example/api-def.yml",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().valid).toBe(true);
    expect(res.json().sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(["selected-hd", "default", "implicit-default", "legacy-default"])(
    "honors the Movie %s slot context during manual acquisition",
    async (slotKey) => {
      const implicit = slotKey === "implicit-default";
      const legacyDefault = slotKey === "legacy-default";
      const configuredKey = implicit || legacyDefault ? "default" : slotKey;
      const db = dbCtx.handle.db;
      const movies = new MovieRepository(db);
      const profiles = new RepresentationProfileRepository(db);
      const roots = new RootFolderRepository(db);
      const files = new FileAssetRepository(db);
      const previousDefault = await profiles.defaultFor("movie");
      const sourceQualityProfile = await db
        .selectFrom("quality_profiles")
        .selectAll()
        .orderBy("created_at")
        .executeTakeFirstOrThrow();
      const qualityProfileId = randomUUID();
      const timestamp = new Date().toISOString();
      const syntheticWatchDir = path.join(tmp, `selected-grab-watch-${qualityProfileId}`);
      const syntheticOutputDir = path.join(tmp, `selected-grab-output-${qualityProfileId}`);
      let fixtureIndexerId: string | null = null;
      let fixtureClientId: string | null = null;
      let movieId: string | null = null;
      let profileId: string | null = null;
      let rootFolderId: string | null = null;
      let representationSlotId: string | null = null;
      let legacyAssetId: string | null = null;

      try {
        const indexer = await app.inject({
          method: "POST",
          url: "/api/v1/indexers",
          headers: { cookie },
          payload: {
            name: `Selected Grab Indexer ${qualityProfileId}`,
            protocol: "torznab",
            url: mockIndexerUrl,
            enabled: true,
            priority: 100,
          },
        });
        expect(indexer.statusCode).toBe(200);
        fixtureIndexerId = indexer.json().id;
        mkdirSync(syntheticWatchDir);
        mkdirSync(syntheticOutputDir);
        const client = await app.inject({
          method: "POST",
          url: "/api/v1/download-clients",
          headers: { cookie },
          payload: {
            name: `Selected Grab Blackhole ${qualityProfileId}`,
            kind: "blackhole",
            enabled: true,
            priority: 10000,
            settings: { watchDir: syntheticWatchDir, outputDir: syntheticOutputDir },
          },
        });
        expect(client.statusCode).toBe(201);
        fixtureClientId = client.json().id;

        await db
          .insertInto("quality_profiles")
          .values({
            ...sourceQualityProfile,
            id: qualityProfileId,
            name: `Selected Grab Slot ${qualityProfileId}`,
            ...(legacyDefault ? { cutoff: "Remux-2160p" } : {}),
            created_at: timestamp,
            updated_at: timestamp,
          })
          .execute();
        rootFolderId = await roots.create({
          domain: "movie",
          path: path.join(tmp, "synthetic-selected-grab-movies"),
          label: "Synthetic selected grab movies",
        });
        profileId = await profiles.create({
          name: `Selected Grab Representation ${qualityProfileId}`,
          domain: "movie",
          isDefault: implicit,
          slots: [
            {
              key: configuredKey,
              label: "Selected HD",
              clientTag: configuredKey,
              qualityProfileId,
              rootFolderId: implicit ? null : rootFolderId,
              required: true,
            },
          ],
        });
        movieId = await movies.create({ title: "Interstellar", year: 2014, status: "released" });
        await db
          .updateTable("movies")
          .set({ representation_profile_id: implicit ? null : profileId })
          .where("identity_id", "=", movieId)
          .execute();
        const movie = await movies.get(movieId);
        const editionId = movie!.editions.find((edition) => edition.isDefault)!.id;

        if (legacyDefault) {
          const asset = await files.upsertByPath({
            path: path.join(tmp, `legacy-interstellar-1080p-${qualityProfileId}.mkv`),
            sizeBytes: 12_000_000_000,
            importQuality: "WEBDL-1080p",
          });
          legacyAssetId = asset.id;
          await db
            .insertInto("movie_edition_files")
            .values({ edition_id: editionId, file_asset_id: asset.id })
            .execute();
          expect(
            await db
              .selectFrom("movie_edition_files")
              .select("file_asset_id")
              .where("edition_id", "=", editionId)
              .execute()
          ).toEqual([{ file_asset_id: asset.id }]);
          expect(
            await db
              .selectFrom("movie_representations")
              .select("id")
              .where("edition_id", "=", editionId)
              .execute()
          ).toEqual([]);
        }

        const search = await fetch(
          `${baseUrl}/api/v1/search/interactive/stream?resourceRef=${encodeURIComponent(`movie:${movieId}`)}&fresh=true${configuredKey === "default" ? "" : `&representationTag=${configuredKey}&representationSlotKey=${configuredKey}`}`,
          { headers: { cookie } }
        );
        expect(search.status).toBe(200);
        const searchBody = await search.text();
        const evaluatedLine = searchBody
          .split("\n")
          .find((line) => line.startsWith("data: ") && line.includes('"candidates"'));
        const evaluated = JSON.parse(evaluatedLine!.slice("data: ".length)) as {
          attemptId: string;
          candidates: { groupKey: string; title: string; accepted: boolean }[];
        };
        expect(evaluated.candidates.map((candidate) => candidate.title)).toEqual([
          "Interstellar.2014.2160p.REMUX-GRP",
          "Interstellar.2014.1080p.WEB-DL-GRP2",
        ]);
        const remux = evaluated.candidates.find((candidate) => candidate.title.includes("2160p"))!;
        expect(remux.accepted).toBe(true);

        const selected = await app.inject({
          method: "POST",
          url: "/api/v1/search/acquire-candidate",
          headers: { cookie },
          payload: {
            resourceRef: `movie:${movieId}`,
            groupKey: remux.groupKey,
            attemptId: evaluated.attemptId,
            ...(configuredKey === "default"
              ? {}
              : { representationTag: configuredKey, representationSlotKey: configuredKey }),
          },
        });

        if (legacyDefault) {
          expect(selected.statusCode).toBe(400);
          const errorText = JSON.stringify(selected.json()).toLowerCase();
          expect(errorText).toMatch(/legacy/);
          expect(errorText).toMatch(/representation|mapping|map/);
          expect(readdirSync(syntheticWatchDir)).toEqual([]);
          expect(
            await db
              .selectFrom("grabs")
              .select("id")
              .where("resource_ref", "=", `movie:${movieId}`)
              .execute()
          ).toEqual([]);
          expect(
            await db
              .selectFrom("movie_representations")
              .select("id")
              .where("edition_id", "=", editionId)
              .execute()
          ).toEqual([]);
          return;
        }

        expect(selected.statusCode).toBe(200);
        const selectedBody = selected.json() as { status: string; grabId: string };
        expect(selectedBody.status).toBe("grabbed");
        expect(readdirSync(syntheticWatchDir)).toHaveLength(1);
        const grab = await db
          .selectFrom("grabs")
          .select([
            "indexer_id",
            "representation_slot",
            "representation_slot_id",
            "representation_slot_key",
          ])
          .where("id", "=", selectedBody.grabId)
          .executeTakeFirstOrThrow();
        expect(grab).toMatchObject({
          representation_slot: configuredKey === "default" ? null : configuredKey,
          representation_slot_key: implicit ? null : configuredKey,
        });
        if (implicit) {
          expect(grab.representation_slot_id).toBeNull();
          expect(
            await db
              .selectFrom("movie_representations")
              .select("id")
              .where("edition_id", "=", editionId)
              .execute()
          ).toEqual([]);
          return;
        }
        expect(grab.representation_slot_id).toBeTruthy();
        representationSlotId = grab.representation_slot_id;
        const realized = await db
          .selectFrom("movie_representations")
          .selectAll()
          .where("id", "=", representationSlotId!)
          .executeTakeFirstOrThrow();
        expect(realized).toMatchObject({
          edition_id: editionId,
          slot_key: configuredKey,
          root_folder_id: rootFolderId,
          quality_profile_id: qualityProfileId,
        });
      } finally {
        if (fixtureClientId)
          await db
            .updateTable("download_clients")
            .set({ enabled: 0 })
            .where("id", "=", fixtureClientId)
            .execute();
        if (fixtureIndexerId)
          await db
            .updateTable("indexers")
            .set({ enabled: 0 })
            .where("id", "=", fixtureIndexerId)
            .execute();
        if (movieId)
          await db
            .updateTable("movies")
            .set({ representation_profile_id: null })
            .where("identity_id", "=", movieId)
            .execute();
        if (representationSlotId)
          await db
            .deleteFrom("movie_representations")
            .where("id", "=", representationSlotId)
            .execute();
        if (legacyAssetId) {
          await db
            .deleteFrom("movie_edition_files")
            .where("file_asset_id", "=", legacyAssetId)
            .execute();
          await db.deleteFrom("file_assets").where("id", "=", legacyAssetId).execute();
        }
        if (implicit && previousDefault)
          await profiles.update(previousDefault.id, { isDefault: true });
        else if (implicit && profileId) await profiles.update(profileId, { isDefault: false });
        if (profileId) await profiles.remove(profileId);
        if (rootFolderId) await roots.remove(rootFolderId);
        await db.deleteFrom("quality_profiles").where("id", "=", qualityProfileId).execute();
      }
    }
  );

  it("D16: an interactive search aborted by its client records no decision", async () => {
    const db = dbCtx.handle.db;
    const count = async () =>
      Number(
        (
          await db
            .selectFrom("decision_snapshots")
            .select((eb) => eb.fn.countAll<number>().as("n"))
            .executeTakeFirstOrThrow()
        ).n
      );
    const before = await count();
    const controller = new AbortController();
    controller.abort();
    await expect(
      new InteractiveSearchService(db, runtime).search(
        interstellarRef,
        await loadDefaultPolicy(db),
        {
          fresh: true,
          correlationId: "d16-aborted-search",
          signal: controller.signal,
        }
      )
    ).rejects.toBeInstanceOf(InteractiveSearchAbortedError);
    expect(await count()).toBe(before);
  });
});

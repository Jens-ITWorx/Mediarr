import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { sql } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  applyPodcastRetention,
  parsePodcastFeed,
  PodcastRepository,
  type PodcastFeedEpisode,
} from "@mediarr/podcasts";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { DeletionExecutor, OwnershipGraph } from "@mediarr/storage";
import { TombstoneService } from "@mediarr/metadata";

/**
 * Podcasts (master TODO 106–123): search → preview → subscribe → manage. A local stub stands in
 * for Apple's search API and for the feed; nothing leaves the machine. Downloads are queued as
 * durable jobs and never executed here (the enclosure pipeline is covered in @mediarr/podcasts).
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let stub: Server;
let otherStub: Server;
let otherBase: string;
let otherAuthorization: string | undefined;
let base: string;
let stubRequests = 0;

const FEED = (b: string) => `<?xml version="1.0"?><rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0" version="2.0"><channel>
  <title>Stub Cast</title><itunes:author>Stubber</itunes:author><link>${b}/site</link>
  <itunes:explicit>yes</itunes:explicit><itunes:category text="Technology"/>
  <itunes:image href="https://is1-ssl.mzstatic.com/image/thumb/fixture.jpg"/>
  <item><title>Ep One</title><guid>ep-1</guid><pubDate>Mon, 03 Mar 2024 10:00:00 GMT</pubDate><enclosure url="${b}/ep1.mp3" length="1000" type="audio/mpeg"/><itunes:episodeType>full</itunes:episodeType><podcast:chapters url="${b}/ep1.json" type="application/json+chapters"/></item>
  <item><title>Ep Two</title><guid>ep-2</guid><pubDate>Tue, 04 Mar 2024 10:00:00 GMT</pubDate><enclosure url="${b}/ep2.mp3" length="2000" type="audio/mpeg"/></item>
  <item><title>Trailer</title><guid>ep-0</guid><pubDate>Sun, 02 Mar 2024 10:00:00 GMT</pubDate><itunes:episodeType>trailer</itunes:episodeType></item>
</channel></rss>`;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-podcast-api-"));
  otherStub = createServer((req, res) => {
    otherAuthorization = req.headers.authorization;
    res.writeHead(200, { "content-type": "application/rss+xml" });
    res.end(FEED(otherBase));
  });
  await new Promise<void>((r) => otherStub.listen(0, "127.0.0.1", r));
  otherBase = `http://127.0.0.1:${(otherStub.address() as { port: number }).port}`;
  stub = createServer((req, res) => {
    stubRequests++;
    const url = req.url ?? "";
    if (url.startsWith("/search")) {
      const term = new URL(url, "http://x").searchParams.get("term");
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(
        JSON.stringify({
          resultCount: 2,
          results: [
            { collectionId: 1, collectionName: `Stub Cast (${term})`, artistName: "Stubber", feedUrl: `${base}/feed.xml`, artworkUrl600: term === "approved" ? "https://is1-ssl.mzstatic.com/image/thumb/search.jpg" : `${base}/art.jpg`, genres: ["Podcasts", "Technology"], trackCount: 3, releaseDate: "2024-03-04T10:00:00Z", collectionExplicitness: "explicit" },
            { collectionId: 2, collectionName: "No Feed", artistName: "Nobody" },
          ],
        })
      );
    }
    if (url.startsWith("/feed.xml")) {
      res.writeHead(200, { "content-type": "application/rss+xml" });
      return res.end(FEED(base));
    }
    if (url.startsWith("/private.xml")) {
      if (req.headers.authorization !== `Basic ${Buffer.from("feeduser:feedpass").toString("base64")}`) {
        res.writeHead(401, { "www-authenticate": "Basic" });
        return res.end("auth required");
      }
      res.writeHead(200, { "content-type": "application/rss+xml" });
      return res.end(FEED(base).replace("Stub Cast", "Private Cast"));
    }
    if (url.startsWith("/temporary.xml")) {
      res.writeHead(302, { location: `${base}/final.xml` });
      return res.end();
    }
    if (url.startsWith("/cross-moved.xml")) {
      res.writeHead(308, { location: `${otherBase}/feed.xml` });
      return res.end();
    }
    if (url.startsWith("/moved.xml")) {
      res.writeHead(301, { location: `${base}/final.xml` });
      return res.end();
    }
    if (url.startsWith("/final.xml")) {
      // conditional polling: a matching validator answers 304 with no body
      if (req.headers["if-none-match"] === '"v1"') {
        res.writeHead(304, { etag: '"v1"' });
        return res.end();
      }
      res.writeHead(200, { "content-type": "application/rss+xml", etag: '"v1"', "last-modified": "Tue, 04 Mar 2024 10:00:00 GMT" });
      return res.end(FEED(base).replace("Stub Cast", "Moved Cast"));
    }
    if (url.startsWith("/not-a-feed")) {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<html><body>nope</body></html>");
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
  process.env.MEDIARR_PODCAST_SEARCH_URL = `${base}/search`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error", MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp, masterKey: "podcast-api-master-key-32-chars!!", appConfig: { allowPrivateHosts: ["127.0.0.1"] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  delete process.env.MEDIARR_PODCAST_SEARCH_URL;
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  stub.close();
  otherStub.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function api(method: string, url: string, body?: unknown) {
  return app.inject({ method: method as "GET", url: `/api/v1${url}`, headers: { cookie }, ...(body !== undefined ? { payload: body as object } : {}) });
}

describe("podcast search → preview → subscribe → manage", () => {
  let showId: string;

  const wantedEpisode = (guid: string, day = 1): PodcastFeedEpisode => ({
    guid,
    title: guid,
    enclosureUrl: `${base}/wanted/${guid}.mp3`,
    enclosureType: "audio/mpeg",
    enclosureLength: 100,
    publishedAt: `2024-01-${String(day).padStart(2, "0")}T00:00:00.000Z`,
    durationSeconds: 60,
    season: null,
    episode: null,
    episodeType: "full",
    description: null,
    imageUrl: null,
    link: null,
    chaptersUrl: null,
    transcriptUrl: null,
    extras: { persons: [], alternateEnclosures: [] },
  });
  const wantedSnapshot = async () => {
    const db = dbCtx.handle.db;
    return {
      shows: await db.selectFrom("podcast_shows").selectAll().orderBy("identity_id").execute(),
      episodes: await db.selectFrom("podcast_episodes").selectAll().orderBy("identity_id").execute(),
      identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
      files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      physicalFiles: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
      claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
      plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
      operations: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
      jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
      schedules: await db.selectFrom("job_schedules").selectAll().orderBy("name").execute(),
      leases: await db.selectFrom("resource_leases").selectAll().execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
      outbox: await db.selectFrom("outbox").selectAll().orderBy("id").execute(),
      settings: await db.selectFrom("app_settings").selectAll().orderBy("key").execute(),
    };
  };

  const recycleSnapshot = async () => ({
    ...(await wantedSnapshot()),
    tombstones: await dbCtx.handle.db.selectFrom("deletion_tombstones").selectAll().orderBy("id").execute(),
    exclusions: await dbCtx.handle.db.selectFrom("acquisition_exclusions").selectAll().orderBy("id").execute(),
    recycleItems: await dbCtx.handle.db.selectFrom("recycle_items").selectAll().orderBy("id").execute(),
    recycleIntents: await dbCtx.handle.db.selectFrom("recycle_intents").selectAll().orderBy("id").execute(),
  });

  async function withReviewedEpisodeFile(
    check: (fixture: {
      repo: PodcastRepository;
      show: string;
      sibling: string;
      episode: string;
      fileA: { id: string; path: string; bytes: Buffer };
      fileB: { id: string; path: string; bytes: Buffer };
    }) => Promise<void>
  ) {
    const db = dbCtx.handle.db;
    const repo = new PodcastRepository(db);
    const before = await recycleSnapshot();
    const directory = mkdtempSync(path.join(tmp, "reviewed-episode-file-"));
    const shows: string[] = [];
    const episodes: string[] = [];
    const files = [
      { id: randomUUID(), path: path.join(directory, "reviewed-a.mp3"), bytes: Buffer.from("reviewed original asset A") },
      { id: randomUUID(), path: path.join(directory, "replacement-b.mp3"), bytes: Buffer.from("unreviewed replacement asset B") },
    ];
    try {
      const meta = parsePodcastFeed(FEED(base)).show;
      const show = await repo.createShow({ feedUrl: `${base}/reviewed-file-${randomUUID()}.xml`, meta });
      shows.push(show);
      const sibling = await repo.createShow({ feedUrl: `${base}/reviewed-sibling-${randomUUID()}.xml`, meta });
      shows.push(sibling);
      const episode = await repo.upsertEpisode(show, wantedEpisode(`reviewed-${randomUUID()}`));
      episodes.push(episode);
      const now = "2020-01-01T00:00:00.000Z";
      for (const file of files) {
        writeFileSync(file.path, file.bytes);
        await db.insertInto("file_assets").values({
          id: file.id, path: file.path, size_bytes: file.bytes.length,
          mtime: now, media_info: null, discovered_at: now, verified_at: now,
          missing_since: null, created_at: now, updated_at: now,
          device_id: null, inode: null, link_count: null, quick_hash: null,
          import_quality: null, post_processing_until: null,
        }).execute();
      }
      await repo.linkEpisodeFile(episode, files[0]!.id);
      const session = await api("GET", "/auth/session");
      expect(session.statusCode).toBe(200);
      expect(session.json().user.role).toBe("admin");
      expect((await api("GET", "/operations/observe")).json().observe).toBe(false);
      await check({ repo, show, sibling, episode, fileA: files[0]!, fileB: files[1]! });
    } finally {
      // Also clean actual legacy RED effects so the existing suite's final inventory stays isolated.
      const after = await recycleSnapshot();
      const newIds = (rows: { id: string }[], oldRows: { id: string }[]) => {
        const old = new Set(oldRows.map((row) => row.id));
        return rows.filter((row) => !old.has(row.id)).map((row) => row.id);
      };
      const outboxIds = newIds(after.outbox, before.outbox);
      if (outboxIds.length) await db.deleteFrom("outbox").where("id", "in", outboxIds).execute();
      const eventIds = newIds(after.events, before.events);
      if (eventIds.length) await db.deleteFrom("events").where("id", "in", eventIds).execute();
      const intentIds = newIds(after.recycleIntents, before.recycleIntents);
      if (intentIds.length) await db.deleteFrom("recycle_intents").where("id", "in", intentIds).execute();
      const recycleIds = newIds(after.recycleItems, before.recycleItems);
      for (const item of after.recycleItems.filter((row) => recycleIds.includes(row.id))) {
        // Recycle output belongs to this isolated runtime data directory, never user media.
        if (path.relative(tmp, item.recycle_path).startsWith("..") || path.isAbsolute(path.relative(tmp, item.recycle_path)))
          throw new Error("test recycle output escaped its private data directory");
        rmSync(item.recycle_path, { force: true });
      }
      if (recycleIds.length) await db.deleteFrom("recycle_items").where("id", "in", recycleIds).execute();
      const planIds = newIds(after.plans, before.plans);
      if (planIds.length) {
        await db.deleteFrom("file_operations").where("plan_id", "in", planIds).execute();
        await db.deleteFrom("import_plans").where("id", "in", planIds).execute();
      }
      const tombstoneIds = newIds(after.tombstones, before.tombstones);
      if (tombstoneIds.length) await db.deleteFrom("deletion_tombstones").where("id", "in", tombstoneIds).execute();
      const exclusionIds = newIds(after.exclusions, before.exclusions);
      if (exclusionIds.length) await db.deleteFrom("acquisition_exclusions").where("id", "in", exclusionIds).execute();
      await db.deleteFrom("ownership_claims").where("owner_ref", "in", files.map((file) => file.id)).execute();
      const physicalIds = newIds(after.physicalFiles, before.physicalFiles);
      if (physicalIds.length) await db.deleteFrom("physical_files").where("id", "in", physicalIds).execute();
      if (shows.length) {
        await db.deleteFrom("podcast_episodes").where("show_identity_id", "in", shows).execute();
        await db.deleteFrom("podcast_shows").where("identity_id", "in", shows).execute();
      }
      await db.deleteFrom("file_assets").where("id", "in", files.map((file) => file.id)).execute();
      if (shows.length || episodes.length) {
        const identities = [...shows, ...episodes];
        await db.deleteFrom("external_aliases").where("identity_id", "in", identities).execute();
        await db.deleteFrom("media_identities").where("id", "in", identities).execute();
      }
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it("refuses a reviewed asset A after the episode attaches B before DELETE, with zero recycle effects", async () => {
    await withReviewedEpisodeFile(async ({ repo, show, episode, fileA, fileB }) => {
      const review = await api("GET", `/podcasts/${show}?filter=all&limit=1`);
      expect(review.statusCode, review.body).toBe(200);
      const witness = review.json<{ episodes: { identityId: string; fileAssetId: string }[] }>().episodes[0]!;
      expect(witness).toMatchObject({ identityId: episode, fileAssetId: fileA.id });
      const beforeRead = await recycleSnapshot();
      const attachment = await api("GET", `/podcasts/${show}/episodes/${episode}`);
      expect(attachment.statusCode, attachment.body).toBe(200);
      expect(attachment.json()).toEqual({ episode: { identityId: episode, showIdentityId: show, fileAssetId: fileA.id } });
      expect(await recycleSnapshot()).toEqual(beforeRead);
      await repo.linkEpisodeFile(episode, fileB.id);
      const before = await recycleSnapshot();
      const requestsBefore = stubRequests;
      const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
        expectedFileAssetId: witness.fileAssetId,
      });
      expect(result.statusCode, result.body).toBe(409);
      expect(await recycleSnapshot()).toEqual(before);
      expect((await repo.getEpisode(episode))?.fileAssetId).toBe(fileB.id);
      expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
      expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
      expect(stubRequests).toBe(requestsBefore);
    });
  });

  it("holds a reviewed attachment that was cleared rather than treating it as a successful no-file request", async () => {
    await withReviewedEpisodeFile(async ({ show, episode, fileA, fileB }) => {
      await dbCtx.handle.db.updateTable("podcast_episodes").set({ file_asset_id: null })
        .where("identity_id", "=", episode).execute();
      const before = await recycleSnapshot();
      const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
        expectedFileAssetId: fileA.id,
      });
      expect(result.statusCode, result.body).toBe(409);
      expect(await recycleSnapshot()).toEqual(before);
      expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
      expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
    });
  });

  it("replaces a revised episode's file without a tombstone and keeps it monitored and wanted", async () => {
    await withReviewedEpisodeFile(async ({ repo, show, episode, fileA }) => {
      const refused = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
        expectedFileAssetId: fileA.id, replaceWithRevision: true,
      });
      expect(refused.statusCode).toBe(409); // no revision flagged yet
      await dbCtx.handle.db.updateTable("podcast_episodes")
        .set({ revision_detected_at: new Date().toISOString(), revision_previous_url: "https://cdn.invalid/old.mp3" })
        .where("identity_id", "=", episode).execute();
      const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
        expectedFileAssetId: fileA.id, replaceWithRevision: true,
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({ removed: true, tombstoneId: null });
      const after = await repo.getEpisode(episode);
      expect(after).toMatchObject({ fileAssetId: null, monitored: true, wanted: true, revision: null });
      const tombstones = await dbCtx.handle.db.selectFrom("deletion_tombstones").select("id")
        .where("resource_ref", "=", `podcast-episode:${episode}`).execute();
      expect(tombstones).toEqual([]);
    });
  });

  it("detaches only the requested episode when another episode shares the same canonical file asset", async () => {
    await withReviewedEpisodeFile(async ({ repo, show, sibling, episode, fileA, fileB }) => {
      const other = await repo.upsertEpisode(sibling, wantedEpisode(`shared-${randomUUID()}`));
      try {
        await repo.linkEpisodeFile(other, fileA.id);
        const before = await recycleSnapshot();
        const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, { expectedFileAssetId: fileA.id });
        const after = await recycleSnapshot();
        console.info("podcast canonical sharing", JSON.stringify({
          status: result.statusCode, fileExists: existsSync(fileA.path),
          secondPointer: (await repo.getEpisode(other))?.fileAssetId,
          recycled: after.recycleItems.length - before.recycleItems.length,
          assetMissing: after.files.find((row) => row.id === fileA.id)?.missing_since !== null,
        }));
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json()).toMatchObject({ removed: true, recycled: null, sharedPreserved: [fileA.path], tombstoneId: expect.any(String) });
        expect((await repo.getEpisode(episode))?.fileAssetId).toBeNull();
        expect(after.episodes.find((row) => row.identity_id === other)).toEqual(before.episodes.find((row) => row.identity_id === other));
        expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
        expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
        expect(after.recycleItems).toEqual(before.recycleItems);
        expect(after.recycleIntents).toEqual(before.recycleIntents);
        expect(after.files).toEqual(before.files);
        expect(after.claims.some((row) => row.owner_kind === "library" && row.owner_ref === fileA.id && row.active === 1)).toBe(true);
        expect(after.tombstones.filter((row) => row.identity_id === other)).toEqual([]);
      } finally {
        await dbCtx.handle.db.deleteFrom("podcast_episodes").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("external_aliases").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("media_identities").where("id", "=", other).execute();
      }
    });
  });

  it("rejects a new podcast consumer during the granted recycle admission", async () => {
    await withReviewedEpisodeFile(async ({ repo, show, sibling, episode, fileA, fileB }) => {
      const other = await repo.upsertEpisode(sibling, wantedEpisode(`producer-fence-${randomUUID()}`));
      const before = await recycleSnapshot();
      const previousOperationIds = new Set(before.operations.map((row) => row.id));
      const authorize = runtime.effectBroker.authorize.bind(runtime.effectBroker);
      const grants: { granted: boolean; mode: string; op: string }[] = [];
      let inProgressOperationIdsAtGrant: string[] = [];
      let bindingOutcome:
        | { status: "linked" }
        | { status: "rejected"; message: string }
        | undefined;
      const grantSpy = vi.spyOn(runtime.effectBroker, "authorize").mockImplementation(async (...args) => {
        const grant = await authorize(...args);
        if (args[0] === "FILESYSTEM_DESTRUCTIVE") {
          grants.push({ granted: grant.granted, mode: grant.mode, op: args[1] });
          if (grant.granted && bindingOutcome === undefined) {
            inProgressOperationIdsAtGrant = (await dbCtx.handle.db
              .selectFrom("file_operations")
              .select("id")
              .where("state", "=", "in_progress")
              .execute())
              .filter((row) => !previousOperationIds.has(row.id))
              .map((row) => row.id);
            try {
              await repo.linkEpisodeFile(other, fileA.id);
              bindingOutcome = { status: "linked" };
            } catch (error) {
              bindingOutcome = {
                status: "rejected",
                message: error instanceof Error ? error.message : String(error),
              };
            }
          }
        }
        return grant;
      });
      try {
        const response = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
          expectedFileAssetId: fileA.id,
        });
        const after = await recycleSnapshot();
        const otherPointer = (await repo.getEpisode(other))?.fileAssetId ?? null;
        console.info("podcast producer fence witness", JSON.stringify({
          status: response.statusCode,
          grants,
          inProgressOperationIdsAtGrant,
          bindingOutcome,
          otherPointer,
          recycleItemsAdded: after.recycleItems.length - before.recycleItems.length,
        }));
        expect(grants).toHaveLength(1);
        expect(grants[0]).toMatchObject({ granted: true, mode: "normal" });
        expect(grants[0]!.op).toContain("recycle:");
        expect(inProgressOperationIdsAtGrant).toHaveLength(1);
        expect(bindingOutcome?.status).toBe("rejected");
        expect(response.statusCode, response.body).toBe(200);
        expect(otherPointer).toBeNull();
        expect(existsSync(fileA.path)).toBe(false);
        expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
        expect(after.recycleItems).toHaveLength(before.recycleItems.length + 1);
        expect(after.tombstones).toHaveLength(before.tombstones.length + 1);
      } finally {
        grantSpy.mockRestore();
        await dbCtx.handle.db.deleteFrom("podcast_episodes").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("external_aliases").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("media_identities").where("id", "=", other).execute();
      }
    });
  });

  it("refuses to link an episode to a file asset known missing after physical deletion", async () => {
    await withReviewedEpisodeFile(async ({ repo, show, sibling, episode, fileA }) => {
      const other = await repo.upsertEpisode(sibling, wantedEpisode(`missing-asset-${randomUUID()}`));
      try {
        const response = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
          expectedFileAssetId: fileA.id,
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(existsSync(fileA.path)).toBe(false);
        const assetBefore = await dbCtx.handle.db
          .selectFrom("file_assets")
          .select("missing_since")
          .where("id", "=", fileA.id)
          .executeTakeFirstOrThrow();
        expect(assetBefore.missing_since).not.toBeNull();
        const beforeLink = await recycleSnapshot();
        let linkError: unknown;
        try {
          await repo.linkEpisodeFile(other, fileA.id);
        } catch (error) {
          linkError = error;
        }
        const afterLink = await recycleSnapshot();
        console.info("podcast missing asset link witness", JSON.stringify({
          linkRejected: linkError !== undefined,
          message: linkError instanceof Error ? linkError.message : null,
          otherPointer: (await repo.getEpisode(other))?.fileAssetId ?? null,
        }));
        expect(linkError).toBeInstanceOf(Error);
        expect((await repo.getEpisode(other))?.fileAssetId).toBeNull();
        expect(afterLink.files).toEqual(beforeLink.files);
      } finally {
        await dbCtx.handle.db.deleteFrom("podcast_episodes").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("external_aliases").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("media_identities").where("id", "=", other).execute();
      }
    });
  });

  it("holds a canonical consumer introduced after physical execution without false detach or claim release", async () => {
    await withReviewedEpisodeFile(async ({ repo, show, sibling, episode, fileA }) => {
      const other = await repo.upsertEpisode(sibling, wantedEpisode(`late-shared-${randomUUID()}`));
      const execute = DeletionExecutor.prototype.execute;
      const spy = vi.spyOn(DeletionExecutor.prototype, "execute").mockImplementation(async function (this: DeletionExecutor, ...args) {
        const result = await execute.apply(this, args);
        // Bypass the producer fence to retain coverage for post-effect finalization reconciliation.
        await sql`update podcast_episodes set file_asset_id = ${fileA.id} where identity_id = ${other}`
          .execute(dbCtx.handle.db);
        return result;
      });
      try {
        const before = await recycleSnapshot();
        const response = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, { expectedFileAssetId: fileA.id });
        expect(response.statusCode, response.body).toBe(409);
        const after = await recycleSnapshot();
        expect((await repo.getEpisode(episode))?.fileAssetId).toBe(fileA.id);
        expect((await repo.getEpisode(other))?.fileAssetId).toBe(fileA.id);
        expect(after.tombstones).toEqual(before.tombstones);
        expect(after.recycleItems).toHaveLength(before.recycleItems.length + 1);
        expect(after.claims.some((row) => row.owner_ref === fileA.id && row.active === 1)).toBe(true);
        expect(after.plans.filter((row) => !before.plans.some((old) => old.id === row.id))).toMatchObject([{ status: "needs_review" }]);
      } finally {
        spy.mockRestore();
        await dbCtx.handle.db.deleteFrom("podcast_episodes").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("external_aliases").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("media_identities").where("id", "=", other).execute();
      }
    });
  });

  it("does not resurrect a deliberately detached shared episode through a late producer", async () => {
    await withReviewedEpisodeFile(async ({ repo, show, sibling, episode, fileA, fileB }) => {
      const other = await repo.upsertEpisode(sibling, wantedEpisode(`shared-tombstone-${randomUUID()}`));
      try {
        await repo.linkEpisodeFile(other, fileA.id);
        const removed = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, { expectedFileAssetId: fileA.id });
        expect(removed.statusCode, removed.body).toBe(200);
        const before = await recycleSnapshot();
        await expect(repo.linkEpisodeFile(episode, fileB.id)).rejects.toThrow(/delet|tombstone|remov/i);
        expect(await recycleSnapshot()).toEqual(before);
        expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
        expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
      } finally {
        await dbCtx.handle.db.deleteFrom("podcast_episodes").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("external_aliases").where("identity_id", "=", other).execute();
        await dbCtx.handle.db.deleteFrom("media_identities").where("id", "=", other).execute();
      }
    });
  });

  it("does not recapture a different show after the route reviewed its parent", async () => {
    await withReviewedEpisodeFile(async ({ show, sibling, episode, fileA, fileB }) => {
      const command = runtime.commands.deletePodcastEpisodeFile.bind(runtime.commands);
      let afterDrift: Awaited<ReturnType<typeof recycleSnapshot>> | undefined;
      const spy = vi.spyOn(runtime.commands, "deletePodcastEpisodeFile").mockImplementation(async (...args) => {
        await dbCtx.handle.db.updateTable("podcast_episodes").set({ show_identity_id: sibling })
          .where("identity_id", "=", episode).execute();
        afterDrift = await recycleSnapshot();
        return command(...args);
      });
      try {
        const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, { expectedFileAssetId: fileA.id });
        expect(spy).toHaveBeenCalledOnce();
        expect(result.statusCode, result.body).toBe(409);
        expect(await recycleSnapshot()).toEqual(afterDrift);
        expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
        expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
      } finally { spy.mockRestore(); }
    });
  });

  it.each([
    { label: "replacement B", drift: "replace" as const },
    { label: "cleared attachment", drift: "clear" as const },
    { label: "unchanged positive control", drift: "none" as const },
  ])(
    "genuine destructive grant preserves the reviewed attachment boundary for $label",
    async ({ drift }) => {
      await withReviewedEpisodeFile(async ({ repo, show, episode, fileA, fileB }) => {
        const read = await api("GET", `/podcasts/${show}/episodes/${episode}`);
        expect(read.statusCode, read.body).toBe(200);
        const witness = read.json<{
          episode: { identityId: string; showIdentityId: string; fileAssetId: string };
        }>().episode;
        expect(witness).toEqual({ identityId: episode, showIdentityId: show, fileAssetId: fileA.id });
        const before = await recycleSnapshot();
        const requestsBefore = stubRequests;
        const authorize = runtime.effectBroker.authorize.bind(runtime.effectBroker);
        const grants: { granted: boolean; mode: string; op: string }[] = [];
        let afterDrift: Awaited<ReturnType<typeof recycleSnapshot>> | undefined;
        const grantSpy = vi.spyOn(runtime.effectBroker, "authorize")
          .mockImplementation(async (...args) => {
            const grant = await authorize(...args);
            if (args[0] === "FILESYSTEM_DESTRUCTIVE") {
              grants.push({ granted: grant.granted, mode: grant.mode, op: args[1] });
              // No forged grant: mutate only after the production broker minted its capability.
              if (grant.granted && grants.length === 1) {
                if (drift === "replace") await repo.linkEpisodeFile(episode, fileB.id);
                if (drift === "clear")
                  await dbCtx.handle.db.updateTable("podcast_episodes").set({ file_asset_id: null })
        .where("identity_id", "=", episode).execute();
                afterDrift = await recycleSnapshot();
              }
            }
            return grant;
          });
        try {
          const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
        expectedFileAssetId: witness.fileAssetId,
      });
          const after = await recycleSnapshot();
          const current = after.episodes.find((row) => row.identity_id === episode)!;
          const operationIds = new Set(before.operations.map((row) => row.id));
          console.info(
            "podcast genuine-grant witness",
            JSON.stringify({
              drift,
              status: result.statusCode,
              grants,
              fileAExists: existsSync(fileA.path),
              fileBExists: existsSync(fileB.path),
              pointer: current.file_asset_id,
              recycleIntentsAdded: after.recycleIntents.length - before.recycleIntents.length,
              recycleItemsAdded: after.recycleItems.length - before.recycleItems.length,
              tombstonesAdded: after.tombstones.length - before.tombstones.length,
              completedOperationsAdded: after.operations.filter(
                (row) => !operationIds.has(row.id) && row.state === "done"
              ).length,
            })
          );
          expect(grants).toHaveLength(1);
          expect(grants[0]).toMatchObject({ granted: true, mode: "normal" });
          expect(grants[0]!.op).toContain("recycle:");
          expect(afterDrift).toBeDefined();
          expect(stubRequests).toBe(requestsBefore);
          expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
          expect(after.jobs).toEqual(before.jobs);
          if (drift === "none") {
            expect(result.statusCode, result.body).toBe(200);
            expect(result.json()).toMatchObject({
              removed: true,
              recycled: fileA.path,
              tombstoneId: expect.any(String),
            });
            expect(existsSync(fileA.path)).toBe(false);
            expect(current.file_asset_id).toBeNull();
            expect(after.recycleItems).toHaveLength(before.recycleItems.length + 1);
            expect(after.tombstones).toHaveLength(before.tombstones.length + 1);
            return;
          }
          expect(result.statusCode, result.body).toBe(409);
          expect(current).toEqual(afterDrift!.episodes.find((row) => row.identity_id === episode));
          expect(current.file_asset_id).toBe(drift === "replace" ? fileB.id : null);
          expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
          expect(after.files).toEqual(afterDrift!.files);
          expect(after.recycleIntents).toEqual(before.recycleIntents);
          expect(after.recycleItems).toEqual(before.recycleItems);
          expect(after.tombstones).toEqual(before.tombstones);
          expect(after.exclusions).toEqual(before.exclusions);
          expect(
            after.operations.filter((row) => !operationIds.has(row.id) && row.state === "done")
          ).toEqual([]);
          expect(
            after.events.filter(
              (row) =>
                row.resource_ref === `podcast-episode:${episode}` &&
                row.type === "podcast.episode.deleted"
            )
          ).toEqual([]);
        } finally {
          grantSpy.mockRestore();
        }
      });
    }
  );

  it.each([
    { shared: false, cleared: false },
    { shared: false, cleared: true },
    { shared: true, cleared: false },
    { shared: true, cleared: true },
  ])(
    "holds domain finalization after physical execution (shared=$shared, cleared=$cleared)",
    async ({ shared, cleared }) => {
      await withReviewedEpisodeFile(async ({ repo, show, episode, fileA, fileB }) => {
        if (shared)
          await new OwnershipGraph(dbCtx.handle.db).observeFile(fileA.path, {
            ownerKind: "library",
            ownerRef: fileB.id,
          });
        const before = await recycleSnapshot();
        const execute = DeletionExecutor.prototype.execute;
        let drifted = false;
        const spy = vi.spyOn(DeletionExecutor.prototype, "execute")
          .mockImplementation(async function (this: DeletionExecutor, ...args) {
            const result = await execute.apply(this, args);
            expect(result.status).toBe("completed");
            if (cleared)
              await dbCtx.handle.db.updateTable("podcast_episodes").set({ file_asset_id: null })
        .where("identity_id", "=", episode).execute();
            else await repo.linkEpisodeFile(episode, fileB.id);
            drifted = true;
            return result;
          });
        try {
          const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
        expectedFileAssetId: fileA.id,
      });
          expect(drifted).toBe(true);
          expect(result.statusCode, result.body).toBe(409);
          const after = await recycleSnapshot();
          expect((await repo.getEpisode(episode))?.fileAssetId).toBe(cleared ? null : fileB.id);
          expect(after.tombstones).toEqual(before.tombstones);
          expect(after.exclusions).toEqual(before.exclusions);
          expect(
            after.events.filter(
              (row) =>
                row.type === "podcast.episode.deleted" &&
                row.resource_ref === `podcast-episode:${episode}`
            )
          ).toEqual([]);
          expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
          if (shared) {
            expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
            expect(after.files).toEqual(before.files);
            expect(after.recycleItems).toEqual(before.recycleItems);
          } else {
            expect(existsSync(fileA.path)).toBe(false);
            expect(after.recycleItems).toHaveLength(before.recycleItems.length + 1);
          }
          expect(
            after.plans.filter((row) => !before.plans.some((old) => old.id === row.id))
          ).toMatchObject([{ status: "needs_review" }]);
        } finally {
          spy.mockRestore();
        }
      });
    }
  );

  it.each([false, true])(
    "rolls back attachment finalization if the deliberate fence fails (shared=%s)",
    async (shared) => {
      await withReviewedEpisodeFile(async ({ show, episode, fileA, fileB }) => {
        if (shared)
          await new OwnershipGraph(dbCtx.handle.db).observeFile(fileA.path, {
            ownerKind: "library",
            ownerRef: fileB.id,
          });
        const before = await recycleSnapshot();
        const spy = vi.spyOn(TombstoneService.prototype, "record")
          .mockRejectedValueOnce(new Error("fixture fence persistence failed"));
        try {
          const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, {
        expectedFileAssetId: fileA.id,
      });
          expect(result.statusCode).toBe(500);
          expect(spy).toHaveBeenCalledOnce();
          const after = await recycleSnapshot();
          expect(after.episodes).toEqual(before.episodes);
          expect(after.tombstones).toEqual(before.tombstones);
          expect(
            after.events.filter(
              (row) =>
                row.type === "podcast.episode.deleted" &&
                row.resource_ref === `podcast-episode:${episode}`
            )
          ).toEqual([]);
          expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
          if (shared) {
            expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
            expect(after.files).toEqual(before.files);
          } else {
            expect(existsSync(fileA.path)).toBe(false);
            expect(after.recycleItems).toHaveLength(before.recycleItems.length + 1);
          }
        } finally {
          spy.mockRestore();
        }
      });
    }
  );

  it.each([
    { label: "null", expectedFileAssetId: null },
    { label: "empty identity", expectedFileAssetId: "" },
    { label: "oversized identity", expectedFileAssetId: "x".repeat(201) },
    { label: "non-string identity", expectedFileAssetId: 42 },
  ])("rejects $label expectedFileAssetId without treating it as legacy omission", async ({ expectedFileAssetId }) => {
    await withReviewedEpisodeFile(async ({ show, episode, fileA, fileB }) => {
      const before = await recycleSnapshot();
      const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`, { expectedFileAssetId });
      expect(result.statusCode, result.body).toBe(400);
      expect(await recycleSnapshot()).toEqual(before);
      expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
      expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
    });
  });

  it.each([
    { label: "empty", identity: "" },
    { label: "oversized", identity: "x".repeat(201) },
    { label: "binary", identity: Buffer.from("private-binary-pointer") },
    { label: "NUL suffix", identity: "short\0" + "x".repeat(300_000) },
  ])("attachment reader holds $label identity without publishing it or changing storage", async ({ identity }) => {
    await withReviewedEpisodeFile(async ({ show, episode, fileA, fileB }) => {
      const db = dbCtx.handle.db;
      const source = await db.selectFrom("file_assets").selectAll().where("id", "=", fileA.id).executeTakeFirstOrThrow();
      const corruptId = identity as unknown as string;
      await db.insertInto("file_assets").values({ ...source, id: corruptId, path: path.join(path.dirname(fileA.path), "invalid-pointer.mp3") }).execute();
      const hydratedBytes: number[] = [];
      const originalSelect = db.selectFrom.bind(db);
      const selectSpy = vi.spyOn(db, "selectFrom").mockImplementation(((table: never) => originalSelect(table).withPlugin({
        transformQuery({ node }) { return node; },
        async transformResult({ result }) {
          for (const row of result.rows) if (Object.hasOwn(row, "attached") && Object.hasOwn(row, "fileAssetId")) {
            const value = row.fileAssetId;
            hydratedBytes.push(typeof value === "string" ? Buffer.byteLength(value) : Buffer.isBuffer(value) ? value.length : 0);
          }
          return result;
        },
      })) as typeof db.selectFrom);
      try {
        await db.updateTable("podcast_episodes").set({ file_asset_id: corruptId }).where("identity_id", "=", episode).execute();
        const before = await recycleSnapshot();
        const read = await api("GET", `/podcasts/${show}/episodes/${episode}`);
        expect(read.statusCode, read.body).toBe(409);
        expect(read.json()).not.toHaveProperty("episode");
        expect(hydratedBytes).toHaveLength(1);
        expect(hydratedBytes[0]).toBeLessThanOrEqual(800);
        expect(await recycleSnapshot()).toEqual(before);
        expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
        expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
      } finally {
        selectSpy.mockRestore();
        await db.updateTable("podcast_episodes").set({ file_asset_id: fileA.id }).where("identity_id", "=", episode).execute();
        await db.deleteFrom("file_assets").where("id", "=", corruptId).execute();
      }
    });
  });

  it("attachment reader preserves a valid multibyte opaque identity without storage changes", async () => {
    await withReviewedEpisodeFile(async ({ show, episode, fileA }) => {
      const db = dbCtx.handle.db;
      const identity = "\u8b58\u5225\u5b50".repeat(50);
      const source = await db.selectFrom("file_assets").selectAll().where("id", "=", fileA.id).executeTakeFirstOrThrow();
      await db.insertInto("file_assets").values({ ...source, id: identity, path: path.join(path.dirname(fileA.path), "unicode-pointer.mp3") }).execute();
      try {
        await db.updateTable("podcast_episodes").set({ file_asset_id: identity }).where("identity_id", "=", episode).execute();
        const before = await recycleSnapshot();
        const read = await api("GET", `/podcasts/${show}/episodes/${episode}`);
        expect(read.statusCode, read.body).toBe(200);
        expect(read.json().episode.fileAssetId).toBe(identity);
        expect(await recycleSnapshot()).toEqual(before);
      } finally {
        await db.updateTable("podcast_episodes").set({ file_asset_id: fileA.id }).where("identity_id", "=", episode).execute();
        await db.deleteFrom("file_assets").where("id", "=", identity).execute();
      }
    });
  });

  it("refuses a correctly witnessed episode under a sibling show before any deletion effects", async () => {
    await withReviewedEpisodeFile(async ({ sibling, episode, fileA, fileB }) => {
      const before = await recycleSnapshot();
      const result = await api("DELETE", `/podcasts/${sibling}/episodes/${episode}/file`, {
        expectedFileAssetId: fileA.id,
      });
      expect(result.statusCode, result.body).toBe(404);
      expect(await recycleSnapshot()).toEqual(before);
      expect(readFileSync(fileA.path)).toEqual(fileA.bytes);
      expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
    });
  });

  it.each([
    { label: "legacy omitted body", reviewed: false, emptyBody: false },
    { label: "legacy empty body", reviewed: false, emptyBody: true },
    { label: "matching explicit asset witness", reviewed: true, emptyBody: false },
  ])("retains successful recycle for $label", async ({ reviewed, emptyBody }) => {
    await withReviewedEpisodeFile(async ({ repo, show, episode, fileA, fileB }) => {
      const result = await api("DELETE", `/podcasts/${show}/episodes/${episode}/file`,
        reviewed ? { expectedFileAssetId: fileA.id } : emptyBody ? {} : undefined);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({ removed: true, recycled: fileA.path });
      expect(existsSync(fileA.path)).toBe(false);
      expect(readFileSync(fileB.path)).toEqual(fileB.bytes);
      expect(await repo.getEpisode(episode)).toMatchObject({ fileAssetId: null, monitored: false, wanted: false });
      const tombstone = await dbCtx.handle.db.selectFrom("deletion_tombstones").selectAll()
        .where("resource_ref", "=", `podcast-episode:${episode}`).where("cleared_at", "is", null).executeTakeFirstOrThrow();
      expect(tombstone.reason).toBe("operator_deleted");
    });
  });

  it.each([
    { role: "user" as const, observe: false, label: "viewer Normal" },
    { role: "user" as const, observe: true, label: "viewer Observe" },
    { role: "admin" as const, observe: true, label: "admin Observe" },
  ])("Wanted GET preserves rows and sibling scope for $label", async ({ role, observe }) => {
    const db = dbCtx.handle.db;
    const repo = new PodcastRepository(db);
    const settingKeys = ["runtime.denyAllSideEffects", "runtime.shadowObserve.since"];
    const originalSettings = await db.selectFrom("app_settings").selectAll()
      .where("key", "in", settingKeys).execute();
    const shows: string[] = [];
    const episodes: string[] = [];
    try {
      const meta = parsePodcastFeed(FEED(base)).show;
      const showA = await repo.createShow({
        feedUrl: `${base}/wanted-a-${randomUUID()}.xml`,
        meta: { ...meta, title: `Read-only Wanted A ${role} ${observe}` },
      });
      shows.push(showA);
      const showB = await repo.createShow({
        feedUrl: `${base}/wanted-b-${randomUUID()}.xml`,
        meta: { ...meta, title: `Read-only Wanted B ${role} ${observe}` },
      });
      shows.push(showB);
      const episodeA = await repo.upsertEpisode(showA, wantedEpisode("ordinary-a", 2));
      episodes.push(episodeA);
      const episodeB = await repo.upsertEpisode(showB, wantedEpisode("retained-b", 1));
      episodes.push(episodeB);
      await db.updateTable("podcast_episodes")
        .set({ wanted: 0, updated_at: "2020-01-01T00:00:00.000Z" })
        .where("identity_id", "=", episodeA).execute();
      await db.updateTable("podcast_episodes")
        .set({ wanted: 1, monitored: 0, updated_at: "2020-01-02T00:00:00.000Z" })
        .where("identity_id", "=", episodeB).execute();
      let requestCookie = cookie;
      if (role === "user") {
        const username = `podcast-wanted-viewer-${observe ? "observe" : "normal"}`;
        await createUser(db, { username, password: "correct-horse-battery", role });
        const login = await app.inject({
          method: "POST",
          url: "/api/v1/auth/login",
          payload: { username, password: "correct-horse-battery" },
        });
        expect(login.statusCode).toBe(200);
        expect(login.json().user.role).toBe("user");
        requestCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
        expect(requestCookie).not.toBe(cookie);
      }
      const session = await app.inject({
        method: "GET", url: "/api/v1/auth/session", headers: { cookie: requestCookie },
      });
      expect(session.statusCode).toBe(200);
      expect(session.json().user.role).toBe(role);
      await runtime.mode.setObserve(observe);
      const mode = await app.inject({
        method: "GET", url: "/api/v1/operations/observe", headers: { cookie: requestCookie },
      });
      expect(mode.statusCode).toBe(200);
      expect(mode.json().observe).toBe(observe);
      const before = await wantedSnapshot();
      const requestsBefore = stubRequests;
      const read = await app.inject({
        method: "GET", url: `/api/v1/podcasts/${showA}/wanted`,
        headers: { cookie: requestCookie },
      });
      expect(read.statusCode).toBe(200);
      expect(read.json().wanted).toMatchObject([
        { identityId: episodeA, showIdentityId: showA, guid: "ordinary-a", wanted: true },
      ]);
      expect(read.json().wanted).toHaveLength(1);
      const attachment = await app.inject({ method: "GET", url: `/api/v1/podcasts/${showA}/episodes/${episodeA}`,
        headers: { cookie: requestCookie } });
      expect(attachment.statusCode, attachment.body).toBe(200);
      expect(attachment.json()).toEqual({ episode: { identityId: episodeA, showIdentityId: showA, fileAssetId: null } });
      expect(await wantedSnapshot()).toEqual(before);
      expect(await repo.getEpisode(episodeA)).toMatchObject({ wanted: false });
      expect(await repo.getEpisode(episodeB)).toMatchObject({ wanted: true, monitored: false });
      const repeated = await app.inject({
        method: "GET", url: `/api/v1/podcasts/${showA}/wanted`,
        headers: { cookie: requestCookie },
      });
      expect(repeated.statusCode).toBe(200);
      expect(repeated.json()).toEqual(read.json());
      const sibling = await app.inject({
        method: "GET", url: `/api/v1/podcasts/${showB}/wanted`,
        headers: { cookie: requestCookie },
      });
      expect(sibling.statusCode).toBe(200);
      expect(sibling.json().wanted).toEqual([]);
      expect(await wantedSnapshot()).toEqual(before);
      expect(stubRequests).toBe(requestsBefore);
    } finally {
      await db.deleteFrom("app_settings").where("key", "in", settingKeys).execute();
      if (originalSettings.length) await db.insertInto("app_settings").values(originalSettings).execute();
      if (shows.length) {
        await db.deleteFrom("podcast_episodes").where("show_identity_id", "in", shows).execute();
        await db.deleteFrom("podcast_shows").where("identity_id", "in", shows).execute();
      }
      if (shows.length || episodes.length)
        await db.deleteFrom("media_identities").where("id", "in", [...shows, ...episodes]).execute();
    }
  });

  it("Wanted GET preserves enclosure, skip and reviewed-missing eligibility without normalizing storage", async () => {
    const db = dbCtx.handle.db;
    const repo = new PodcastRepository(db);
    const shows: string[] = [];
    const episodeIds: string[] = [];
    const fileIds: string[] = [];
    try {
      const meta = parsePodcastFeed(FEED(base)).show;
      const target = await repo.createShow({ feedUrl: `${base}/wanted-eligibility-${randomUUID()}.xml`, meta });
      shows.push(target);
      const parentOff = await repo.createShow({
        feedUrl: `${base}/wanted-parent-off-${randomUUID()}.xml`, meta, monitored: false,
      });
      shows.push(parentOff);
      const add = async (guid: string, day: number, show = target, enclosure = true) => {
        const episode = wantedEpisode(guid, day);
        const id = await repo.upsertEpisode(show, enclosure ? episode : { ...episode, enclosureUrl: null });
        episodeIds.push(id);
        return id;
      };
      const ordinary = await add("ordinary", 2);
      const reviewed = await add("reviewed-missing", 5);
      const unreviewed = await add("unreviewed-missing", 6);
      const present = await add("present", 4);
      const noAudio = await add("no-audio", 7, target, false);
      const skipped = await add("skipped", 8);
      const off = await add("parent-off", 9, parentOff);
      const attach = async (episodeId: string, missing: boolean, wanted: number) => {
        const id = randomUUID();
        const now = "2020-01-01T00:00:00.000Z";
        fileIds.push(id);
        await db.insertInto("file_assets").values({
          id, path: path.join(tmp, `wanted-metadata-only-${id}.mp3`), size_bytes: 100,
          mtime: now, media_info: null, discovered_at: now, verified_at: now,
          missing_since: missing ? now : null, created_at: now, updated_at: now,
          device_id: null, inode: null, link_count: null, quick_hash: null,
          import_quality: null, post_processing_until: null,
        }).execute();
        await db.updateTable("podcast_episodes")
          .set({ file_asset_id: id, wanted, updated_at: now })
          .where("identity_id", "=", episodeId).execute();
      };
      await attach(reviewed, true, 1);
      await attach(unreviewed, true, 0);
      await attach(present, false, 1);
      await db.updateTable("podcast_episodes")
        .set({ wanted: 0, updated_at: "2020-01-01T00:00:00.000Z" })
        .where("identity_id", "=", ordinary).execute();
      await db.updateTable("podcast_episodes")
        .set({ wanted: 1, updated_at: "2020-01-01T00:00:00.000Z" })
        .where("identity_id", "in", [noAudio, off]).execute();
      await db.updateTable("podcast_episodes")
        .set({ wanted: 1, monitored: 0, updated_at: "2020-01-01T00:00:00.000Z" })
        .where("identity_id", "=", skipped).execute();
      const before = await wantedSnapshot();
      const requestsBefore = stubRequests;
      const read = await api("GET", `/podcasts/${target}/wanted`);
      expect(read.statusCode).toBe(200);
      const wanted = read.json<{ wanted: { identityId: string; wanted: boolean }[] }>().wanted;
      expect(wanted.map((episode) => episode.identityId)).toEqual([reviewed, ordinary]);
      expect(wanted.every((episode) => episode.wanted)).toBe(true);
      expect((await api("GET", `/podcasts/${parentOff}/wanted`)).json().wanted).toEqual([]);
      expect(await wantedSnapshot()).toEqual(before);
      expect(stubRequests).toBe(requestsBefore);
    } finally {
      if (shows.length) {
        await db.deleteFrom("podcast_episodes").where("show_identity_id", "in", shows).execute();
        await db.deleteFrom("podcast_shows").where("identity_id", "in", shows).execute();
      }
      if (fileIds.length) await db.deleteFrom("file_assets").where("id", "in", fileIds).execute();
      if (shows.length || episodeIds.length)
        await db.deleteFrom("media_identities").where("id", "in", [...shows, ...episodeIds]).execute();
    }
  });

  it("searches by name through the keyless directory and drops results without a feed", async () => {
    const res = await api("GET", "/podcasts/search?q=stub");
    expect(res.statusCode).toBe(200);
    const body = res.json<{ results: { title: string; feedUrl: string; genres: string[]; explicit: boolean | null; subscribed: boolean }[] }>();
    expect(body.results).toHaveLength(1);
    expect(res.json().results[0].artworkUrl).toBeNull();
    const approved = await api("GET", "/podcasts/search?q=approved");
    expect(approved.statusCode).toBe(200);
    expect(approved.json().results[0].artworkUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
    expect(body.results[0]).toMatchObject({ title: "Stub Cast (stub)", feedUrl: `${base}/feed.xml`, genres: ["Technology"], explicit: true, subscribed: false });
    expect((await api("GET", "/podcasts/search?q=s")).statusCode).toBe(400);
  });

  it("previews a feed without subscribing and rejects a non-feed URL", async () => {
    const res = await api("POST", "/podcasts/preview", { feedUrl: `${base}/feed.xml` });
    expect(res.statusCode).toBe(200);
    expect(res.json().show.imageUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
    expect(res.json()).toMatchObject({
      show: { title: "Stub Cast", author: "Stubber", explicit: true, categories: ["Technology"], link: `${base}/site` },
      episodeCount: 3,
      withEnclosure: 2,
      hasChapters: true,
      alreadySubscribed: false,
      latestPublishedAt: "2024-03-04T10:00:00.000Z",
    });
    expect((await api("GET", "/podcasts")).json<{ shows: unknown[] }>().shows).toHaveLength(0);
    const bad = await api("POST", "/podcasts/preview", { feedUrl: `${base}/not-a-feed` });
    expect(bad.statusCode).toBe(400);
  });

  it("refuses a feed preview for a viewer and never echoes the fetch error (D6)", async () => {
    const username = "podcast-preview-viewer";
    await createUser(dbCtx.handle.db, { username, password: "correct-horse-battery", role: "user" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username, password: "correct-horse-battery" },
    });
    expect(login.statusCode).toBe(200);
    const viewerCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const viewer = await app.inject({
      method: "POST",
      url: "/api/v1/podcasts/preview",
      headers: { cookie: viewerCookie },
      payload: { feedUrl: `${base}/feed.xml` },
    });
    expect(viewer.statusCode).toBe(403);

    const failed = await api("POST", "/podcasts/preview", { feedUrl: `${base}/private.xml` });
    expect(failed.statusCode).toBe(400);
    expect(failed.json().message).toBe("could not fetch feed: authentication failed");
    expect(failed.body).not.toContain(base);
    expect(failed.body).not.toContain("127.0.0.1");
    expect(failed.body).not.toContain("private.xml");
  });

  it("subscribes with the whole catalogue visible, retention and a bounded backfill; refuses a duplicate", async () => {
    const res = await api("POST", "/podcasts", { feedUrl: `${base}/feed.xml`, retentionKeepRecent: 5, backfill: true, backfillNewest: 10 });
    expect(res.statusCode).toBe(201);
    showId = res.json<{ showId: string }>().showId;
    const dup = await api("POST", "/podcasts", { feedUrl: `${base}/feed.xml` });
    expect(dup.statusCode).toBe(409);

    const list = await api("GET", "/podcasts");
    expect(list.json().shows[0].imageUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
    const show = list.json<{ shows: { identityId: string; counts: { all: number; wanted: number }; retentionKeepRecent: number; paused: boolean }[] }>().shows[0]!;
    expect(show).toMatchObject({ identityId: showId, counts: { all: 3, wanted: 2 }, retentionKeepRecent: 5, paused: false });

    const detail = await api("GET", `/podcasts/${showId}?filter=wanted&sort=oldest`);
    expect(detail.json().show.imageUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
    const body = detail.json<{ episodes: { title: string; wanted: boolean; chaptersUrl: string | null; enclosureLength: number | null }[]; counts: Record<string, number>; source: { backfill: { requested: boolean; done: boolean } } }>();
    expect(body.episodes.map((e) => e.title)).toEqual(["Ep One", "Ep Two"]);
    expect(body.episodes[0]).toMatchObject({ chaptersUrl: `${base}/ep1.json`, enclosureLength: 1000 });
    expect(body.counts).toMatchObject({ all: 3, wanted: 2, downloaded: 0, skipped: 0, failed: 0 });
    expect(body.source.backfill).toMatchObject({ requested: true, done: false });
    for (const sort of ["size-asc", "size-desc"]) {
      const sorted = await api("GET", `/podcasts/${showId}?sort=${sort}&limit=2`);
      expect(sorted.statusCode).toBe(200);
      expect(sorted.json().show.sizeBytes).toBe(0);
      const page = sorted.json<{ episodes: { identityId: string; sizeBytes: number }[]; total: number }>();
      expect(page.total).toBe(3);
      expect(page.episodes.every((episode) => episode.sizeBytes === 0)).toBe(true);
      const ids = (await api("GET", `/podcasts/${showId}?sort=${sort}&limit=3`)).json<{ episodes: { identityId: string }[] }>().episodes.map((episode) => episode.identityId);
      expect(ids).toEqual([...ids].sort());
      expect(page.episodes.map((episode) => episode.identityId)).toEqual(ids.slice(0, 2));
    }
    expect((await api("GET", "/podcasts/search?q=stub")).json<{ results: { subscribed: boolean }[] }>().results[0]!.subscribed).toBe(true);
  });

  it("skips and un-skips an episode, and queues a manual download as a durable job", async () => {
    const detail = await api("GET", `/podcasts/${showId}?filter=wanted`);
    const [epOne] = detail.json<{ episodes: { identityId: string }[] }>().episodes;
    const skip = await api("POST", `/podcasts/${showId}/episodes/${epOne!.identityId}/skip`, { skip: true });
    expect(skip.statusCode).toBe(200);
    let counts = (await api("GET", `/podcasts/${showId}`)).json<{ counts: Record<string, number> }>().counts;
    expect(counts).toMatchObject({ wanted: 1, skipped: 1 });

    const dl = await api("POST", `/podcasts/${showId}/episodes/${epOne!.identityId}/download`);
    expect(dl.statusCode).toBe(200);
    const outcome = dl.json<{ queued: boolean; jobId: string | null; reason: string | null }>();
    // the manual download re-monitors the episode; whether it is queued depends on the runtime
    // mode — either way the answer says so instead of pretending
    if (outcome.queued) {
      const job = await runtime.engine.get(outcome.jobId!);
      expect(job?.type).toBe("podcasts.download");
    } else {
      expect(outcome.reason).toBeTruthy();
    }
    counts = (await api("GET", `/podcasts/${showId}`)).json<{ counts: Record<string, number> }>().counts;
    expect(counts.skipped).toBe(0);

    const noAudio = (await api("GET", `/podcasts/${showId}?filter=all&sort=oldest`)).json<{ episodes: { identityId: string; title: string }[] }>().episodes.find((e) => e.title === "Trailer")!;
    expect((await api("POST", `/podcasts/${showId}/episodes/${noAudio.identityId}/download`)).statusCode).toBe(400);
  });

  it("OM079: retries every failed episode of a show in one request", async () => {
    const db = dbCtx.handle.db;
    const recompute = vi.spyOn(PodcastRepository.prototype, "recomputeWanted");
    await db
      .updateTable("podcast_episodes")
      .set({ last_error: "HTTP 503" })
      .where("show_identity_id", "=", showId)
      .where("file_asset_id", "is", null)
      .execute();
    try {
      const failedCount = (await api("GET", `/podcasts/${showId}`)).json<{ counts: { failed: number } }>().counts.failed;
      expect(failedCount).toBe(3);
      const res = await api("POST", `/podcasts/${showId}/episodes/retry-failed`);
      expect(res.statusCode).toBe(200);
      const body = res.json<{ requested: number; failedTotal: number; queued: number; notQueued: number; reason: string | null }>();
      expect(body).toMatchObject({ requested: 3, failedTotal: 3 });
      expect(recompute).toHaveBeenCalledTimes(body.queued > 0 ? 1 : 0);
      // the trailer has no audio; the rest are queued or answered with the gate's reason
      expect(body.queued + body.notQueued).toBe(3);
      expect(body.notQueued).toBeGreaterThanOrEqual(1);
      if (body.queued === 0) expect(body.reason).toBeTruthy();
      expect((await api("POST", `/podcasts/missing-show/episodes/retry-failed`)).statusCode).toBe(404);
    } finally {
      recompute.mockRestore();
      await db
        .updateTable("podcast_episodes")
        .set({ last_error: null })
        .where("show_identity_id", "=", showId)
        .execute();
    }
  });

  it("OM076: moves a broken subscription to a new feed URL after the new feed parses", async () => {
    const db = dbCtx.handle.db;
    await db
      .updateTable("monitorable_sources")
      .set({ last_error: "HTTP 404" })
      .where("identity_ref", "=", showId)
      .execute();
    const original = (await api("GET", `/podcasts/${showId}`)).json<{ show: { feedUrl: string } }>().show.feedUrl;
    const moved = await api("POST", `/podcasts/${showId}/feed-url`, { feedUrl: `${base}/feed.xml?moved=1` });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json()).toMatchObject({ ok: true, feedUrl: `${base}/feed.xml?moved=1`, episodesInFeed: 3 });
    const after = (await api("GET", `/podcasts/${showId}`)).json<{ show: { feedUrl: string }; source: { lastError: string | null } }>();
    expect(after.show.feedUrl).toBe(`${base}/feed.xml?moved=1`);
    expect(after.source.lastError).toBeNull();
    expect((await api("POST", `/podcasts/${showId}/feed-url`, { feedUrl: "not a url" })).statusCode).toBe(400);
    expect((await api("POST", `/podcasts/${showId}/feed-url`, { feedUrl: original })).statusCode).toBe(200);
  });

  it("publishes a downloaded episode to an Audiobookshelf podcast library on request", async () => {
    // audit 2026-12-24, finding 6: podcasts.publish existed but had no route and no trigger
    const db = dbCtx.handle.db;
    const episode = (await api("GET", `/podcasts/${showId}?filter=all&sort=oldest`))
      .json<{ episodes: { identityId: string; title: string }[] }>()
      .episodes.find((item) => item.title !== "Ep One")!;
    const now = new Date().toISOString();
    const integrationId = randomUUID();
    await db.insertInto("integrations").values({
      id: integrationId, kind: "audiobookshelf", name: "ABS", settings: JSON.stringify({ url: "http://127.0.0.1:9" }),
      enabled: 1, last_health: null, last_health_at: null, created_at: now, updated_at: now,
    } as never).execute();
    const publish = (body: unknown) => api("POST", `/podcasts/${showId}/episodes/${episode.identityId}/publish`, body);
    try {
      // nothing downloaded yet
      expect((await publish({ integrationId })).statusCode).toBe(400);
      const fileId = randomUUID();
      const filePath = path.join(tmp, "Publish Show", "episode-publish.mp3");
      await db.insertInto("file_assets").values({
        id: fileId, path: filePath, size_bytes: 13, mtime: now, media_info: null, discovered_at: now,
        verified_at: now, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null,
        link_count: null, quick_hash: null, import_quality: null, post_processing_until: null,
      }).execute();
      await db.updateTable("podcast_episodes").set({ file_asset_id: fileId, updated_at: now })
        .where("identity_id", "=", episode.identityId).execute();
      try {
        expect((await publish({ integrationId: "unknown" })).statusCode).toBe(400);
        const queued = await publish({ integrationId });
        expect(queued.statusCode, queued.body).toBe(202);
        expect(queued.json()).toMatchObject({ queued: true, folder: path.dirname(filePath) });
        const job = await db.selectFrom("jobs").select(["type", "payload", "resource_ref"])
          .where("id", "=", queued.json<{ jobId: string }>().jobId).executeTakeFirstOrThrow();
        expect(job.type).toBe("podcasts.publish");
        expect(job.resource_ref).toBe(`podcast-episode:${episode.identityId}`);
        expect(JSON.parse(job.payload)).toEqual({
          episodeId: episode.identityId, integrationId, folder: path.dirname(filePath),
        });
        // a second click while it is queued is the same job
        expect((await publish({ integrationId })).json<{ jobId: string }>().jobId).toBe(queued.json<{ jobId: string }>().jobId);
      } finally {
        await db.updateTable("podcast_episodes").set({ file_asset_id: null })
          .where("identity_id", "=", episode.identityId).execute();
        await db.deleteFrom("jobs").where("type", "=", "podcasts.publish").execute();
        await db.deleteFrom("file_assets").where("id", "=", fileId).execute();
      }
    } finally {
      await db.deleteFrom("integrations").where("id", "=", integrationId).execute();
    }
  });

  it("routes episode-file deletion through the journal, records a tombstone, and blocks re-download", async () => {
    const episode = (await api("GET", `/podcasts/${showId}?filter=all&sort=oldest`))
      .json<{ episodes: { identityId: string; title: string }[] }>()
      .episodes.find((item) => item.title === "Ep One")!;
    const filePath = path.join(tmp, "episode-delete.mp3");
    writeFileSync(filePath, "podcast audio");
    const fileId = randomUUID();
    const now = new Date().toISOString();
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: fileId,
        path: filePath,
        size_bytes: 13,
        mtime: now,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    await dbCtx.handle.db
      .updateTable("podcast_episodes")
      .set({ file_asset_id: fileId, wanted: 0, monitored: 1, updated_at: now })
      .where("identity_id", "=", episode.identityId)
      .execute();

    const removed = await api("DELETE", `/podcasts/${showId}/episodes/${episode.identityId}/file`);
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json()).toMatchObject({ removed: true, recycled: filePath });
    expect(existsSync(filePath)).toBe(false);
    expect(
      await dbCtx.handle.db
        .selectFrom("podcast_episodes")
        .select(["file_asset_id", "wanted", "monitored"])
        .where("identity_id", "=", episode.identityId)
        .executeTakeFirstOrThrow()
    ).toEqual({ file_asset_id: null, wanted: 0, monitored: 0 });

    const tombstone = await dbCtx.handle.db
      .selectFrom("deletion_tombstones")
      .select(["resource_ref", "identity_id", "reason", "blocks_reacquire", "created_by"])
      .where("resource_ref", "=", `podcast-episode:${episode.identityId}`)
      .where("cleared_at", "is", null)
      .executeTakeFirstOrThrow();
    expect(tombstone).toMatchObject({
      resource_ref: `podcast-episode:${episode.identityId}`,
      identity_id: episode.identityId,
      reason: "operator_deleted",
      blocks_reacquire: 1,
    });
    expect(tombstone.created_by).toEqual(expect.any(String));

    const retry = await api("POST", `/podcasts/${showId}/episodes/${episode.identityId}/download`);
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ queued: false, jobId: null });
    expect(retry.json().reason).toMatch(/tombstone/);
    const audit = await dbCtx.handle.db
      .selectFrom("events")
      .select(["type", "resource_ref"])
      .where("type", "=", "podcast.episode.deleted")
      .where("resource_ref", "=", `podcast-episode:${episode.identityId}`)
      .executeTakeFirst();
    expect(audit).toEqual({ type: "podcast.episode.deleted", resource_ref: `podcast-episode:${episode.identityId}` });
  });

  it("routes retention pruning through the same command and records a retention tombstone", async () => {
    const created = await api("POST", "/podcasts", {
      feedUrl: `${base}/feed.xml?retention=command`,
      retentionKeepRecent: 1,
    });
    expect(created.statusCode, created.body).toBe(201);
    const retentionShowId = created.json<{ showId: string }>().showId;
    const episodes = (await api("GET", `/podcasts/${retentionShowId}?filter=all&sort=oldest`))
      .json<{ episodes: { identityId: string; title: string }[] }>()
      .episodes.filter((item) => item.title !== "Trailer");
    const files = episodes.map((episode) => ({
      episode,
      path: path.join(tmp, `retention-${episode.identityId}.mp3`),
      id: randomUUID(),
    }));
    for (const [index, item] of files.entries()) {
      writeFileSync(item.path, `retention audio ${index}`);
      const now = new Date().toISOString();
      await dbCtx.handle.db
        .insertInto("file_assets")
        .values({
          id: item.id,
          path: item.path,
          size_bytes: 16,
          mtime: now,
          media_info: null,
          discovered_at: now,
          verified_at: now,
          missing_since: null,
          created_at: now,
          updated_at: now,
          device_id: null,
          inode: null,
          link_count: null,
          quick_hash: null,
          import_quality: null,
          post_processing_until: null,
        })
        .execute();
      await dbCtx.handle.db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: item.id, wanted: 0, monitored: 1, updated_at: now })
        .where("identity_id", "=", item.episode.identityId)
        .execute();
    }

    // OM077: the preview names what a saved or an unsaved rule would remove, with its size.
    const preview = await api("GET", `/podcasts/${retentionShowId}/retention-preview`);
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json()).toMatchObject({ candidateCount: files.length - 1, candidateBytes: 16 * (files.length - 1) });
    const unsaved = await api("GET", `/podcasts/${retentionShowId}/retention-preview?keepRecent=none`);
    expect(unsaved.json()).toMatchObject({ rules: { keepRecent: null }, candidateCount: 0, candidateBytes: 0 });
    expect((await api("GET", `/podcasts/${retentionShowId}/retention-preview?keepRecent=0`)).statusCode).toBe(400);

    const retention = await applyPodcastRetention(
      dbCtx.handle.db,
      retentionShowId,
      {
        remove: async ({ episodeIdentityId, file, title }) => {
          const result = await runtime.commands.deletePodcastEpisodeFile(
            episodeIdentityId,
            { file, title, reason: "retention_pruned", createdBy: null },
            randomUUID()
          );
          return result.status === "removed"
            ? { status: "removed" as const }
            : { status: "reconciliation_required" as const, reason: result.reason };
        },
      },
      1
    );
    expect(retention.pruned).toHaveLength(1);
    const pruned = files[0]!;
    expect(retention.pruned[0]).toEqual({ episodeIdentityId: pruned.episode.identityId, path: pruned.path });
    expect(existsSync(pruned.path)).toBe(false);
    expect(existsSync(files[1]!.path)).toBe(true);
    const tombstone = await dbCtx.handle.db
      .selectFrom("deletion_tombstones")
      .select(["reason", "detail", "created_by", "blocks_reacquire"])
      .where("resource_ref", "=", `podcast-episode:${pruned.episode.identityId}`)
      .where("cleared_at", "is", null)
      .executeTakeFirstOrThrow();
    expect(tombstone).toEqual({
      reason: "retention_pruned",
      detail: "Podcast episode file pruned by the configured retention policy",
      created_by: null,
      blocks_reacquire: 1,
    });
    await api("DELETE", `/podcasts/${retentionShowId}`);
  });

  it("stores private-feed credentials sealed, never in the URL, and uses them when polling", async () => {
    const denied = await api("POST", "/podcasts/preview", { feedUrl: `${base}/private.xml` });
    expect(denied.statusCode).toBe(400);
    const preview = await api("POST", "/podcasts/preview", { feedUrl: `${base}/private.xml`, feedAuth: { username: "feeduser", password: "feedpass" } });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ show: { title: "Private Cast" }, requiresAuth: true });
    // credentials embedded in the URL are split off and sealed; the stored URL stays clean
    const urlWithAuth = `${base.replace("http://", "http://feeduser:feedpass@")}/private.xml`;
    const sub = await api("POST", "/podcasts", { feedUrl: urlWithAuth });
    expect(sub.statusCode).toBe(201);
    const { showId } = sub.json<{ showId: string }>();
    const row = await dbCtx.handle.db.selectFrom("podcast_shows").select(["feed_url", "feed_auth"]).where("identity_id", "=", showId).executeTakeFirstOrThrow();
    expect(row.feed_url).toBe(`${base}/private.xml`);
    expect(row.feed_auth).not.toBeNull();
    expect(row.feed_auth).not.toContain("feedpass");
    const detail = (await api("GET", `/podcasts/${showId}`)).json<{ show: { feedAuthStored: boolean; feedAuthUsername: string | null; feedUrl: string } }>();
    expect(detail.show).toMatchObject({ feedAuthStored: true, feedAuthUsername: "feeduser", feedUrl: `${base}/private.xml` });
    // the monitor polls with the stored credential (a tick must not fail with 401)
    const tick = await runtime.monitor.tick();
    expect(tick).toBeTruthy();
    const src = await dbCtx.handle.db.selectFrom("monitorable_sources").select(["last_error"]).where("identity_ref", "=", showId).executeTakeFirstOrThrow();
    expect(src.last_error).toBeNull();
    expect((await api("PATCH", `/podcasts/${showId}`, { feedAuth: null })).statusCode).toBe(200);
    expect((await api("GET", `/podcasts/${showId}`)).json<{ show: { feedAuthStored: boolean } }>().show.feedAuthStored).toBe(false);
    await api("DELETE", `/podcasts/${showId}`);
  });

  it("retains a temporary redirect locator and clears private auth on permanent and explicit origin changes", async () => {
    const temporary = await api("POST", "/podcasts", { feedUrl: `${base}/temporary.xml` });
    expect(temporary.statusCode).toBe(201);
    const temporaryId = temporary.json<{ showId: string }>().showId;
    expect((await api("POST", `/podcasts/${temporaryId}/refresh`)).statusCode).toBe(200);
    expect((await dbCtx.handle.db.selectFrom("podcast_shows").select("feed_url").where("identity_id", "=", temporaryId).executeTakeFirstOrThrow()).feed_url).toBe(`${base}/temporary.xml`);
    await api("DELETE", `/podcasts/${temporaryId}`);

    const feedAuth = { username: "feeduser", password: "feedpass" };
    for (const explicit of [false, true]) {
      otherAuthorization = "must be cleared";
      const subscription = await api("POST", "/podcasts", { feedUrl: `${base}/${explicit ? "private" : "cross-moved"}.xml`, feedAuth });
      expect(subscription.statusCode).toBe(201);
      const id = subscription.json<{ showId: string }>().showId;
      if (explicit) expect((await api("POST", `/podcasts/${id}/feed-url`, { feedUrl: `${otherBase}/feed.xml` })).statusCode).toBe(200);
      expect(otherAuthorization).toBeUndefined();
      expect(await dbCtx.handle.db.selectFrom("podcast_shows").select(["feed_url", "feed_auth"]).where("identity_id", "=", id).executeTakeFirstOrThrow())
        .toEqual({ feed_url: `${otherBase}/feed.xml`, feed_auth: null });
      expect((await dbCtx.handle.db.selectFrom("monitorable_sources").select("locator").where("identity_ref", "=", id).executeTakeFirstOrThrow()).locator).toBe(`${otherBase}/feed.xml`);
      await api("DELETE", `/podcasts/${id}`);
    }
  });

  it("follows a moved feed to its final address and polls conditionally with ETag", async () => {
    const preview = await api("POST", "/podcasts/preview", { feedUrl: `${base}/moved.xml` });
    expect(preview.json()).toMatchObject({ show: { title: "Moved Cast" }, redirectedTo: `${base}/final.xml` });
    const sub = await api("POST", "/podcasts", { feedUrl: `${base}/moved.xml` });
    expect(sub.statusCode).toBe(201);
    const { showId } = sub.json<{ showId: string }>();
    let row = await dbCtx.handle.db.selectFrom("podcast_shows").select(["feed_url", "feed_etag", "feed_last_modified"]).where("identity_id", "=", showId).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ feed_url: `${base}/final.xml`, feed_etag: '"v1"', feed_last_modified: "Tue, 04 Mar 2024 10:00:00 GMT" });
    const src = await dbCtx.handle.db.selectFrom("monitorable_sources").select(["locator", "id"]).where("identity_ref", "=", showId).executeTakeFirstOrThrow();
    expect(src.locator).toBe(`${base}/final.xml`);
    // first tick establishes the cursor; the second is conditional and gets a 304 — no error, no re-parse
    for (let i = 0; i < 3; i++) {
      const r = await runtime.monitor.tick();
      if (!r.sourceId) break;
    }
    await dbCtx.handle.db.updateTable("monitorable_sources").set({ next_check_at: "2000-01-01T00:00:00.000Z" }).where("id", "=", src.id).execute();
    const again = await runtime.monitor.tick();
    expect(again).toBeTruthy();
    const after = await dbCtx.handle.db.selectFrom("monitorable_sources").select(["last_error", "last_success_at"]).where("id", "=", src.id).executeTakeFirstOrThrow();
    expect(after.last_error).toBeNull();
    expect(after.last_success_at).not.toBeNull();
    row = await dbCtx.handle.db.selectFrom("podcast_shows").select(["feed_url", "feed_etag", "feed_last_modified"]).where("identity_id", "=", showId).executeTakeFirstOrThrow();
    expect(row.feed_etag).toBe('"v1"');
    await api("DELETE", `/podcasts/${showId}`);
  });

  it("updates settings (monitoring pauses the source), refreshes the catalogue and unsubscribes keeping files", async () => {
    const patch = await api("PATCH", `/podcasts/${showId}`, { monitored: false, retentionKeepRecent: null });
    expect(patch.statusCode).toBe(200);
    let detail = (await api("GET", `/podcasts/${showId}`)).json<{ show: { monitored: boolean; retentionKeepRecent: number | null }; source: { paused: boolean } }>();
    expect(detail.show).toMatchObject({ monitored: false, retentionKeepRecent: null });
    expect(detail.source.paused).toBe(true);

    const refresh = await api("POST", `/podcasts/${showId}/refresh`);
    expect(refresh.statusCode).toBe(200);
    expect(refresh.json()).toMatchObject({ ok: true, episodesInFeed: 3 });

    const backfill = await api("POST", `/podcasts/${showId}/backfill`, { newest: 2 });
    expect(backfill.statusCode).toBe(200);

    const del = await api("DELETE", `/podcasts/${showId}`);
    expect(del.statusCode).toBe(200);
    expect(del.json()).toMatchObject({ ok: true, episodesRemoved: 3, filesKept: true });
    expect((await api("GET", `/podcasts/${showId}`)).statusCode).toBe(404);
    detail = (await api("GET", "/podcasts")).json();
    expect((detail as unknown as { shows: unknown[] }).shows).toHaveLength(0);
    const sources = await dbCtx.handle.db.selectFrom("monitorable_sources").select("id").where("kind", "=", "podcast").execute();
    expect(sources).toHaveLength(0);
  });
});

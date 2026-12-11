import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import type { HttpRequester } from "@mediarr/networking";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { RecycleBin, type Recycler } from "@mediarr/storage";
import { testRecycler } from "@mediarr/storage/testing";
import type { FfprobeRunner } from "@mediarr/storage";
import { PodcastRepository } from "./repository.js";
import { applyPodcastRetention, type PodcastRetentionDeleter } from "./retention.js";
import { PodcastEpisodeImport } from "./import.js";
import type { PodcastFeedEpisode } from "./feed.js";
import { testWriteAuthorizer, testDomainImportAuthority } from "@mediarr/storage/testing";
import { FileAssetRepository } from "@mediarr/domain";

const ffprobe: FfprobeRunner = async () => JSON.stringify({ format: { format_name: "mp3", duration: "1530" }, streams: [{ codec_type: "audio", codec_name: "mp3", channels: 2 }] });
const notAudio: FfprobeRunner = async () => JSON.stringify({ format: {}, streams: [] });

/** Test-only adapter that mirrors the production command's post-recycle DB ordering. */
function retentionDeleter(db: Db, recycleBin: Recycler): PodcastRetentionDeleter {
  return {
    async remove({ episodeIdentityId, file, reason }) {
      try {
        await recycleBin.recycleFile(file.path, reason);
        const now = nowIso();
        await db.transaction().execute(async (trx) => {
          await trx
            .updateTable("podcast_episodes")
            .set({ file_asset_id: null, updated_at: now })
            .where("identity_id", "=", episodeIdentityId)
            .where("file_asset_id", "=", file.id)
            .execute();
          await trx
            .updateTable("file_assets")
            .set({ missing_since: now, updated_at: now })
            .where("id", "=", file.id)
            .execute();
        });
        return { status: "removed" as const };
      } catch (error) {
        return {
          status: "reconciliation_required" as const,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}

function ep(guid: string, title: string, pub: string): PodcastFeedEpisode {
  return { guid, title, enclosureUrl: `https://cdn/${guid}.mp3`, enclosureType: "audio/mpeg", publishedAt: pub, durationSeconds: 1530, season: null, episode: null, description: null, enclosureLength: null, episodeType: null, imageUrl: null, link: null, chaptersUrl: null, transcriptUrl: null, extras: { persons: [], alternateEnclosures: [] } };
}

for (const dialect of await testDialects()) {
  describe(`PodcastRepository + retention + import [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let repo: PodcastRepository;
    let tmp: string;
    beforeEach(async () => {
      ctx = await dialect.create();
      await ctx.handle.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
      repo = new PodcastRepository(ctx.handle.db);
      tmp = mkdtempSync(path.join(tmpdir(), "mediarr-pod-repo-"));
    });
    afterEach(async () => {
      await ctx.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    });

    it("creates a show as a podcast-show identity and upserts episodes idempotently by guid", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://feed.xml", meta: { title: "The Daily", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } }, retentionKeepRecent: 2 });
      const kind = await ctx.handle.db.selectFrom("media_identities").select("kind").where("id", "=", showId).executeTakeFirst();
      expect(kind?.kind).toBe("podcast-show");
      // same feed → same show (find-or-create)
      expect(await repo.findOrCreateShow({ feedUrl: "https://feed.xml", meta: { title: "x", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } })).toBe(showId);

      await repo.upsertEpisode(showId, ep("g1", "One", "2024-03-01T00:00:00Z"));
      await repo.upsertEpisode(showId, ep("g1", "One (updated)", "2024-03-01T00:00:00Z")); // same guid → update
      expect(await repo.listEpisodes(showId)).toHaveLength(1);
      expect((await repo.listEpisodes(showId))[0]!.title).toBe("One (updated)");
    });

    it("sorts current disk bytes before pagination, ignoring enclosure claims and preserving unknown last", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://sorting.invalid/feed", meta: { title: "Disk sort", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } });
      const assets = new FileAssetRepository(ctx.handle.db);
      const expected: { identityId: string; sizeBytes: number | null }[] = [];
      const episodeCount = dialect.name === "sqlite" ? 62 : 60;
      for (let i = 0; i < episodeCount; i++) {
        const episode = await repo.upsertEpisode(showId, { ...ep(`size-${i}`, "Same title", `2024-01-${String(28 - i % 28).padStart(2, "0")}T00:00:00Z`), enclosureLength: 999999999 });
        const size = i < 55 ? i * 100 : i === 55 ? 9999 : i === 58 ? Number.MAX_SAFE_INTEGER + 1 : i === 59 ? 5e18 : i >= 60 ? 0.5 : -1;
        if (i !== 57) {
          const file = await assets.upsertByPath({ path: path.join(tmp, `size-${i}.mp3`), sizeBytes: size });
          if (i === 55) await ctx.handle.db.updateTable("file_assets").set({ missing_since: nowIso() }).where("id", "=", file.id).execute();
          await ctx.handle.db.updateTable("podcast_episodes").set({ file_asset_id: file.id }).where("identity_id", "=", episode).execute();
        }
        expected.push({ identityId: episode, sizeBytes: i === 56 || i >= 58 ? null : i >= 55 ? 0 : size });
      }
      const before = await ctx.handle.db.selectFrom("podcast_episodes").selectAll().orderBy("identity_id").execute();
      for (const sort of ["size-asc", "size-desc"] as const) {
        const sorted = [...expected].sort((a, b) => Number(a.sizeBytes === null) - Number(b.sizeBytes === null) ||
          (a.sizeBytes === null || b.sizeBytes === null ? 0 : sort === "size-asc" ? a.sizeBytes - b.sizeBytes : b.sizeBytes - a.sizeBytes) || a.identityId.localeCompare(b.identityId));
        const first = await repo.listEpisodesPage(showId, { sort, limit: 50 });
        const second = await repo.listEpisodesPage(showId, { sort, limit: 50, offset: 50 });
        expect(first.total).toBe(episodeCount);
        expect([...first.episodes, ...second.episodes].map((row) => ({ identityId: row.identityId, sizeBytes: row.sizeBytes }))).toEqual(sorted);
        const downloaded = await repo.listEpisodesPage(showId, { sort, filter: "downloaded", limit: 200 });
        expect(downloaded.total).toBe(episodeCount - 1);
        expect(downloaded.episodes.map((row) => row.identityId)).toEqual(sorted.filter((row) => row.identityId !== expected[57]!.identityId).map((row) => row.identityId));
      }
      expect(await ctx.handle.db.selectFrom("podcast_episodes").selectAll().orderBy("identity_id").execute()).toEqual(before);
    });
    it("filters and counts trailers and bonus episodes as extras (OM086)", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://extras", meta: { title: "S", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } });
      const trailer = ep("t", "Trailer", "2024-01-01T00:00:00Z");
      trailer.episodeType = "trailer";
      const bonus = ep("b", "Bonus", "2024-01-02T00:00:00Z");
      bonus.episodeType = "bonus";
      const full = ep("f", "Full", "2024-01-03T00:00:00Z");
      full.episodeType = "full";
      for (const episode of [trailer, bonus, full, ep("u", "Untyped", "2024-01-04T00:00:00Z")]) await repo.upsertEpisode(showId, episode);
      const page = await repo.listEpisodesPage(showId, { filter: "extras" });
      expect(page.total).toBe(2);
      expect(page.episodes.map((row) => row.title)).toEqual(["Bonus", "Trailer"]);
      expect(page.counts).toMatchObject({ all: 4, extras: 2 });
    });

    it("computes wanted = monitored + no file + has enclosure", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://f", meta: { title: "S", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } });
      await repo.upsertEpisode(showId, ep("a", "A", "2024-03-01T00:00:00Z"));
      const noEnc = ep("b", "B", "2024-03-02T00:00:00Z");
      noEnc.enclosureUrl = null;
      await repo.upsertEpisode(showId, noEnc);
      const wanted = await repo.recomputeWanted(showId);
      expect(wanted.map((w) => w.guid)).toEqual(["a"]); // b has no enclosure → not wanted
      const stamp = "2000-01-01T00:00:00.000Z";
      await ctx.handle.db.updateTable("podcast_episodes").set({ updated_at: stamp }).where("show_identity_id", "=", showId).execute();
      await repo.recomputeWanted(showId);
      const unchanged = await ctx.handle.db.selectFrom("podcast_episodes").select("updated_at").where("show_identity_id", "=", showId).execute();
      expect(unchanged.every((row) => row.updated_at === stamp)).toBe(true);
    });

    it("scoped Wanted recompute preserves a sibling's retained flag and timestamps", async () => {
      const meta = { title: "Selected", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } };
      const selected = await repo.createShow({ feedUrl: "https://wanted.invalid/selected", meta });
      const sibling = await repo.createShow({ feedUrl: "https://wanted.invalid/sibling", meta });
      const selectedEpisode = await repo.upsertEpisode(selected, ep("selected", "Selected", "2024-03-01T00:00:00Z"));
      const siblingEpisode = await repo.upsertEpisode(sibling, ep("sibling", "Sibling", "2024-03-02T00:00:00Z"));
      await ctx.handle.db.updateTable("podcast_episodes").set({ monitored: 0, wanted: 1 })
        .where("identity_id", "=", siblingEpisode).execute();
      const before = await ctx.handle.db.selectFrom("podcast_episodes").selectAll()
        .where("identity_id", "=", siblingEpisode).executeTakeFirstOrThrow();
      expect((await repo.recomputeWanted(selected)).map((row) => row.identityId)).toEqual([selectedEpisode]);
      expect(await ctx.handle.db.selectFrom("podcast_episodes").selectAll()
        .where("identity_id", "=", siblingEpisode).executeTakeFirstOrThrow()).toEqual(before);
      expect(await repo.recomputeWanted()).toHaveLength(1);
      expect((await repo.getEpisode(siblingEpisode))!.wanted).toBe(false);
    });

    it("never treats an empty Wanted scope as a global mutation", async () => {
      const show = await repo.createShow({ feedUrl: "https://wanted.invalid/empty", meta: { title: "Empty scope", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } });
      await repo.upsertEpisode(show, ep("ordinary", "Ordinary", "2024-03-01T00:00:00Z"));
      const skipped = await repo.upsertEpisode(show, ep("skipped", "Skipped", "2024-03-02T00:00:00Z"));
      await ctx.handle.db.updateTable("podcast_episodes").set({ monitored: 0, wanted: 1 })
        .where("identity_id", "=", skipped).execute();
      const before = await ctx.handle.db.selectFrom("podcast_episodes").selectAll().orderBy("identity_id").execute();
      expect(await repo.recomputeWanted("")).toEqual([]);
      expect(await ctx.handle.db.selectFrom("podcast_episodes").selectAll().orderBy("identity_id").execute()).toEqual(before);
    });

    it("projects ordinary and reviewed-missing Wanted without changing persistent state", async () => {
      const meta = { title: "Projection", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } };
      const show = await repo.createShow({ feedUrl: "https://wanted.invalid/projection", meta });
      const paused = await repo.createShow({ feedUrl: "https://wanted.invalid/paused", meta, monitored: false });
      const ordinary = await repo.upsertEpisode(show, ep("ordinary", "Ordinary", "2024-03-01T00:00:00Z"));
      const present = await repo.upsertEpisode(show, ep("present", "Present", "2024-03-02T00:00:00Z"));
      const unreviewed = await repo.upsertEpisode(show, ep("unreviewed", "Unreviewed", "2024-03-03T00:00:00Z"));
      const reviewed = await repo.upsertEpisode(show, ep("reviewed", "Reviewed", "2024-03-04T00:00:00Z"));
      const skipped = await repo.upsertEpisode(show, ep("skipped", "Skipped", "2024-03-05T00:00:00Z"));
      const noEnclosure = await repo.upsertEpisode(show, { ...ep("no-enclosure", "No enclosure", "2024-03-06T00:00:00Z"), enclosureUrl: null });
      await repo.upsertEpisode(paused, ep("paused", "Paused", "2024-03-07T00:00:00Z"));
      const assets = new FileAssetRepository(ctx.handle.db);
      const presentAsset = await assets.upsertByPath({ path: path.join(tmp, "wanted-present.mp3"), sizeBytes: 1234 });
      const missingAsset = await assets.upsertByPath({ path: path.join(tmp, "wanted-missing.mp3"), sizeBytes: 4321 });
      await repo.linkEpisodeFile(present, presentAsset.id);
      await repo.linkEpisodeFile(unreviewed, missingAsset.id);
      await repo.linkEpisodeFile(reviewed, missingAsset.id);
      await ctx.handle.db.updateTable("file_assets").set({ missing_since: "2026-10-14T00:00:00.000Z" })
        .where("id", "=", missingAsset.id).execute();
      await ctx.handle.db.updateTable("podcast_episodes").set({ wanted: 1 })
        .where("identity_id", "in", [present, reviewed, skipped, noEnclosure]).execute();
      await ctx.handle.db.updateTable("podcast_episodes").set({ monitored: 0 })
        .where("identity_id", "=", skipped).execute();
      const snapshot = async () => ({
        episodes: await ctx.handle.db.selectFrom("podcast_episodes").selectAll().orderBy("identity_id").execute(),
        shows: await ctx.handle.db.selectFrom("podcast_shows").selectAll().orderBy("identity_id").execute(),
        assets: await ctx.handle.db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
      });
      const before = await snapshot();
      for (let repeat = 0; repeat < 2; repeat += 1) {
        const wanted = await repo.listWanted(show);
        expect(wanted.map((row) => row.identityId)).toEqual([reviewed, ordinary]);
        expect(wanted.every((row) => row.wanted)).toBe(true);
        expect(await repo.listWanted(paused)).toEqual([]);
        expect(await repo.listWanted("")).toEqual([]);
        expect((await repo.listWanted()).map((row) => row.identityId)).toEqual([reviewed, ordinary]);
        expect(await snapshot()).toEqual(before);
      }
      expect((await repo.getEpisode(ordinary))!.wanted).toBe(false);
    });

    it("recovers original placed episode after metadata failure without another enclosure request or new plan", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://completion.example/feed", meta: { title: "Completion Show", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } });
      const episodeId = await repo.upsertEpisode(showId, ep("completion", "Original Episode", "2024-03-05T00:00:00Z"));
      const request = vi.fn(async (url: string | URL) => ({ statusCode: 200, headers: {}, body: Buffer.from("audio-bytes"), url: String(url), text: () => "", json: () => ({}) }));
      const importer = new PodcastEpisodeImport(ctx.handle.db, { request }, { completionAuthority: testDomainImportAuthority(),
        authorizeWrite: testWriteAuthorizer(), importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        podcastLibraryRoot: path.join(tmp, "library"), stagingRoot: path.join(tmp, "staging"), ffprobeRunner: ffprobe });
      const original = PodcastRepository.prototype.linkEpisodeFile;
      const fail = vi.spyOn(PodcastRepository.prototype, "linkEpisodeFile").mockImplementationOnce(async function (this: PodcastRepository, id, file) {
        await original.call(this, id, file); throw new Error("crash after episode write");
      });
      try {
        const interrupted = await importer.downloadAndImport(episodeId);
        expect(interrupted.status).toBe("failed");
        const context = await ctx.handle.db.selectFrom("domain_import_completions").select(["plan_id", "status"]).executeTakeFirstOrThrow();
        expect(interrupted.reason).toContain(context.plan_id);
        expect((await repo.getEpisode(episodeId))!.fileAssetId).toBeNull();
        expect(await ctx.handle.db.selectFrom("file_assets").select("id").execute()).toEqual([]);
        const recovered = await importer.downloadAndImport(episodeId);
        expect(recovered.status).toBe("imported");
        expect(request).toHaveBeenCalledTimes(1);
        expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: context.plan_id }]);
        expect((await repo.getEpisode(episodeId))!.fileAssetId).toBeTruthy();
      } finally { fail.mockRestore(); }
    });

    it("refuses to seal a changed enclosure to bytes fetched for the previous episode source", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://drift.example/feed", meta: { title: "Source Drift", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } });
      const episodeId = await repo.upsertEpisode(showId, ep("drift", "Original Episode", "2024-03-05T00:00:00Z"));
      const http: HttpRequester = { request: async url => {
        await ctx.handle.db.updateTable("podcast_episodes").set({ enclosure_url: "https://drift.example/replaced.mp3" }).where("identity_id", "=", episodeId).execute();
        return { statusCode: 200, headers: {}, body: Buffer.from("old enclosure bytes"), url: String(url), text: () => "", json: () => ({}) };
      } };
      const result = await new PodcastEpisodeImport(ctx.handle.db, http, { completionAuthority: testDomainImportAuthority(),
        authorizeWrite: testWriteAuthorizer(), importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        podcastLibraryRoot: path.join(tmp, "library"), stagingRoot: path.join(tmp, "staging"), ffprobeRunner: ffprobe }).downloadAndImport(episodeId);
      expect(result.status).toBe("failed");
      expect(result.reason).toContain("current canonical source, policy or destination differs");
      expect(await ctx.handle.db.selectFrom("domain_import_completions").select("plan_id").execute()).toEqual([]);
      expect(await ctx.handle.db.selectFrom("import_plans").select("id").execute()).toEqual([]);
      expect((await repo.getEpisode(episodeId))!.fileAssetId).toBeNull();
    });

    it("downloads → Media Truth → journaled import → episode fulfilled; rejects non-audio", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://f2", meta: { title: "Show", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } });
      const epId = await repo.upsertEpisode(showId, ep("e1", "Episode One", "2024-03-05T00:00:00Z"));

      const http = { request: async () => ({ statusCode: 200, headers: {}, body: Buffer.from("audio-bytes"), url: "u", text: () => "", json: () => ({}) }) };
      const importer = new PodcastEpisodeImport(ctx.handle.db, http as never, { completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(),  importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, podcastLibraryRoot: path.join(tmp, "library"), ffprobeRunner: ffprobe });
      const res = await importer.downloadAndImport(epId);
      expect(res.status).toBe("imported");
      expect(res.file).toMatch(/Show[\\/]2024-03-05 - Episode One\.mp3$/);
      expect(existsSync(res.file!)).toBe(true);
      expect((await repo.getEpisode(epId))!.fileAssetId).toBeTruthy();
      expect((await repo.getEpisode(epId))!.wanted).toBe(false);

      // a non-audio download (e.g. HTML error page) fails closed
      const epId2 = await repo.upsertEpisode(showId, ep("e2", "Episode Two", "2024-03-06T00:00:00Z"));
      const badImporter = new PodcastEpisodeImport(ctx.handle.db, http as never, { completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(),  importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, podcastLibraryRoot: path.join(tmp, "library"), ffprobeRunner: notAudio });
      const bad = await badImporter.downloadAndImport(epId2);
      expect(bad.status).toBe("failed");
      expect(bad.reason).toMatch(/not readable audio/);

      // master TODO 123: what the server SAYS it served is checked before Media Truth runs
      const epId3 = await repo.upsertEpisode(showId, ep("e3", "Episode Three", "2024-03-07T00:00:00Z"));
      const htmlHttp = { request: async () => ({ statusCode: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: Buffer.from("<html>login</html>"), url: "u", text: () => "", json: () => ({}) }) };
      const html = await new PodcastEpisodeImport(ctx.handle.db, htmlHttp as never, { completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(), importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, podcastLibraryRoot: path.join(tmp, "library"), ffprobeRunner: ffprobe }).downloadAndImport(epId3);
      expect(html.status).toBe("failed");
      expect(html.reason).toMatch(/served text\/html/);

      // a body far below the declared enclosure length is a truncated download
      const truncated = ep("e4", "Episode Four", "2024-03-08T00:00:00Z");
      truncated.enclosureLength = 1_000_000;
      const epId4 = await repo.upsertEpisode(showId, truncated);
      const short = await importer.downloadAndImport(epId4);
      expect(short.status).toBe("failed");
      expect(short.reason).toMatch(/truncated/);

      // a modest mismatch is recorded as a warning, not a failure
      const approx = ep("e5", "Episode Five", "2024-03-09T00:00:00Z");
      approx.enclosureLength = 13; // body is 11 bytes → 15% off
      const epId5 = await repo.upsertEpisode(showId, approx);
      const ok = await importer.downloadAndImport(epId5);
      expect(ok.status).toBe("imported");
      expect(ok.warnings?.[0]).toMatch(/declared length 13/);
    });

    it("prefers bounded streaming and cancels before journaled import", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://stream", meta: { title: "Stream", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } } });
      const episode = await repo.upsertEpisode(showId, ep("stream", "Streaming", "2024-03-01T00:00:00Z"));
      const controller = new AbortController();
      let scratch = "";
      let cancel = false;
      const http: HttpRequester = {
        request: async () => { throw new Error("buffered request must not run"); },
        downloadToFile: async (_url, destination, options) => {
          expect(options?.maxResponseBytes).toBe(512 * 1024 * 1024);
          expect(options?.timeoutMs).toBe(30 * 60 * 1000);
          scratch = destination;
          await writeFile(destination, "audio-bytes");
          if (cancel) controller.abort(new Error("job cancelled"));
          return { statusCode: 200, headers: { "content-type": "audio/mpeg" }, url: "https://cdn/audio", bytesWritten: 11 };
        },
      };
      const importer = new PodcastEpisodeImport(ctx.handle.db, http, { completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(), importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, podcastLibraryRoot: path.join(tmp, "stream-library"), ffprobeRunner: ffprobe });
      expect((await importer.downloadAndImport(episode)).status).toBe("imported");
      expect(existsSync(scratch)).toBe(false);
      cancel = true;
      const cancelledEpisode = await repo.upsertEpisode(showId, ep("cancel", "Cancelled", "2024-03-02T00:00:00Z"));
      const result = await importer.downloadAndImport(cancelledEpisode, controller.signal);
      expect(result.status).toBe("failed");
      expect(result.reason).toMatch(/cancelled/);
      expect((await repo.getEpisode(cancelledEpisode))?.fileAssetId).toBeNull();
      expect(existsSync(scratch)).toBe(false);
    });

    it("retention keeps the newest N imported episodes and recycles the rest (soft delete)", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://f3", meta: { title: "Show", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } }, retentionKeepRecent: 2 });
      const http = { request: async () => ({ statusCode: 200, headers: {}, body: Buffer.from("audio-bytes"), url: "u", text: () => "", json: () => ({}) }) };
      const importer = new PodcastEpisodeImport(ctx.handle.db, http as never, { completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(),  importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, podcastLibraryRoot: path.join(tmp, "library"), ffprobeRunner: ffprobe });
      // import 3 episodes (oldest → newest)
      for (const [g, d] of [["e1", "2024-03-01T00:00:00Z"], ["e2", "2024-03-02T00:00:00Z"], ["e3", "2024-03-03T00:00:00Z"]] as const) {
        const id = await repo.upsertEpisode(showId, ep(g, g.toUpperCase(), d));
        await importer.downloadAndImport(id);
      }
      const recycleBin = testRecycler(new RecycleBin(ctx.handle.db, path.join(tmp, "recycle")));
      const result = await applyPodcastRetention(ctx.handle.db, showId, retentionDeleter(ctx.handle.db, recycleBin));
      expect(result.keepRecent).toBe(2);
      expect(result.pruned).toHaveLength(1); // the oldest (e1) pruned
      // the oldest episode no longer has a file; the newest two still do
      const eps = await repo.listEpisodes(showId);
      const withFiles = eps.filter((e) => e.fileAssetId).map((e) => e.guid).sort();
      expect(withFiles).toEqual(["e2", "e3"]);
      // recycle bin holds the pruned file (reversible, not hard-deleted)
      expect((await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).length).toBe(1);
    });

    it("R3 (FS↔DB truth): a recycle failure never rewrites the DB as if the file were gone", async () => {
      const showId = await repo.findOrCreateShow({ feedUrl: "https://f4", meta: { title: "Show4", author: null, description: null, imageUrl: null, language: null, link: null, categories: [], explicit: null, podcastGuid: null, extras: { persons: [], funding: [], liveItems: [] } }, retentionKeepRecent: 2 });
      const http = { request: async () => ({ statusCode: 200, headers: {}, body: Buffer.from("audio-bytes"), url: "u", text: () => "", json: () => ({}) }) };
      const importer = new PodcastEpisodeImport(ctx.handle.db, http as never, { completionAuthority: testDomainImportAuthority(), authorizeWrite: testWriteAuthorizer(),  importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false }, podcastLibraryRoot: path.join(tmp, "library4"), ffprobeRunner: ffprobe });
      for (const [g, d] of [["e1", "2024-03-01T00:00:00Z"], ["e2", "2024-03-02T00:00:00Z"], ["e3", "2024-03-03T00:00:00Z"]] as const) {
        const id = await repo.upsertEpisode(showId, ep(g, g.toUpperCase(), d));
        await importer.downloadAndImport(id);
      }
      // a recycle bin whose filesystem removal always fails (disk error / permission)
      const failingBin = { recycleFile: async () => { throw new Error("simulated disk failure"); } } as unknown as Recycler;
      const result = await applyPodcastRetention(ctx.handle.db, showId, retentionDeleter(ctx.handle.db, failingBin));

      // nothing is claimed pruned; the failure is surfaced for reconciliation
      expect(result.pruned).toHaveLength(0);
      expect(result.reconciliationRequired).toHaveLength(1);
      expect(result.reconciliationRequired[0]!.reason).toContain("simulated disk failure");
      // ALL three episodes still point at their files — the DB was NOT desynced from disk
      const eps = await repo.listEpisodes(showId);
      expect(eps.filter((e) => e.fileAssetId).map((e) => e.guid).sort()).toEqual(["e1", "e2", "e3"]);
      // no asset falsely marked missing
      expect((await ctx.handle.db.selectFrom("file_assets").selectAll().where("missing_since", "is not", null).execute()).length).toBe(0);
    });
  });
}

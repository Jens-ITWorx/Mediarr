import { randomUUID } from "node:crypto";
import { FileAssetRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { AttentionInbox } from "./services/operations.js";
import { recoverSupersededDownloadFailures } from "./services/supersededDownloadFailures.js";

for (const dialect of await testDialects()) {
  describe(`superseded download failures [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let attention: AttentionInbox;
    beforeEach(async () => {
      ctx = await dialect.create();
      attention = new AttentionInbox(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    async function grab(
      id: string, ref: string, status: "failed" | "imported", at: string, slotKey: string | null = null,
      slotId: string | null = null,
    ) {
      await ctx.handle.db
        .insertInto("grabs")
        .values({
          id, release_title: `Release.${id}`, resource_ref: ref, indexer_id: null, download_client_id: null,
          external_client_job_id: null, status, grabbed_at: at, completed_at: null, import_plan_id: null,
          correlation_id: `c-${id}`, stall_strikes: 0, last_progress: null, last_progress_at: null,
          failure_reason: status === "failed" ? "download_failed" : null, output_path: null,
          representation_slot: null, representation_slot_id: slotId, representation_slot_key: slotKey, idempotency_key: id,
        })
        .execute();
    }
    async function failure(grabId: string, ref: string, kind: "download-failed" | "download-stalled" = "download-failed") {
      await attention.raise({
        fingerprint: `activity:grab:${grabId}:download_failed`, kind, severity: "warning",
        title: `Release.${grabId} failed`, detail: "failed", source: "download-recovery",
        affected: { activityId: `grab:${grabId}`, grabId, resourceRef: ref, correlationId: null }, actions: ["resolve"],
      });
    }
    const openFingerprints = async () =>
      (await attention.list({ state: "open" })).map((row) => row.fingerprint).sort();

    it("closes failures once the same title and version was imported later, and keeps the rest", async () => {
      await grab("old", "movie:m1", "failed", "2026-12-01T10:00:00.000Z");
      await grab("stalled", "movie:m1", "failed", "2026-12-02T10:00:00.000Z");
      await grab("ok", "movie:m1", "imported", "2026-12-03T10:00:00.000Z");
      await grab("uhd", "movie:m1", "failed", "2026-12-01T10:00:00.000Z", "2160p");
      await grab("after", "movie:m1", "failed", "2026-12-05T10:00:00.000Z");
      await grab("other", "movie:m2", "failed", "2026-12-01T10:00:00.000Z");
      await failure("old", "movie:m1");
      await failure("stalled", "movie:m1", "download-stalled");
      await failure("uhd", "movie:m1");
      await failure("after", "movie:m1");
      await failure("other", "movie:m2");

      expect(await recoverSupersededDownloadFailures(ctx.handle.db, attention)).toBe(2);
      expect(await openFingerprints()).toEqual([
        "activity:grab:after:download_failed",
        "activity:grab:other:download_failed",
        "activity:grab:uhd:download_failed",
      ]);
      expect(await recoverSupersededDownloadFailures(ctx.handle.db, attention)).toBe(0);
    });

    async function representation(
      domain: "movie" | "episode", status: "filled" | "upgradable", file: "present" | "missing" | "none",
    ): Promise<string> {
      const db = ctx.handle.db;
      const id = randomUUID();
      const now = new Date().toISOString();
      const fields = { id, slot_key: "default", quality_profile_id: null, root_folder_id: null, monitored: 1, status, created_at: now, updated_at: now };
      if (domain === "movie") {
        const movie = await new MovieRepository(db).create({ title: `Film ${id}`, monitored: true });
        const edition = await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", movie).executeTakeFirstOrThrow();
        await db.insertInto("movie_representations").values({ ...fields, edition_id: edition.id }).execute();
      } else {
        const series = new SeriesRepository(db);
        const show = await series.create({ title: `Show ${id}`, monitored: true });
        await series.addSeason(show, 1);
        const episode = await series.addEpisode(show, { seasonNumber: 1, episodeNumber: 1 });
        await db.insertInto("episode_representations").values({ ...fields, episode_identity_id: episode }).execute();
      }
      if (file !== "none") {
        const files = new FileAssetRepository(db);
        const asset = await files.upsertByPath({ path: `/fixture/${id}.mkv`, sizeBytes: 1000 });
        if (file === "missing") await files.markMissing(asset.id);
        const table = domain === "movie" ? "movie_representation_files" : "episode_representation_files";
        await db.insertInto(table).values({ representation_id: id, file_asset_id: asset.id }).execute();
      }
      return id;
    }

    it("closes failures whose version the library already holds in full, from any source", async () => {
      const cases = [
        ["movie-filled", "movie", "filled", "present"],
        ["episode-filled", "episode", "filled", "present"],
        ["movie-upgradable", "movie", "upgradable", "present"],
        ["movie-missing", "movie", "filled", "missing"],
        ["episode-empty", "episode", "filled", "none"],
      ] as const;
      for (const [id, domain, status, file] of cases) {
        const slotId = await representation(domain, status, file);
        await grab(id, `${domain}:${id}`, "failed", "2026-12-01T10:00:00.000Z", "default", slotId);
        await failure(id, `${domain}:${id}`);
      }
      await grab("legacy", "movie:legacy", "failed", "2026-12-01T10:00:00.000Z");
      await failure("legacy", "movie:legacy");

      expect(await recoverSupersededDownloadFailures(ctx.handle.db, attention)).toBe(2);
      expect(await openFingerprints()).toEqual([
        "activity:grab:episode-empty:download_failed",
        "activity:grab:legacy:download_failed",
        "activity:grab:movie-missing:download_failed",
        "activity:grab:movie-upgradable:download_failed",
      ]);
    });

    it("updates the title when an open item is raised again", async () => {
      const raise = (title: string) =>
        attention.raise({ fingerprint: "music:disc-folders-held", kind: "music-disc-folders-held", severity: "info",
          title, detail: "d", source: "music.disc-folders", actions: ["resolve"] });
      await raise("22 albums with disc folders still show each disc separately");
      await raise("1 album with disc folders still shows each disc separately");
      const [row] = await attention.list({ state: "open" });
      expect(row).toMatchObject({ title: "1 album with disc folders still shows each disc separately", occurrences: 2 });
    });
  });
}

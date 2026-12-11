import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { CreatorRepository, type ItemMetadata } from "@mediarr/creator";
import { FileAssetRepository } from "@mediarr/domain";
import { PodcastRepository } from "@mediarr/podcasts";
import { sweepCreatorUpgrades, sweepPodcastUpgrades } from "./sourceUpgrades.js";

/** Master TODO 15/16 — monitoring with and without upgrades. */
async function source(
  db: Db,
  kind: string,
  provider: string,
  policy: Record<string, unknown>,
  identityRef: string | null = null
) {
  const id = randomUUID();
  const now = nowIso();
  await db
    .insertInto("monitorable_sources")
    .values({
      id,
      kind,
      provider,
      locator: `https://example.org/${id}`,
      label: "fixture",
      identity_ref: identityRef,
      mode: "auto_future",
      filter: "{}",
      policy: JSON.stringify(policy),
      cursor: null,
      backfill_state: null,
      paused: 0,
      poll_interval_seconds: 3600,
      next_check_at: now,
      last_check_at: null,
      last_success_at: null,
      last_change_at: null,
      last_error: null,
      check_generation: 0,
      backfill_generation: 0,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return id;
}

async function creatorItem(db: Db, sourceId: string, height: number) {
  const repo = new CreatorRepository(db);
  const { id } = await repo.upsertMedia({
    providerMediaId: randomUUID().slice(0, 11),
    title: "Recent upload",
    url: "https://www.youtube.com/watch?v=fixture",
    contentKind: "video",
    publishedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
  });
  const file = await new FileAssetRepository(db).upsertByPath({
    path: `/web/${id}.mkv`,
    sizeBytes: 10,
    mtime: nowIso(),
  });
  await db
    .updateTable("file_assets")
    .set({ media_info: JSON.stringify({ video: { height } }) })
    .where("id", "=", file.id)
    .execute();
  await repo.linkMediaFile(id, file.id);
  await repo.addMembership(id, sourceId, "channel");
  return id;
}

const metadata = (heights: number[]) =>
  ({
    formats: heights.map((height, index) => ({
      formatId: String(index),
      ext: "mp4",
      vcodec: "avc1",
      acodec: "none",
      height,
      fps: 30,
      hdr: null,
      filesizeBytes: null,
      audioOnly: false,
    })),
  }) as unknown as ItemMetadata;

for (const dialect of await testDialects()) {
  describe(`source upgrades [${dialect.name}]`, () => {
    it("re-acquires a creator item when a better format within the cap appears, once", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const on = await source(db, "youtube-channel", "creator-extractor", {
          upgrades: "on",
          representationProfileId: "compat",
        });
        const off = await source(db, "youtube-channel", "creator-extractor", { upgrades: "off" });
        const upgradable = await creatorItem(db, on, 720);
        await creatorItem(db, off, 480);
        const recycled: string[] = [];
        const deps = {
          db,
          // 2160 is above the compat cap (1080), so 1080 is the best usable format
          extractor: { probe: async () => metadata([720, 1080, 2160]) },
          recycleKeepMonitoring: async (mediaId: string) => {
            recycled.push(mediaId);
            return { status: "removed" as const, filesRecycled: 1, stillOnDisk: [], reason: null };
          },
        };
        expect(await sweepCreatorUpgrades(deps)).toEqual({ checked: 1, upgraded: 1 });
        expect(recycled).toEqual([upgradable]);
        const check = await db
          .selectFrom("creator_upgrade_checks")
          .selectAll()
          .where("media_identity_id", "=", upgradable)
          .executeTakeFirstOrThrow();
        expect(check).toMatchObject({
          outcome: "upgrading",
          current_height: 720,
          best_height: 1080,
        });
        // the next day the re-download is still 720: no loop, the item is marked stalled
        const later = new Date(Date.now() + 25 * 3_600_000);
        expect(await sweepCreatorUpgrades({ ...deps, now: later })).toEqual({
          checked: 1,
          upgraded: 0,
        });
        expect(recycled).toHaveLength(1);
        expect(
          (
            await db
              .selectFrom("creator_upgrade_checks")
              .select("outcome")
              .where("media_identity_id", "=", upgradable)
              .executeTakeFirstOrThrow()
          ).outcome
        ).toBe("stalled");
        expect(
          await sweepCreatorUpgrades({ ...deps, now: new Date(Date.now() + 50 * 3_600_000) })
        ).toEqual({
          checked: 0,
          upgraded: 0,
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("leaves the file when the best format is no better", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const on = await source(db, "youtube-channel", "creator-extractor", { upgrades: "on" });
        await creatorItem(db, on, 1080);
        let recycled = 0;
        const result = await sweepCreatorUpgrades({
          db,
          extractor: { probe: async () => metadata([720, 1080]) },
          recycleKeepMonitoring: async () => {
            recycled++;
            return { status: "removed" as const, filesRecycled: 1, stillOnDisk: [], reason: null };
          },
        });
        expect(result).toEqual({ checked: 1, upgraded: 0 });
        expect(recycled).toBe(0);
      } finally {
        await ctx.cleanup();
      }
    });

    it("takes revised podcast enclosures automatically only for shows with upgrades on", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const repo = new PodcastRepository(db);
        const meta = {
          title: "Show",
          author: null,
          description: null,
          imageUrl: null,
          language: null,
          link: null,
          categories: [],
          explicit: null,
          podcastGuid: null,
        } as never;
        const showOn = await repo.createShow({ feedUrl: "https://feeds.example/on", meta });
        const showOff = await repo.createShow({ feedUrl: "https://feeds.example/off", meta });
        await source(db, "podcast", "podcast-feed", { upgrades: "on" }, showOn);
        await source(db, "podcast", "podcast-feed", {}, showOff);
        const episode = (guid: string) =>
          ({
            guid,
            title: guid,
            enclosureUrl: `https://cdn.example/${guid}.mp3`,
            enclosureType: "audio/mpeg",
            enclosureLength: 10,
            publishedAt: nowIso(),
            durationSeconds: 60,
            season: null,
            episode: null,
            episodeType: null,
            description: null,
            imageUrl: null,
            link: null,
          }) as never;
        const revised = async (showId: string, guid: string) => {
          const id = await repo.upsertEpisode(showId, episode(guid));
          const file = await new FileAssetRepository(db).upsertByPath({
            path: `/pod/${guid}.mp3`,
            sizeBytes: 10,
            mtime: nowIso(),
          });
          await db
            .updateTable("podcast_episodes")
            .set({ file_asset_id: file.id, revision_detected_at: nowIso() })
            .where("identity_id", "=", id)
            .execute();
          return id;
        };
        const onEpisode = await revised(showOn, "ep-on");
        await revised(showOff, "ep-off");
        const asked: string[] = [];
        const result = await sweepPodcastUpgrades({
          db,
          replaceWithRevision: async (showId, episodeId) => {
            asked.push(`${showId}:${episodeId}`);
            return true;
          },
        });
        expect(result).toEqual({ replaced: 1 });
        expect(asked).toEqual([`${showOn}:${onEpisode}`]);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

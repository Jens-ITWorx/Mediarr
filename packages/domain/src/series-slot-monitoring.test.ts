import { describe, it, expect } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { SeriesRepository } from "./series.js";
import { RepresentationProfileRepository } from "./representations.js";
import {
  readSeriesSlotMonitoring,
  readEpisodeSlotMonitoring,
  seriesSlotFallback,
  setSeriesSlotMonitoring,
  readSeriesSlotSeasons,
  setNativeEpisodeMonitoring,
  setNativeSeriesMonitoring,
} from "./series-slot-monitoring.js";
import { down } from "../../database/src/migrations/0140_series_slot_monitor_intents.js";
import { down as downSeasons } from "../../database/src/migrations/0141_series_slot_season_monitor_intents.js";
import { down as downNative } from "../../database/src/migrations/0142_series_native_monitor_revisions.js";

for (const dialect of await testDialects())
  describe(`Series slot wishes [${dialect.name}]`, () => {
    it("batches native monitoring with matched counts, provenance and one epoch per owner", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db,
          repo = new SeriesRepository(db);
        const owners = await Promise.all([
          repo.create({ title: "Batch A" }),
          repo.create({ title: "Batch B" }),
        ]);
        const episodes: string[] = [];
        for (const owner of owners) {
          await repo.addSeason(owner, 1, true);
          episodes.push(
            await repo.addEpisode(owner, {
              seasonNumber: 1,
              episodeNumber: 1,
              monitoringOrigin: "metadata",
            })
          );
        }
        episodes.push(
          await repo.addEpisode(owners[0]!, {
            seasonNumber: 1,
            episodeNumber: 2,
            monitored: false,
            monitoringOrigin: "metadata",
          })
        );
        const result = await setNativeEpisodeMonitoring(
          db,
          [...episodes, episodes[0]!, "missing"],
          false
        );
        expect(result.updated).toBe(3);
        expect(result.changedIds.sort()).toEqual(episodes.slice(0, 2).sort());
        expect(
          (await db.selectFrom("episode_monitor_origins").select("origin").execute()).map(
            (row) => row.origin
          )
        ).toEqual(["native-episode", "native-episode", "native-episode"]);
        expect(await setNativeSeriesMonitoring(db, [...owners, owners[0]!, "missing"], false)).toBe(
          2
        );
        expect(
          (await db.selectFrom("series_native_monitor_revisions").select("revision").execute()).map(
            (row) => row.revision
          )
        ).toEqual([2, 2]);
        expect(await db.selectFrom("series_slot_monitor_intents").selectAll().execute()).toEqual(
          []
        );
      } finally {
        await ctx.cleanup();
      }
    });
    it.each(["series", "season", "episode"] as const)(
      "records native %s epochs without manufacturing required/optional wishes",
      async (kind) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db,
            repo = new SeriesRepository(db);
          const profile = await new RepresentationProfileRepository(db).create({
            name: `Native ${kind} epoch`,
            domain: "series",
            slots: [
              {
                key: "hd",
                label: "HD",
                rootFolderId: null,
                qualityProfileId: null,
                clientTag: null,
                required: true,
              },
              {
                key: "uhd",
                label: "UHD",
                rootFolderId: null,
                qualityProfileId: null,
                clientTag: null,
                required: false,
              },
            ],
          });
          const id = await repo.create({
            title: "Native without persona",
            representationProfileId: profile,
          });
          await repo.addSeason(id, 1, true);
          const ep = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1 });
          if (kind === "series") {
            await repo.setSeriesMonitored(id, false);
            await repo.setSeriesMonitored(id, true);
          }
          if (kind === "season") {
            await repo.setSeasonMonitored(id, 1, false);
            await repo.setSeasonMonitored(id, 1, true);
          }
          if (kind === "episode") {
            await repo.setEpisodeMonitored(ep, false);
            await repo.setEpisodeMonitored(ep, true);
          }
          expect(await db.selectFrom("series_slot_monitor_intents").selectAll().execute()).toEqual(
            []
          );
          expect(
            (
              await db
                .selectFrom("series_native_monitor_revisions")
                .select("revision")
                .where("series_identity_id", "=", id)
                .executeTakeFirstOrThrow()
            ).revision
          ).toBe(2);
          const wishes = await readSeriesSlotMonitoring(db, [id]);
          expect(seriesSlotFallback(wishes, id, "hd", true)).toBe(true);
          expect(seriesSlotFallback(wishes, id, "uhd", false)).toBe(false);
          await expect(
            downNative(db as unknown as Parameters<typeof downNative>[0])
          ).rejects.toThrow("persisted");
        } finally {
          await ctx.cleanup();
        }
      }
    );
    it("persists true/false season selection, retains omitted maps, and serializes season CAS", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db,
          repo = new SeriesRepository(db),
          profiles = new RepresentationProfileRepository(db);
        const id = await repo.create({ title: "Scoped season wishes" });
        const profile = await profiles.create({
          name: "Season slots",
          domain: "series",
          slots: [
            {
              key: "hd",
              label: "HD",
              rootFolderId: null,
              qualityProfileId: null,
              clientTag: null,
              required: false,
            },
            {
              key: "uhd",
              label: "UHD",
              rootFolderId: null,
              qualityProfileId: null,
              clientTag: null,
              required: false,
            },
          ],
        });
        await db
          .updateTable("series")
          .set({ representation_profile_id: profile })
          .where("identity_id", "=", id)
          .execute();
        await repo.addSeason(id, 1, true);
        await repo.addSeason(id, 2, false);
        await setSeriesSlotMonitoring(db, id, "hd", true, 0, [
          { seasonNumber: 1, monitored: true },
          { seasonNumber: 2, monitored: false },
        ]);
        await setSeriesSlotMonitoring(db, id, "uhd", true, 0, [
          { seasonNumber: 1, monitored: false },
          { seasonNumber: 2, monitored: true },
        ]);
        const one = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1 }),
          two = await repo.addEpisode(id, { seasonNumber: 2, episodeNumber: 1 });
        const wishes = await readEpisodeSlotMonitoring(db, [one, two]);
        expect(seriesSlotFallback(wishes, one, "hd", false)).toBe(true);
        expect(seriesSlotFallback(wishes, one, "uhd", false)).toBe(false);
        expect(seriesSlotFallback(wishes, two, "hd", false)).toBe(false);
        expect(seriesSlotFallback(wishes, two, "uhd", false)).toBe(true);
        expect(
          (
            await db
              .selectFrom("seasons")
              .select("monitored")
              .where("series_identity_id", "=", id)
              .where("season_number", "=", 2)
              .executeTakeFirstOrThrow()
          ).monitored
        ).toBe(1);
        const before = await readSeriesSlotSeasons(db, [id]);
        await setSeriesSlotMonitoring(db, id, "uhd", true, 1);
        expect(await readSeriesSlotSeasons(db, [id])).toEqual(before);
        const outcomes = await Promise.allSettled([
          setSeriesSlotMonitoring(db, id, "uhd", true, 2, [{ seasonNumber: 2, monitored: false }]),
          setSeriesSlotMonitoring(db, id, "uhd", true, 2, [{ seasonNumber: 2, monitored: true }]),
        ]);
        expect(outcomes.filter((row) => row.status === "fulfilled")).toHaveLength(1);
        expect(outcomes.filter((row) => row.status === "rejected")).toHaveLength(1);
        const revisionsBefore = await db
          .selectFrom("series_slot_monitor_intents")
          .select(["slot_key", "revision"])
          .where("series_identity_id", "=", id)
          .orderBy("slot_key")
          .execute();
        await repo.setSeasonMonitored(id, 2, false);
        expect(
          (
            await db
              .selectFrom("seasons")
              .select("monitored")
              .where("series_identity_id", "=", id)
              .where("season_number", "=", 2)
              .executeTakeFirstOrThrow()
          ).monitored
        ).toBe(0);
        await repo.setSeasonMonitored(id, 2, true);
        expect(
          await db
            .selectFrom("series_slot_monitor_intents")
            .select(["slot_key", "revision"])
            .where("series_identity_id", "=", id)
            .orderBy("slot_key")
            .execute()
        ).toEqual(revisionsBefore.map((row) => ({ ...row, revision: row.revision + 2 })));
        await expect(
          setSeriesSlotMonitoring(
            db,
            id,
            "uhd",
            true,
            revisionsBefore.find((row) => row.slot_key === "uhd")!.revision
          )
        ).rejects.toMatchObject({ reasonCode: "revision-changed" });
        await expect(
          downSeasons(db as unknown as Parameters<typeof downSeasons>[0])
        ).rejects.toThrow("persisted");
      } finally {
        await ctx.cleanup();
      }
    });
    it("persists empty-owner wishes, preserves siblings and required fallback, and rejects stale ABA writes", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db,
          series = new SeriesRepository(db);
        const id = await series.create({ title: "Future wishes" });
        const profile = await new RepresentationProfileRepository(db).create({
          name: "Slot wishes",
          domain: "series",
          isDefault: true,
          slots: [
            {
              key: "hd",
              label: "HD",
              rootFolderId: null,
              qualityProfileId: null,
              clientTag: null,
              required: false,
            },
            {
              key: "uhd",
              label: "UHD",
              rootFolderId: null,
              qualityProfileId: null,
              clientTag: null,
              required: true,
            },
          ],
        });
        await db
          .updateTable("series")
          .set({ representation_profile_id: profile })
          .where("identity_id", "=", id)
          .execute();
        const empty = await readSeriesSlotMonitoring(db, [id]);
        expect(seriesSlotFallback(empty, id, "hd", false)).toBe(false);
        expect(seriesSlotFallback(empty, id, "uhd", true)).toBe(true);
        expect(await setSeriesSlotMonitoring(db, id, "hd", true, 0)).toBe(1);
        expect(await setSeriesSlotMonitoring(db, id, "uhd", false, 0)).toBe(1);
        await series.addSeason(id, 1);
        const episode = await series.addEpisode(id, { seasonNumber: 1, episodeNumber: 1 });
        const wishes = await readEpisodeSlotMonitoring(db, [episode]);
        expect(seriesSlotFallback(wishes, episode, "hd", false)).toBe(true);
        expect(seriesSlotFallback(wishes, episode, "uhd", true)).toBe(false);
        expect(await db.selectFrom("episode_representations").select("id").execute()).toEqual([]);
        await setSeriesSlotMonitoring(db, id, "hd", false, 1);
        await setSeriesSlotMonitoring(db, id, "hd", true, 2);
        await expect(setSeriesSlotMonitoring(db, id, "hd", false, 1)).rejects.toMatchObject({
          name: "SeriesSlotMonitoringError",
          reasonCode: "revision-changed",
          message: "Series monitoring revision changed",
        });
        await expect(setSeriesSlotMonitoring(db, id, "absent", true, 0)).rejects.toMatchObject({
          reasonCode: "slot-unavailable",
        });
        const concurrent = await Promise.allSettled([
          setSeriesSlotMonitoring(db, id, "hd", false, 3),
          setSeriesSlotMonitoring(db, id, "hd", true, 3),
        ]);
        expect(concurrent.filter((result) => result.status === "fulfilled")).toHaveLength(1);
        expect(concurrent.filter((result) => result.status === "rejected")).toHaveLength(1);
        await expect(down(db as unknown as Parameters<typeof down>[0])).rejects.toThrow(
          "persisted"
        );
      } finally {
        await ctx.cleanup();
      }
    });
  });

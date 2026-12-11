import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MovieRepository,
  RepresentationProfileRepository,
  SeriesRepository,
  setSeriesSlotMonitoring,
} from "@mediarr/domain";
import { AcquisitionDelays } from "@mediarr/acquisition";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./policy.js";
import { resumeAcquisitionDelays } from "./acquisition-delays.js";
import type { AcquisitionOrchestrator } from "@mediarr/acquisition";

for (const dialect of await testDialects()) {
  describe(`Durable delay [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let resourceRef: string;
    beforeEach(async () => {
      ctx = await dialect.create();
      await ensureDefaultPolicies(ctx.handle.db);
      resourceRef = `movie:${await new MovieRepository(ctx.handle.db).create({ title: "Dune", year: 2021, status: "released" })}`;
      await new AcquisitionDelays(ctx.handle.db).defer(
        { resourceRef },
        await loadDefaultPolicy(ctx.handle.db),
        "2020-01-01T00:00:00.000Z",
        "test"
      );
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    const result = {
      attemptId: null,
      snapshotId: null,
      grabbed: false,
      grabId: null,
      winnerTitle: null,
      reason: "none",
    };
    it.each(["episode", "season"] as const)(
      "resumes key-only optional %s wishes without materialized representations",
      async (kind) => {
        const db = ctx.handle.db;
        await db.deleteFrom("acquisition_delays").execute();
        const repo = new SeriesRepository(db),
          id = await repo.create({ title: "Optional delayed Series" });
        const profile = await new RepresentationProfileRepository(db).create({
          name: "Optional HD delay",
          domain: "series",
          slots: [
            {
              key: "hd",
              label: "HD",
              qualityProfileId: null,
              rootFolderId: null,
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
        await repo.addSeason(id, 2, true);
        const ep = await repo.addEpisode(id, { seasonNumber: 2, episodeNumber: 1 });
        await setSeriesSlotMonitoring(db, id, "hd", true, 0, [
          { seasonNumber: 2, monitored: true },
        ]);
        const ref = kind === "episode" ? `episode:${ep}` : `season:${id}:2`;
        await new AcquisitionDelays(db).defer(
          { resourceRef: ref, representationSlotKey: "hd" },
          await loadDefaultPolicy(db),
          "2020-01-01T00:00:00.000Z",
          "optional"
        );
        const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(
          async (_ref, _policy, options) => {
            expect(options?.representationSlotKey).toBe("hd");
            expect(await options?.beforeGrab?.()).toBe(true);
            return { ...result, grabbed: true };
          }
        );
        await resumeAcquisitionDelays(db, { acquire }, async () => true);
        expect(acquire).toHaveBeenCalledOnce();
        expect(
          (await db.selectFrom("acquisition_delays").select("state").executeTakeFirstOrThrow())
            .state
        ).toBe("completed");
        expect(await db.selectFrom("episode_representations").select("id").execute()).toEqual([]);
      }
    );

    it("resumes with current policy even when the historical policy ID no longer exists", async () => {
      const db = ctx.handle.db;
      await db
        .updateTable("acquisition_delays")
        .set({ profile_id: "retired-evidence-policy" })
        .execute();
      const current = await loadDefaultPolicy(db);
      let calls = 0;
      const acquire: AcquisitionOrchestrator["acquire"] = async (_ref, policy, options) => {
        calls++;
        expect(policy.profileId).toBe(current.profileId);
        expect(await options?.beforeGrab?.()).toBe(true);
        return { ...result, grabbed: true };
      };
      await resumeAcquisitionDelays(db, { acquire }, async () => true);
      expect(calls).toBe(1);
      expect(
        await db
          .selectFrom("acquisition_delays")
          .select(["state", "profile_id"])
          .executeTakeFirstOrThrow()
      ).toEqual({ state: "completed", profile_id: "retired-evidence-policy" });
    });

    it("cancels a missing current assignment even when the historical policy still exists", async () => {
      const db = ctx.handle.db;
      const current = await loadDefaultPolicy(db);
      const slot = {
        key: "default",
        label: "Default",
        qualityProfileId: current.profileId,
        rootFolderId: null,
        clientTag: null,
        required: true,
      };
      const setup = await new RepresentationProfileRepository(db).create({
        name: "Current assignment",
        domain: "movie",
        isDefault: false,
        slots: [slot],
      });
      await db.updateTable("movies").set({ representation_profile_id: setup }).execute();
      // Inject a corrupt stored binding without bypassing admission in the production writer.
      await db
        .updateTable("representation_profiles")
        .set({ slots: JSON.stringify([{ ...slot, qualityProfileId: "missing-current-policy" }]) })
        .where("id", "=", setup)
        .execute();
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => result);
      await resumeAcquisitionDelays(db, { acquire }, async () => true);
      expect(acquire).not.toHaveBeenCalled();
      expect(
        await db
          .selectFrom("acquisition_delays")
          .select(["state", "reason"])
          .executeTakeFirstOrThrow()
      ).toEqual({ state: "cancelled", reason: "assigned quality profile no longer exists" });
    });

    it("suppressed authority preserves the pending intent without searching", async () => {
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => result);
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => false);
      expect(acquire).not.toHaveBeenCalled();
      const row = await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row.state).toBe("pending");
      // A18 — suppression (Observe, tombstone) is not a failed search: no retry budget spent
      expect(row.attempts).toBe(0);
      expect(Date.parse(row.next_at)).toBeGreaterThan(Date.now() + 10 * 60_000);
    });

    it("A18: a pre-grab authority refusal mid-search does not spend the retry budget", async () => {
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => ({
        ...result,
        reason: "any wording",
        refusal: "authorization" as const,
      }));
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => true);
      expect(acquire).toHaveBeenCalledOnce();
      const row = await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({ state: "pending", attempts: 0 });
    });

    it("P3-6: the refusal is a typed flag — the old reason text alone is a failed search", async () => {
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => ({
        ...result,
        reason: "acquisition intent no longer authorized",
      }));
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => true);
      expect(
        (await ctx.handle.db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow())
          .attempts
      ).toBe(1);
    });

    it("P3-6: a tombstoned target retires its delayed intent instead of rechecking forever", async () => {
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => result);
      const tombstoned = vi.fn(async () => true);
      await resumeAcquisitionDelays(
        ctx.handle.db,
        { acquire },
        async () => true,
        undefined,
        tombstoned
      );
      expect(acquire).not.toHaveBeenCalled();
      expect(tombstoned).toHaveBeenCalledWith(resourceRef, null);
      const row = await ctx.handle.db
        .selectFrom("acquisition_delays")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(row.state).toBe("cancelled");
      expect(row.reason).toMatch(/tombstoned/);
    });

    it("queries tagged legacy intents with portable equality in both dialects", async () => {
      await ctx.handle.db
        .updateTable("acquisition_delays")
        .set({ representation_tag: "legacy-hd" })
        .execute();
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => result);
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => true);
      expect(acquire).toHaveBeenCalledOnce();
      expect(acquire.mock.calls[0]?.[2]?.representationTag).toBe("legacy-hd");
    });

    it("unmonitoring cancels stale delayed work", async () => {
      await ctx.handle.db.updateTable("movies").set({ monitored: 0 }).execute();
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => result);
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => true);
      expect(acquire).not.toHaveBeenCalled();
      expect(
        (await ctx.handle.db.selectFrom("acquisition_delays").selectAll().executeTakeFirstOrThrow())
          .state
      ).toBe("cancelled");
    });

    it("a single nondefault representation cannot inherit an unslotted delay", async () => {
      const profileId = await new RepresentationProfileRepository(ctx.handle.db).create({
        name: "HD",
        domain: "movie",
        isDefault: false,
        slots: [
          {
            key: "1080p",
            label: "HD",
            qualityProfileId: null,
            rootFolderId: null,
            clientTag: "hd",
            required: true,
          },
        ],
      });
      await ctx.handle.db
        .updateTable("movies")
        .set({ representation_profile_id: profileId })
        .execute();
      const acquire = vi.fn<AcquisitionOrchestrator["acquire"]>(async () => result);
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => true);
      expect(acquire).not.toHaveBeenCalled();
    });

    it("rechecks changed monitoring immediately before a fresh result dispatch", async () => {
      const acquire: AcquisitionOrchestrator["acquire"] = async (_ref, _policy, options) => {
        await ctx.handle.db.updateTable("movies").set({ monitored: 0 }).execute();
        expect(await options?.beforeGrab?.()).toBe(false);
        return result;
      };
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => true);
    });

    it("rechecks tombstone/authority changes between search and dispatch", async () => {
      let allowed = true;
      const acquire: AcquisitionOrchestrator["acquire"] = async (_ref, _policy, options) => {
        allowed = false;
        expect(await options?.beforeGrab?.()).toBe(false);
        return result;
      };
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => allowed);
    });

    it("rechecks edits to the same quality profile and uses fresh default policy", async () => {
      const acquire: AcquisitionOrchestrator["acquire"] = async (_ref, policy, options) => {
        expect(policy.minimumSeeders).toBe(1);
        await ctx.handle.db
          .updateTable("quality_profiles")
          .set({ min_format_score: policy.minFormatScore + 50 })
          .where("id", "=", policy.profileId)
          .execute();
        expect(await options?.beforeGrab?.()).toBe(false);
        return result;
      };
      await resumeAcquisitionDelays(ctx.handle.db, { acquire }, async () => true);
    });
  });
}

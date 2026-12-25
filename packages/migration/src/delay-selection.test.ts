import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { applyPlan } from "./apply.js";
import { planFromArr } from "./plan.js";
import type { ArrSnapshot } from "./arr.js";

const snapshot: ArrSnapshot = {
  source: { app: "radarr", version: null, location: "https://fixture.invalid" },
  movies: [],
  series: [],
  episodesBySeriesId: new Map(),
  artists: [],
  albumsByArtistId: new Map(),
  tracksByAlbumId: new Map(),
  authors: [],
  qualityProfiles: [],
  customFormats: [],
  namingConfig: null,
  delayProfiles: [{ tags: [], preferredProtocol: "torrent", torrentDelay: 30, usenetDelay: 15 }],
  tags: [],
  rootFolders: [],
  indexers: [],
  downloadClients: [],
  languageProfiles: [],
};

for (const dialect of await testDialects())
  describe(`Delay migration selection [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
      await ctx.handle.db
        .insertInto("delay_profiles")
        .values({
          id: "default",
          name: "Default",
          preferred_protocol: "either",
          torrent_delay_minutes: 0,
          usenet_delay_minutes: 0,
          bypass_above_format_score: null,
          created_at: "2020-01-01T00:00:00.000Z",
        })
        .execute();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    const activate = async () => {
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key: "delay.activeProfileId", value: "another", updated_at: nowIso() })
        .execute();
    };

    it("imports unchanged implicit default and advances the shared settings mutation token", async () => {
      const db = ctx.handle.db;
      for (const state of ["pending", "running"] as const) {
        await db
          .insertInto("acquisition_delays")
          .values({
            id: state,
            resource_ref: `movie:${state}`,
            slot_id: null,
            slot_key: null,
            representation_tag: null,
            profile_id: "quality",
            policy_fingerprint: "fingerprint",
            state,
            next_at: "2099-01-01T00:00:00.000Z",
            lease_until: state === "running" ? "2099-01-01T00:00:00.000Z" : null,
            generation: 1,
            attempts: 2,
            reason: "waiting",
            correlation_id: "fixture",
            created_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
      }
      await db
        .insertInto("app_settings")
        .values({ key: "delay.profiles.revision", value: "before", updated_at: nowIso() })
        .execute();
      const result = await applyPlan(db, await planFromArr(db, snapshot));
      expect(result.failed).toEqual([]);
      expect(result.merged).toBe(1);
      expect(
        (await db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow())
          .torrent_delay_minutes
      ).toBe(30);
      expect(
        (
          await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "delay.profiles.revision")
            .executeTakeFirstOrThrow()
        ).value
      ).not.toBe("before");
      const pending = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", "pending")
        .executeTakeFirstOrThrow();
      expect(Date.parse(pending.next_at)).toBeLessThanOrEqual(Date.now());
      expect(pending.attempts).toBe(2);
      expect(pending.reason).toContain("imported");
      const running = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", "running")
        .executeTakeFirstOrThrow();
      expect(running.next_at).toBe("2099-01-01T00:00:00.000Z");
      expect(running.generation).toBe(1);
    });

    it("plans no write once Mediarr already holds the donor's delay values", async () => {
      const db = ctx.handle.db;
      expect((await applyPlan(db, await planFromArr(db, snapshot))).merged).toBe(1);
      // The scheduled source sync plans again with the same donor: nothing to change, nothing pending.
      const again = await planFromArr(db, snapshot);
      const delay = again.items.find((item) => item.kind === "delay-profile");
      expect(delay?.action).toBe("skip-exists");
      const result = await applyPlan(db, again);
      expect(result.failed).toEqual([]);
      expect(result.merged).toBe(0);
      // A changed donor value is still followed while the profile is untouched in Mediarr.
      const changed = {
        ...snapshot,
        delayProfiles: [{ ...snapshot.delayProfiles[0]!, torrentDelay: 45 }],
      };
      expect(
        (await planFromArr(db, changed)).items.find((item) => item.kind === "delay-profile")?.action
      ).toBe("merge");
    });

    it("does not plan an overwrite when active selection is explicit", async () => {
      await activate();
      const plan = await planFromArr(ctx.handle.db, snapshot);
      expect(plan.items.some((item) => item.kind === "delay-profile")).toBe(false);
      expect(plan.unsupported.some((item) => item.reason.includes("explicit active"))).toBe(true);
    });

    it("selects a genuine global donor profile even when a scoped profile comes first", async () => {
      const donor = {
        ...snapshot,
        delayProfiles: [
          { tags: [4], preferredProtocol: "torrent", torrentDelay: 900, usenetDelay: 900 },
          snapshot.delayProfiles[0]!,
        ],
      };
      const plan = await planFromArr(ctx.handle.db, donor);
      // Tag 4 is not a donor tag, so the scoped profile cannot be bound and is reported instead.
      expect(plan.unsupported.some((item) => item.reason.includes("tag of this profile is unknown"))).toBe(true);
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      expect(
        (await ctx.handle.db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow())
          .torrent_delay_minutes
      ).toBe(30);
      expect(plan.items.find((item) => item.kind === "delay-profile")?.provenance).toContain("#2");
    });

    it("does not globalize scoped, unknown-scope, ambiguous, disabled-protocol or invalid-delay profiles", async () => {
      const global = snapshot.delayProfiles[0]!;
      const missingScope = { ...global };
      delete missingScope.tags;
      for (const profiles of [
        [{ ...global, tags: [1] }],
        [missingScope],
        [{ ...global, tags: "[]" }],
        [global, { ...global }],
        [{ ...global, enableTorrent: false }],
        [{ ...global, enableUsenet: false }],
        [{ ...global, torrentDelay: -1 }],
        [{ ...global, torrentDelay: 0.5 }],
        [{ ...global, torrentDelay: 10081 }],
        [{ ...global, preferredProtocol: "invalid" }],
        [{ ...global, enableTorrent: 0 }],
        [{ ...global, bypassIfHighestQuality: "yes" }],
        [{ ...global, bypassIfAboveCustomFormatScore: true, minimumCustomFormatScore: 10 }],
        [{ ...global, minimumCustomFormatScore: 10 }],
      ]) {
        const plan = await planFromArr(ctx.handle.db, { ...snapshot, delayProfiles: profiles });
        expect(plan.items.some((item) => item.kind === "delay-profile")).toBe(false);
        expect(plan.unsupported.some((item) => item.area === "delay-profile")).toBe(true);
        await applyPlan(ctx.handle.db, plan);
        expect(
          (await ctx.handle.db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow())
            .torrent_delay_minutes
        ).toBe(0);
      }
    });

    it("accepts explicitly disabled donor bypass rules without enabling them locally", async () => {
      await ctx.handle.db
        .updateTable("delay_profiles")
        .set({ bypass_above_format_score: 17 })
        .where("id", "=", "default")
        .execute();
      const plan = await planFromArr(ctx.handle.db, {
        ...snapshot,
        delayProfiles: [
          {
            ...snapshot.delayProfiles[0]!,
            bypassIfHighestQuality: false,
            bypassIfAboveCustomFormatScore: false,
            minimumCustomFormatScore: 0,
          },
        ],
      });
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      expect(
        (await ctx.handle.db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow())
          .bypass_above_format_score
      ).toBeNull();
    });

    it("imports the donor's bypass-if-highest-quality rule", async () => {
      const plan = await planFromArr(ctx.handle.db, {
        ...snapshot,
        delayProfiles: [{ ...snapshot.delayProfiles[0]!, bypassIfHighestQuality: true }],
      });
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      const row = await ctx.handle.db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow();
      expect([row.torrent_delay_minutes, row.bypass_if_highest_quality]).toEqual([30, 1]);
    });

    it("imports a tag-scoped donor profile as a tag- and library-scoped profile after the global one", async () => {
      const db = ctx.handle.db;
      const donor: ArrSnapshot = {
        ...snapshot,
        source: { ...snapshot.source, app: "sonarr" },
        tags: [{ id: 1, label: "delay" }],
        delayProfiles: [
          { tags: [1], preferredProtocol: "torrent", torrentDelay: 222, usenetDelay: 0, bypassIfHighestQuality: true },
          { ...snapshot.delayProfiles[0]!, bypassIfHighestQuality: true },
        ],
      };
      const plan = await planFromArr(db, donor);
      const delays = plan.items.filter((item) => item.kind === "delay-profile");
      expect(delays.map((item) => [item.name, item.action])).toEqual([
        ["default delay profile", "merge"],
        ["Sonarr: delay", "create"],
      ]);
      const result = await applyPlan(db, plan);
      expect(result.failed).toEqual([]);
      const tag = await db.selectFrom("compat_tags").select("id").where("label", "=", "delay").executeTakeFirstOrThrow();
      const scoped = await db.selectFrom("delay_profiles").selectAll().where("name", "=", "Sonarr: delay").executeTakeFirstOrThrow();
      expect(scoped).toMatchObject({
        preferred_protocol: "torrent", torrent_delay_minutes: 222, usenet_delay_minutes: 0, bypass_if_highest_quality: 1,
        media_domains: JSON.stringify(["anime", "series"]), tag_ids: JSON.stringify([tag.id]),
      });
      // The default stays implicit, so a rerun can still update the donor's global delay.
      expect(await db.selectFrom("app_settings").select("value").where("key", "=", "delay.activeProfileId").executeTakeFirst()).toBeUndefined();
      const replay = await planFromArr(db, { ...donor, delayProfiles: [donor.delayProfiles[0]!, { ...donor.delayProfiles[1]!, torrentDelay: 45 }] });
      expect(replay.items.filter((item) => item.kind === "delay-profile").map((item) => [item.name, item.action])).toEqual([
        ["default delay profile", "merge"],
        ["Sonarr: delay", "skip-exists"],
      ]);
      expect((await applyPlan(db, replay)).failed).toEqual([]);
      expect((await db.selectFrom("delay_profiles").select("torrent_delay_minutes").where("id", "=", "default")
        .executeTakeFirstOrThrow()).torrent_delay_minutes).toBe(45);
    });

    it("rejects activation after preview without changing the old default", async () => {
      const db = ctx.handle.db;
      const plan = await planFromArr(db, snapshot);
      await activate();
      const result = await applyPlan(db, plan);
      expect(result.failed[0]?.error).toContain("explicit active");
      expect(
        (await db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow())
          .torrent_delay_minutes
      ).toBe(0);
    });

    it("preserves a settings edit made after preview and rolls back its guard token", async () => {
      const db = ctx.handle.db;
      await db
        .insertInto("app_settings")
        .values({ key: "delay.profiles.revision", value: "editor", updated_at: nowIso() })
        .execute();
      const plan = await planFromArr(db, snapshot);
      await db
        .updateTable("delay_profiles")
        .set({ torrent_delay_minutes: 90 })
        .where("id", "=", "default")
        .execute();
      const result = await applyPlan(db, plan);
      expect(result.failed[0]?.error).toContain("preview");
      expect(
        (await db.selectFrom("delay_profiles").selectAll().executeTakeFirstOrThrow())
          .torrent_delay_minutes
      ).toBe(90);
      expect(
        (
          await db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "delay.profiles.revision")
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("editor");
    });

    it("rejects deleted profile and old plans without reviewed row evidence", async () => {
      const db = ctx.handle.db;
      const plan = await planFromArr(db, snapshot);
      const old = structuredClone(plan);
      delete (
        old.items.find((item) => item.kind === "delay-profile")!.payload as Record<string, unknown>
      ).expectedDelayProfile;
      expect((await applyPlan(db, old)).failed[0]?.error).toContain("preview");
      await db.deleteFrom("delay_profiles").execute();
      expect((await applyPlan(db, plan)).failed[0]?.error).toContain("preview");
    });
  });

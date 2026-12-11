import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";
import {
  RepresentationProfileRepository,
  MovieRepository,
  MovieRepresentationRepository,
  SeriesRepository,
  EpisodeRepresentationRepository,
} from "@mediarr/domain";

const rule = {
  name: "Fixture",
  enabled: true,
  mode: "require" as const,
  alternatives: [{ type: "phrase" as const, value: "Fixture" }],
  preferenceScore: 0,
};
const knownProfile = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const slot = (qualityProfileId: string | null) => ({
  key: "default",
  label: "Main",
  qualityProfileId,
  rootFolderId: null,
  clientTag: null,
  required: true,
});

for (const dialect of await testDialects()) {
  describe(`Domain quality profile admission [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
      const now = nowIso();
      await ctx.handle.db
        .insertInto("quality_profiles")
        .values({
          id: knownProfile,
          name: "Known",
          items: "[]",
          cutoff: "SD",
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          created_at: now,
          updated_at: now,
        })
        .execute();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("refuses unavailable profile scopes before creating restrictions", async () => {
      await expect(
        new ReleaseRestrictionRepository(ctx.handle.db).create({
          ...rule,
          scope: { type: "profile", id: randomUUID() },
        })
      ).rejects.toThrow(/quality profile/i);
      expect(await ctx.handle.db.selectFrom("release_restrictions").selectAll().execute()).toEqual(
        []
      );
    });

    it("refuses unavailable profile scopes without changing restriction revision", async () => {
      const repo = new ReleaseRestrictionRepository(ctx.handle.db);
      const original = await repo.create({ ...rule, scope: { type: "global", id: null } });
      await expect(
        repo.update(original.id, original.version, {
          ...rule,
          scope: { type: "profile", id: randomUUID() },
        })
      ).rejects.toThrow(/quality profile/i);
      expect(await repo.get(original.id)).toEqual(original);
    });

    it.each(["create", "update"] as const)(
      "rejects setup %s without changing defaults or revisions",
      async (operation) => {
        const repo = new RepresentationProfileRepository(ctx.handle.db);
        await repo.create({
          name: "Current",
          domain: "movie",
          slots: [slot(null)],
          isDefault: true,
        });
        const other = await repo.create({ name: "Other", domain: "movie", slots: [slot(null)] });
        const before = await repo.list();
        const invalid = { name: "Invalid", slots: [slot(randomUUID())], isDefault: true };
        await expect(
          operation === "create"
            ? repo.create({ ...invalid, domain: "movie" })
            : repo.update(other, invalid)
        ).rejects.toThrow(/quality profile/i);
        expect(await repo.list()).toEqual(before);
      }
    );

    for (const domain of ["movie", "episode"] as const) {
      const parent = async () => {
        if (domain === "movie") {
          const movie = await new MovieRepository(ctx.handle.db).create({ title: "Fixture movie" });
          const edition = await ctx.handle.db
            .selectFrom("movie_editions")
            .select("id")
            .where("movie_identity_id", "=", movie)
            .executeTakeFirstOrThrow();
          return edition.id;
        }
        const repo = new SeriesRepository(ctx.handle.db);
        const series = await repo.create({ title: "Fixture series" });
        return repo.addEpisode(series, { seasonNumber: 1, episodeNumber: 1 });
      };
      const ensure = (id: string, qualityProfileId: string | null, monitored = false) =>
        domain === "movie"
          ? new MovieRepresentationRepository(ctx.handle.db).ensureSlot({
              editionId: id,
              slotKey: "hd",
              qualityProfileId,
              monitored,
            })
          : new EpisodeRepresentationRepository(ctx.handle.db).ensureSlot({
              episodeIdentityId: id,
              slotKey: "hd",
              qualityProfileId,
              monitored,
            });
      const rows = () =>
        ctx.handle.db
          .selectFrom(domain === "movie" ? "movie_representations" : "episode_representations")
          .selectAll()
          .execute();

      it(`rejects new ${domain} slots with unavailable profiles`, async () => {
        await expect(ensure(await parent(), randomUUID())).rejects.toThrow(/quality profile/i);
        expect(await rows()).toEqual([]);
      });

      it(`preserves existing ${domain} slot policy on idempotent ensure`, async () => {
        const id = await parent();
        const representation = await ensure(id, knownProfile);
        expect(await ensure(id, randomUUID(), true)).toBe(representation);
        const stored = await rows();
        expect(stored).toHaveLength(1);
        expect(stored[0]?.quality_profile_id).toBe(knownProfile);
        expect(stored[0]?.monitored).toBe(domain === "episode" ? 1 : 0);
      });

      it(`permits inherited ${domain} slot policy`, async () => {
        await ensure(await parent(), null);
        expect((await rows())[0]?.quality_profile_id).toBeNull();
      });
    }

    it("supports valid selections and caller rollback without changing profile revisions", async () => {
      const before = await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute();
      await expect(
        ctx.handle.db.transaction().execute(async (trx) => {
          const restrictions = new ReleaseRestrictionRepository(trx);
          const created = await restrictions.create({
            ...rule,
            scope: { type: "profile", id: knownProfile },
          });
          expect(
            await restrictions.update(created.id, created.version, {
              ...rule,
              enabled: false,
              scope: { type: "profile", id: knownProfile },
            })
          ).not.toBeNull();
          const setups = new RepresentationProfileRepository(trx);
          const setup = await setups.create({
            name: "Valid",
            domain: "movie",
            slots: [slot(knownProfile)],
          });
          await setups.update(setup, { slots: [slot(knownProfile)], isDefault: true });
          throw new Error("fixture rollback");
        })
      ).rejects.toThrow("fixture rollback");
      expect(await ctx.handle.db.selectFrom("release_restrictions").selectAll().execute()).toEqual(
        []
      );
      expect(
        await ctx.handle.db.selectFrom("representation_profiles").selectAll().execute()
      ).toEqual([]);
      expect(await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute()).toEqual(
        before
      );
    });
  });
}

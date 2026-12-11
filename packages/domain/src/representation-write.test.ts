import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "./movies.js";
import { SeriesRepository } from "./series.js";
import {
  RepresentationProfileRepository,
  RootFolderRepository,
  type RepresentationSlot,
} from "./representations.js";
import {
  RepresentationAssignmentError,
  validateRepresentationAssignment,
  withRepresentationWrite,
} from "./representation-write.js";

for (const dialect of await testDialects()) {
  describe(`representation assignment safety [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    const slot: RepresentationSlot = {
      key: "hd",
      label: "HD",
      qualityProfileId: null,
      rootFolderId: null,
      clientTag: null,
      required: true,
    };
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      vi.useRealTimers();
      await ctx.cleanup();
    });
    const profile = async (domain = "movie", isDefault = false, slots = [slot]) =>
      new RepresentationProfileRepository(ctx.handle.db).create({
        name: `Setup ${randomUUID()}`,
        domain,
        isDefault,
        slots,
      });

    it("stores initial Movie/Series assignments and preserves null inheritance", async () => {
      const movieProfile = await profile();
      const seriesProfile = await profile("series");
      const movie = await new MovieRepository(ctx.handle.db).create({
        title: "Selected",
        representationProfileId: movieProfile,
      });
      const series = await new SeriesRepository(ctx.handle.db).create({
        title: "Selected",
        representationProfileId: seriesProfile,
      });
      const inherited = await new MovieRepository(ctx.handle.db).create({ title: "Inherited" });
      const rows = await ctx.handle.db
        .selectFrom("movies")
        .select(["identity_id", "representation_profile_id"])
        .execute();
      expect(rows.find((r) => r.identity_id === movie)?.representation_profile_id).toBe(
        movieProfile
      );
      expect(rows.find((r) => r.identity_id === inherited)?.representation_profile_id).toBeNull();
      expect(
        (
          await ctx.handle.db
            .selectFrom("series")
            .select("representation_profile_id")
            .where("identity_id", "=", series)
            .executeTakeFirstOrThrow()
        ).representation_profile_id
      ).toBe(seriesProfile);
    });

    it.each(["movie", "series"] as const)(
      "refuses deleting a %s-assigned setup",
      async (domain) => {
        const id = await profile(domain);
        const repo =
          domain === "movie"
            ? new MovieRepository(ctx.handle.db)
            : new SeriesRepository(ctx.handle.db);
        await repo.create({ title: "Bound", representationProfileId: id });
        await expect(new RepresentationProfileRepository(ctx.handle.db).remove(id)).rejects.toThrow(
          /assigned/
        );
        expect(await new RepresentationProfileRepository(ctx.handle.db).get(id)).toBeDefined();
      }
    );

    it("refuses deleting an active default but allows an unused replaced default", async () => {
      const old = await profile("movie", true);
      const repo = new RepresentationProfileRepository(ctx.handle.db);
      await expect(repo.remove(old)).rejects.toThrow(/default/);
      await profile("movie", true);
      await repo.remove(old);
      expect(await repo.get(old)).toBeUndefined();
    });

    it("rejects wrong-domain, missing and stale selections without changing rows", async () => {
      const id = await profile();
      const repo = new RepresentationProfileRepository(ctx.handle.db);
      const before = await repo.get(id);
      await expect(
        validateRepresentationAssignment(ctx.handle.db, "series", id, before!.updatedAt)
      ).rejects.toThrow(/domain/);
      await expect(
        validateRepresentationAssignment(ctx.handle.db, "movie", "missing")
      ).rejects.toThrow(/not found/);
      await repo.update(id, { name: "Changed" });
      await expect(
        validateRepresentationAssignment(ctx.handle.db, "movie", id, before!.updatedAt)
      ).rejects.toThrow(/changed/);
      expect(await validateRepresentationAssignment(ctx.handle.db, "movie", null)).toBeNull();
    });

    it.each(["qualityProfileId", "rootFolderId"] as const)(
      "rejects missing explicit %s",
      async (field) => {
        const id = await profile("movie", false);
        // Model a legacy invalid row; new setup writes now refuse missing quality policies.
        await ctx.handle.db
          .updateTable("representation_profiles")
          .set({ slots: JSON.stringify([{ ...slot, [field]: "missing" }]) })
          .where("id", "=", id)
          .execute();
        await expect(validateRepresentationAssignment(ctx.handle.db, "movie", id)).rejects.toThrow(
          /not found/
        );
      }
    );

    it("rejects wrong-domain roots, missing subtitle profiles and ambiguous routing", async () => {
      await ctx.handle.db
        .insertInto("root_folders")
        .values({
          id: "tv",
          domain: "series",
          path: "/fixture",
          label: "TV",
          created_at: new Date().toISOString(),
        })
        .execute();
      const wrong = await profile("movie", false, [{ ...slot, rootFolderId: "tv" }]);
      await expect(validateRepresentationAssignment(ctx.handle.db, "movie", wrong)).rejects.toThrow(
        /domain/
      );
      const subtitles = await profile("movie", false, [
        {
          ...slot,
          lifecycle: {
            subtitlesEnabled: true,
            subtitleProfileId: "missing",
            publishToMediaServer: true,
            publishToTdarr: true,
            retention: { mode: "keep", minimumAgeDays: 30 },
          },
        },
      ]);
      await expect(
        validateRepresentationAssignment(ctx.handle.db, "movie", subtitles)
      ).rejects.toThrow(/subtitle.*not found/);
      const ambiguous = await profile("movie", false, [
        slot,
        { ...slot, key: "uhd", clientTag: "hd" },
      ]);
      await expect(
        validateRepresentationAssignment(ctx.handle.db, "movie", ambiguous)
      ).rejects.toThrow(/ambiguous/);
    });

    it("refuses deleting a root referenced by a setup, then permits removal after unbinding", async () => {
      const roots = new RootFolderRepository(ctx.handle.db);
      const root = await roots.create({
        domain: "movie",
        path: "/fixture/movies",
        label: "Movies",
      });
      const id = await profile("movie", false, [{ ...slot, rootFolderId: root }]);
      await expect(roots.remove(root)).rejects.toThrow(/referenced/);
      expect(
        (await validateRepresentationAssignment(ctx.handle.db, "movie", id))!.slots[0]!.rootFolderId
      ).toBe(root);
      await new RepresentationProfileRepository(ctx.handle.db).update(id, { slots: [slot] });
      await roots.remove(root);
      expect(await roots.get(root)).toBeUndefined();
    });

    it("reports malformed stored setup JSON without removing any root", async () => {
      const roots = new RootFolderRepository(ctx.handle.db);
      const root = await roots.create({
        domain: "movie",
        path: "/fixture/malformed",
        label: "Preserved",
      });
      const id = await profile();
      await ctx.handle.db
        .updateTable("representation_profiles")
        .set({ slots: "{" })
        .where("id", "=", id)
        .execute();
      await expect(roots.remove(root)).rejects.toBeInstanceOf(RepresentationAssignmentError);
      expect(await roots.get(root)).toBeDefined();
    });

    it("classifies duplicate setup names as operator conflicts and preserves both rows", async () => {
      const repo = new RepresentationProfileRepository(ctx.handle.db);
      const first = await repo.create({ name: "Same", domain: "movie", slots: [slot] });
      const second = await repo.create({ name: "Other", domain: "movie", slots: [slot] });
      await expect(
        repo.create({ name: "Same", domain: "movie", slots: [slot] })
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(repo.update(second, { name: "Same" })).rejects.toMatchObject({
        statusCode: 409,
      });
      expect((await repo.get(first))!.name).toBe("Same");
      expect((await repo.get(second))!.name).toBe("Other");
    });

    it("rejects invalid initial assignment before creating any identity", async () => {
      const id = await profile("series");
      await expect(
        new MovieRepository(ctx.handle.db).create({ title: "Wrong", representationProfileId: id })
      ).rejects.toThrow(/domain/);
      expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
    });

    it("changes revision even with a fixed clock and when default flags change", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-10-01T12:00:00Z"));
      const id = await profile("movie", true);
      const repo = new RepresentationProfileRepository(ctx.handle.db);
      const first = (await repo.get(id))!.updatedAt;
      await repo.update(id, { name: "Second" });
      const second = (await repo.get(id))!.updatedAt;
      await repo.update(id, { name: "Third" });
      const third = (await repo.get(id))!.updatedAt;
      expect(new Set([first, second, third]).size).toBe(3);
      await profile("movie", true);
      expect((await repo.get(id))!.updatedAt).not.toBe(third);
    });

    it("composes nested writes on the transaction and rolls everything back", async () => {
      await expect(
        withRepresentationWrite(ctx.handle.db, async (trx) => {
          await withRepresentationWrite(trx, async (nested) => {
            expect(nested).toBe(trx);
            await new RepresentationProfileRepository(nested).create({
              name: "Rolled back",
              domain: "movie",
              slots: [slot],
            });
          });
          throw new Error("rollback");
        })
      ).rejects.toThrow("rollback");
      expect(await new RepresentationProfileRepository(ctx.handle.db).list()).toEqual([]);
      expect(
        await ctx.handle.db
          .selectFrom("app_settings")
          .selectAll()
          .where("key", "=", "representation.config.write-lock")
          .execute()
      ).toEqual([]);
    });
  });
}

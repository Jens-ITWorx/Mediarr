import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { QUALITIES, qualityRank } from "@mediarr/release-engine";
import { mapProfileItems } from "./mapping.js";
import { applyPlan } from "./apply.js";
import { planFromArr, planFromDonor } from "./plan.js";
import type { DonorSnapshot } from "@mediarr/donor-migration";
import type { ArrSnapshot } from "./arr.js";

const leaves = () => QUALITIES.map((name, id) => ({ quality: { id, name }, allowed: true }));
const grouped = () => [
  { id: 900, allowed: true, items: leaves().slice(0, 2) },
  ...leaves().slice(2),
];
const snapshot = (items = grouped(), cutoff = 900): ArrSnapshot => ({
  source: { app: "radarr", version: null, location: "fixture" },
  movies: [],
  series: [],
  episodesBySeriesId: new Map(),
  artists: [],
  albumsByArtistId: new Map(),
  tracksByAlbumId: new Map(),
  authors: [],
  qualityProfiles: [{ name: "Grouped", items, cutoff }],
  customFormats: [],
  namingConfig: null,
  delayProfiles: [],
  tags: [],
  rootFolders: [],
  indexers: [],
  downloadClients: [],
  languageProfiles: [],
});

it("preserves donor ordered equal-rank groups and resolves a group cutoff", () => {
  const result = mapProfileItems(grouped(), 900, new Map());
  expect(result.unsupported).toEqual([]);
  expect(result.qualityGroups?.[0]).toEqual(["CAM", "TELESYNC"]);
  expect(result.cutoff).toBe("CAM");
  expect(qualityRank("CAM", result.qualityGroups)).toBe(
    qualityRank("TELESYNC", result.qualityGroups)
  );
});

it("rejects missing rank evidence, alias collisions and unknown group cutoff", () => {
  const missing = mapProfileItems(leaves().slice(1), 1, new Map());
  expect(missing.unsupported.join(" ")).toContain("missing rank evidence for: CAM");
  const alias = mapProfileItems(
    [...leaves(), { quality: { id: 100, name: "SDTV" }, allowed: false }],
    2,
    new Map()
  );
  expect(alias.unsupported.join(" ")).toContain("duplicate normalized quality SD");
  expect(mapProfileItems(grouped(), 901, new Map()).unsupported.join(" ")).toContain("cutoff");
});

it("refuses ambiguous quality IDs, conflicting group flags, and empty groups", () => {
  const duplicate = leaves();
  duplicate[1]!.quality.id = 0;
  expect(mapProfileItems(duplicate, 0, new Map()).unsupported.join(" ")).toContain("ambiguous");
  expect(
    mapProfileItems(
      [{ id: 900, allowed: false, items: leaves() }],
      900,
      new Map()
    ).unsupported.join(" ")
  ).toContain("conflicting");
  expect(
    mapProfileItems([{ id: 900, items: [] }, ...leaves()], 0, new Map()).unsupported.join(" ")
  ).toContain("empty");
});

it("ST118: records which allowed donor qualities were renamed onto the Mediarr ladder", () => {
  const items = leaves().map((leaf) =>
    leaf.quality.name === "SD" ? { quality: { id: leaf.quality.id, name: "SDTV" }, allowed: true } : leaf
  );
  const result = mapProfileItems(items, 2, new Map());
  expect(result.unsupported).toEqual([]);
  expect(result.aliased).toEqual([{ from: "SDTV", to: "SD" }]);
  expect(mapProfileItems(leaves(), 2, new Map()).aliased).toEqual([]);
});

for (const dialect of await testDialects())
  describe(`Quality group migration [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    it("persists a complete ordered partition and group cutoff without flattening", async () => {
      const plan = await planFromArr(ctx.handle.db, snapshot());
      expect(plan.unsupported).toEqual([]);
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      const row = await ctx.handle.db
        .selectFrom("quality_profiles")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(JSON.parse(row.quality_groups!)).toEqual([
        ["CAM", "TELESYNC"],
        ...QUALITIES.slice(2).map((q) => [q]),
      ]);
      expect(row.cutoff).toBe("CAM");
    });
    it("does not create a partial profile for missing ranks or alias collisions", async () => {
      const donor = snapshot();
      donor.qualityProfiles[0]!.items = leaves().slice(1);
      const plan = await planFromArr(ctx.handle.db, donor);
      expect(plan.items).toEqual([]);
      expect(plan.unsupported.some((note) => note.reason.includes("missing rank evidence"))).toBe(
        true
      );
      await applyPlan(ctx.handle.db, plan);
      expect(await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute()).toEqual([]);
    });

    it("reports malformed entries per profile while preserving another valid profile", async () => {
      const donor = snapshot();
      donor.qualityProfiles.unshift(
        { name: "Null entry", items: [null], cutoff: 900 },
        {
          name: "Non-string name",
          items: [{ quality: { name: { bad: true }, id: 1 }, allowed: true }],
          cutoff: 1,
        }
      );
      const plan = await planFromArr(ctx.handle.db, donor);
      expect(
        plan.items.filter((item) => item.kind === "quality-profile").map((item) => item.name)
      ).toEqual(["Grouped"]);
      expect(
        plan.unsupported.filter((note) => note.area === "quality-profile").map((note) => note.name)
      ).toEqual(["Null entry", "Non-string name"]);
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      expect(
        await ctx.handle.db.selectFrom("quality_profiles").select("id").execute()
      ).toHaveLength(1);
    });
    it("rejects invalid forged group partitions at the apply boundary", async () => {
      const plan = await planFromArr(ctx.handle.db, snapshot());
      (plan.items[0]!.payload as Record<string, unknown>).qualityGroups = [["CAM"]];
      expect((await applyPlan(ctx.handle.db, plan)).failed).toHaveLength(1);
      expect(await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute()).toEqual([]);
    });
    it("preserves proven Aonarr custom ranks and rejects incomplete donor rank evidence", async () => {
      const donor: DonorSnapshot = {
        dtoVersion: 1,
        mediaItems: [],
        episodes: [],
        subItems: [],
        rootFolders: [],
        customFormats: [],
        indexers: [],
        downloadClients: [],
        tags: [],
        settings: [],
        qualityProfiles: [
          {
            id: 1,
            name: "Aonarr custom",
            allowedQualities: [...QUALITIES],
            cutoff: "CAM",
            minFormatScore: 0,
          },
        ],
        qualities: [...QUALITIES].reverse().map((name, id) => ({
          id,
          name,
          rank: id,
          minSizeMb: null,
          maxSizeMb: null,
          preferredSizeMb: null,
        })),
      };
      const plan = await planFromDonor(ctx.handle.db, donor, "fixture");
      expect(plan.unsupported).toEqual([]);
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      const row = await ctx.handle.db
        .selectFrom("quality_profiles")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(JSON.parse(row.quality_groups!)).toEqual([...QUALITIES].reverse().map((q) => [q]));
      donor.qualities.pop();
      donor.qualityProfiles[0]!.name = "Incomplete";
      const incomplete = await planFromDonor(ctx.handle.db, donor, "fixture");
      expect(incomplete.items).toEqual([]);
      expect(
        incomplete.unsupported.some((note) => note.reason.includes("missing rank evidence"))
      ).toBe(true);
    });
  });

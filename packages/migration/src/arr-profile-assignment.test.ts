import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { QUALITIES } from "@mediarr/release-engine";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { planFromArr } from "./plan.js";
import { applyPlan } from "./apply.js";
import { planHash } from "./types.js";
import type { ArrSnapshot } from "./arr.js";

function snapshot(): ArrSnapshot {
  const items = QUALITIES.map((name, id) => ({ quality: { id, name }, allowed: true }));
  return {
    source: { app: "radarr", version: "fixture", location: "http://fixture" },
    movies: [
      { tmdbId: 1, title: "First", runtime: 120, qualityProfileId: 1, monitored: true },
      { tmdbId: 2, title: "Second", qualityProfileId: 2, monitored: false },
    ],
    series: [{ id: 3, tvdbId: 3, title: "Series", qualityProfileId: 2 }],
    episodesBySeriesId: new Map([
      [3, [{ seasonNumber: 1, episodeNumber: 1, title: "Episode", runtime: 45 }]],
    ]),
    artists: [],
    albumsByArtistId: new Map(),
    tracksByAlbumId: new Map(),
    authors: [],
    qualityProfiles: [
      { id: 1, name: "One", items, cutoff: 0 },
      { id: 2, name: "Two", items, cutoff: 1 },
    ],
    qualityDefinitions: items.map(({ quality }) => ({
      id: quality.id + 100,
      quality,
      title: "Editable",
      minSize: 1,
      preferredSize: 10,
      maxSize: 20,
    })),
    customFormats: [],
    namingConfig: null,
    delayProfiles: [],
    tags: [],
    rootFolders: [],
    indexers: [],
    downloadClients: [],
    languageProfiles: [],
  };
}
const reviewed = { arrSizePolicy: "native-reviewed" as const };
for (const dialect of await testDialects())
  describe(`Arr profile assignments [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await ctx.cleanup();
    });
    it("limits Arr policy repair to scored policy and exact identity assignments", async () => {
      const db = ctx.handle.db;
      const donor = snapshot();
      donor.series = [];
      donor.tags = [{ id: 501, label: "unrelated" }];
      for (const profile of donor.qualityProfiles) {
        profile.items = (profile.items as object[]).map((item) => ({ ...item, items: [] }));
        profile.formatItems = [{ format: 30, score: 17 }];
      }
      donor.customFormats = [{
        id: 30, name: "Donor format",
        specifications: [{ implementation: "ReleaseTitleSpecification", required: true,
          fields: [{ name: "value", value: "fixture" }] }],
      }];
      const ordinary = await planFromArr(db, donor, reviewed);
      expect((await applyPlan(db, ordinary)).failed).toEqual([]);
      const plan = await planFromArr(db, donor, { ...reviewed, arrPolicyRepair: true });
      expect(plan.items.some((item) => item.kind === "tag")).toBe(false);
      expect(plan.items.filter((item) => item.kind === "movie").map((item) => item.action)).toEqual([
        "merge", "merge",
      ]);
    });
    it("preserves conflicting Radarr and Sonarr formats and their exact profile scores", async () => {
      const db = ctx.handle.db;
      const stamp = new Date().toISOString();
      const localFormat = {
        id: "local-x265",
        name: "x265",
        spec: JSON.stringify({ conditions: [{ type: "title", patterns: ["legacy"] }] }),
        media_domains: null,
        trash_id: null,
        created_at: stamp,
        updated_at: stamp,
      };
      await db.insertInto("custom_formats").values(localFormat).execute();
      const first = snapshot();
      const localProfile = {
        id: "local-one",
        name: "One",
        items: JSON.stringify(QUALITIES),
        cutoff: QUALITIES[0]!,
        upgrades_allowed: 1,
        min_format_score: 0,
        format_scores: JSON.stringify({ [localFormat.id]: 7 }),
        size_limits: "{}",
        created_at: stamp,
        updated_at: stamp,
      };
      await db.insertInto("quality_profiles").values(localProfile).execute();
      const title = (value: string, required: boolean) => ({
        implementation: "ReleaseTitleSpecification",
        required,
        fields: [{ name: "value", value }],
      });
      const names = [];
      for (const app of ["radarr", "sonarr"] as const) {
        const donor = {
          ...first,
          source: { ...first.source, app },
          movies: app === "radarr" ? first.movies.slice(0, 1) : [],
          series: app === "sonarr" ? [{ ...first.series[0]!, qualityProfileId: 1 }] : [],
        };
        donor.customFormats = [
          {
            id: 2,
            name: "x265",
            specifications:
              app === "radarr"
                ? [title("x265", false), title("5[ .]1", true)]
                : [title("x265", false)],
          },
          {
            id: 6,
            name: "5.1 Surround",
            specifications: [
              { ...title("[^0-9]5[ .][0-1]", true), negate: app === "radarr" },
              {
                ...title("(?<!repac)[^0-9][1-4][ .][0-1]|\\b(Stereo|Mono)\\b", true),
                negate: true,
              },
            ],
          },
        ];
        const score = app === "radarr" ? 12 : -23;
        donor.qualityProfiles = [
          {
            ...first.qualityProfiles[0]!,
            items: (first.qualityProfiles[0]!.items as object[]).map((item) => ({
              ...item,
              items: [],
            })),
            formatItems: [
              { format: 2, name: "x265", score },
              { format: 6, name: "5.1 Surround", score: 25 },
            ],
          },
        ];
        if (app === "sonarr") {
          donor.customFormats.push({
            id: 7,
            name: "English",
            specifications: [
              {
                implementation: "LanguageSpecification",
                required: true,
                fields: [
                  { name: "value", value: 1 },
                  { name: "exceptLanguage", value: false },
                ],
              },
            ],
          });
          (donor.qualityProfiles[0]!.formatItems as unknown[]).push({
            format: 7,
            name: "English",
            score: 99,
          });
        }
        const plan = await planFromArr(db, donor, reviewed);
        const format = plan.items.find(
          (item) => item.kind === "custom-format" && item.name.includes("x265")
        )!;
        const profile = plan.items.find((item) => item.kind === "quality-profile")!;
        expect(planHash(await planFromArr(db, donor, reviewed))).toBe(planHash(plan));
        expect(format?.name).toContain(app);
        expect(profile?.name).toContain(app);
        if (app === "radarr") {
          const invalid = structuredClone(donor);
          invalid.qualityProfiles[0]!.items = [
            { quality: { id: 0, name: "Unsupported" }, allowed: true, items: [] },
          ];
          const held = await planFromArr(db, invalid, reviewed);
          expect(held.items.some((item) => item.kind === "movie")).toBe(false);
          expect(
            held.unsupported.find((note) => note.name === "One")?.arrFormatScores
          ).toMatchObject({ sourceProfileId: 1, scores: { [format.name]: score } });
        }
        expect((await applyPlan(db, plan)).failed).toEqual([]);
        const row = await db
          .selectFrom("custom_formats")
          .selectAll()
          .where("name", "=", format.name)
          .executeTakeFirstOrThrow();
        const saved = await db
          .selectFrom("quality_profiles")
          .selectAll()
          .where("name", "=", profile.name)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(row.media_domains!)).toEqual(
          app === "radarr" ? ["movie"] : ["series", "anime"]
        );
        expect(JSON.parse(saved.format_scores)[row.id]).toBe(score);
        const surround = plan.items.find(
          (item) => item.kind === "custom-format" && item.name.includes("5.1 Surround")
        )!;
        const surroundRow = await db
          .selectFrom("custom_formats")
          .selectAll()
          .where("name", "=", surround.name)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(saved.format_scores)[surroundRow.id]).toBe(25);
        const owner = await db
          .selectFrom(app === "radarr" ? "movies" : "series")
          .select("representation_profile_id")
          .executeTakeFirstOrThrow();
        const assignment = await db
          .selectFrom("representation_profiles")
          .select("slots")
          .where("id", "=", owner.representation_profile_id!)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(assignment.slots)[0].qualityProfileId).toBe(saved.id);
        if (app === "sonarr") {
          const english = await db
            .selectFrom("custom_formats")
            .selectAll()
            .where("name", "=", "English")
            .executeTakeFirstOrThrow();
          expect(JSON.parse(saved.format_scores)[english.id]).toBe(99);
        }
        const replay = await applyPlan(db, await planFromArr(db, donor, reviewed));
        expect(replay).toMatchObject({ failed: [], created: 0 });
        await db
          .updateTable("custom_formats")
          .set({ spec: localFormat.spec })
          .where("id", "=", row.id)
          .execute();
        const changed = await planFromArr(db, donor, reviewed);
        expect(changed.conflicts.some((note) => note.name === "x265")).toBe(true);
        expect(changed.items.some((item) => item.kind === "quality-profile")).toBe(false);
        expect((await applyPlan(db, plan)).failed).toContainEqual(
          expect.objectContaining({ kind: "custom-format", name: format.name })
        );
        await db
          .updateTable("custom_formats")
          .set({ spec: row.spec })
          .where("id", "=", row.id)
          .execute();
        names.push(format.name);
      }
      expect(new Set(names).size).toBe(2);
      expect(
        await db
          .selectFrom("custom_formats")
          .selectAll()
          .where("id", "=", localFormat.id)
          .executeTakeFirst()
      ).toEqual(localFormat);
      expect(
        await db
          .selectFrom("quality_profiles")
          .select("format_scores")
          .where("id", "=", localProfile.id)
          .executeTakeFirst()
      ).toEqual({ format_scores: localProfile.format_scores });
    });
    it("assigns two reviewed profiles to movie/series default slots without changing global defaults", async () => {
      const plan = await planFromArr(ctx.handle.db, snapshot(), reviewed);
      expect(plan.unsupported).toEqual([]);
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      const movies = await ctx.handle.db
        .selectFrom("movies")
        .selectAll()
        .orderBy("title")
        .execute();
      const series = await ctx.handle.db.selectFrom("series").selectAll().executeTakeFirstOrThrow();
      for (const [entity, name] of [
        [movies[0]!, "One"],
        [movies[1]!, "Two"],
        [series, "Two"],
      ] as const) {
        const representation = await ctx.handle.db
          .selectFrom("representation_profiles")
          .selectAll()
          .where("id", "=", entity.representation_profile_id!)
          .executeTakeFirstOrThrow();
        expect(representation.is_default).toBe(0);
        const slot = JSON.parse(representation.slots)[0];
        const profile = await ctx.handle.db
          .selectFrom("quality_profiles")
          .selectAll()
          .where("id", "=", slot.qualityProfileId)
          .executeTakeFirstOrThrow();
        expect(profile.name).toBe(name);
        expect(JSON.parse(profile.size_limits)[QUALITIES[0]!]).toEqual({
          unit: "MiB/min",
          min: 1,
          preferred: 10,
          max: 20,
        });
      }
      expect(movies[1]!.monitored).toBe(0);
      const runtimes = await ctx.handle.db
        .selectFrom("metadata_fields")
        .selectAll()
        .where("field", "=", "runtime")
        .execute();
      expect(runtimes).toHaveLength(2);
      expect(runtimes.every((row) => row.source_provider === "radarr")).toBe(true);
      expect(
        await ctx.handle.db
          .selectFrom("metadata_fields")
          .selectAll()
          .where("field", "=", "arrProfileImport")
          .execute()
      ).toHaveLength(3);
    });
    it("blocks new media until reviewed and preserves existing identities even with absent source profiles", async () => {
      const donor = snapshot();
      const plan = await planFromArr(ctx.handle.db, donor);
      expect(plan.items.filter((i) => i.kind === "movie" || i.kind === "series")).toEqual([]);
      const reviewedPlan = await planFromArr(ctx.handle.db, donor, reviewed);
      await applyPlan(ctx.handle.db, reviewedPlan);
      const before = await ctx.handle.db.selectFrom("movies").selectAll().execute();
      donor.qualityProfiles = [];
      donor.qualityProfilesReadFailed = true;
      await applyPlan(ctx.handle.db, await planFromArr(ctx.handle.db, donor));
      expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toEqual(before);
    });
    it("rejects duplicate, missing and unsupported dependencies", async () => {
      for (const mode of ["duplicate", "missing", "unsupported"]) {
        const donor = snapshot();
        if (mode === "duplicate") donor.qualityProfiles.push({ ...donor.qualityProfiles[0]! });
        if (mode === "missing") donor.movies[0]!.qualityProfileId = 999;
        if (mode === "unsupported") donor.qualityDefinitions = null;
        const plan = await planFromArr(ctx.handle.db, donor, reviewed);
        expect(plan.items.some((i) => i.kind === "movie" && i.name === "First")).toBe(false);
      }
    });
    it("blocks malformed strict scores and upgrade flags with their dependent media", async () => {
      for (const change of [
        { minFormatScore: "0" },
        { cutoffFormatScore: Number.NaN },
        { upgradeAllowed: "false" },
        { formatItems: [{ score: "10" }] },
        { formatItems: [{ score: Infinity }] },
        { formatItems: [null] },
      ]) {
        const donor = snapshot();
        Object.assign(donor.qualityProfiles[0]!, change);
        const plan = await planFromArr(ctx.handle.db, donor, reviewed);
        expect(
          plan.items.some((item) => item.kind === "quality-profile" && item.name === "One")
        ).toBe(false);
        expect(plan.items.some((item) => item.kind === "movie" && item.name === "First")).toBe(
          false
        );
        expect(
          plan.unsupported.some((note) => note.reason.includes("malformed format-score"))
        ).toBe(true);
      }
    });
    it("refuses same-name drift and blocks dependents after policy batch rollback", async () => {
      const plan = await planFromArr(ctx.handle.db, snapshot(), reviewed);
      await ctx.handle.db
        .insertInto("quality_profiles")
        .values({
          id: "collision",
          name: "One",
          items: JSON.stringify(QUALITIES),
          quality_groups: null,
          cutoff: QUALITIES[0]!,
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        })
        .execute();
      const result = await applyPlan(ctx.handle.db, plan);
      expect(result.failed.filter((i) => i.kind === "movie" || i.kind === "series")).toHaveLength(
        3
      );
      expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toEqual([]);
      const replanned = await planFromArr(ctx.handle.db, snapshot(), reviewed);
      expect(replanned.unsupported.some((i) => i.reason.includes("same-name"))).toBe(true);
    });
    it("rolls back identities and aliases when representation creation fails", async () => {
      const donor = snapshot();
      donor.movies = donor.movies.slice(0, 1);
      donor.series = [];
      vi.spyOn(RepresentationProfileRepository.prototype, "create").mockRejectedValueOnce(
        new Error("fixture assignment failure")
      );
      const result = await applyPlan(
        ctx.handle.db,
        await planFromArr(ctx.handle.db, donor, reviewed)
      );
      expect(result.failed.some((i) => i.kind === "movie")).toBe(true);
      expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
      expect(await ctx.handle.db.selectFrom("external_aliases").selectAll().execute()).toEqual([]);
    });
    it("reuses source representation profiles and refuses operator-modified routing", async () => {
      const donor = snapshot();
      donor.movies[1]!.qualityProfileId = 1;
      donor.series = [];
      expect(
        (await applyPlan(ctx.handle.db, await planFromArr(ctx.handle.db, donor, reviewed))).failed
      ).toEqual([]);
      const reps = await ctx.handle.db.selectFrom("representation_profiles").selectAll().execute();
      expect(reps).toHaveLength(1);
      const slots = JSON.parse(reps[0]!.slots);
      slots[0].clientTag = "operator-choice";
      await ctx.handle.db
        .updateTable("representation_profiles")
        .set({ slots: JSON.stringify(slots) })
        .where("id", "=", reps[0]!.id)
        .execute();
      donor.movies.push({ tmdbId: 99, title: "New", qualityProfileId: 1 });
      const result = await applyPlan(
        ctx.handle.db,
        await planFromArr(ctx.handle.db, donor, reviewed)
      );
      expect(result.failed.some((row) => row.name === "New")).toBe(true);
      expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(2);
    });
    it("serializes concurrent replay and detects profile/assignment drift in preview hash", async () => {
      const donor = snapshot();
      const plan = await planFromArr(ctx.handle.db, donor, reviewed);
      const results = await Promise.all([
        applyPlan(ctx.handle.db, plan),
        applyPlan(ctx.handle.db, plan),
      ]);
      expect(results.flatMap((r) => r.failed)).toEqual([]);
      expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toHaveLength(2);
      expect(
        await ctx.handle.db.selectFrom("representation_profiles").selectAll().execute()
      ).toHaveLength(3);
      const original = await planFromArr(ctx.handle.db, donor, reviewed);
      donor.movies[0]!.qualityProfileId = 2;
      expect(planHash(await planFromArr(ctx.handle.db, donor, reviewed))).not.toBe(
        planHash(original)
      );
    });
  });

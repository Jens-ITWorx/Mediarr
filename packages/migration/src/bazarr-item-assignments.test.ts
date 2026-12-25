import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { bazarrItemProfiles, bazarrProfileUsage, type ArrSnapshot } from "./arr.js";
import { planFromArr } from "./plan.js";
import { applyPlan } from "./apply.js";

const DUTCH = { profileId: 1, name: "Dutch + English", items: [{ language: "nl" }, { language: "en" }] };
const ENGLISH = { profileId: 2, name: "English", items: [{ language: "en" }] };

type Row = { title: string; id?: number | string; profileId: number | null };
const seriesRow = (row: Row) => ({ title: row.title, tvdbId: row.id, sonarrSeriesId: 9, profileId: row.profileId });
const movieRow = (row: Row) => ({ title: row.title, tmdbId: row.id, radarrId: 9, profileId: row.profileId });

/** Builds the Bazarr snapshot from the raw list shapes, the way readBazarrSnapshot does. */
const snapshot = (series: Row[], movies: Row[]): ArrSnapshot => {
  const rawSeries = { data: series.map(seriesRow), total: series.length };
  const rawMovies = movies.map(movieRow);
  return {
    source: { app: "bazarr", version: "1.5.0", location: "https://bazarr.fixture.invalid" },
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
    delayProfiles: [],
    tags: [],
    rootFolders: [],
    indexers: [],
    downloadClients: [],
    languageProfiles: [DUTCH, ENGLISH],
    languageProfileUsage: bazarrProfileUsage(rawSeries, rawMovies),
    languageProfileItems: bazarrItemProfiles(rawSeries, rawMovies),
  };
};

const SERIES: Row[] = [
  { title: "Baantjer", id: 200, profileId: 1 },
  { title: "Flikken", id: "201", profileId: 1 },
  { title: "Lost", id: 202, profileId: 2 },
  { title: "Not here", id: 299, profileId: null },
];
const MOVIES: Row[] = [
  { title: "Alien", id: 100, profileId: 2 },
  { title: "Brazil", id: 101, profileId: 2 },
  { title: "Zwartboek", id: 102, profileId: 1 },
  { title: "Elsewhere", id: 199, profileId: 2 },
  { title: "Nowhere", id: 198, profileId: 1 },
];

const allow = async () => ({ capability: "granted" });
const deny = async () => null;

it("keeps which item uses which profile and refuses unreadable lists", () => {
  expect(
    bazarrItemProfiles(
      { data: [{ title: "A", tvdbId: 5, profileId: 1 }, { title: "B", tvdbId: "x", profileId: "2" }] },
      [{ tmdbId: "7", profileId: null }]
    )
  ).toEqual([
    { domain: "series", externalId: "5", title: "A", profileId: 1 },
    { domain: "series", externalId: null, title: "B", profileId: null },
    { domain: "movie", externalId: "7", title: "untitled", profileId: null },
  ]);
  expect(bazarrItemProfiles(null, [])).toBeNull();
  expect(bazarrItemProfiles([], [1])).toBeNull();
});

for (const dialect of await testDialects())
  describe(`Bazarr per-item subtitle profiles [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let db: Db;
    const refs = new Map<string, string>();

    beforeEach(async () => {
      ctx = await dialect.create();
      db = ctx.handle.db;
      const identities = new IdentityRepository(db);
      for (const [title, tvdb] of [["Baantjer", "200"], ["Flikken", "201"], ["Lost", "202"]] as const) {
        const id = await new SeriesRepository(db).create({ title });
        await identities.setExternalAlias(id, { provider: "tvdb", namespace: "series", value: tvdb });
        refs.set(title, `series:${id}`);
      }
      for (const [title, tmdb] of [["Alien", "100"], ["Brazil", "101"], ["Zwartboek", "102"]] as const) {
        const id = await new MovieRepository(db).create({ title });
        await identities.setExternalAlias(id, { provider: "tmdb", namespace: "movie", value: tmdb });
        refs.set(title, `movie:${id}`);
      }
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    const assignments = async () =>
      (
        await db
          .selectFrom("subtitle_profile_assignments as a")
          .innerJoin("language_profiles as p", "p.id", "a.language_profile_id")
          .select(["a.resource_ref", "p.name", "a.source"])
          .orderBy("a.resource_ref")
          .execute()
      ).map((row) => [row.resource_ref, row.name, row.source]);

    it("plans an assignment only for items off their domain default and notes the rest", async () => {
      const plan = await planFromArr(db, snapshot(SERIES, MOVIES));
      expect(plan.items.map((item) => [item.kind, item.name, item.action])).toEqual([
        ["language-profile", "Dutch + English", "create"],
        ["language-profile", "English", "create"],
        ["subtitle-default", "Series → Dutch + English", "create"],
        ["subtitle-default", "Movies → English", "create"],
        ["subtitle-assignment", "Lost → English", "create"],
        ["subtitle-assignment", "Zwartboek → Dutch + English", "create"],
      ]);
      expect(plan.items[4]!.payload).toMatchObject({ domain: "series", resourceRef: refs.get("Lost"), profileName: "English" });
      expect(plan.conflicts).toEqual([]);
      // covered items no longer appear as notes; the item outside the library and "no profile" do
      expect(
        plan.unsupported
          .filter((note) => note.area === "language-profile-assignment")
          .map((note) => [note.name, note.reason.split(".")[0]])
      ).toEqual([
        ["No profile", "1 series and 0 movies have no subtitle profile in Bazarr"],
        ["Dutch + English", "Assigned to 0 series and 1 movies in Bazarr that are not in the Mediarr library yet"],
      ]);
    });

    it("applies the assignments, skips them on a re-run and removes one that follows the default again", async () => {
      const first = await applyPlan(db, await planFromArr(db, snapshot(SERIES, MOVIES)), undefined, {
        authorizeSettingsMutation: allow,
      });
      expect(first.failed).toEqual([]);
      expect(first.counts["subtitle-assignment"]).toEqual({ planned: 2, applied: 2 });
      expect(await assignments()).toEqual(
        [
          [refs.get("Lost"), "English", "bazarr"],
          [refs.get("Zwartboek"), "Dutch + English", "bazarr"],
        ].sort((a, b) => a[0]!.localeCompare(b[0]!))
      );

      const again = await planFromArr(db, snapshot(SERIES, MOVIES));
      expect(again.items.filter((item) => item.kind === "subtitle-assignment").map((item) => item.action)).toEqual([
        "skip-exists",
        "skip-exists",
      ]);
      const second = await applyPlan(db, again, undefined, { authorizeSettingsMutation: allow });
      expect(second.counts["subtitle-assignment"]).toEqual({ planned: 2, applied: 0 });

      // Bazarr moves Lost back to the series default and Zwartboek to another non-default profile
      const changed = await planFromArr(
        db,
        snapshot(
          SERIES.map((row) => (row.title === "Lost" ? { ...row, profileId: 1 } : row)),
          MOVIES
        )
      );
      const lost = changed.items.find((item) => item.kind === "subtitle-assignment" && item.name.startsWith("Lost"));
      expect(lost).toMatchObject({ name: "Lost → default", action: "merge", payload: { profileName: null } });
      const third = await applyPlan(db, changed, undefined, { authorizeSettingsMutation: allow });
      expect(third.failed).toEqual([]);
      expect(await assignments()).toEqual([[refs.get("Zwartboek"), "Dutch + English", "bazarr"]]);
    });

    it("never overwrites an assignment made in Mediarr, in the plan or at apply time", async () => {
      const plan = await planFromArr(db, snapshot(SERIES, MOVIES));
      // the operator picks a profile for Lost after the preview
      const now = nowIso();
      await db
        .insertInto("language_profiles")
        .values({
          id: "operator",
          name: "Operator choice",
          requirements: JSON.stringify([{ language: "de", forced: "no", hearingImpaired: "no" }]),
          audio_exclusions: "[]",
          equivalences: "{}",
          created_at: now,
        })
        .execute();
      await db
        .insertInto("subtitle_profile_assignments")
        .values({ resource_ref: refs.get("Lost")!, language_profile_id: "operator", source: "mediarr", updated_at: now })
        .execute();
      const result = await applyPlan(db, plan, undefined, { authorizeSettingsMutation: allow });
      expect(result.failed).toEqual([
        expect.objectContaining({ kind: "subtitle-assignment", name: "Lost → English", error: expect.stringContaining("it is kept") }),
      ]);
      const lost = await db
        .selectFrom("subtitle_profile_assignments")
        .selectAll()
        .where("resource_ref", "=", refs.get("Lost")!)
        .executeTakeFirstOrThrow();
      expect(lost).toMatchObject({ language_profile_id: "operator", source: "mediarr" });

      const replanned = await planFromArr(db, snapshot(SERIES, MOVIES));
      expect(replanned.items.filter((item) => item.kind === "subtitle-assignment").map((item) => item.name)).toEqual([
        "Zwartboek → Dutch + English",
      ]);
      expect(replanned.conflicts).toEqual([
        expect.objectContaining({
          area: "subtitle-assignment",
          name: "Lost",
          reason: expect.stringContaining('Mediarr uses "Operator choice" for this item; Bazarr uses "English"'),
        }),
      ]);
      // Bazarr following the default again never removes Mediarr's own choice
      const back = await planFromArr(
        db,
        snapshot(SERIES.map((row) => (row.title === "Lost" ? { ...row, profileId: 1 } : row)), MOVIES)
      );
      expect(back.items.some((item) => item.kind === "subtitle-assignment" && item.name.startsWith("Lost"))).toBe(false);
    });

    it("refuses assignments under Observe and without the guarded path, writing nothing", async () => {
      const plan = await planFromArr(db, snapshot(SERIES, MOVIES));
      const observed = await applyPlan(db, plan, undefined, { authorizeSettingsMutation: deny });
      expect(observed.failed.filter((row) => row.kind === "subtitle-assignment")).toHaveLength(2);
      expect(observed.failed.find((row) => row.kind === "subtitle-assignment")!.error).toContain(
        "disabled in the current mode"
      );
      const unguarded = await applyPlan(db, plan);
      expect(unguarded.failed.find((row) => row.kind === "subtitle-assignment")!.error).toContain(
        "guarded settings path"
      );
      expect(await assignments()).toEqual([]);
    });

    it("assigns every non-default item when Mediarr keeps its own different default", async () => {
      const now = nowIso();
      await db
        .insertInto("language_profiles")
        .values({
          id: "kept",
          name: "English",
          requirements: JSON.stringify([{ language: "en", forced: "no", hearingImpaired: "no" }]),
          audio_exclusions: "[]",
          equivalences: "{}",
          created_at: now,
        })
        .execute();
      await db
        .insertInto("app_settings")
        .values({ key: "subtitles.defaultProfile.series", value: "kept", updated_at: now })
        .execute();
      const plan = await planFromArr(db, snapshot(SERIES, MOVIES));
      expect(
        plan.items.filter((item) => item.kind === "subtitle-assignment").map((item) => item.name)
      ).toEqual(["Baantjer → Dutch + English", "Flikken → Dutch + English", "Zwartboek → Dutch + English"]);
    });
  });

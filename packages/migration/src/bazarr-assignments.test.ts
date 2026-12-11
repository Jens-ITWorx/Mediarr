import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { nowIso, readSubtitleDomainDefault, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { bazarrProfileUsage, type ArrSnapshot } from "./arr.js";
import { planFromArr } from "./plan.js";
import { applyPlan } from "./apply.js";

const DUTCH = { profileId: 1, name: "Dutch + English", items: [{ language: "nl" }, { language: "en" }] };
const ENGLISH = { profileId: 2, name: "English", items: [{ language: "en" }] };

const snapshot = (overrides: Partial<ArrSnapshot>): ArrSnapshot => ({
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
  languageProfiles: [DUTCH],
  ...overrides,
});

const allow = async () => ({ capability: "granted" });
const deny = async () => null;

async function insertProfile(db: Db, name: string): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto("language_profiles")
    .values({
      id,
      name,
      requirements: JSON.stringify([{ language: "en", forced: "no", hearingImpaired: "no" }]),
      audio_exclusions: "[]",
      equivalences: "{}",
      created_at: nowIso(),
    })
    .execute();
  return id;
}

describe("Bazarr per-item profile assignments", () => {
  it("counts assignments per profile from both list shapes, and refuses unreadable lists", () => {
    expect(
      bazarrProfileUsage(
        { data: [{ profileId: 1 }, { profileId: 1 }, { profileId: null }], total: 3 },
        [{ profileId: 1 }, { title: "no profile key" }]
      )
    ).toEqual([
      { profileId: null, series: 1, movies: 1 },
      { profileId: 1, series: 2, movies: 1 },
    ]);
    expect(bazarrProfileUsage(null, [])).toBeNull();
    expect(bazarrProfileUsage({ data: "nope" }, [])).toBeNull();
    expect(bazarrProfileUsage([], [1])).toBeNull();
  });
});

for (const dialect of await testDialects())
  describe(`Bazarr assignment preview and apply [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("proposes the most-used profile per domain and keeps every other assignment as a counted note", async () => {
      const plan = await planFromArr(
        ctx.handle.db,
        snapshot({
          languageProfiles: [DUTCH, ENGLISH],
          languageProfileUsage: [
            { profileId: null, series: 2, movies: 0 },
            { profileId: 1, series: 40, movies: 3 },
            { profileId: 2, series: 5, movies: 12 },
          ],
        })
      );
      expect(plan.items.map((item) => [item.kind, item.name, item.action])).toEqual([
        ["language-profile", "Dutch + English", "create"],
        ["language-profile", "English", "create"],
        ["subtitle-default", "Series → Dutch + English", "create"],
        ["subtitle-default", "Movies → English", "create"],
      ]);
      expect(plan.items[2]!.detail).toContain("used by 40 of 47 series");
      expect(plan.conflicts).toEqual([]);
      const notes = plan.unsupported.filter((note) => note.area === "language-profile-assignment");
      expect(notes.map((note) => [note.name, note.reason.split(".")[0]])).toEqual([
        ["No profile", "2 series and 0 movies have no subtitle profile in Bazarr"],
        ["Dutch + English", "Assigned to 0 series and 3 movies in Bazarr"],
        ["English", "Assigned to 5 series and 0 movies in Bazarr"],
      ]);
      expect(notes[1]!.reason).toContain("follow the default subtitle profile for their media type");

      const unread = await planFromArr(ctx.handle.db, snapshot({ languageProfileUsage: null }));
      expect(unread.items.some((item) => item.kind === "subtitle-default")).toBe(false);
      expect(unread.unsupported).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ area: "language-profile-assignment", reason: expect.stringContaining("not proven") }),
        ])
      );
    });

    it("turns a tie or an unmappable winner into a conflict instead of guessing", async () => {
      const tie = await planFromArr(
        ctx.handle.db,
        snapshot({
          languageProfiles: [DUTCH, ENGLISH],
          languageProfileUsage: [
            { profileId: 1, series: 7, movies: 4 },
            { profileId: 2, series: 7, movies: 1 },
          ],
        })
      );
      expect(tie.items.filter((item) => item.kind === "subtitle-default").map((item) => item.name)).toEqual([
        "Movies → Dutch + English",
      ]);
      expect(tie.conflicts).toEqual([
        expect.objectContaining({ area: "subtitle-default", name: "Series default subtitle profile", reason: expect.stringContaining("each used by 7 series") }),
      ]);
      // tied series stay visible as notes; the covered movies of profile 1 do not
      expect(tie.unsupported.filter((note) => note.area === "language-profile-assignment").map((note) => note.reason.split(".")[0])).toEqual([
        "Assigned to 7 series and 0 movies in Bazarr",
        "Assigned to 7 series and 1 movies in Bazarr",
      ]);

      const unmappable = await planFromArr(
        ctx.handle.db,
        snapshot({
          languageProfiles: [DUTCH, { profileId: 3, name: "Broken", items: [] }],
          languageProfileUsage: [{ profileId: 3, series: 9, movies: 0 }],
        })
      );
      expect(unmappable.items.some((item) => item.kind === "subtitle-default")).toBe(false);
      expect(unmappable.conflicts[0]!.reason).toContain('"Broken" is used by 9 series but does not migrate');
    });

    it("applies the domain default through the guarded settings path and skips it when already set", async () => {
      const db = ctx.handle.db;
      const input = snapshot({ languageProfileUsage: [{ profileId: 1, series: 3, movies: 0 }] });
      const plan = await planFromArr(db, input);
      const result = await applyPlan(db, plan, undefined, { authorizeSettingsMutation: allow });
      expect(result.failed).toEqual([]);
      expect(result.counts["subtitle-default"]).toEqual({ planned: 1, applied: 1 });
      const set = await readSubtitleDomainDefault(db, "series");
      expect(set).toMatchObject({ state: "set", profileName: "Dutch + English" });
      expect(await readSubtitleDomainDefault(db, "movie")).toEqual({ state: "unset" });

      const again = await planFromArr(db, input);
      expect(again.items.map((item) => [item.kind, item.action])).toEqual([
        ["language-profile", "skip-exists"],
        ["subtitle-default", "skip-exists"],
      ]);
      const second = await applyPlan(db, again, undefined, { authorizeSettingsMutation: allow });
      expect(second.counts["subtitle-default"]).toEqual({ planned: 1, applied: 0 });
      expect(second.failed).toEqual([]);
    });

    it("never overwrites a different existing default: plan conflict, and apply refuses a default set meanwhile", async () => {
      const db = ctx.handle.db;
      const other = await insertProfile(db, "Operator choice");
      const input = snapshot({ languageProfileUsage: [{ profileId: 1, series: 3, movies: 0 }] });
      const plan = await planFromArr(db, input);
      // the operator picks a default after the preview
      await db
        .insertInto("app_settings")
        .values({ key: "subtitles.defaultProfile.series", value: other, updated_at: nowIso() })
        .execute();
      const result = await applyPlan(db, plan, undefined, { authorizeSettingsMutation: allow });
      expect(result.failed).toEqual([
        expect.objectContaining({ kind: "subtitle-default", error: expect.stringContaining("it is kept") }),
      ]);
      expect(await readSubtitleDomainDefault(db, "series")).toMatchObject({ profileId: other });

      const replanned = await planFromArr(db, input);
      expect(replanned.items.some((item) => item.kind === "subtitle-default")).toBe(false);
      expect(replanned.conflicts[0]!.reason).toContain('Mediarr already uses "Operator choice" for series');
    });

    it("refuses the subtitle default under Observe and without the guarded path, writing nothing", async () => {
      const db = ctx.handle.db;
      const plan = await planFromArr(db, snapshot({ languageProfileUsage: [{ profileId: 1, series: 3, movies: 0 }] }));
      const observed = await applyPlan(db, plan, undefined, { authorizeSettingsMutation: deny });
      expect(observed.failed).toEqual([
        expect.objectContaining({ kind: "subtitle-default", error: expect.stringContaining("disabled in the current mode") }),
      ]);
      expect(await readSubtitleDomainDefault(db, "series")).toEqual({ state: "unset" });

      const unguarded = await applyPlan(db, plan);
      expect(unguarded.failed).toEqual([
        expect.objectContaining({ kind: "subtitle-default", error: expect.stringContaining("guarded settings path") }),
      ]);
      expect(await readSubtitleDomainDefault(db, "series")).toEqual({ state: "unset" });
    });
  });

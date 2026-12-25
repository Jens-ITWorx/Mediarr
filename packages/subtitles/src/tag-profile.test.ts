import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { nowIso, resolveSubtitleProfileId, sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { SubtitleInventory } from "./inventory.js";
import { FOREIGN_AUDIO_SETTING } from "./foreign-audio.js";
import { parseTagProfileSetting, TAG_PROFILE_SETTING } from "./tag-profile.js";

const rule = { tagId: 7, profileId: "tagged" };
const fallback = {
  id: "fallback",
  name: "Fallback",
  requirements: [],
  audioExclusions: [],
  equivalences: {},
};

it("accepts only a single positive tag id and a valid profile id", () => {
  expect(parseTagProfileSetting(JSON.stringify(rule))).toEqual(rule);
  for (const raw of [
    "null",
    "{}",
    "{",
    "[]",
    ...[
      { ...rule, tagId: 0 },
      { ...rule, tagId: -1 },
      { ...rule, tagId: 1.1 },
      { ...rule, tagId: "7" },
      { ...rule, tagId: Number.MAX_SAFE_INTEGER + 1 },
      { ...rule, profileId: "../other" },
      { ...rule, profileId: "" },
      { ...rule, extra: true },
    ].map((item) => JSON.stringify(item)),
  ])
    expect(parseTagProfileSetting(raw)).toBeNull();
});

describe.each(await testDialects())("subtitle tag profile [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let db: Db;
  let inventory: SubtitleInventory;
  const effective = () => inventory.effectiveProfile("file", fallback);
  const wanted = () => inventory.wanted("file", "/fixture.mkv", fallback, []);
  const set = (key: string, value: string) =>
    db
      .insertInto("app_settings")
      .values({ key, value, updated_at: nowIso() })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value }))
      .execute();
  const tag = (resource_ref: string) =>
    db
      .insertInto("resource_tags")
      .values({ resource_ref, tag_id: 7, created_at: nowIso() })
      .execute();
  const legacyMovie = () =>
    db
      .insertInto("movie_edition_files")
      .values({ edition_id: "edition", file_asset_id: "file" })
      .execute();
  const legacyEpisode = () =>
    db
      .insertInto("episode_file_mappings")
      .values({ episode_identity_id: "episode", file_asset_id: "file" })
      .execute();

  beforeEach(async () => {
    ctx = await create();
    db = ctx.handle.db;
    inventory = new SubtitleInventory(db);
    const now = nowIso();
    for (const kind of ["movie", "series", "episode", "adult-scene"] as const) {
      await db
        .insertInto("media_identities")
        .values({ id: kind, kind, created_at: now, updated_at: now })
        .execute();
    }
    const title = {
      title: "Test",
      sort_title: "test",
      year: null,
      monitored: 1,
      monitor_policy: null,
      representation_profile_id: null,
      added_at: now,
      updated_at: now,
    };
    await db
      .insertInto("movies")
      .values({ ...title, identity_id: "movie", status: "released" })
      .execute();
    await db
      .insertInto("series")
      .values({ ...title, identity_id: "series", status: "continuing" })
      .execute();
    await db
      .insertInto("episodes")
      .values({
        identity_id: "episode",
        series_identity_id: "series",
        season_number: 1,
        episode_number: 2,
        absolute_number: null,
        title: null,
        air_date: null,
        monitored: 1,
        updated_at: now,
      })
      .execute();
    await db
      .insertInto("movie_editions")
      .values({
        id: "edition",
        movie_identity_id: "movie",
        name: null,
        is_default: 1,
        created_at: now,
      })
      .execute();
    const rep = {
      id: "rep",
      slot_key: "hd",
      quality_profile_id: null,
      root_folder_id: null,
      monitored: 1,
      status: "filled" as const,
      created_at: now,
      updated_at: now,
    };
    await db
      .insertInto("movie_representations")
      .values({ ...rep, edition_id: "edition" })
      .execute();
    await db
      .insertInto("episode_representations")
      .values({ ...rep, episode_identity_id: "episode" })
      .execute();
    await db
      .insertInto("file_assets")
      .values({
        id: "file",
        path: "/fixture.mkv",
        size_bytes: 10,
        mtime: null,
        media_info: JSON.stringify({ audio: [{ language: "ko" }] }),
        discovered_at: now,
        verified_at: null,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        import_revision: null,
        post_processing_until: null,
      })
      .execute();
    for (const [id, language] of [
      ["tagged", "nl"],
      ["foreign", "fr"],
      ["base", "de"],
    ] as const) {
      await db
        .insertInto("language_profiles")
        .values({
          id,
          name: id,
          created_at: now,
          audio_exclusions: "[]",
          equivalences: "{}",
          requirements: JSON.stringify([{ language, forced: "no", hearingImpaired: "no" }]),
        })
        .execute();
    }
    await db
      .insertInto("compat_tags")
      .values({ id: 7, label: "Family", created_at: now })
      .execute();
    await set("subtitles.defaultProfile.movie", "base");
    await set(TAG_PROFILE_SETTING, JSON.stringify(rule));
  });
  afterEach(async () => ctx.cleanup());

  it("uses the movie tag above foreign audio and the domain, preserving opt-out and unrelated files", async () => {
    await tag("movie:movie");
    expect((await effective()).profile.id).toBe("fallback");
    await legacyMovie();
    await set(FOREIGN_AUDIO_SETTING, "foreign");
    expect((await wanted()).map((entry) => entry.requirement.language)).toEqual(["nl"]);
    await db.deleteFrom("app_settings").where("key", "=", TAG_PROFILE_SETTING).execute();
    expect((await effective()).profile.id).toBe("foreign");
    await db.deleteFrom("resource_tags").execute();
    await set(TAG_PROFILE_SETTING, JSON.stringify(rule));
    await db.deleteFrom("app_settings").where("key", "=", FOREIGN_AUDIO_SETTING).execute();
    expect((await effective()).profile.id).toBe("base");
  });

  it("uses the parent series tag for legacy and realized episodes, counting the same link once", async () => {
    await tag("episode:episode");
    await legacyEpisode();
    expect((await effective()).profile.id).toBe("fallback");
    await tag("series:series");
    expect((await effective()).profile.id).toBe("tagged");
    await db
      .insertInto("episode_representation_files")
      .values({ representation_id: "rep", file_asset_id: "file" })
      .execute();
    expect((await effective()).profile.id).toBe("tagged");
    await db.deleteFrom("episode_file_mappings").execute();
    expect((await effective()).profile.id).toBe("tagged");
  });

  it("respects the realized movie slot and its subtitle switch before the title rule", async () => {
    await tag("movie:movie");
    await db
      .insertInto("movie_representation_files")
      .values({ representation_id: "rep", file_asset_id: "file" })
      .execute();
    expect((await effective()).profile.id).toBe("tagged");
    const slots = (subtitlesEnabled: boolean) =>
      JSON.stringify([
        { key: "hd", lifecycle: { subtitlesEnabled, subtitleProfileId: "foreign" } },
      ]);
    await db
      .insertInto("representation_profiles")
      .values({
        id: "assigned",
        domain: "movie",
        name: "Assigned",
        is_default: 0,
        slots: slots(true),
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    await db
      .updateTable("movies")
      .set({ representation_profile_id: "assigned" })
      .where("identity_id", "=", "movie")
      .execute();
    expect((await effective()).profile.id).toBe("foreign");
    await db
      .updateTable("representation_profiles")
      .set({ slots: slots(false) })
      .where("id", "=", "assigned")
      .execute();
    expect((await effective()).enabled).toBe(false);
    expect(await wanted()).toEqual([]);
  });

  it("blocks ambiguous and private files even when only one owner matches", async () => {
    await legacyMovie();
    await legacyEpisode();
    await tag("movie:movie");
    expect((await effective()).enabled).toBe(false);
    await db.deleteFrom("episode_file_mappings").execute();
    await sql`insert into adult_scenes (identity_id, title, monitored, file_asset_id)
      values ('adult-scene', 'Private', 0, 'file')`.execute(db);
    expect((await effective()).enabled).toBe(false);
    expect(await wanted()).toEqual([]);
  });

  const assign = (resource_ref: string, language_profile_id: string) =>
    db
      .insertInto("subtitle_profile_assignments")
      .values({ resource_ref, language_profile_id, source: "bazarr", updated_at: nowIso() })
      .execute();

  it("puts the item assignment before the slot, the title tag and the domain default", async () => {
    expect(await resolveSubtitleProfileId(db, { domain: "movie", resourceRef: "movie:movie" })).toEqual({
      source: "domain",
      profileId: "base",
    });
    await assign("movie:movie", "foreign");
    expect(
      await resolveSubtitleProfileId(db, { domain: "movie", slotProfileId: "tagged", resourceRef: "movie:movie" })
    ).toEqual({ source: "item", profileId: "foreign" });

    await legacyMovie();
    await tag("movie:movie");
    expect((await effective()).profile.id).toBe("foreign");
    await db
      .insertInto("movie_representation_files")
      .values({ representation_id: "rep", file_asset_id: "file" })
      .execute();
    await db
      .insertInto("representation_profiles")
      .values({
        id: "assigned",
        domain: "movie",
        name: "Assigned",
        is_default: 0,
        slots: JSON.stringify([{ key: "hd", lifecycle: { subtitlesEnabled: true, subtitleProfileId: "base" } }]),
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    await db
      .updateTable("movies")
      .set({ representation_profile_id: "assigned" })
      .where("identity_id", "=", "movie")
      .execute();
    expect((await effective()).profile.id).toBe("foreign");
    // without the assignment the slot applies again
    await db.deleteFrom("subtitle_profile_assignments").execute();
    expect((await effective()).profile.id).toBe("base");
  });

  it("uses the series assignment for its episodes and skips an assignment to a deleted profile", async () => {
    await legacyEpisode();
    expect((await effective()).profile.id).toBe("fallback");
    await assign("series:series", "foreign");
    expect((await effective()).profile.id).toBe("foreign");
    await db
      .insertInto("episode_representation_files")
      .values({ representation_id: "rep", file_asset_id: "file" })
      .execute();
    await db.deleteFrom("episode_file_mappings").execute();
    expect((await effective()).profile.id).toBe("foreign");
    // an episode assignment is not a thing: only the series ref counts
    await db.deleteFrom("subtitle_profile_assignments").execute();
    await assign("episode:episode", "foreign");
    expect((await effective()).profile.id).toBe("fallback");
    await assign("series:series", "foreign");
    await db.deleteFrom("language_profiles").where("id", "=", "foreign").execute();
    expect(await resolveSubtitleProfileId(db, { domain: "series", resourceRef: "series:series" })).toEqual({
      source: "first",
      profileId: expect.any(String),
    });
    expect((await effective()).profile.id).toBe("fallback");
  });

  it("never substitutes another language for a dangling or malformed rule", async () => {
    await legacyMovie();
    await tag("movie:movie");
    await db.deleteFrom("language_profiles").where("id", "=", "tagged").execute();
    expect(await effective()).toMatchObject({ enabled: false, invalidDefault: true });
    expect(await wanted()).toEqual([]);
    await set(TAG_PROFILE_SETTING, "{");
    expect(await wanted()).toEqual([]);
  });
});

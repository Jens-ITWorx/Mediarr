import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { ComicRepository } from "@mediarr/comics";
import {
  MusicRepository,
  BookRepository,
  IdentityRepository,
  MovieRepository,
  SeriesRepository,
  RepresentationProfileRepository,
  MovieRepresentationRepository,
  AcquisitionExclusionRepository,
} from "@mediarr/domain";
import { listWanted } from "./services/wanted.js";
import { ensureDefaultPolicies } from "./services/policy.js";
let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());
async function setup() {
  ctx = await createSqliteTestDb();
  await ensureDefaultPolicies(ctx.handle.db);
  return ctx.handle.db;
}
async function file(name: string, quality = "WEBDL-1080p") {
  const db = ctx.handle.db;
  const id = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: `/library/${name}.mkv`,
      size_bytes: 1000,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: quality,
      post_processing_until: null,
    })
    .execute();
  return id;
}
async function movie(title: string) {
  const db = ctx.handle.db;
  const repo = new MovieRepository(db);
  const id = await repo.create({ title });
  await db
    .updateTable("movies")
    .set({ status: "released" })
    .where("identity_id", "=", id)
    .execute();
  const edition = (await repo.get(id))!.editions[0]!;
  return { id, edition: edition.id, repo };
}
describe("Wanted file truth and policy evaluation", () => {
  it("exposes the exact title owner for alias editing instead of an episode identity", async () => {
    const db = await setup();
    const film = await movie("Alias movie");
    const repo = new SeriesRepository(db);
    const series = await repo.create({ title: "Alias series" });
    const episode = await repo.addEpisode(series, { seasonNumber: 1, episodeNumber: 1, title: "Alias episode" });
    await db.updateTable("episodes").set({ air_date: "2020-01-01" }).where("identity_id", "=", episode).execute();
    const comic = new ComicRepository(db);
    const comicSeries = await comic.createSeries({ title: "No video alias target" });
    const issue = await comic.upsertIssue(comicSeries, { issueIdentifier: "1" });
    const items = (await listWanted(db, { state: "missing" })).items;
    expect(items.find(item => item.id === film.id)?.searchTitlesTarget).toEqual({ kind: "movie", id: film.id });
    expect(items.find(item => item.id === episode)).toMatchObject({ resourceRef: `episode:${episode}`, searchTitlesTarget: { kind: "series", id: series } });
    expect(items.find(item => item.id === issue)).not.toHaveProperty("searchTitlesTarget");
  });
  it("MA121: carries the title's poster, the series poster for an episode, and null without artwork", async () => {
    const db = await setup();
    const film = await movie("Poster movie");
    const bare = await movie("Bare movie");
    const repo = new SeriesRepository(db);
    const series = await repo.create({ title: "Poster series" });
    const episode = await repo.addEpisode(series, { seasonNumber: 1, episodeNumber: 1, title: "Pilot" });
    await db.updateTable("episodes").set({ air_date: "2020-01-01" }).where("identity_id", "=", episode).execute();
    for (const identity of [film.id, series])
      await db.insertInto("metadata_fields").values({
        identity_id: identity, field: "poster", value: JSON.stringify("https://image.tmdb.org/t/p/w500/synthetic.jpg"),
        source_provider: "tmdb", source_id: null, fetched_at: nowIso(), confidence: 0.9, locked: 0, locked_at: null, stale: 0,
      }).execute();
    const items = (await listWanted(db, { state: "missing" })).items;
    expect(items.find(item => item.id === film.id)?.posterUrl).toBe(`/api/v1/artwork/poster/${film.id}`);
    expect(items.find(item => item.id === episode)?.posterUrl).toBe(`/api/v1/artwork/poster/${series}`);
    expect(items.find(item => item.id === bare.id)?.posterUrl).toBeNull();
  });
  it("does not expose linked missing comics as Wanted before the reviewed transition", async () => {
    const db = await setup();
    const comics = new ComicRepository(db);
    const series = await comics.createSeries({ title: "Review comic" });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const wanted = async () =>
      (await listWanted(db, { state: "missing", domain: "comic" })).items.map((item) => item.id);
    expect(await wanted()).toEqual([issue]);
    const asset = await file("review-comic");
    await comics.linkIssueFile(issue, asset);
    expect(await wanted()).toEqual([]);
    await db
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("id", "=", asset)
      .execute();
    expect(await wanted()).toEqual([]);
    await db
      .updateTable("comic_issues")
      .set({ wanted: 1 })
      .where("identity_id", "=", issue)
      .execute();
    expect(await wanted()).toEqual([issue]);
    await db
      .updateTable("file_assets")
      .set({ missing_since: null })
      .where("id", "=", asset)
      .execute();
    expect(await wanted()).toEqual([]);
  });
  it("tells for each item when it was last searched and what came back", async () => {
    const db = await setup();
    const never = await movie("Never searched");
    const searched = await movie("Searched twice");
    const attempt = (startedAt: string, results: number, outcome: "completed" | "cancelled" | "failed") =>
      db
        .insertInto("search_attempts")
        .values({
          id: randomUUID(),
          intent: "{}",
          intent_hash: randomUUID(),
          trigger: "auto",
          resource_ref: `movie:${searched.id}`,
          plan: "[]",
          dispatched_count: 1,
          skipped_count: 0,
          result_count: results,
          group_count: results,
          duration_ms: 10,
          outcome,
          started_at: startedAt,
          correlation_id: randomUUID(),
        })
        .execute();
    await attempt("2026-11-01T10:00:00.000Z", 3, "completed");
    await attempt("2026-11-05T10:00:00.000Z", 14, "completed");
    const items = (await listWanted(db, { state: "missing", domain: "movie" })).items;
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get(never.id)?.lastSearch).toBeNull();
    expect(byId.get(searched.id)?.lastSearch).toEqual({
      at: "2026-11-05T10:00:00.000Z",
      results: 14,
      outcome: "completed",
    });
    // VI081: how long it has been searched for
    expect(byId.get(searched.id)?.firstSearchAt).toBe("2026-11-01T10:00:00.000Z");
    expect(byId.get(never.id)?.firstSearchAt).toBeNull();
  });

  it("does not surface actively excluded or deliberately removed acquisition targets", async () => {
    const db = await setup();
    const excluded = await movie("Excluded");
    const stillWanted = await movie("Still wanted");
    const exclusions = new AcquisitionExclusionRepository(db);
    await exclusions.record({
      scopeType: "item",
      resourceRef: `movie:${excluded.id}`,
      title: "Excluded",
      reason: "operator does not want this title",
    });
    const result = await listWanted(db, { state: "missing", domain: "movie" });
    expect(result.items.map((item) => item.id)).toEqual([stillWanted.id]);
    expect(result.excludedCount).toBe(1);
    expect(result.limitations.join(" ")).toMatch(/exclusion/i);
  });

  it("uses present file evidence and excludes unmonitored and unreleased movies", async () => {
    const db = await setup();
    const absent = await movie("Missing");
    const present = await movie("Present");
    const gone = await movie("Gone");
    const ignored = await movie("Ignored");
    const future = await movie("Future");
    await present.repo.attachFile(present.edition, await file("Present"));
    const goneFile = await file("Gone");
    await gone.repo.attachFile(gone.edition, goneFile);
    await db
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("id", "=", goneFile)
      .execute();
    await db
      .updateTable("movies")
      .set({ monitored: 0 })
      .where("identity_id", "=", ignored.id)
      .execute();
    await db
      .updateTable("movies")
      .set({ status: "announced" })
      .where("identity_id", "=", future.id)
      .execute();
    const result = await listWanted(db, { state: "missing" });
    expect(result.items.map((r) => r.id).sort()).toEqual([absent.id, gone.id].sort());
    expect(result.nextCursor).toBeNull();
  });
  it("excludes future, unknown-date, unmonitored-season and unmonitored-parent episodes", async () => {
    const db = await setup();
    const repo = new SeriesRepository(db);
    const id = await repo.create({ title: "Series" });
    await repo.addSeason(id, 1);
    await repo.addSeason(id, 2);
    const aired = await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1, title: "Aired" });
    const future = await repo.addEpisode(id, {
      seasonNumber: 1,
      episodeNumber: 2,
      title: "Future",
    });
    await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 3, title: "Unknown" });
    const ignored = await repo.addEpisode(id, {
      seasonNumber: 2,
      episodeNumber: 1,
      title: "Ignored season",
    });
    await db
      .updateTable("episodes")
      .set({ air_date: "2020-01-01" })
      .where("identity_id", "in", [aired, ignored])
      .execute();
    await db
      .updateTable("episodes")
      .set({ air_date: "2099-01-01" })
      .where("identity_id", "=", future)
      .execute();
    await db
      .updateTable("seasons")
      .set({ monitored: 0 })
      .where("series_identity_id", "=", id)
      .where("season_number", "=", 2)
      .execute();
    expect(
      (await listWanted(db, { state: "missing", domain: "series" })).items.map((r) => r.id)
    ).toEqual([aired]);
    await db.updateTable("series").set({ monitored: 0 }).where("identity_id", "=", id).execute();
    expect((await listWanted(db, { state: "missing", domain: "series" })).items).toEqual([]);
  });
  it("does not let a legacy file mask a missing required representation", async () => {
    const db = await setup();
    await new RepresentationProfileRepository(db).create({
      name: "Dual",
      domain: "movie",
      isDefault: true,
      slots: [
        {
          key: "default",
          label: "HD",
          clientTag: "hd",
          qualityProfileId: null,
          rootFolderId: null,
          required: true,
        },
        {
          key: "uhd",
          label: "UHD",
          clientTag: "uhd",
          qualityProfileId: null,
          rootFolderId: null,
          required: true,
        },
      ],
    });
    const m = await movie("Dual");
    await m.repo.attachFile(m.edition, await file("HD"));
    expect((await listWanted(db, { state: "missing", domain: "movie" })).items[0]?.reasons).toEqual(
      ["uhd: no present file"]
    );
  });
  it("uses actual quality cutoffs, score cutoffs and realized profile overrides", async () => {
    const db = await setup();
    const quality = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    await db
      .updateTable("quality_profiles")
      .set({ cutoff: "Bluray-1080p" })
      .where("id", "=", quality.id)
      .execute();
    const below = await movie("Below");
    const at = await movie("At");
    await below.repo.attachFile(below.edition, await file("Below", "WEBDL-1080p"));
    await at.repo.attachFile(at.edition, await file("At", "Bluray-1080p"));
    expect((await listWanted(db, { state: "cutoff" })).items.map((r) => r.id)).toEqual([below.id]);
    // VI083: the row names what it has and what it aims for
    // FS122: with the current custom-format score and the profile's score cutoff (none here)
    expect((await listWanted(db, { state: "cutoff" })).items[0]?.upgrades).toEqual([
      { slot: "default", current: "WEBDL-1080p", target: "Bluray-1080p", currentScore: 0, targetScore: null },
    ]);
    await db
      .updateTable("quality_profiles")
      .set({ cutoff: "WEBDL-1080p", cutoff_format_score: 10 })
      .where("id", "=", quality.id)
      .execute();
    expect((await listWanted(db, { state: "cutoff" })).items).toHaveLength(2);
    await db
      .updateTable("quality_profiles")
      .set({ cutoff_format_score: 0 })
      .where("id", "=", quality.id)
      .execute();
    expect((await listWanted(db, { state: "cutoff" })).items).toEqual([]);
    const second = randomUUID();
    await db
      .insertInto("quality_profiles")
      .values({ ...quality, id: second, name: "Override", cutoff: "Bluray-1080p" })
      .execute();
    const reps = new MovieRepresentationRepository(db);
    const rep = await reps.ensureSlot({
      editionId: below.edition,
      slotKey: "default",
      monitored: true,
      qualityProfileId: second,
    });
    await reps.attachFile(rep, await file("Override", "WEBDL-1080p"));
    expect((await listWanted(db, { state: "cutoff" })).items.map((r) => r.id)).toEqual([below.id]);
    await db
      .updateTable("quality_profiles")
      .set({ upgrades_allowed: 0 })
      .where("id", "=", second)
      .execute();
    expect((await listWanted(db, { state: "cutoff" })).items).toEqual([]);
  });
  it("paginates without loss and escapes literal title filters", async () => {
    const db = await setup();
    const expected = [];
    for (const title of ["One", "Two", "100%_literal", "Four", "Five"])
      expected.push((await movie(title)).id);
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listWanted(db, {
        state: "missing",
        domain: "movie",
        limit: 1,
        ...(cursor ? { cursor } : {}),
      });
      found.push(...page.items.map((r) => r.id));
      expect(page.items.length).toBeLessThanOrEqual(1);
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(found.sort()).toEqual(expected.sort());
    expect(new Set(found).size).toBe(5);
    expect((await listWanted(db, { state: "missing", q: "%_" })).items.map((r) => r.title)).toEqual(
      ["100%_literal"]
    );
    expect((await listWanted(db, { state: "cutoff", domain: "music" })).items).toEqual([]);
  });
  it("D10: paginates across domains with per-domain bounded fragments, no loss or duplicates", async () => {
    const db = await setup();
    const expected: string[] = [];
    for (const title of ["Alpha", "Beta", "Gamma"]) expected.push((await movie(title)).id);
    const comics = new ComicRepository(db);
    const series = await comics.createSeries({ title: "Bounded comic" });
    for (const n of ["1", "2", "3"])
      expected.push(await comics.upsertIssue(series, { issueIdentifier: n }));
    const found: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await listWanted(db, {
        state: "missing",
        limit: 2,
        ...(cursor ? { cursor } : {}),
      });
      expect(page.scanned).toBeLessThanOrEqual(8); // scanLimit = limit * 4
      found.push(...page.items.map((r) => r.id));
      cursor = page.nextCursor ?? undefined;
      pages++;
    } while (cursor && pages < 20);
    expect(found.sort()).toEqual([...expected].sort());
    expect(new Set(found).size).toBe(expected.length);
    // a domain filter combined with a cursor from another domain never leaks the other domain
    const comicOnly = await listWanted(db, {
      state: "missing",
      domain: "comic",
      cursor: "book:zzz",
    });
    expect(comicOnly.items.every((item) => item.domain === "comic")).toBe(true);
    expect(comicOnly.items).toHaveLength(3);
    // a cursor past the last domain yields nothing; a forged cursor without ':' is safe
    expect((await listWanted(db, { state: "missing", cursor: "zzz:1" })).items).toEqual([]);
    expect(
      (await listWanted(db, { state: "missing", cursor: "movie" })).items.every(
        (i) => i.domain !== "movie"
      )
    ).toBe(true);
  });
  it("isolates the selected movie and album editions", async () => {
    const db = await setup();
    const m = await movie("Default missing");
    const alternate = randomUUID();
    await db
      .insertInto("movie_editions")
      .values({
        id: alternate,
        movie_identity_id: m.id,
        name: "Alternate",
        is_default: 0,
        created_at: nowIso(),
      })
      .execute();
    await m.repo.attachFile(alternate, await file("Alternate"));
    expect(
      (await listWanted(db, { state: "missing", domain: "movie" })).items.map((r) => r.id)
    ).toEqual([m.id]);
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Artist" });
    const album = await music.addAlbum(artist, {
      title: "Album",
      tracks: [{ disc: 1, track: 1, title: "Track" }],
    });
    await db
      .insertInto("track_file_mappings")
      .values({ track_id: album.trackIds[0]!, file_asset_id: await file("Track") })
      .execute();
    const deluxe = randomUUID();
    await db
      .insertInto("album_editions")
      .values({
        id: deluxe,
        album_group_identity_id: album.albumId,
        name: "Deluxe",
        is_default: 0,
        disc_count: 1,
        external_release_id: null,
      })
      .execute();
    await music.addTracks(deluxe, [{ disc: 1, track: 1, title: "Unowned bonus" }]);
    expect((await listWanted(db, { state: "missing", domain: "music" })).items).toEqual([]);
    await db
      .updateTable("album_editions")
      .set({ is_default: 0 })
      .where("id", "=", album.editionId)
      .execute();
    await db
      .updateTable("album_editions")
      .set({ is_default: 1 })
      .where("id", "=", deluxe)
      .execute();
    expect(
      (await listWanted(db, { state: "missing", domain: "music" })).items.map((r) => r.id)
    ).toEqual([album.albumId]);
  });
  it("keeps partial audiobooks missing until every expected part has present evidence", async () => {
    const db = await setup();
    const books = new BookRepository(db);
    const author = await books.createAuthor({ name: "Author" });
    const work = await books.addWork(author, { title: "Audio" });
    const id = await new IdentityRepository(db).create("audiobook-edition");
    const now = nowIso();
    await db
      .insertInto("audiobook_editions")
      .values({
        identity_id: id,
        work_identity_id: work,
        subtitle: null,
        language: null,
        abridged: null,
        publisher: null,
        publication_date: null,
        isbn: null,
        total_duration_seconds: null,
        expected_part_count: 2,
        quality_profile_id: null,
        monitored: 1,
        manual_locks: "[]",
        created_at: now,
        updated_at: now,
      })
      .execute();
    const rep = randomUUID();
    await db
      .insertInto("audiobook_representations")
      .values({
        id: rep,
        edition_identity_id: id,
        kind: "multi-file",
        container: null,
        quality: null,
        source: "acquired",
        total_duration_seconds: null,
        part_count: 2,
        is_default: 1,
        status: "filled",
        provenance: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    await db
      .insertInto("audiobook_parts")
      .values({
        id: randomUUID(),
        representation_id: rep,
        disc_number: 1,
        part_number: 1,
        file_asset_id: await file("Part1"),
        title: null,
        duration_seconds: null,
        status: "present",
      })
      .execute();
    const missing = async () =>
      (await listWanted(db, { state: "missing", domain: "audiobook" })).items.map((r) => r.id);
    expect(await missing()).toEqual([id]);
    const part = randomUUID();
    await db
      .insertInto("audiobook_parts")
      .values({
        id: part,
        representation_id: rep,
        disc_number: 1,
        part_number: 2,
        file_asset_id: null,
        title: null,
        duration_seconds: null,
        status: "present",
      })
      .execute();
    expect(await missing()).toEqual([id]);
    const asset = await file("Part2");
    await db
      .updateTable("audiobook_parts")
      .set({ file_asset_id: asset })
      .where("id", "=", part)
      .execute();
    expect(await missing()).toEqual([]);
    await db
      .updateTable("file_assets")
      .set({ missing_since: now })
      .where("id", "=", asset)
      .execute();
    expect(await missing()).toEqual([id]);
    const alternate = randomUUID();
    await db
      .insertInto("audiobook_representations")
      .values({
        id: alternate,
        edition_identity_id: id,
        kind: "multi-file",
        container: "mp3",
        quality: null,
        source: "acquired",
        total_duration_seconds: null,
        part_count: 2,
        is_default: 0,
        status: "filled",
        provenance: null,
        created_at: now,
        updated_at: now,
      })
      .execute();
    for (const partNumber of [1, 2])
      await db
        .insertInto("audiobook_parts")
        .values({
          id: randomUUID(),
          representation_id: alternate,
          disc_number: 1,
          part_number: partNumber,
          file_asset_id: await file(`AlternatePart${partNumber}`),
          title: null,
          duration_seconds: null,
          status: "present",
        })
        .execute();
    expect(await missing()).toEqual([]);
  });
  it("checks required book formats against live files instead of cached fulfillment", async () => {
    const db = await setup();
    const books = new BookRepository(db);
    const author = await books.createAuthor({ name: "Author" });
    const work = await books.addWork(author, { title: "Formats" });
    const edition = await books.addEdition(work, { kind: "ebook" });
    const epub = await file("Book.epub");
    await books.attachFormatAsset(edition, epub, "EPUB");
    const now = nowIso();
    for (const format of ["epub", "pdf"])
      await db
        .insertInto("book_format_targets")
        .values({
          id: randomUUID(),
          work_identity_id: work,
          edition_id: null,
          format,
          requirement: "required",
          monitored: 1,
          state: "fulfilled",
          fulfilled_asset_id: epub,
          last_evaluated_at: now,
          created_at: now,
          updated_at: now,
        })
        .execute();
    const result = await listWanted(db, { state: "missing", domain: "book" });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.href).toBe(`/books/${work}`);
    expect(result.items[0]?.reasons).toEqual(["Required formats missing: PDF"]);
    const pdf = await file("Book.pdf");
    await books.attachFormatAsset(edition, pdf, "PDF");
    expect((await listWanted(db, { state: "missing", domain: "book" })).items).toEqual([]);
    await db
      .updateTable("file_assets")
      .set({ missing_since: now })
      .where("id", "=", epub)
      .execute();
    expect((await listWanted(db, { state: "missing", domain: "book" })).items[0]?.reasons).toEqual([
      "Required formats missing: EPUB",
    ]);
    await db
      .updateTable("book_format_targets")
      .set({ monitored: 0 })
      .where("work_identity_id", "=", work)
      .execute();
    expect((await listWanted(db, { state: "missing", domain: "book" })).items).toEqual([]);
  });
});

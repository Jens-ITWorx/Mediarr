import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { TombstoneService } from "@mediarr/metadata";
import { readAdoptionPackPin } from "@mediarr/acquisition";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultRepresentations } from "./services/representations.js";
import {
  DownloadAdoptionService,
  RELEASED_SEED_SOURCE,
  adoptionReasonCode,
  parseAdoptionResourceRef,
} from "./services/downloadAdoption.js";
import {
  DownloadAdoptionBatchService,
  TITLE_SCAN_LIMIT,
  detectObservedDomain,
  type BatchView,
} from "./services/downloadAdoptionBatch.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const ctx = await createSqliteTestDb();
  cleanups.push(ctx.cleanup);
  const db = ctx.handle.db;
  await ensureDefaultRepresentations(db, { movie: "/library/movies", series: "/library/series" });
  const now = nowIso();
  await db
    .insertInto("download_clients")
    .values({
      id: "client",
      name: "donor-qbit",
      kind: "qbittorrent",
      enabled: 1,
      priority: 1,
      host: "fixture.invalid",
      port: 8080,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      category: null,
      settings: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
  await db
    .insertInto("download_client_health")
    .values({
      client_id: "client",
      state: "healthy",
      version: "5",
      last_test_at: now,
      last_ok_at: now,
      last_error: null,
      job_count: 0,
      updated_at: now,
    })
    .execute();
  const movieProfile = (await new RepresentationProfileRepository(db).defaultFor("movie"))!;
  const seriesProfile = (await new RepresentationProfileRepository(db).defaultFor("series"))!;
  return {
    db,
    handle: ctx.handle,
    batches: new DownloadAdoptionBatchService(db),
    single: new DownloadAdoptionService(db),
    movieRoot: movieProfile.slots[0]!.rootFolderId!,
    seriesRoot: seriesProfile.slots[0]!.rootFolderId!,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function addJob(
  f: Fixture,
  externalId: string,
  name: string,
  options: { category?: string; lastSeenAt?: string } = {}
): Promise<string> {
  const id = `client:${externalId}`;
  await f.db
    .insertInto("download_client_observed_jobs")
    .values({
      id,
      client_id: "client",
      external_id: externalId,
      name,
      state: "downloading",
      progress: 0.5,
      size_bytes: 100,
      downloaded_bytes: 50,
      uploaded_bytes: 0,
      ratio: 0,
      seeding: 0,
      category: options.category ?? "radarr",
      tags: "[]",
      save_path: "/downloads",
      content_path: `/downloads/${externalId}`,
      error_message: null,
      ownership: "donor",
      grab_id: null,
      first_seen_at: nowIso(),
      last_seen_at: options.lastSeenAt ?? nowIso(),
      gone_at: null,
    })
    .execute();
  const count = await f.db
    .selectFrom("download_client_observed_jobs")
    .select("id")
    .where("gone_at", "is", null)
    .execute();
  await f.db
    .updateTable("download_client_health")
    .set({ job_count: count.length })
    .where("client_id", "=", "client")
    .execute();
  return id;
}

async function addMovie(f: Fixture, title: string, year: number) {
  const movies = new MovieRepository(f.db);
  const movieId = await movies.create({ title, year });
  const movie = (await movies.get(movieId))!;
  const repId = await new MovieRepresentationRepository(f.db).ensureSlot({
    editionId: movie.editions[0]!.id,
    slotKey: "default",
    rootFolderId: f.movieRoot,
    monitored: true,
  });
  return { movieId, repId };
}

async function addSeries(f: Fixture, title: string, seasons: Record<number, number>) {
  const series = new SeriesRepository(f.db);
  const seriesId = await series.create({ title });
  const episodes: Record<string, string> = {};
  for (const [season, count] of Object.entries(seasons)) {
    await series.addSeason(seriesId, Number(season));
    for (let episode = 1; episode <= count; episode++)
      episodes[`S${season}E${episode}`] = await series.addEpisode(seriesId, {
        seasonNumber: Number(season),
        episodeNumber: episode,
        title: `Episode ${episode}`,
      });
  }
  return { seriesId, episodes };
}

async function fileAsset(db: Db, filePath: string): Promise<string> {
  const id = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: 10,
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
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

const byObservation = (batch: BatchView, observationId: string) =>
  batch.items.find((item) => item.observationId === observationId)!;

describe("observed-job domain hint", () => {
  it.each([
    [{ name: "Exact.Movie.2026.1080p.WEB-DL-GRP", category: "radarr", tags: null }, "video"],
    [{ name: "Show.S01.1080p.WEB-DL-GRP", category: null, tags: null }, "video"],
    [{ name: "Author - Title (2020) [EPUB]", category: "books", tags: null }, "book"],
    [{ name: "Author - Title (Unabridged) M4B", category: null, tags: null }, "audiobook"],
    [{ name: "Author - Title", category: "audiobooks", tags: null }, "audiobook"],
    [{ name: "Artist - Album (2020) [FLAC]", category: "music", tags: null }, "music"],
    [{ name: "Anime.S01E01.1080p.BluRay.FLAC-GRP", category: null, tags: null }, "video"],
  ] as const)("%o → %s", (job, domain) => {
    expect(detectObservedDomain(job)).toBe(domain);
  });
});

describe("batch download adoption (ledger #219)", () => {
  it("keeps a date-only series release in review instead of proposing a same-title film or guessing an episode", async () => {
    const f = await fixture();
    await addMovie(f, "Amélie", 2001);
    await addSeries(f, "Amelie", { 1: 1 });
    const job = await addJob(f, "date-only", "Amelie.2024.03.05.1080p.WEB-DL-GRP", { category: "sonarr" });
    expect(byObservation(await f.batches.propose(null), job)).toMatchObject({ state: "needs_review",
      resourceRef: null, candidates: [], reasonCodes: ["zero-candidates"] });
    expect(await f.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });
  it("matches ASCII releases to accented and apostrophised canonical titles without hiding normalized duplicates", async () => {
    const f = await fixture();
    const expected: { observation: string; resourceRef: string }[] = [];
    for (const [title, year, release] of [
      ["Amélie", 2001, "Amelie.2001.1080p.WEB-DL-GRP"],
      ["Les Misérables", 2012, "Les.Miserables.2012.1080p.WEB-DL-GRP"],
      ["Pokémon", 1998, "Pokemon.1998.1080p.WEB-DL-GRP"],
      ["Schindler’s List", 1993, "Schindlers.List.1993.1080p.WEB-DL-GRP"],
    ] as const) {
      const movie = await addMovie(f, title, year);
      expected.push({ observation: await addJob(f, `unicode-${year}`, release), resourceRef: `movie:${movie.movieId}` });
    }
    const show = await addSeries(f, "Shōgun", { 1: 1 });
    await new EpisodeRepresentationRepository(f.db).ensureSlot({ episodeIdentityId: show.episodes.S1E1!,
      slotKey: "default", rootFolderId: f.seriesRoot, monitored: true });
    expected.push({ observation: await addJob(f, "unicode-show", "Shogun.S01E01.1080p.WEB-DL-GRP", { category: "sonarr" }),
      resourceRef: `episode:${show.episodes.S1E1}` });
    const wrongYear = await addJob(f, "wrong-year", "Amelie.2011.1080p.WEB-DL-GRP");
    const differentTitle = await addJob(f, "different-title", "Amelie.Returns.2001.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    for (const item of expected) expect(byObservation(batch, item.observation)).toMatchObject({ state: "proposed", resourceRef: item.resourceRef });
    for (const id of [wrongYear, differentTitle]) expect(byObservation(batch, id)).toMatchObject({ state: "needs_review", reasonCodes: ["zero-candidates"] });
    // The old ASCII SQL prefilter could hide the accented identity and falsely choose this twin.
    await addMovie(f, "Pokemon", 1998);
    const duplicate = await f.batches.propose(null);
    expect(byObservation(duplicate, expected[2]!.observation)).toMatchObject({ state: "needs_review", reasonCodes: ["multi-candidates"] });
    expect(byObservation(duplicate, expected[2]!.observation).candidates).toHaveLength(2);
    const voiced = await addMovie(f, "が", 2020);
    expect((await f.batches.candidatesFor("が.2020.1080p.WEB-DL-GRP")).candidates.map((candidate) => candidate.resourceRef))
      .toEqual([`movie:${voiced.movieId}`]);
    expect((await f.batches.candidatesFor("か.2020.1080p.WEB-DL-GRP")).candidates).toEqual([]);
    expect(await f.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });
  it("proposes only exactly-one-candidate video and routes everything else to review", async () => {
    const f = await fixture();
    const exact = await addMovie(f, "Exact Movie", 2026);
    await addMovie(f, "Twin Title", 2020);
    await addMovie(f, "Twin Title", 2020);
    const occupied = await addMovie(f, "Occupied Movie", 2021);
    await new MovieRepresentationRepository(f.db).attachFile(
      occupied.repId,
      await fileAsset(f.db, "/library/movies/Occupied Movie (2021)/occupied.mkv")
    );
    await addMovie(f, "Stale Movie", 2022);
    const pack = await addSeries(f, "Pack Show", { 1: 2, 2: 2 });
    const book = await addMovie(f, "Some Book", 2020);
    const jobs = {
      exact: await addJob(f, "EXACT", "Exact.Movie.2026.1080p.WEB-DL-GRP"),
      twin: await addJob(f, "TWIN", "Twin.Title.2020.1080p.WEB-DL-GRP"),
      none: await addJob(f, "NONE", "Unknown.Thing.2019.1080p.WEB-DL-GRP"),
      occupied: await addJob(f, "OCC", "Occupied.Movie.2021.1080p.BluRay-GRP"),
      stale: await addJob(f, "STALE", "Stale.Movie.2022.1080p.WEB-DL-GRP", {
        lastSeenAt: "2000-01-01T00:00:00.000Z",
      }),
      season: await addJob(f, "PACK", "Pack.Show.S02.1080p.WEB-DL-GRP", { category: "sonarr" }),
      complete: await addJob(f, "COMPLETE", "Pack Show Complete Series 1080p WEB-DL", {
        category: "sonarr",
      }),
      book: await addJob(f, "BOOK", "Some Book 2020 [EPUB]", { category: "books" }),
      audiobook: await addJob(f, "AUDIO", "Some Book (Unabridged) M4B", {
        category: "audiobooks",
      }),
      music: await addJob(f, "MUSIC", "Artist - Album (2020) [FLAC]", { category: "music" }),
    };
    const before = await f.db.selectFrom("grabs").select("id").execute();
    const batch = await f.batches.propose("admin");
    expect(before).toEqual([]);
    expect(await f.db.selectFrom("grabs").select("id").execute()).toEqual([]);
    expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual([]);
    expect(batch.items).toHaveLength(Object.keys(jobs).length);

    expect(byObservation(batch, jobs.exact)).toMatchObject({
      state: "proposed",
      resourceRef: `movie:${exact.movieId}`,
      representationSlotId: exact.repId,
      reasonCodes: [],
    });
    expect(byObservation(batch, jobs.twin)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["multi-candidates"],
      resourceRef: null,
    });
    expect(byObservation(batch, jobs.twin).candidates).toHaveLength(2);
    expect(byObservation(batch, jobs.none)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["zero-candidates"],
    });
    expect(byObservation(batch, jobs.occupied)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["occupied"],
    });
    expect(byObservation(batch, jobs.stale)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["stale"],
    });
    expect(byObservation(batch, jobs.season)).toMatchObject({
      state: "proposed",
      resourceRef: `season:${pack.seriesId}:2`,
      representationSlotId: null,
      slotKey: "default",
    });
    expect(byObservation(batch, jobs.complete)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["pack-unpinned"],
    });
    // a same-titled movie exists, yet a book job is never auto-proposed
    expect(book.movieId).toBeTruthy();
    expect(byObservation(batch, jobs.book)).toMatchObject({
      state: "needs_review",
      domain: "book",
      reasonCodes: ["book-review-required"],
      candidates: [],
    });
    expect(byObservation(batch, jobs.audiobook)).toMatchObject({
      state: "needs_review",
      domain: "audiobook",
      reasonCodes: ["audiobook-review-required"],
    });
    expect(byObservation(batch, jobs.music)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["unsupported-domain"],
    });
    expect(batch.counts).toMatchObject({ proposed: 2, needs_review: 8 });
    expect(JSON.stringify(batch)).not.toContain("/downloads/");
  });

  it("proposes a multi-season pack and demotes overlapping proposals to review", async () => {
    const f = await fixture();
    const show = await addSeries(f, "Range Show", { 1: 1, 2: 1, 3: 1 });
    const multi = await addJob(f, "MULTI", "Range.Show.S01-S02.1080p.WEB-DL-GRP", {
      category: "sonarr",
    });
    const third = await addJob(f, "THIRD", "Range.Show.S03.1080p.WEB-DL-GRP", {
      category: "sonarr",
    });
    const overlap = await addJob(f, "OVERLAP", "Range.Show.S02.720p.HDTV-GRP", {
      category: "sonarr",
    });
    const batch = await f.batches.propose(null);
    expect(byObservation(batch, third)).toMatchObject({
      state: "proposed",
      resourceRef: `season:${show.seriesId}:3`,
    });
    expect(byObservation(batch, multi)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["conflicting-proposal"],
    });
    expect(byObservation(batch, overlap)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["conflicting-proposal"],
    });
    expect(byObservation(batch, multi).candidates).toEqual([
      expect.objectContaining({ resourceRef: `seasons:${show.seriesId}:1-2`, viable: true }),
    ]);
  });

  it("applies idempotently, isolates failures and never touches a client or enqueues work", async () => {
    const f = await fixture();
    const one = await addMovie(f, "First Film", 2020);
    const two = await addMovie(f, "Second Film", 2021);
    const jobOne = await addJob(f, "ONE", "First.Film.2020.1080p.WEB-DL-GRP");
    const jobTwo = await addJob(f, "TWO", "Second.Film.2021.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose("admin");
    expect(batch.counts.proposed).toBe(2);
    await new TombstoneService(f.db).record({
      resourceRef: `movie:${two.movieId}`,
      representationSlot: "default",
      title: "Owner removed",
      reason: "operator_deleted",
    });
    const applied = await f.batches.apply(batch.id, undefined, "req-1");
    const resultOne = applied.results.find(
      (result) => result.itemId === byObservation(batch, jobOne).id
    )!;
    const resultTwo = applied.results.find(
      (result) => result.itemId === byObservation(batch, jobTwo).id
    )!;
    expect(resultOne).toMatchObject({ outcome: "adopted", grabId: expect.any(String) });
    expect(resultTwo).toMatchObject({ outcome: "failed", reasonCode: "tombstone", grabId: null });
    expect(byObservation(applied.batch, jobOne).state).toBe("adopted");
    expect(byObservation(applied.batch, jobTwo)).toMatchObject({
      state: "failed",
      reasonCodes: ["tombstone"],
    });
    expect(applied.batch.status).toBe("proposed");
    const grab = await f.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", resultOne.grabId!)
      .executeTakeFirstOrThrow();
    expect(grab).toMatchObject({
      resource_ref: `movie:${one.movieId}`,
      representation_slot_id: one.repId,
      external_client_job_id: "ONE",
      status: "sent",
      idempotency_key: expect.stringMatching(/^adoption-batch:/),
    });
    expect(
      await f.db
        .selectFrom("seed_contracts")
        .select("source")
        .where("grab_id", "=", grab.id)
        .executeTakeFirstOrThrow()
    ).toEqual({ source: "migration-adoption" });

    const again = await f.batches.apply(batch.id, [byObservation(batch, jobOne).id], "req-2");
    expect(again.results).toEqual([
      expect.objectContaining({ outcome: "adopted", grabId: resultOne.grabId }),
    ]);
    expect(await f.db.selectFrom("grabs").select("id").execute()).toHaveLength(1);
    expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual([]);
    expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
  });

  it("concurrent applies of one batch register each item exactly once", async () => {
    const f = await fixture();
    await addMovie(f, "Race Film", 2020);
    await addMovie(f, "Other Race", 2020);
    await addJob(f, "RACE1", "Race.Film.2020.1080p.WEB-DL-GRP");
    await addJob(f, "RACE2", "Other.Race.2020.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    expect(batch.counts.proposed).toBe(2);
    const [a, b] = await Promise.all([
      f.batches.apply(batch.id, undefined, "a"),
      f.batches.apply(batch.id, undefined, "b"),
    ]);
    const grabs = await f.db.selectFrom("grabs").select(["id", "idempotency_key"]).execute();
    expect(grabs).toHaveLength(2);
    expect(new Set(grabs.map((grab) => grab.idempotency_key)).size).toBe(2);
    const final = await f.batches.get(batch.id);
    expect(final.counts.adopted).toBe(2);
    expect(final.status).toBe("done");
    for (const result of [...a.results, ...b.results])
      expect(["adopted", "skipped"]).toContain(result.outcome);
  });

  it("resolves ambiguity only with a listed, re-inspected candidate and supports dismissal", async () => {
    const f = await fixture();
    const first = await addMovie(f, "Twin Title", 2020);
    await addMovie(f, "Twin Title", 2020);
    const twin = await addJob(f, "TWIN", "Twin.Title.2020.1080p.WEB-DL-GRP");
    const book = await addJob(f, "BOOK", "Twin Title 2020 [EPUB]", { category: "books" });
    const batch = await f.batches.propose("admin");
    const twinItem = byObservation(batch, twin);
    const bookItem = byObservation(batch, book);
    await expect(
      f.batches.resolve(batch.id, twinItem.id, {
        action: "select",
        resourceRef: `movie:${randomUUID()}`,
        representationSlotId: randomUUID(),
        slotKey: "default",
      })
    ).rejects.toThrow("listed candidates");
    await expect(
      f.batches.resolve(batch.id, bookItem.id, {
        action: "select",
        resourceRef: `movie:${first.movieId}`,
        representationSlotId: first.repId,
        slotKey: "default",
      })
    ).rejects.toThrow("listed candidates");
    const resolved = await f.batches.resolve(batch.id, twinItem.id, {
      action: "select",
      resourceRef: `movie:${first.movieId}`,
      representationSlotId: first.repId,
      slotKey: "default",
    });
    expect(resolved.outcome).toBe("approved");
    expect(resolved.item).toMatchObject({
      state: "approved",
      resourceRef: `movie:${first.movieId}`,
    });
    const dismissed = await f.batches.resolve(batch.id, bookItem.id, { action: "dismiss" });
    expect(dismissed.item.state).toBe("dismissed");
    const applied = await f.batches.apply(batch.id, undefined, "req");
    expect(applied.results).toEqual([expect.objectContaining({ outcome: "adopted" })]);
    expect(applied.batch.status).toBe("done");
    expect(byObservation(applied.batch, book).state).toBe("dismissed");
  });

  it("keeps a re-inspected candidate that is now blocked in review", async () => {
    const f = await fixture();
    const first = await addMovie(f, "Twin Title", 2020);
    await addMovie(f, "Twin Title", 2020);
    const twin = await addJob(f, "TWIN", "Twin.Title.2020.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    await new MovieRepresentationRepository(f.db).attachFile(
      first.repId,
      await fileAsset(f.db, "/library/movies/Twin Title (2020)/a.mkv")
    );
    const resolved = await f.batches.resolve(batch.id, byObservation(batch, twin).id, {
      action: "select",
      resourceRef: `movie:${first.movieId}`,
      representationSlotId: first.repId,
      slotKey: "default",
    });
    expect(resolved.outcome).toBe("blocked");
    expect(resolved.item).toMatchObject({ state: "needs_review", reasonCodes: ["occupied"] });
  });

  it("refuses to apply an expired proposal", async () => {
    const f = await fixture();
    await addMovie(f, "Late Film", 2020);
    await addJob(f, "LATE", "Late.Film.2020.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    await f.db
      .updateTable("download_adoption_batch_items")
      .set({ updated_at: new Date(Date.now() - 11 * 60_000).toISOString() })
      .where("batch_id", "=", batch.id)
      .execute();
    await expect(f.batches.apply(batch.id, undefined, "late")).rejects.toThrow("expired");
    expect(await f.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });

  it("never extends an untouched auto-proposal by reviewing another item, also while applying", async () => {
    const f = await fixture();
    await addMovie(f, "Auto Film", 2020);
    const twinA = await addMovie(f, "Twin Title", 2020);
    await addMovie(f, "Twin Title", 2020);
    const auto = await addJob(f, "AUTO", "Auto.Film.2020.1080p.WEB-DL-GRP");
    const twin = await addJob(f, "TWIN", "Twin.Title.2020.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    const old = new Date(Date.now() - 11 * 60_000).toISOString();
    await f.db
      .updateTable("download_adoption_batch_items")
      .set({ updated_at: old })
      .where("id", "=", byObservation(batch, auto).id)
      .execute();
    const resolved = await f.batches.resolve(batch.id, byObservation(batch, twin).id, {
      action: "select",
      resourceRef: `movie:${twinA.movieId}`,
      representationSlotId: twinA.repId,
      slotKey: "default",
    });
    expect(resolved.outcome).toBe("approved");
    const after = await f.batches.get(batch.id);
    expect(byObservation(after, auto).updatedAt).toBe(old);
    expect(Date.parse(after.expiresAt)).toBeLessThan(Date.now());
    // the batch is already "applying" (another apply in flight): the item TTL still applies
    await f.db
      .updateTable("download_adoption_batches")
      .set({ status: "applying" })
      .where("id", "=", batch.id)
      .execute();
    const applied = await f.batches.apply(batch.id, undefined, "req");
    const autoResult = applied.results.find((r) => r.itemId === byObservation(batch, auto).id)!;
    expect(autoResult).toMatchObject({ outcome: "skipped", reasonCode: "expired" });
    expect(byObservation(applied.batch, auto)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["expired"],
    });
    expect(byObservation(applied.batch, twin).state).toBe("adopted");
    expect(await f.db.selectFrom("grabs").select("id").execute()).toHaveLength(1);
  });

  it("refuses an incomplete coarse-year scan and succeeds once a disjoint year safely narrows it", async () => {
    const f = await fixture();
    const target = await addMovie(f, "Common", 2020);
    const now = nowIso();
    for (let start = 0; start < TITLE_SCAN_LIMIT + 1; start += 100) {
      const ids = Array.from({ length: Math.min(100, TITLE_SCAN_LIMIT + 1 - start) }, () =>
        randomUUID()
      );
      await f.db
        .insertInto("media_identities")
        .values(ids.map((id) => ({ id, kind: "movie", created_at: now, updated_at: now })))
        .execute();
      await f.db
        .insertInto("movies")
        .values(
          ids.map((id, index) => ({
            identity_id: id,
            title: `Common Filler ${start + index}`,
            sort_title: `common filler ${start + index}`,
            year: 2020,
            status: "released" as const,
            monitored: 1,
            monitor_policy: null,
            representation_profile_id: null,
            added_at: now,
            updated_at: now,
          }))
        )
        .execute();
    }
    const job = await addJob(f, "COMMON", "Common.2020.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    expect(byObservation(batch, job)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["title-scan-budget"],
      resourceRef: null,
    });
    expect(target.movieId).toBeTruthy();
    await f.db.updateTable("movies").set({ year: 1990 }).where("title", "like", "Common Filler %").execute();
    expect((await f.batches.candidatesFor("Common.2020.1080p.WEB-DL-GRP")).candidates.map((candidate) => candidate.resourceRef))
      .toEqual([`movie:${target.movieId}`]);
    const unknownYearTwin = await addMovie(f, "Commón", 1990);
    await f.db.updateTable("movies").set({ year: null }).where("identity_id", "=", unknownYearTwin.movieId).execute();
    expect(byObservation(await f.batches.propose(null), job)).toMatchObject({ state: "needs_review", reasonCodes: ["multi-candidates"] });
  });

  it("checks overlap with other open items when resolving and applying", async () => {
    const f = await fixture();
    const show = await addSeries(f, "Clash Show", { 1: 2 });
    const pack = await addJob(f, "CLASHPACK", "Clash.Show.S01.1080p.WEB-DL-GRP", {
      category: "sonarr",
    });
    const twin = await addJob(f, "CLASHPACK2", "Clash.Show.S01.720p.HDTV-GRP", {
      category: "sonarr",
    });
    const batch = await f.batches.propose(null);
    // both jobs claim the same episodes: both wait for review
    for (const job of [pack, twin])
      expect(byObservation(batch, job)).toMatchObject({
        state: "needs_review",
        reasonCodes: ["conflicting-proposal"],
      });
    const choice = {
      action: "select" as const,
      resourceRef: `season:${show.seriesId}:1`,
      representationSlotId: null,
      slotKey: "default",
    };
    expect((await f.batches.resolve(batch.id, byObservation(batch, pack).id, choice)).outcome).toBe(
      "approved"
    );
    const second = await f.batches.resolve(batch.id, byObservation(batch, twin).id, choice);
    expect(second.outcome).toBe("blocked");
    expect(second.item).toMatchObject({
      state: "needs_review",
      reasonCodes: ["conflicting-proposal"],
    });
    // a raced second approval is still caught at apply: neither overlapping item is registered
    const packItem = await f.db
      .selectFrom("download_adoption_batch_items")
      .selectAll()
      .where("id", "=", byObservation(batch, pack).id)
      .executeTakeFirstOrThrow();
    await f.db
      .updateTable("download_adoption_batch_items")
      .set({
        state: "approved",
        resource_ref: packItem.resource_ref,
        slot_key: packItem.slot_key,
        evidence_hash: packItem.evidence_hash,
        updated_at: nowIso(),
      })
      .where("id", "=", byObservation(batch, twin).id)
      .execute();
    const applied = await f.batches.apply(batch.id, undefined, "req");
    expect(applied.results.map((r) => r.reasonCode)).toEqual([
      "conflicting-proposal",
      "conflicting-proposal",
    ]);
    expect(await f.db.selectFrom("grabs").select("id").execute()).toEqual([]);
  });

  it("refuses to release an adoption with a retained unpack journal entry", async () => {
    const f = await fixture();
    await addMovie(f, "Unpack Film", 2020);
    await addJob(f, "UNPACK", "Unpack.Film.2020.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    const grabId = (await f.batches.apply(batch.id, undefined, "req")).results[0]!.grabId!;
    const now = nowIso();
    await f.db
      .insertInto("unpack_operations")
      .values({
        id: randomUUID(),
        grab_id: grabId,
        source_path: "/downloads/UNPACK",
        source_identity: "{}",
        staging_path: null,
        status: "needs_review",
        device_id: null,
        volume_root: null,
        reserved_bytes: 0,
        archive_count: 1,
        entry_count: 1,
        extracted_bytes: 0,
        manifest: null,
        error: "retained for review",
        created_at: now,
        updated_at: now,
        completed_at: now,
        released_at: now,
      })
      .execute();
    await expect(f.single.release(grabId, "r")).rejects.toThrow("retained for review");
    expect(
      (
        await f.db
          .selectFrom("grabs")
          .select("status")
          .where("id", "=", grabId)
          .executeTakeFirstOrThrow()
      ).status
    ).toBe("sent");
  });

  it("treats an active pack or whole-series grab as competing for an episode adoption", async () => {
    const f = await fixture();
    const show = await addSeries(f, "Busy Episode", { 1: 2, 2: 1, 4: 1 });
    const episodeId = show.episodes.S1E1!;
    const repId = await new EpisodeRepresentationRepository(f.db).ensureSlot({
      episodeIdentityId: episodeId,
      slotKey: "default",
      rootFolderId: f.seriesRoot,
      monitored: true,
    });
    const job = await addJob(f, "BUSYEP", "Busy.Episode.S01E01.1080p.WEB-DL-GRP", {
      category: "sonarr",
    });
    const input = {
      observationId: job,
      clientId: "client",
      externalId: "BUSYEP",
      resourceRef: `episode:${episodeId}`,
      representationSlotId: repId,
    };
    const grab = async (resourceRef: string) => {
      const id = randomUUID();
      await f.db
        .insertInto("grabs")
        .values({
          id,
          release_title: "Other",
          resource_ref: resourceRef,
          indexer_id: null,
          download_client_id: "client",
          external_client_job_id: id,
          status: "downloading",
          grabbed_at: nowIso(),
          completed_at: null,
          import_plan_id: null,
          correlation_id: id,
          stall_strikes: 0,
          last_progress: 0,
          last_progress_at: nowIso(),
          failure_reason: null,
          output_path: null,
          representation_slot: "default",
          representation_slot_key: "default",
          representation_slot_id: null,
          idempotency_key: null,
        })
        .execute();
      return id;
    };
    // a multi-season pack of other seasons does not compete
    const unrelated = await grab(`seasons:${show.seriesId}:2-4`);
    expect((await f.single.preview(input)).reportId).toEqual(expect.any(String));
    await f.db.deleteFrom("grabs").where("id", "=", unrelated).execute();
    for (const covering of [
      `season:${show.seriesId}:1`,
      `seasons:${show.seriesId}:1-2`,
      `series:${show.seriesId}`,
    ]) {
      const id = await grab(covering);
      const error = await f.single.preview(input).catch((e: unknown) => e);
      expect(adoptionReasonCode(error), covering).toBe("competing-grab");
      await f.db.deleteFrom("grabs").where("id", "=", id).execute();
    }
  });

  it("stores canonical pack references and refuses non-canonical ones at inspection", async () => {
    const f = await fixture();
    const show = await addSeries(f, "Canon Show", { 1: 1 });
    const job = await addJob(f, "CANON", "Canon.Show.S01.1080p.WEB-DL-GRP", { category: "sonarr" });
    const base = {
      observationId: job,
      clientId: "client",
      externalId: "CANON",
      slotKey: "default",
    };
    const loose = `season:${show.seriesId.toUpperCase()}:01`;
    const inspected = await f.single.inspect({ ...base, resourceRef: loose }).catch((e) => e);
    expect(adoptionReasonCode(inspected)).toBe("invalid-ref");
    const preview = await f.single.preview({ ...base, resourceRef: loose });
    const { grabId } = await f.single.apply(preview.reportId, "canon");
    expect(
      (
        await f.db
          .selectFrom("grabs")
          .select("resource_ref")
          .where("id", "=", grabId)
          .executeTakeFirstOrThrow()
      ).resource_ref
    ).toBe(`season:${show.seriesId}:1`);
    expect(parseAdoptionResourceRef(`seasons:${show.seriesId}:1-51`)).toBeNull();
    expect(parseAdoptionResourceRef(`seasons:${show.seriesId}:1-50`)).not.toBeNull();
  });

  it("releases only a never-imported adoption, locally and idempotently", async () => {
    const f = await fixture();
    const movie = await addMovie(f, "Undo Film", 2020);
    const job = await addJob(f, "UNDO", "Undo.Film.2020.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    const applied = await f.batches.apply(batch.id, undefined, "req");
    const grabId = applied.results[0]!.grabId!;

    await f.db
      .updateTable("grabs")
      .set({ import_plan_id: "plan" })
      .where("id", "=", grabId)
      .execute();
    await expect(f.single.release(grabId, "r")).rejects.toThrow("importing");
    await f.db
      .updateTable("grabs")
      .set({ import_plan_id: null })
      .where("id", "=", grabId)
      .execute();
    const now = nowIso();
    await f.db
      .insertInto("jobs")
      .values({
        id: "import-job",
        type: "import.grab",
        status: "queued",
        priority: 0,
        resource_ref: null,
        payload: JSON.stringify({ grabId }),
        idempotency_key: null,
        attempt: 0,
        max_attempts: 3,
        backoff_base_ms: 1000,
        run_at: now,
        timeout_ms: null,
        queued_at: now,
        started_at: null,
        finished_at: null,
        lease_expires_at: null,
        heartbeat_at: null,
        worker_id: null,
        cancel_requested: 0,
        parent_job_id: null,
        progress_current: null,
        progress_total: null,
        progress_unit: null,
        phase: null,
        result: null,
        error: null,
        correlation_id: randomUUID(),
        workload: "fixture",
        waiting_reason: null,
        execution_generation: 1,
      })
      .execute();
    await expect(f.single.release(grabId, "r")).rejects.toThrow("queued or running");
    await f.db.deleteFrom("jobs").execute();

    const released = await f.single.release(grabId, "release-1");
    expect(released).toMatchObject({ grabId, released: true });
    expect(await f.single.release(grabId, "release-2")).toEqual(released);
    expect(
      await f.db
        .selectFrom("grabs")
        .select(["status", "external_client_job_id", "output_path"])
        .where("id", "=", grabId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: "abandoned", external_client_job_id: null, output_path: null });
    expect(
      await f.db
        .selectFrom("download_client_observed_jobs")
        .select(["ownership", "grab_id"])
        .where("id", "=", job)
        .executeTakeFirstOrThrow()
    ).toEqual({ ownership: "unknown", grab_id: null });
    expect(
      (
        await f.db
          .selectFrom("seed_contracts")
          .select("source")
          .where("grab_id", "=", grabId)
          .executeTakeFirstOrThrow()
      ).source
    ).toBe(RELEASED_SEED_SOURCE);
    expect(byObservation(await f.batches.get(batch.id), job).state).toBe("released");
    expect(
      await f.db
        .selectFrom("migration_reports")
        .select("mode")
        .where("source_location", "=", `grab:${grabId}`)
        .execute()
    ).toEqual([{ mode: "adoption-release" }]);
    expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual([]);

    // the job can be reviewed again after release
    const preview = await f.single.preview({
      observationId: job,
      clientId: "client",
      externalId: "UNDO",
      resourceRef: `movie:${movie.movieId}`,
      representationSlotId: movie.repId,
    });
    expect(preview.reportId).toEqual(expect.any(String));
  });

  it("refuses to release a grab Mediarr acquired itself", async () => {
    const f = await fixture();
    const grabId = randomUUID();
    await f.db
      .insertInto("grabs")
      .values({
        id: grabId,
        release_title: "Own.Release",
        resource_ref: "movie:x",
        indexer_id: null,
        download_client_id: "client",
        external_client_job_id: "OWN",
        status: "sent",
        grabbed_at: nowIso(),
        completed_at: null,
        import_plan_id: null,
        correlation_id: "own",
        stall_strikes: 0,
        last_progress: 0,
        last_progress_at: nowIso(),
        failure_reason: null,
        output_path: null,
        representation_slot: null,
        representation_slot_key: null,
        representation_slot_id: null,
        idempotency_key: null,
      })
      .execute();
    await expect(f.single.release(grabId, "r")).rejects.toThrow("Only an adopted download");
    await expect(f.single.release(randomUUID(), "r")).rejects.toThrow("Unknown adopted download");
  });

  it("reconciles a batch interrupted mid-apply by idempotency key at boot", async () => {
    const f = await fixture();
    await addMovie(f, "Crash Film", 2020);
    await addMovie(f, "Pending Film", 2020);
    const crashed = await addJob(f, "CRASH", "Crash.Film.2020.1080p.WEB-DL-GRP");
    const pending = await addJob(f, "PEND", "Pending.Film.2020.1080p.WEB-DL-GRP");
    const batch = await f.batches.propose(null);
    const crashedItem = await f.db
      .selectFrom("download_adoption_batch_items")
      .selectAll()
      .where("id", "=", byObservation(batch, crashed).id)
      .executeTakeFirstOrThrow();
    // a grab that committed under the item's key while the item row was not yet settled
    const grabId = randomUUID();
    await f.db
      .insertInto("grabs")
      .values({
        id: grabId,
        release_title: "Crash.Film.2020.1080p.WEB-DL-GRP",
        resource_ref: crashedItem.resource_ref,
        indexer_id: null,
        download_client_id: "client",
        external_client_job_id: "CRASH",
        status: "sent",
        grabbed_at: nowIso(),
        completed_at: null,
        import_plan_id: null,
        correlation_id: "crash",
        stall_strikes: 0,
        last_progress: 0,
        last_progress_at: nowIso(),
        failure_reason: null,
        output_path: "/downloads/CRASH",
        representation_slot: "default",
        representation_slot_key: "default",
        representation_slot_id: crashedItem.representation_slot_id,
        idempotency_key: crashedItem.idempotency_key,
      })
      .execute();
    await f.db
      .updateTable("download_adoption_batches")
      .set({ status: "applying" })
      .where("id", "=", batch.id)
      .execute();
    expect(await f.batches.recoverInterrupted()).toBe(1);
    const recovered = await f.batches.get(batch.id);
    expect(byObservation(recovered, crashed)).toMatchObject({ state: "adopted", grabId });
    expect(byObservation(recovered, pending).state).toBe("proposed");
    expect(recovered.status).toBe("proposed");
    expect(await f.db.selectFrom("grabs").select("id").execute()).toHaveLength(1);
    expect(await f.batches.recoverInterrupted()).toBe(0);
  });

  it("adopts a season pack with a self-consistent reviewed episode pin", async () => {
    const f = await fixture();
    const show = await addSeries(f, "Pin Show", { 1: 3 });
    const repOne = await new EpisodeRepresentationRepository(f.db).ensureSlot({
      episodeIdentityId: show.episodes.S1E1!,
      slotKey: "default",
      rootFolderId: f.seriesRoot,
      monitored: true,
    });
    await f.db
      .updateTable("episodes")
      .set({ monitored: 0 })
      .where("identity_id", "=", show.episodes.S1E3!)
      .execute();
    const job = await addJob(f, "PINPACK", "Pin.Show.S01.1080p.WEB-DL-GRP", {
      category: "sonarr",
    });
    const batch = await f.batches.propose(null);
    expect(byObservation(batch, job)).toMatchObject({
      state: "proposed",
      resourceRef: `season:${show.seriesId}:1`,
    });
    const applied = await f.batches.apply(batch.id, undefined, "req");
    const grabId = applied.results[0]!.grabId!;
    const grab = await f.db
      .selectFrom("grabs")
      .selectAll()
      .where("id", "=", grabId)
      .executeTakeFirstOrThrow();
    expect(grab).toMatchObject({
      resource_ref: `season:${show.seriesId}:1`,
      representation_slot_key: "default",
      representation_slot_id: null,
    });
    expect(await readAdoptionPackPin(f.db, grab)).toEqual(
      [`episode:${show.episodes.S1E1}`, `episode:${show.episodes.S1E2}`].sort()
    );
    // tampering with the stored pin makes it unusable (import then fails closed)
    await f.db
      .updateTable("migration_reports")
      .set({ plan_hash: "0".repeat(64) })
      .where("mode", "=", "adoption-pack-pin")
      .execute();
    expect(await readAdoptionPackPin(f.db, grab)).toBeNull();
    // an occupied episode keeps a later pack in review
    expect(repOne).toBeTruthy();
  });

  it("keeps a pack with an occupied episode in review", async () => {
    const f = await fixture();
    const show = await addSeries(f, "Busy Show", { 1: 2 });
    const rep = await new EpisodeRepresentationRepository(f.db).ensureSlot({
      episodeIdentityId: show.episodes.S1E1!,
      slotKey: "default",
      rootFolderId: f.seriesRoot,
      monitored: true,
    });
    await new EpisodeRepresentationRepository(f.db).attachFile(
      rep,
      await fileAsset(f.db, "/library/series/Busy Show/S01E01.mkv")
    );
    const job = await addJob(f, "BUSY", "Busy.Show.S01.1080p.WEB-DL-GRP", { category: "sonarr" });
    const batch = await f.batches.propose(null);
    expect(byObservation(batch, job)).toMatchObject({
      state: "needs_review",
      reasonCodes: ["occupied"],
    });
  });

  it("exposes the batch workflow to admins only and permits it under Observe", async () => {
    const f = await fixture();
    await addMovie(f, "Route Film", 2020);
    await addJob(f, "ROUTE", "Route.Film.2020.1080p.WEB-DL-GRP");
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-adoption-batch-api-"));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const runtime = createRuntime(f.db, { pollMs: 25, dataDir: dir });
    const app = await buildApp({
      config,
      dbHandle: f.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const unauthenticated = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients/adoption/batches",
    });
    expect(unauthenticated.statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    await runtime.mode.setObserve(true);
    const proposed = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients/adoption/batches",
      headers: { cookie },
    });
    expect(proposed.statusCode).toBe(200);
    const batch = proposed.json() as BatchView;
    expect(batch.counts.proposed).toBe(1);
    const read = await app.inject({
      method: "GET",
      url: `/api/v1/download-clients/adoption/batches/${batch.id}`,
      headers: { cookie },
    });
    expect(read.json()).toMatchObject({ id: batch.id });
    const applied = await app.inject({
      method: "POST",
      url: `/api/v1/download-clients/adoption/batches/${batch.id}/apply`,
      headers: { cookie },
      payload: {},
    });
    expect(applied.statusCode).toBe(200);
    const grabId = applied.json().results[0].grabId as string;
    const released = await app.inject({
      method: "POST",
      url: `/api/v1/download-clients/adoption/adoptions/${grabId}/release`,
      headers: { cookie },
    });
    expect(released.statusCode).toBe(200);
    expect((await runtime.mode.observeStatus()).observe).toBe(true);
    expect(await f.db.selectFrom("jobs").select("id").execute()).toEqual([]);
    expect(await f.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
    await f.db.updateTable("users").set({ role: "user" }).execute();
    const forbidden = await app.inject({
      method: "POST",
      url: "/api/v1/download-clients/adoption/batches",
      headers: { cookie },
    });
    expect(forbidden.statusCode).toBe(403);
  });
});

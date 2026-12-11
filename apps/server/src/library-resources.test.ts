import { randomUUID } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import cookie from "@fastify/cookie";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  BookRepository,
  IdentityRepository,
  MusicRepository,
  SeriesRepository,
  MovieRepository,
  FileAssetRepository,
} from "@mediarr/domain";
import { CreatorRepository } from "@mediarr/creator";
import { AdultRepository } from "@mediarr/adult";
import { ComicRepository } from "@mediarr/comics";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { PodcastRepository } from "@mediarr/podcasts";
import { registerAuth } from "./plugins/auth.js";
import { registerErrorHandling } from "./plugins/errors.js";
import { createUser } from "./services/users.js";
import { createSession } from "./services/sessions.js";
import { registerLibraryResourceRoutes } from "./routes/libraryResources.js";

describe.each(await testDialects())("bounded local canonical resources [$name]", ({ create }) => {
  let ctx: TestDbContext, app: FastifyInstance, admin: string, viewer: string, operator: string;
  const db = () => ctx.handle.db;
  async function session(role: "admin" | "operator" | "user") {
    const user = await createUser(db(), {
      username: role,
      password: "disposable-library-fixture-password",
      role,
    });
    const session = await createSession(db(), user.id, {});
    return `mediarr_session=${encodeURIComponent(app.signCookie(session.token))}`;
  }
  beforeEach(async () => {
    ctx = await create();
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie, { secret: "disposable-local-resources-fixture-cookie-signature" });
    registerErrorHandling(app, { spaFallback: false });
    registerAuth(app, db());
    await app.register(async (v1) => registerLibraryResourceRoutes(v1, db()), {
      prefix: "/api/v1",
    });
    await app.ready();
    admin = await session("admin");
    viewer = await session("user");
    operator = await session("operator");
  });
  afterEach(async () => {
    await app?.close();
    await ctx?.cleanup();
  });
  const get = (query: string, auth = viewer) =>
    app.inject({
      method: "GET",
      url: `/api/v1/library/resources?${query}`,
      headers: auth ? { cookie: auth } : {},
    });
  async function book(title = "Local Alice", author = "Lewis Fixture") {
    const repo = new BookRepository(db());
    const authorId = await repo.createAuthor({ name: author });
    const id = await repo.addWork(authorId, { title, firstPublishedYear: 1865 });
    return { id, authorId };
  }
  it("returns canonical Book work targets and author subtitles for every library-reader role", async () => {
    const item = await book();
    for (const auth of [admin, viewer, operator]) {
      const response = await get("q=Alice&domains=book", auth);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toEqual({
        items: [
          {
            domain: "book",
            id: item.id,
            title: "Local Alice",
            subtitle: "Lewis Fixture",
            year: 1865,
            resourceRef: `book-work:${item.id}`,
            to: `/books/${item.id}`,
          },
        ],
      });
    }
  });
  it("requires an active session", async () => {
    expect((await get("q=Alice", "")).statusCode).toBe(401);
  });
  it("SN034: finds a film or series by its IMDb, TMDB or TVDB id", async () => {
    const movie = await new MovieRepository(db()).create({ title: "Dune", year: 2021 });
    const show = await new SeriesRepository(db()).create({ title: "Severance", year: 2022 });
    const identities = new IdentityRepository(db());
    await identities.setExternalAlias(movie, { provider: "imdb", namespace: "movie", value: "tt1160419" });
    await identities.setExternalAlias(movie, { provider: "tmdb", namespace: "movie", value: "438631" });
    await identities.setExternalAlias(show, { provider: "tvdb", namespace: "series", value: "371980" });
    const ids = async (q: string) =>
      (await get(`q=${encodeURIComponent(q)}`)).json().items.map((item: { id: string }) => item.id);
    expect(await ids("tt1160419")).toEqual([movie]);
    expect(await ids("TT1160419")).toEqual([movie]);
    expect(await ids("tmdb:438631")).toEqual([movie]);
    expect(await ids("tvdb:371980")).toEqual([show]);
    expect(await ids("tmdb:1")).toEqual([]);
  });
  it("SN040: states what each film is doing only where it is exactly known", async () => {
    const movies = new MovieRepository(db());
    const wanted = await movies.create({ title: "State Wanted", year: 2021 });
    const skipped = await movies.create({ title: "State Skipped", year: 2021 });
    const loading = await movies.create({ title: "State Loading", year: 2021 });
    const show = await new SeriesRepository(db()).create({ title: "State Show", year: 2022 });
    await db().updateTable("movies").set({ monitored: 1 }).where("identity_id", "in", [wanted, loading]).execute();
    await db().updateTable("movies").set({ monitored: 0 }).where("identity_id", "=", skipped).execute();
    await db().updateTable("series").set({ monitored: 0 }).where("identity_id", "=", show).execute();
    await db().insertInto("grabs").values({
      id: randomUUID(), release_title: "State.Loading.2021.1080p", resource_ref: `movie:${loading}`, indexer_id: null,
      download_client_id: null, external_client_job_id: null, status: "downloading", grabbed_at: nowIso(), completed_at: null,
      import_plan_id: null, correlation_id: randomUUID(), stall_strikes: 0, last_progress: 0.43, last_progress_at: null, failure_reason: null,
      output_path: null, representation_slot: null, representation_slot_id: null, representation_slot_key: null,
      idempotency_key: randomUUID(), actor_user_id: null,
    }).execute();
    const items = (await get("q=State&domains=movie,series")).json().items as { id: string; state?: unknown }[];
    const state = (id: string) => items.find((item) => item.id === id)?.state;
    expect(state(wanted)).toEqual({ kind: "wanted" });
    expect(state(skipped)).toEqual({ kind: "unmonitored" });
    expect(state(loading)).toEqual({ kind: "downloading", progress: 0.43 });
    expect(state(show)).toEqual({ kind: "unmonitored" });
    await db().updateTable("series").set({ monitored: 1 }).where("identity_id", "=", show).execute();
    const again = (await get("q=State%20Show&domains=series")).json().items as { state?: unknown }[];
    expect(again[0]).not.toHaveProperty("state");
  });
  it.each([
    "q=a",
    "q=" + "x".repeat(201),
    "q=Alice&limit=0",
    "q=Alice&limit=13",
    "q=Alice&limit=1.5",
    "q=Alice&domains=adult",
    "q=Alice&domains=book,unknown",
    "q=Alice&domains=",
    "q=Alice&unknown=1",
  ])("rejects invalid bounds %s", async (query) => {
    expect((await get(query)).statusCode).toBe(400);
  });
  it("treats wildcard and SQL metacharacters as literal substrings", async () => {
    const literal = await book("Literal 10%_\\ title");
    await book("Literal 100xx title");
    const response = await get("q=" + encodeURIComponent("%_\\") + "&domains=book");
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().items.map((row: { id: string }) => row.id)).toEqual([literal.id]);
    expect(
      (await get("q=" + encodeURIComponent("' OR 1=1 --") + "&domains=book")).json().items
    ).toEqual([]);
  });
  it("omits adult identities and adult-author parents even for an administrator", async () => {
    const hidden = await book("Hidden Alice");
    const parent = await book("Parent Alice");
    const visible = await book("Visible Alice");
    await db()
      .updateTable("media_identities")
      .set({ kind: "adult-scene" })
      .where("id", "=", hidden.id)
      .execute();
    await db()
      .updateTable("media_identities")
      .set({ kind: "adult-performer" })
      .where("id", "=", parent.authorId)
      .execute();
    for (const auth of [viewer, admin])
      expect(
        (await get("q=Alice&domains=book", auth)).json().items.map((row: { id: string }) => row.id)
      ).toEqual([visible.id]);
  });
  it("bounds and fairly selects matches without provider, runtime or media effects", async () => {
    const books = new BookRepository(db());
    const author = await books.createAuthor({ name: "Shelf" });
    for (let n = 0; n < 15; n++)
      await books.addWork(author, { title: `Match Book ${String(n).padStart(2, "0")}` });
    const id = await new IdentityRepository(db()).create("movie");
    const stamp = nowIso();
    await db()
      .insertInto("movies")
      .values({
        identity_id: id,
        title: "Match Film",
        sort_title: "Match Film",
        year: 2020,
        status: "released",
        monitored: 1,
        monitor_policy: null,
        representation_profile_id: null,
        added_at: stamp,
        updated_at: stamp,
      })
      .execute();
    const result = await get("q=Match&limit=2");
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().items.map((row: { domain: string }) => row.domain)).toEqual([
      "movie",
      "book",
    ]);
    expect((await get("q=Match&limit=12&domains=book")).json().items).toHaveLength(12);
    expect((await get("q=Match&domains=book")).json().items).toHaveLength(6);
    expect(await db().selectFrom("jobs").select("id").execute()).toEqual([]);
    expect(await db().selectFrom("file_operations").select("id").execute()).toEqual([]);
  });
  it("finds each supported public canonical domain with real detail navigation", async () => {
    const b = await book("Every Book");
    const movie = await new MovieRepository(db()).create({ title: "Every Movie" });
    const series = await new SeriesRepository(db()).create({ title: "Every Series" });
    const music = new MusicRepository(db());
    const artist = await music.createArtist({ name: "Every Artist" });
    const album = await music.addAlbum(artist, { title: "Every Album", tracks: [] });
    const audio = await new AudiobookRepository(db()).createEdition({
      workIdentityId: b.id,
      narrators: ["Every Narrator"],
    });
    const comic = await new ComicRepository(db()).createSeries({ title: "Every Comic" });
    const creator = await new CreatorRepository(db()).findOrCreateCreator({
      name: "Every Creator",
      providerChannelId: randomUUID(),
    });
    const podcast = await new PodcastRepository(db()).createShow({
      feedUrl: "https://fixture.invalid/own-feed",
      meta: {
        title: "Every Podcast",
        author: "Fixture Presenter",
        description: null,
        imageUrl: null,
        language: null,
        link: null,
        categories: [],
        explicit: null,
        podcastGuid: null,
        extras: { persons: [], funding: [], liveItems: [] },
      },
    });
    const platform = randomUUID();
    await db()
      .insertInto("game_platforms")
      .values({ id: platform, name: "Own Console", maker: null })
      .execute();
    const game = await new IdentityRepository(db()).create("game");
    await db()
      .insertInto("games")
      .values({ identity_id: game, platform_id: platform, title: "Every Game", monitored: 1 })
      .execute();
    const response = await get("q=Every&limit=12");
    expect(response.statusCode, response.body).toBe(200);
    const items = response.json().items;
    expect(items.map((row: { domain: string }) => row.domain)).toEqual([
      "movie",
      "series",
      "album",
      "book",
      "audiobook",
      "comic",
      "podcast",
      "game",
      "creator",
    ]);
    expect(items.map((row: { to: string }) => row.to)).toEqual([
      `/movie/${movie}`,
      `/series/${series}`,
      `/music/artists/${artist}`,
      `/books/${b.id}`,
      `/audiobooks/${audio}`,
      `/comics/${comic}`,
      `/podcasts/${podcast}`,
      `/games/${game}`,
      `/creators/${creator}`,
    ]);
    expect(items[2].resourceRef).toBe(`album:${album.albumId}`);
    expect(items[6].resourceRef).toBeNull();
    expect(items[8].resourceRef).toBeNull();
  });
  it("holds an adult-bound Creator subscription before the result bound without exposing provider secrets", async () => {
    const creators = new CreatorRepository(db());
    const hidden = await creators.findOrCreateCreator({
      name: "Canary Creator",
      providerChannelId: randomUUID(),
      description: "https://private.invalid/?token=secret",
    });
    const visible = await creators.findOrCreateCreator({
      name: "Canary Visible",
      providerChannelId: randomUUID(),
    });
    const child = await creators.upsertMedia({
      providerMediaId: randomUUID(),
      creatorIdentityId: hidden,
      title: "Private media",
      url: "https://private.invalid/?token=secret",
      contentKind: "video",
    });
    const file = await new FileAssetRepository(db()).upsertByPath({
      path: "/owned-fixture/private.bin",
      sizeBytes: 1,
    });
    await db()
      .updateTable("creator_media")
      .set({ file_asset_id: file.id })
      .where("identity_id", "=", child.id)
      .execute();
    const scene = await new AdultRepository(db()).createItem({
      kind: "scene",
      title: "Private scene",
    });
    await db()
      .updateTable("adult_scenes")
      .set({ file_asset_id: file.id })
      .where("identity_id", "=", scene)
      .execute();
    for (const auth of [viewer, admin]) {
      const response = await get("q=Canary&domains=creator&limit=1", auth);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().items.map((row: { id: string }) => row.id)).toEqual([visible]);
      expect(response.body).not.toContain(hidden);
      expect(response.body).not.toContain("private.invalid");
      expect(response.body).not.toContain("secret");
    }
    await db()
      .updateTable("creator_media")
      .set({ file_asset_id: null })
      .where("identity_id", "=", child.id)
      .execute();
    await db()
      .updateTable("media_identities")
      .set({ kind: "adult-scene" })
      .where("id", "=", child.id)
      .execute();
    expect(
      (await get("q=Canary&domains=creator&limit=1"))
        .json()
        .items.map((row: { id: string }) => row.id)
    ).toEqual([visible]);
  });
  it("revalidates disabled sessions and orders duplicate domain requests deterministically", async () => {
    await book("Deterministic Zulu");
    await book("Deterministic Alpha");
    const first = await get("q=Deterministic&domains=book,book&limit=2");
    expect(first.json().items.map((row: { title: string }) => row.title)).toEqual([
      "Deterministic Alpha",
      "Deterministic Zulu",
    ]);
    expect((await get("q=Deterministic&domains=book&limit=2")).json()).toEqual(first.json());
    await db()
      .updateTable("users")
      .set({ disabled_at: nowIso() })
      .where("username", "=", "user")
      .execute();
    expect((await get("q=Deterministic&domains=book")).statusCode).toBe(401);
  });
  it("omits explicitly private Creator roots without inspecting files or provider accounts", async () => {
    const creators = new CreatorRepository(db());
    const hidden = await creators.findOrCreateCreator({
      name: "Root Canary",
      providerChannelId: randomUUID(),
    });
    const visible = await creators.findOrCreateCreator({
      name: "Root Visible",
      providerChannelId: randomUUID(),
    });
    await db()
      .updateTable("creators")
      .set({ root_folder: "library:adult" })
      .where("identity_id", "=", hidden)
      .execute();
    expect(
      (await get("q=Root&domains=creator&limit=1", admin))
        .json()
        .items.map((row: { id: string }) => row.id)
    ).toEqual([visible]);
  });
});

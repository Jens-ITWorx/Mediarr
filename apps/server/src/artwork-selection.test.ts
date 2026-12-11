import Fastify, { type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import { validatorCompiler, serializerCompiler } from "fastify-type-provider-zod";
import { randomUUID, createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, sql, type Db } from "@mediarr/database";
import {
  IdentityRepository,
  MovieRepository,
  SeriesRepository,
  MetadataRepository,
} from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { EventLog } from "@mediarr/jobs";
import { mintTestCapability } from "@mediarr/effects/testing";
import { registerArtworkSelectionRoutes } from "./routes/artworkSelection.js";
import { registerLibraryRoutes } from "./routes/library.js";
import { registerAudiobookRoutes } from "./routes/audiobooks.js";
import { ArtworkSelectionService } from "./services/artworkSelection.js";
import { selectedArtworkUrls } from "./routes/artwork.js";
import { createSession, validateSession, SESSION_COOKIE } from "./services/sessions.js";
import type { Runtime } from "./services/runtime.js";

describe.each(await testDialects())("reviewed artwork ($name)", ({ create, name }) => {
  let ctx: TestDbContext;
  let app: ReturnType<typeof Fastify>;
  let runtime: Runtime;
  let adminId: string;
  let session: string;
  let cookieHeader: string;
  let clock: number;
  let movie: string;
  let series: string;
  let edition: string;
  let work: string;
  const fresh = vi.fn();
  const authorize = vi.fn();
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  beforeEach(async () => {
    ctx = await create();
    const db = ctx.handle.db;
    clock = Date.now();
    adminId = randomUUID();
    await db
      .insertInto("users")
      .values({
        id: adminId,
        username: "art-admin",
        password_hash: "fixture",
        role: "admin",
        disabled_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    session = (await createSession(db, adminId, {})).token;
    await db
      .insertInto("app_settings")
      .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
      .onConflict((c) => c.column("key").doUpdateSet({ value: "0" }))
      .execute();
    movie = await new MovieRepository(db).create({ title: "Owned movie", year: 2001 });
    series = await new SeriesRepository(db).create({ title: "Owned series", year: 2002 });
    const audio = new AudiobookRepository(db);
    const author = await audio.findOrCreateAuthor({ name: "Owned author" });
    work = await audio.findOrCreateWork(author, { title: "Shared work" });
    edition = await audio.createEdition({ workIdentityId: work });
    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(movie, { provider: "tmdb", namespace: "movie", value: "42" });
    await identities.setExternalAlias(series, {
      provider: "tmdb",
      namespace: "series",
      value: "43",
    });
    await identities.setExternalAlias(work, {
      provider: "openlibrary",
      namespace: "book",
      value: "OL1W",
    });
    await identities.setExternalAlias(edition, {
      provider: "openlibrary",
      namespace: "openlibrary.work",
      value: "OL1W",
    });
    fresh.mockReset().mockImplementation(async (provider, lookup) => ({
      fields: {
        poster: provider === "tmdb" ? "https://image.tmdb.org/t/p/original/primary.jpg" : undefined,
        cover:
          provider === "openlibrary" ? "https://covers.openlibrary.org/b/id/1-L.jpg" : undefined,
      },
      aliases: [
        { namespace: provider === "tmdb" ? lookup.domain : "book", value: lookup.aliasValue },
      ],
      artwork: [
        {
          id: "first",
          kind: "poster",
          url:
            provider === "tmdb"
              ? "https://image.tmdb.org/t/p/original/first.jpg"
              : "https://covers.openlibrary.org/b/id/2-L.jpg",
          width: 600,
          height: 900,
        },
      ],
    }));
    authorize
      .mockReset()
      .mockResolvedValue(mintTestCapability("DB_MUTATE", "artwork.selection.apply"));
    runtime = {
      metadata: { fetchProvider: fresh },
      authorizeDatabaseMutation: authorize,
      workbench: { roots: () => [] },
      events: new EventLog(db),
    } as unknown as Runtime;
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(cookie, { secret: "artwork-fixture-signing-secret" });
    app.decorateRequest("sessionUser", null);
    app.addHook("onRequest", async (req: FastifyRequest) => {
      const signed = req.cookies[SESSION_COOKIE];
      const token = signed ? req.unsignCookie(signed) : null;
      req.sessionUser = token?.valid
        ? ((await validateSession(db, token.value))?.user ?? null)
        : null;
    });
    registerArtworkSelectionRoutes(app, db, runtime, { now: () => clock });
    registerLibraryRoutes(app, db, runtime);
    registerAudiobookRoutes(app, db, runtime);
    await app.ready();
    cookieHeader = `${SESSION_COOKIE}=${encodeURIComponent(app.signCookie(session))}`;
  });
  afterEach(async () => {
    await app.close();
    await ctx.cleanup();
    vi.restoreAllMocks();
  });
  const endpoint = (domain = "movie", id = movie) => `/artwork/${domain}/${id}`;
  const get = (url: string, cookie = cookieHeader) => app.inject({ url, headers: { cookie } });
  const post = (url: string, payload: Record<string, unknown>, cookie = cookieHeader) =>
    app.inject({ method: "POST", url, headers: { cookie }, payload });
  async function review(domain = "movie", id = movie, kind = "poster") {
    const res = await get(`${endpoint(domain, id)}/candidates?kind=${kind}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }
  async function stable() {
    const db = ctx.handle.db;
    return {
      works: await db.selectFrom("works").selectAll().orderBy("identity_id").execute(),
      editions: await db
        .selectFrom("audiobook_editions")
        .selectAll()
        .orderBy("identity_id")
        .execute(),
      identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
      aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
      files: await db.selectFrom("file_assets").selectAll().execute(),
      jobs: await db.selectFrom("jobs").selectAll().execute(),
      fields: await db
        .selectFrom("metadata_fields")
        .selectAll()
        .orderBy("identity_id")
        .orderBy("field")
        .execute(),
      events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
    };
  }
  for (const domain of ["movie", "series", "audiobook"] as const) {
    it(`reviews and applies only selected ${domain} artwork with a versioned acknowledgement`, async () => {
      const id = domain === "movie" ? movie : domain === "series" ? series : edition;
      await new MetadataRepository(ctx.handle.db).setField(id, "overview", "Unrelated", {
        provider: "manual",
      });
      await new MetadataRepository(ctx.handle.db).setField(
        id,
        "cover",
        "https://covers.openlibrary.org/b/id/7-L.jpg",
        { provider: "seed" }
      );
      const before = await stable();
      const state = await get(`${endpoint(domain, id)}/selection?kind=poster`);
      expect(state.statusCode, state.body).toBe(200);
      expect(fresh).not.toHaveBeenCalled();
      const r = await review(domain, id);
      expect(r.target).toMatchObject({
        domain,
        id,
        parentId: domain === "audiobook" ? work : null,
      });
      expect(r.sourceRevision).toBe(state.json().sourceRevision);
      expect(r.candidates[0].previewUrl).toMatch(/^\/api\/v1\/artwork\/search\//);
      expect(r.candidates[0].selected).toBe(false);
      expect(await stable()).toEqual(before);
      const result = await post(`${endpoint(domain, id)}/selection`, {
        reviewToken: r.candidates[0].reviewToken,
        expectedSourceRevision: r.sourceRevision,
      });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({
        locked: true,
        kind: "poster",
        selection: { id: "first", provider: domain === "audiobook" ? "openlibrary" : "tmdb" },
      });
      expect(result.json().sourceRevision).not.toBe(r.sourceRevision);
      expect(result.json().artworkUrl).toMatch(
        new RegExp(`^/api/v1/artwork/poster/${id}\\?v=[a-f0-9]{64}$`)
      );
      const saved = await get(`${endpoint(domain, id)}/selection`);
      expect(saved.json().sourceRevision).toBe(result.json().sourceRevision);
      expect(saved.json().current).toEqual({ url: result.json().artworkUrl, locked: true });
      expect(fresh).toHaveBeenCalledTimes(2);
      expect(fresh).toHaveBeenLastCalledWith(
        domain === "audiobook" ? "openlibrary" : "tmdb",
        { domain, aliasValue: domain === "movie" ? "42" : domain === "series" ? "43" : "OL1W" },
        { priority: "foreground", fresh: true }
      );
      const after = await stable();
      expect({ ...after, fields: before.fields, events: before.events }).toEqual(before);
      expect(after.fields.filter((row) => row.field !== "poster")).toEqual(before.fields);
      expect(
        after.fields.find((row) => row.identity_id === id && row.field === "poster")
      ).toMatchObject({
        locked: 1,
        source_provider: "manual",
        source_id: expect.stringMatching(/^artwork-selection:v1:/),
      });
      expect(after.events).toHaveLength(before.events.length + 1);
      expect((await selectedArtworkUrls(ctx.handle.db, [id], "poster")).get(id)).toBe(
        result.json().artworkUrl
      );
      const route = domain === "movie" ? "movies" : domain === "series" ? "series" : "audiobooks";
      const listing = await get(`/${route}`);
      expect(listing.statusCode, listing.body).toBe(200);
      const rows = listing.json()[domain === "audiobook" ? "editions" : route];
      expect(rows.find((row: { id: string }) => row.id === id).posterUrl).toBe(
        result.json().artworkUrl
      );
      const detail = await get(`/${route}/${id}`);
      expect(detail.statusCode, detail.body).toBe(200);
      expect((domain === "audiobook" ? detail.json().edition : detail.json()).posterUrl).toBe(
        result.json().artworkUrl
      );
      const reopened = await review(domain, id);
      expect(reopened.candidates[0].selected).toBe(true);
      const beforeNoop = await stable();
      expect(
        (
          await post(`${endpoint(domain, id)}/selection`, {
            reviewToken: reopened.candidates[0].reviewToken,
            expectedSourceRevision: reopened.sourceRevision,
          })
        ).statusCode
      ).toBe(409);
      expect(await stable()).toEqual(beforeNoop);
    });
  }
  it("OM035: a book work chooses its cover from OpenLibrary candidates and reports its embedded cover read-only", async () => {
    const before = await stable();
    const r = await review("book", work);
    expect(r.target).toMatchObject({ domain: "book", id: work, parentId: null });
    expect(r.candidates[0]).toMatchObject({ provider: "openlibrary", width: 600, height: 900 });
    expect(fresh).toHaveBeenLastCalledWith("openlibrary", { domain: "book", aliasValue: "OL1W" }, { priority: "foreground", fresh: true });
    expect(await stable()).toEqual(before);
    expect((await get(`${endpoint("book", work)}/candidates?kind=backdrop`)).statusCode).toBe(400);
    expect((await get(`${endpoint("book", movie)}/candidates`)).statusCode).toBe(404);
    const applied = await post(`${endpoint("book", work)}/selection`, { reviewToken: r.candidates[0].reviewToken, expectedSourceRevision: r.sourceRevision });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({ locked: true, selection: { id: "first", provider: "openlibrary" } });
    // an added-by-OLID "work" alias with the same value is the same binding; a different value is ambiguous
    await new IdentityRepository(ctx.handle.db).setExternalAlias(work, { provider: "openlibrary", namespace: "work", value: "OL1W" });
    expect((await get(`${endpoint("book", work)}/selection`)).statusCode).toBe(200);
    const embedded = await get(`/artwork/book/${work}/embedded-cover`);
    expect(embedded.statusCode, embedded.body).toBe(200);
    expect(embedded.json()).toEqual({ present: false, source: null, mediaType: null, width: null, height: null });
    expect((await get(`/artwork/book/${work}/embedded-cover/image`)).statusCode).toBe(404);
    expect((await get(`/artwork/book/${movie}/embedded-cover`)).statusCode).toBe(404);
  });

  it("refuses invalid domains, IDs, kinds, client URLs and unknown tokens", async () => {
    for (const url of [
      endpoint("comic"),
      endpoint("movie", "bad"),
      `${endpoint("audiobook", edition)}/selection?kind=backdrop`,
    ]) {
      const res = await get(url.includes("selection") ? url : `${url}/selection`);
      expect(res.statusCode, res.body).toBe(400);
    }
    const r = await review();
    expect(
      (
        await post(`${endpoint()}/selection`, {
          reviewToken: r.candidates[0].reviewToken,
          expectedSourceRevision: r.sourceRevision,
          url: "https://image.tmdb.org/evil",
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await post(`${endpoint()}/selection`, {
          reviewToken: randomUUID(),
          expectedSourceRevision: r.sourceRevision,
        })
      ).statusCode
    ).toBe(409);
    expect((await get(`${endpoint()}/selection`, "")).statusCode).toBe(401);
  });
  it("rejects missing, conflicting and wrong-namespace provider bindings without provider requests", async () => {
    const db = ctx.handle.db;
    await db
      .updateTable("external_aliases")
      .set({ namespace: "series" })
      .where("identity_id", "=", movie)
      .execute();
    expect((await get(`${endpoint()}/candidates`)).statusCode).toBe(409);
    expect((await get(`${endpoint("series", movie)}/selection`)).statusCode).toBe(404);
    await db
      .updateTable("external_aliases")
      .set({ value: "OL999W" })
      .where("identity_id", "=", edition)
      .execute();
    expect((await get(`${endpoint("audiobook", edition)}/candidates`)).statusCode).toBe(409);
    expect(fresh).not.toHaveBeenCalled();
  });
  it("refuses missing provider alias evidence, noMatch, unsafe URLs and changed remote candidates", async () => {
    fresh.mockResolvedValueOnce({
      fields: {},
      aliases: [{ namespace: "movie", value: "999" }],
      artwork: [],
    });
    expect((await get(`${endpoint()}/candidates`)).statusCode).toBe(409);
    fresh.mockResolvedValueOnce({
      noMatch: true,
      fields: {},
      aliases: [{ namespace: "movie", value: "42" }],
    });
    expect((await get(`${endpoint()}/candidates`)).statusCode).toBe(409);
    const r = await review();
    const before = await stable();
    fresh.mockResolvedValueOnce({
      fields: {},
      aliases: [{ namespace: "movie", value: "42" }],
      artwork: [
        { id: "first", kind: "poster", url: "https://image.tmdb.org/t/p/original/changed.jpg" },
      ],
    });
    expect(
      (
        await post(`${endpoint()}/selection`, {
          reviewToken: r.candidates[0].reviewToken,
          expectedSourceRevision: r.sourceRevision,
        })
      ).statusCode
    ).toBe(409);
    expect(await stable()).toEqual(before);
    fresh.mockResolvedValueOnce({
      fields: { poster: "http://127.0.0.1/x" },
      aliases: [{ namespace: "movie", value: "42" }],
      artwork: [{ id: "private", kind: "poster", url: "https://127.0.0.1/private" }],
    });
    const unsafe = await get(`${endpoint()}/candidates`);
    expect(unsafe.statusCode, unsafe.body).toBe(200);
    expect(unsafe.json().candidates).toEqual([]);
  });
  it("expires tokens and binds actor, signed session, target and source revision", async () => {
    const r = await review();
    const body = {
      reviewToken: r.candidates[0].reviewToken,
      expectedSourceRevision: r.sourceRevision,
    };
    const newSession = (await createSession(ctx.handle.db, adminId, {})).token;
    expect(
      (
        await post(
          `${endpoint()}/selection`,
          body,
          `${SESSION_COOKIE}=${encodeURIComponent(app.signCookie(newSession))}`
        )
      ).statusCode
    ).toBe(409);
    expect((await post(`${endpoint("series", series)}/selection`, body)).statusCode).toBe(409);
    expect(
      (await post(`${endpoint()}/selection`, { ...body, expectedSourceRevision: "0".repeat(64) }))
        .statusCode
    ).toBe(409);
    clock += 10 * 60 * 1000 + 1;
    expect((await post(`${endpoint()}/selection`, body)).statusCode).toBe(409);
  });
  it("reserves a token before awaiting the provider and denies concurrency and reuse", async () => {
    const r = await review();
    const body = {
      reviewToken: r.candidates[0].reviewToken,
      expectedSourceRevision: r.sourceRevision,
    };
    const reply = await fresh.getMockImplementation()!("tmdb", {
      domain: "movie",
      aliasValue: "42",
    });
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((r) => {
      entered = r;
    });
    fresh.mockImplementationOnce(async () => {
      entered();
      await new Promise<void>((r) => {
        release = r;
      });
      return reply;
    });
    const first = post(`${endpoint()}/selection`, body);
    const running = Promise.resolve(first);
    await started;
    expect((await post(`${endpoint()}/selection`, body)).statusCode).toBe(409);
    release();
    expect((await running).statusCode).toBe(200);
    expect((await post(`${endpoint()}/selection`, body)).statusCode).toBe(409);
  });
  it("refuses changed source and requires an explicit acknowledgement for a reviewed lock", async () => {
    const r = await review();
    await new MetadataRepository(ctx.handle.db).setField(
      movie,
      "poster",
      "https://image.tmdb.org/t/p/original/manual.jpg",
      { provider: "manual" }
    );
    expect(
      (
        await post(`${endpoint()}/selection`, {
          reviewToken: r.candidates[0].reviewToken,
          expectedSourceRevision: r.sourceRevision,
          replaceLocked: true,
        })
      ).statusCode
    ).toBe(409);
    const locked = await review();
    expect(locked.current.locked).toBe(true);
    expect(
      (
        await post(`${endpoint()}/selection`, {
          reviewToken: locked.candidates[0].reviewToken,
          expectedSourceRevision: locked.sourceRevision,
        })
      ).statusCode
    ).toBe(409);
    const acknowledged = await review();
    expect(
      (
        await post(`${endpoint()}/selection`, {
          reviewToken: acknowledged.candidates[0].reviewToken,
          expectedSourceRevision: acknowledged.sourceRevision,
          replaceLocked: true,
        })
      ).statusCode
    ).toBe(200);
  });
  for (const loss of ["observe", "session", "actor"] as const) {
    it(`rolls back late ${loss} authority loss after the field write`, async () => {
      const r = await review();
      const before = await stable();
      let calls = 0;
      authorize.mockImplementation(async (trx) => {
        calls++;
        if (calls === 2) {
          if (loss === "observe")
            await trx
              .updateTable("app_settings")
              .set({ value: "1" })
              .where("key", "=", "runtime.denyAllSideEffects")
              .execute();
          if (loss === "session")
            await trx.deleteFrom("sessions").where("token_hash", "=", hash(session)).execute();
          if (loss === "actor")
            await trx
              .updateTable("users")
              .set({ role: "user" })
              .where("id", "=", adminId)
              .execute();
        }
        return mintTestCapability("DB_MUTATE", "artwork.selection.apply");
      });
      const res = await post(`${endpoint()}/selection`, {
        reviewToken: r.candidates[0].reviewToken,
        expectedSourceRevision: r.sourceRevision,
      });
      expect(res.statusCode, res.body).toBe(403);
      expect(calls).toBeGreaterThanOrEqual(2);
      expect(await stable()).toEqual(before);
    });
  }
  it("rolls back an audit failure and allows read-only discovery in Observe", async () => {
    const r = await review();
    const before = await stable();
    vi.spyOn(EventLog.prototype, "append").mockRejectedValueOnce(
      new Error("fixture audit failure")
    );
    expect(
      (
        await post(`${endpoint()}/selection`, {
          reviewToken: r.candidates[0].reviewToken,
          expectedSourceRevision: r.sourceRevision,
        })
      ).statusCode
    ).toBe(500);
    expect(await stable()).toEqual(before);
    await ctx.handle.db
      .updateTable("app_settings")
      .set({ value: "1" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    const observe = await review();
    expect(
      (
        await post(`${endpoint()}/selection`, {
          reviewToken: observe.candidates[0].reviewToken,
          expectedSourceRevision: observe.sourceRevision,
        })
      ).statusCode
    ).toBe(403);
    expect(await stable()).toEqual(before);
  });
  it("versions only valid new manual selections and preserves legacy URLs", async () => {
    const metadata = new MetadataRepository(ctx.handle.db);
    await metadata.setField(movie, "poster", "https://image.tmdb.org/t/p/original/legacy.jpg", {
      provider: "manual",
    });
    expect(await selectedArtworkUrls(ctx.handle.db, [movie], "poster")).toEqual(new Map());
    const r = await review();
    const res = await post(`${endpoint()}/selection`, {
      reviewToken: r.candidates[0].reviewToken,
      expectedSourceRevision: r.sourceRevision,
      replaceLocked: true,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect((await selectedArtworkUrls(ctx.handle.db, [movie, series], "poster")).size).toBe(1);
  });

  it("permits pinning the same unlocked provider URL or locked cover fallback as a manual poster", async () => {
    const db = ctx.handle.db;
    const url = "https://image.tmdb.org/t/p/original/first.jpg";
    await new MetadataRepository(db).setField(movie, "poster", url, {
      provider: "tmdb",
      sourceId: "42",
    });
    await new MetadataRepository(db).setField(movie, "cover", url, { provider: "manual" });
    const beforeCover = await db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("identity_id", "=", movie)
      .where("field", "=", "cover")
      .executeTakeFirstOrThrow();
    const r = await review();
    expect(r.current.locked).toBe(false);
    expect(r.candidates[0].selected).toBe(false);
    const result = await post(`${endpoint()}/selection`, {
      reviewToken: r.candidates[0].reviewToken,
      expectedSourceRevision: r.sourceRevision,
    });
    expect(result.statusCode, result.body).toBe(200);
    expect(
      await db
        .selectFrom("metadata_fields")
        .selectAll()
        .where("identity_id", "=", movie)
        .where("field", "=", "cover")
        .executeTakeFirstOrThrow()
    ).toEqual(beforeCover);
  });

  it("binds every alias and the canonical Audiobook parent and refuses ambiguous aliases", async () => {
    const db = ctx.handle.db;
    const r = await review("audiobook", edition);
    await db
      .updateTable("works")
      .set({ title: "Changed shared work" })
      .where("identity_id", "=", work)
      .execute();
    expect(
      (
        await post(`${endpoint("audiobook", edition)}/selection`, {
          reviewToken: r.candidates[0].reviewToken,
          expectedSourceRevision: r.sourceRevision,
        })
      ).statusCode
    ).toBe(409);
    await new IdentityRepository(db).setExternalAlias(series, {
      provider: "tmdb",
      namespace: "movie",
      value: "42",
    });
    expect((await get(`${endpoint()}/candidates`)).statusCode).toBe(409);
    await db
      .updateTable("external_aliases")
      .set({ provider: "manual", value: "OL99W" })
      .where("identity_id", "=", edition)
      .execute();
    expect((await get(`${endpoint("audiobook", edition)}/candidates`)).statusCode).toBe(409);
  });

  it("returns bounded galleries, primary fallback and same-domain backdrop choices", async () => {
    const response = {
      fields: { poster: "https://image.tmdb.org/t/p/original/primary.jpg" },
      aliases: [{ namespace: "movie", value: "42" }],
      artwork: Array.from({ length: 50 }, (_, i) => ({
        id: `p${i}`,
        kind: "poster",
        url: `https://image.tmdb.org/t/p/original/p${i}.jpg`,
        language: null,
      })),
    };
    fresh.mockResolvedValueOnce(response);
    const many = await review();
    expect(many.candidates).toHaveLength(40);
    expect(
      many.candidates.every(
        (c: { selected: boolean; language: null }) => c.selected === false && c.language === null
      )
    ).toBe(true);
    fresh.mockResolvedValueOnce({
      fields: { poster: "https://image.tmdb.org/t/p/original/primary.jpg" },
      aliases: [{ namespace: "movie", value: "42" }],
    });
    const primary = await review();
    expect(primary.candidates).toHaveLength(1);
    expect(primary.candidates[0].id).toMatch(/^primary:/);
    const backdropResult = {
      fields: {},
      aliases: [{ namespace: "series", value: "43" }],
      artwork: [
        { id: "b", kind: "backdrop", url: "https://image.tmdb.org/t/p/original/backdrop.jpg" },
      ],
    };
    fresh.mockResolvedValueOnce(backdropResult).mockResolvedValueOnce(backdropResult);
    const backdrop = await review("series", series, "backdrop");
    const saved = await post(`${endpoint("series", series)}/selection`, {
      reviewToken: backdrop.candidates[0].reviewToken,
      expectedSourceRevision: backdrop.sourceRevision,
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().kind).toBe("backdrop");
    expect((await selectedArtworkUrls(ctx.handle.db, [series], "poster")).size).toBe(0);
  });

  it("refuses catalog source changes made by the late grant and rolls the mutation back", async () => {
    const r = await review();
    const before = await stable();
    let count = 0;
    authorize.mockImplementation(async (trx) => {
      if (++count === 2)
        await trx
          .updateTable("movies")
          .set({ title: "Late edit" })
          .where("identity_id", "=", movie)
          .execute();
      return mintTestCapability("DB_MUTATE", "artwork.selection.apply");
    });
    const res = await post(`${endpoint()}/selection`, {
      reviewToken: r.candidates[0].reviewToken,
      expectedSourceRevision: r.sourceRevision,
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(await stable()).toEqual(before);
    expect(
      (
        await ctx.handle.db
          .selectFrom("movies")
          .select("title")
          .where("identity_id", "=", movie)
          .executeTakeFirstOrThrow()
      ).title
    ).toBe("Owned movie");
  });

  it("rejects oversized source evidence without hydrating it as valid or ignoring locks", async () => {
    const db = ctx.handle.db;
    await new MetadataRepository(db).setField(
      movie,
      "cover",
      "https://image.tmdb.org/t/p/original/cover.jpg",
      { provider: "seed", sourceId: "x".repeat(1025) }
    );
    expect((await get(`${endpoint()}/candidates`)).statusCode).toBe(409);
    expect(fresh).not.toHaveBeenCalled();
  });

  function afterLockedSnapshot(visit: (connection: Db) => Promise<void>) {
    const probe = ArtworkSelectionService.prototype as unknown as {
      snapshot: (connection: Db, ...rest: unknown[]) => Promise<unknown>;
    };
    const original = probe.snapshot;
    let visited = false;
    vi.spyOn(probe, "snapshot").mockImplementation(async function (
      this: typeof probe,
      connection,
      ...rest
    ) {
      const snapshot = await original.call(this, connection, ...rest);
      if (connection.isTransaction && rest[3] === true && !visited) {
        visited = true;
        await visit(connection);
      }
      return snapshot;
    });
  }

  it("atomically refuses a selected row appearing after the locked absent snapshot", async () => {
    const r = await review();
    const before = await stable();
    afterLockedSnapshot(async (trx) => {
      await new MetadataRepository(trx).setField(
        movie,
        "poster",
        "https://image.tmdb.org/t/p/original/racing.jpg",
        { provider: "seed", sourceId: "late writer" }
      );
    });
    const res = await post(`${endpoint()}/selection`, {
      reviewToken: r.candidates[0].reviewToken,
      expectedSourceRevision: r.sourceRevision,
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(await stable()).toEqual(before);
  });

  it.skipIf(name !== "postgres")(
    "prevents a second PostgreSQL provider holder from appearing before artwork commit",
    async () => {
      const other = await new MovieRepository(ctx.handle.db).create({
        title: "Unrelated holder",
        year: 2003,
      });
      const r = await review();
      let attempted = false;
      afterLockedSnapshot(async (trx) => {
        attempted = true;
        const isolation = await sql<{
          level: string;
        }>`select current_setting('transaction_isolation') as level`.execute(trx);
        expect(isolation.rows[0]?.level).toBe("read committed");
        await expect(
          ctx.handle.db.transaction().execute(async (writer) => {
            await sql`set local lock_timeout = '500ms'`.execute(writer);
            await new IdentityRepository(writer).setExternalAlias(other, {
              provider: "tmdb",
              namespace: "movie",
              value: "42",
            });
          })
        ).rejects.toMatchObject({ code: "55P03" });
      });
      const res = await post(`${endpoint()}/selection`, {
        reviewToken: r.candidates[0].reviewToken,
        expectedSourceRevision: r.sourceRevision,
      });
      expect(attempted).toBe(true);
      expect(res.statusCode, res.body).toBe(200);
      expect(
        await ctx.handle.db
          .selectFrom("external_aliases")
          .selectAll()
          .where("identity_id", "=", other)
          .execute()
      ).toEqual([]);
    }
  );

  it.skipIf(name !== "postgres")(
    "refuses a busy PostgreSQL alias writer without waiting or changing artwork",
    async () => {
      const other = await new MovieRepository(ctx.handle.db).create({
        title: "Concurrent catalog",
        year: 2003,
      });
      const r = await review();
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>((done) => {
        entered = done;
      });
      const held = new Promise<void>((done) => {
        release = done;
      });
      const writer = ctx.handle.db.transaction().execute(async (trx) => {
        await new IdentityRepository(trx).setExternalAlias(other, {
          provider: "tmdb",
          namespace: "movie",
          value: "999",
        });
        entered();
        await held;
      });
      try {
        await Promise.race([started, writer]);
        const res = await post(`${endpoint()}/selection`, {
          reviewToken: r.candidates[0].reviewToken,
          expectedSourceRevision: r.sourceRevision,
        });
        expect(res.statusCode, res.body).toBe(409);
        expect(await new MetadataRepository(ctx.handle.db).getField(movie, "poster")).toBeNull();
        expect(await ctx.handle.db.selectFrom("events").selectAll().execute()).toEqual([]);
      } finally {
        release();
        await writer;
      }
      expect(
        await ctx.handle.db
          .selectFrom("external_aliases")
          .selectAll()
          .where("identity_id", "=", other)
          .execute()
      ).toHaveLength(1);
    }
  );

  it.skipIf(name !== "postgres")(
    "fences an independent PostgreSQL metadata insert after the locked absent snapshot",
    async () => {
      const r = await review();
      let attempted = false;
      afterLockedSnapshot(async () => {
        attempted = true;
        // The ordinary metadata insert's FK needs a key-share lock on our exclusively held identity.
        await expect(
          ctx.handle.db.transaction().execute(async (writer) => {
            await sql`set local lock_timeout = '500ms'`.execute(writer);
            await new MetadataRepository(writer).setField(
              movie,
              "poster",
              "https://image.tmdb.org/t/p/original/foreign.jpg",
              { provider: "seed" }
            );
          })
        ).rejects.toMatchObject({ code: "55P03" });
      });
      const res = await post(`${endpoint()}/selection`, {
        reviewToken: r.candidates[0].reviewToken,
        expectedSourceRevision: r.sourceRevision,
      });
      expect(attempted).toBe(true);
      expect(res.statusCode, res.body).toBe(200);
      const field = await new MetadataRepository(ctx.handle.db).getField(movie, "poster");
      expect(field?.value).toBe("https://image.tmdb.org/t/p/original/first.jpg");
    }
  );
});

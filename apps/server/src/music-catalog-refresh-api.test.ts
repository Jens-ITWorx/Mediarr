import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, expect } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MusicRepository, IdentityRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

it("allows governed catalog discovery inObserve, validatesidentity and blocks nonadmin refresh", async () => {
  const ctx = await createSqliteTestDb(),
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-catalog-api-"));
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  const runtime = createRuntime(ctx.handle.db, { appConfig: config, dataDir: tmp });
  const app = await buildApp({
    config,
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(tmp, "none"),
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "Owned-catalog-fixture-2026!" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const music = new MusicRepository(ctx.handle.db),
      ids = new IdentityRepository(ctx.handle.db);
    const artistId = await music.createArtist({ name: "Owned API catalog", monitored: false });
    await ids.setExternalAlias(artistId, {
      provider: "musicbrainz",
      namespace: "artist",
      value: randomUUID(),
    });
    await runtime.mode.setObserve(true);
    let calls = 0;
    const mbid = randomUUID();
    runtime.musicBrainz.listReleaseGroupsPage = async () => {
      calls++;
      return {
        offset: 0,
        total: 1,
        nextOffset: null,
        skipped: 0,
        releaseGroups: [
          {
            mbid,
            title: "Observed only",
            primaryType: "Album",
            secondaryTypes: [],
            firstReleaseDate: "1990",
            year: 1990,
            albumType: "album",
          },
        ],
      };
    };
    const url = `/api/v1/music/artists/${artistId}/catalog`;
    const first = await app.inject({ method: "POST", url: `${url}/refresh`, headers: { cookie } });
    expect(first.statusCode).toBe(202);
    expect(
      (await app.inject({ method: "POST", url: `${url}/refresh`, headers: { cookie } })).json()
    ).toMatchObject({ generationId: first.json().generationId, reused: true });
    await runtime.musicCatalog.processPage({ generationId: first.json().generationId, offset: 0 });
    const read = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      total: 1,
      status: "complete",
      entries: [{ title: "Observed only", inLibrary: false }],
    });
    expect(read.json().entries[0].coverUrl).toContain("/api/v1/artwork/");
    expect(
      (await app.inject({ method: "GET", url: `${url}/status`, headers: { cookie } })).json()
    ).toMatchObject({ current: { status: "complete" }, activeGenerationId: null });
    expect(calls).toBe(1);
    expect(await ctx.handle.db.selectFrom("album_groups").selectAll().execute()).toHaveLength(0);
    expect(
      (await ctx.handle.db.selectFrom("jobs").select("type").execute()).every(
        (j) => j.type === "music.catalog-page"
      )
    ).toBe(true);
    expect(
      (await app.inject({ method: "GET", url: `${url}?limit=101`, headers: { cookie } })).statusCode
    ).toBe(400);
    const missing = await music.createArtist({ name: "No source identity", monitored: false });
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/api/v1/music/artists/${missing}/catalog/refresh`,
          headers: { cookie },
        })
      ).statusCode
    ).toBe(409);
    const selectedSource = randomUUID();
    runtime.musicBrainz.lookupArtist = async () => ({
      mbid: selectedSource,
      name: "Matched source artist",
      sortName: "Matched source artist",
      country: "GB",
      type: "Person",
      disambiguation: null,
      releaseGroups: ["Sample album"],
    });
    const matchUrl = `/api/v1/music/artists/${missing}/source-match?mbid=${selectedSource}`;
    const match = await app.inject({ method: "GET", url: matchUrl, headers: { cookie } });
    expect(match.statusCode).toBe(200);
    const linkUrl = `/api/v1/music/artists/${missing}/source-link`;
    expect(
      (
        await app.inject({
          method: "POST",
          url: linkUrl,
          headers: { cookie },
          payload: { mbid: selectedSource, fingerprint: match.json().fingerprint, confirm: false },
        })
      ).statusCode
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "POST",
          url: linkUrl,
          headers: { cookie },
          payload: { mbid: selectedSource, fingerprint: match.json().fingerprint, confirm: true },
        })
      ).statusCode
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/music/artists/${missing}`,
          headers: { cookie },
        })
      ).json().artist.musicbrainzId
    ).toBe(selectedSource);
    const lookup = runtime.musicBrainz.lookupArtist;
    for (const kind of ["demoted", "disabled"] as const) {
      const unlinked = await music.createArtist({ name: `Late ${kind} fixture`, monitored: false });
      const source = { ...(await lookup(selectedSource)), mbid: randomUUID() };
      runtime.musicBrainz.lookupArtist = async () => source;
      const reviewed = await app.inject({
        method: "GET",
        headers: { cookie },
        url: `/api/v1/music/artists/${unlinked}/source-match?mbid=${source.mbid}`,
      });
      expect(reviewed.statusCode).toBe(200);
      runtime.musicBrainz.lookupArtist = async () => {
        await ctx.handle.db
          .updateTable("users")
          .set(kind === "demoted" ? { role: "user" } : { disabled_at: new Date().toISOString() })
          .where("username", "=", "admin")
          .execute();
        return source;
      };
      try {
        const denied = await app.inject({
          method: "POST",
          headers: { cookie },
          url: `/api/v1/music/artists/${unlinked}/source-link`,
          payload: { mbid: source.mbid, fingerprint: reviewed.json().fingerprint, confirm: true },
        });
        expect(denied.statusCode).toBe(403);
        expect(
          await ctx.handle.db
            .selectFrom("external_aliases")
            .selectAll()
            .where("identity_id", "=", unlinked)
            .execute()
        ).toEqual([]);
        expect(
          await ctx.handle.db
            .selectFrom("metadata_fields")
            .selectAll()
            .where("identity_id", "=", unlinked)
            .execute()
        ).toEqual([]);
      } finally {
        await ctx.handle.db
          .updateTable("users")
          .set({ role: "admin", disabled_at: null })
          .where("username", "=", "admin")
          .execute();
        runtime.musicBrainz.lookupArtist = lookup;
      }
    }
    const duplicate = await music.createArtist({
      name: "Duplicate source fixture",
      monitored: false,
    });
    await ctx.handle.db
      .insertInto("external_aliases")
      .values({
        id: randomUUID(),
        identity_id: duplicate,
        provider: "musicbrainz",
        namespace: "artist",
        value: (
          await ctx.handle.db
            .selectFrom("external_aliases")
            .select("value")
            .where("identity_id", "=", artistId)
            .executeTakeFirstOrThrow()
        ).value,
        confidence: 1,
        verified_at: null,
        created_at: new Date().toISOString(),
      })
      .execute();
    expect(
      (await app.inject({ method: "POST", url: `${url}/refresh`, headers: { cookie } })).statusCode
    ).toBe(409);
    await createUser(ctx.handle.db, {
      username: "reader",
      password: "Owned-reader-fixture-2026!",
      role: "user",
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "reader", password: "Owned-reader-fixture-2026!" },
    });
    const readerCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    expect(
      (
        await app.inject({
          method: "POST",
          url: linkUrl,
          headers: { cookie: readerCookie },
          payload: { mbid: selectedSource, fingerprint: match.json().fingerprint, confirm: true },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `${url}/refresh`,
          headers: { cookie: readerCookie },
        })
      ).statusCode
    ).toBe(403);
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  }
});

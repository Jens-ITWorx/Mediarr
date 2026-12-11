import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/** OM019/OM020: artist facts from MusicBrainz and related artists already in the library. */
const BAND = "83d91898-7763-47d7-b03b-b92132375c47";
const MEMBER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
let app: FastifyInstance;
let ctx: TestDbContext;
let runtime: Runtime;
let dir: string;
let cookie: string;
const ids: Record<string, string> = {};

async function alias(identityId: string, mbid: string) {
  await ctx.handle.db
    .insertInto("external_aliases")
    .values({
      id: `alias-${mbid}`,
      identity_id: identityId,
      provider: "musicbrainz",
      namespace: "artist",
      value: mbid,
      confidence: 1,
      verified_at: null,
      created_at: new Date().toISOString(),
    })
    .execute();
}

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  dir = mkdtempSync(path.join(tmpdir(), "mediarr-artist-profile-"));
  runtime = createRuntime(ctx.handle.db, { dataDir: dir });
  app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const music = new MusicRepository(ctx.handle.db);
  ids.band = await music.createArtist({ name: "The Band" });
  ids.member = await music.createArtist({ name: "Member Solo" });
  ids.unlinked = await music.createArtist({ name: "No MBID" });
  await alias(ids.band, BAND);
  await alias(ids.member, MEMBER);
});

afterAll(async () => {
  await app.close();
  await ctx.cleanup();
  rmSync(dir, { recursive: true, force: true });
});

describe("artist profile", () => {
  it("returns MusicBrainz facts and the related artists already in the library", async () => {
    const spy = vi.spyOn(runtime.musicBrainz, "artistProfile").mockResolvedValue({
      mbid: BAND,
      name: "The Band",
      type: "Group",
      country: "GB",
      area: null,
      disambiguation: null,
      begin: "1990",
      end: null,
      ended: false,
      tags: [],
      members: [
        { mbid: MEMBER, name: "Member", begin: "1990", end: null, ended: false },
        { mbid: OTHER, name: "Not in library", begin: null, end: null, ended: false },
      ],
      memberOf: [],
    });
    const res = await app.inject({ method: "GET", url: `/api/v1/music/artists/${ids.band}/profile`, headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(spy).toHaveBeenCalledWith(BAND);
    expect(body.state).toBe("linked");
    expect(body.profile.members).toHaveLength(2);
    expect(body.inLibrary).toEqual([{ artistId: ids.member, name: "Member Solo", relation: "member", posterUrl: null }]);
    spy.mockRestore();
  });

  it("says the artist is not linked to MusicBrainz without calling the provider", async () => {
    const spy = vi.spyOn(runtime.musicBrainz, "artistProfile");
    const res = await app.inject({ method: "GET", url: `/api/v1/music/artists/${ids.unlinked}/profile`, headers: { cookie } });
    expect(res.json()).toEqual({ state: "unlinked", profile: null, inLibrary: [] });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("404s for an unknown artist", async () => {
    const res = await app.inject({ method: "GET", url: `/api/v1/music/artists/nope/profile`, headers: { cookie } });
    expect(res.statusCode).toBe(404);
  });
});

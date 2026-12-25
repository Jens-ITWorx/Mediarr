import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, resolveSubtitleProfileId, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

/**
 * Owner request 2026-12-17: choose the subtitle profile of one title. The choice beats the version
 * and the default, is admin-only, refused under Observe, and a kept Bazarr never overwrites it.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let operatorCookie: string;
let db: Db;
const ids = { first: "", other: "", movie: "" };

async function profile(name: string, createdAt: string): Promise<string> {
  const id = randomUUID();
  await db
    .insertInto("language_profiles")
    .values({
      id,
      name,
      requirements: JSON.stringify([{ language: "en", forced: "no", hearingImpaired: "no" }]),
      audio_exclusions: "[]",
      equivalences: "{}",
      created_at: createdAt,
    })
    .execute();
  return id;
}

const setDenyAll = (on: boolean) =>
  db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: on ? "1" : "0", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: on ? "1" : "0" }))
    .execute();

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-subtitle-item-"));
  dbCtx = await createSqliteTestDb();
  db = dbCtx.handle.db;
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(db, { dataDir: tmp, pollMs: 30 });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await createUser(db, { username: "mira", password: "a-long-password", role: "operator" });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "mira", password: "a-long-password" },
  });
  operatorCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  ids.first = await profile("English", "2020-01-01T00:00:00.000Z");
  ids.other = await profile("Dutch", "2021-01-01T00:00:00.000Z");
  ids.movie = await new MovieRepository(db).create({ title: "Alien" });
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  await setDenyAll(false);
  await db.deleteFrom("subtitle_profile_assignments").execute();
});

const url = () => `/api/v1/library/movie/${ids.movie}/subtitle-profile`;
const put = (profileId: string | null, who = cookie) =>
  app.inject({ method: "PUT", url: url(), headers: { cookie: who }, payload: { profileId } });

describe("subtitle profile per title", () => {
  it("lists the profiles and follows the default until a title gets its own", async () => {
    const read = await app.inject({ method: "GET", url: url(), headers: { cookie } });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json()).toMatchObject({
      kind: "movie",
      assignment: null,
      profiles: [
        { id: ids.other, name: "Dutch" },
        { id: ids.first, name: "English" },
      ],
    });
  });

  it("sets, changes and clears a title's own profile, which beats the version profile", async () => {
    const set = await put(ids.other);
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().assignment).toEqual({
      profileId: ids.other,
      name: "Dutch",
      source: "manual",
    });
    const ref = `movie:${ids.movie}`;
    expect(
      await resolveSubtitleProfileId(db, {
        domain: "movie",
        slotProfileId: ids.first,
        resourceRef: ref,
      })
    ).toEqual({ source: "item", profileId: ids.other });

    // A Bazarr row becomes the operator's own once they choose: Mediarr wins from then on.
    await db.updateTable("subtitle_profile_assignments").set({ source: "bazarr" }).execute();
    expect((await put(ids.first)).json().assignment).toMatchObject({
      profileId: ids.first,
      source: "manual",
    });

    const cleared = await put(null);
    expect(cleared.json().assignment).toBeNull();
    expect(
      await resolveSubtitleProfileId(db, {
        domain: "movie",
        slotProfileId: ids.first,
        resourceRef: ref,
      })
    ).toEqual({ source: "slot", profileId: ids.first });
  });

  it("refuses unknown titles and profiles, operators, and changes under Observe", async () => {
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/library/movie/nope/subtitle-profile",
          headers: { cookie },
          payload: { profileId: ids.first },
        })
      ).statusCode
    ).toBe(404);
    expect((await put("no-such-profile")).statusCode).toBe(404);
    expect((await put(ids.first, operatorCookie)).statusCode).toBe(403);
    await setDenyAll(true);
    expect((await put(ids.first)).statusCode).toBe(503);
    await setDenyAll(false);
    expect(
      await db.selectFrom("subtitle_profile_assignments").select("resource_ref").execute()
    ).toEqual([]);
  });
});

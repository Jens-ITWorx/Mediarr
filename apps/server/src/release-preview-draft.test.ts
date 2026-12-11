import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MovieRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

/** ST015 — a DRAFT profile evaluated read-only against a title's recent recorded releases. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-st015-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  await ensureDefaultPolicies(dbCtx.handle.db);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

function recorded(title: string, sizeGb: number) {
  return {
    groupKey: randomUUID(),
    title,
    indexers: ["Fixture"],
    sizeBytes: sizeGb * 1024 ** 3,
    seeders: 40,
    protocol: "torrent",
    provenance: [
      {
        indexerId: "fixture",
        indexerName: "Fixture",
        publishDate: "2020-01-01T00:00:00.000Z",
        seeders: 40,
        leechers: 0,
        categories: [2000],
        flags: [],
        protocol: "torrent",
      },
    ],
  };
}

it("ST015: compares the saved profile's winner with an unsaved draft's on recorded releases, writing nothing", async () => {
  const db = dbCtx.handle.db;
  const movieId = await new MovieRepository(db).create({ title: "Heat", year: 1995, status: "released" });
  const profile = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
  await db
    .updateTable("quality_profiles")
    .set({ items: JSON.stringify(["WEBDL-1080p", "Bluray-1080p"]), cutoff: "Bluray-1080p", size_limits: "{}" })
    .where("id", "=", profile.id)
    .execute();
  await db
    .insertInto("decision_snapshots")
    .values({
      id: randomUUID(),
      resource_ref: `movie:${movieId}`,
      search_attempt_id: null,
      profile_id: profile.id,
      config_fingerprint: "fixture",
      candidates: JSON.stringify([
        recorded("Heat.1995.2160p.UHD.BluRay.REMUX.HDR.HEVC-FLUX", 60),
        recorded("Heat.1995.1080p.WEB-DL.H264-GROUP", 8),
        recorded("Heat.1995.1080p.WEB-DL.H264-GROUP", 8),
      ]),
      winner_title: null,
      decided_at: nowIso(),
      correlation_id: randomUUID(),
      policy: null,
      policy_version: null,
      ranking: null,
      inputs: null,
    })
    .execute();
  const before = {
    snapshots: (await db.selectFrom("decision_snapshots").select("id").execute()).length,
    grabs: (await db.selectFrom("grabs").select("id").execute()).length,
    profile: await db.selectFrom("quality_profiles").selectAll().where("id", "=", profile.id).executeTakeFirstOrThrow(),
  };
  const preview = (draft?: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/api/v1/policy/release-lab",
      headers: { cookie },
      payload: {
        profileId: profile.id,
        resourceRef: `movie:${movieId}`,
        recentReleases: true,
        ...(draft ? { profileDraft: draft } : {}),
      },
    });
  const saved = await preview();
  expect(saved.statusCode, saved.body).toBe(200);
  const savedBody = saved.json();
  expect(savedBody.history).toMatchObject({ snapshotsRead: 1, evaluated: 2, truncated: false });
  expect(savedBody.assignedProfile).toMatchObject({ id: profile.id });
  const savedWinner = savedBody.evaluations.find((item: { decision: string }) => item.decision === "ACCEPT");
  expect(savedWinner.candidate.title).toBe("Heat.1995.1080p.WEB-DL.H264-GROUP");

  const draft = await preview({ allowed: ["WEBDL-1080p", "Remux-2160p"], cutoff: "Remux-2160p" });
  expect(draft.statusCode, draft.body).toBe(200);
  const draftWinner = draft.json().evaluations.find((item: { decision: string }) => item.decision === "ACCEPT");
  expect(draftWinner.candidate.title).toBe("Heat.1995.2160p.UHD.BluRay.REMUX.HDR.HEVC-FLUX");
  expect(draft.json().draft).toBe(true);

  // a draft without the profile it edits, or recent releases without a title, is refused
  expect(
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/policy/release-lab",
        headers: { cookie },
        payload: { recentReleases: true, profileId: profile.id },
      })
    ).statusCode
  ).toBe(400);

  expect((await db.selectFrom("decision_snapshots").select("id").execute()).length).toBe(before.snapshots);
  expect((await db.selectFrom("grabs").select("id").execute()).length).toBe(before.grabs);
  expect(await db.selectFrom("quality_profiles").selectAll().where("id", "=", profile.id).executeTakeFirstOrThrow()).toEqual(
    before.profile
  );
});

it("ST015: a title without recorded releases says so instead of inventing candidates", async () => {
  const db = dbCtx.handle.db;
  const movieId = await new MovieRepository(db).create({ title: "Ronin", year: 1998, status: "released" });
  const profile = await db.selectFrom("quality_profiles").select("id").executeTakeFirstOrThrow();
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/policy/release-lab",
    headers: { cookie },
    payload: { profileId: profile.id, resourceRef: `movie:${movieId}`, recentReleases: true },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ evaluations: [], history: { evaluated: 0 } });
});

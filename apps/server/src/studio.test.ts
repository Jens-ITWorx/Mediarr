import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  MovieRepository,
  SeriesRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import { captureDurableMediaIntegrityEvidence } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { createUser } from "./services/users.js";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const integrityFixtureAssetIds: string[] = [];

afterEach(async () => {
  if (integrityFixtureAssetIds.length > 0) {
    await dbCtx.handle.db
      .deleteFrom("file_assets")
      .where("id", "in", integrityFixtureAssetIds)
      .execute();
    integrityFixtureAssetIds.length = 0;
  }
});

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-studio-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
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

describe("naming studio", () => {
  it.each(["artistFolder", "albumFolder", "trackFile"])("round-trips a Music naming template (%s)", async (key) => {
    const template = key === "artistFolder" ? "Managed {Artist}" :
      key === "albumFolder" ? "{Album} - {Edition}" : "{Disc:0}-{Track:00} {Title}";
    const preview = await app.inject({ method: "POST", url: "/api/v1/naming/preview", headers: { cookie },
      payload: { domain: "music", key, template } });
    expect(preview.statusCode).toBe(200);
    expect(preview.json().valid).toBe(true);
    expect(preview.json().sample.path).not.toContain("{Edition}");
    const saved = await app.inject({ method: "PUT", url: `/api/v1/naming/templates/${key}`,
      headers: { cookie }, payload: { template } });
    expect(saved.statusCode).toBe(200);
    const read = await app.inject({ method: "GET", url: "/api/v1/naming/templates", headers: { cookie } });
    expect(read.json().overrides[key]).toBe(template);
    await dbCtx.handle.db.deleteFrom("app_settings").where("key", "=", `naming.${key}`).execute();
  });
  it("previews a chosen movie and release instead of the fixed sample (SN071)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: {
        domain: "movie",
        template: "{MovieTitle} [{Year}] - {Quality}",
        movie: { title: "Arrival", year: 2016, quality: "WEBDL-2160p", releaseGroup: "FLUX" },
      },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().sample.path).toContain("Arrival [2016] - WEBDL-2160p");
    expect(res.json().sample.path).not.toContain("Matrix");
    const wrongDomain = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: { domain: "episode", template: "{SeriesTitle}", movie: { title: "Arrival" } },
    });
    expect(wrongDomain.statusCode).toBe(400);
    const extra = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: { domain: "movie", template: "{MovieTitle}", movie: { title: "Arrival", path: "/etc" } },
    });
    expect(extra.statusCode).toBe(400);
  });
  it("previews a valid template with a rendered sample", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: { domain: "movie", template: "{MovieTitle} [{Year}] - {Quality}" },
    });
    expect(res.json().valid).toBe(true);
    expect(res.json().sample.path).toContain("The Matrix [1999] - Bluray-1080p");
  });

  it("previews a MERGED multi-version name with the representation label (M19)", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: {
        domain: "movie",
        template: "{MovieTitle} ({Year}) - {Representation} - {Quality}",
        representation: "2160p",
        merged: true,
      },
    });
    expect(res.json().valid).toBe(true);
    expect(res.json().sample.fileName).toContain("2160p");
  });

  it("split/merged placement policy round-trips (M19)", async () => {
    const before = await app.inject({
      method: "GET",
      url: "/api/v1/representation/placement",
      headers: { cookie },
    });
    expect(before.json().placement).toBe("split");
    await app.inject({
      method: "PUT",
      url: "/api/v1/representation/placement",
      headers: { cookie },
      payload: { placement: "merged" },
    });
    const after = await app.inject({
      method: "GET",
      url: "/api/v1/representation/placement",
      headers: { cookie },
    });
    expect(after.json().placement).toBe("merged");
  });

  it("rejects unknown tokens with their names", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/naming/preview",
      headers: { cookie },
      payload: { domain: "movie", template: "{MovieTitle} {Bitrate}" },
    });
    expect(res.json().valid).toBe(false);
    expect(res.json().unknownTokens).toEqual(["Bitrate"]);
  });

  it("persists a validated override and hot-reloads the live engine", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/v1/naming/templates/movieFile",
      headers: { cookie },
      payload: { template: "{MovieTitle} ({Year}) [{Quality}]" },
    });
    expect(res.statusCode).toBe(200);
    const templates = await app.inject({
      method: "GET",
      url: "/api/v1/naming/templates",
      headers: { cookie },
    });
    expect(templates.json().overrides.movieFile).toBe("{MovieTitle} ({Year}) [{Quality}]");

    const bad = await app.inject({
      method: "PUT",
      url: "/api/v1/naming/templates/movieFile",
      headers: { cookie },
      payload: { template: "{Nope}" },
    });
    expect(bad.statusCode).toBe(400);
  });

  it("stores colon replacement per library and the multi-episode style, and refuses unknown values", async () => {
    const put = (payload: Record<string, unknown>) =>
      app.inject({ method: "PUT", url: "/api/v1/naming/colon", headers: { cookie }, payload });
    const saved = await put({ movie: "delete", episode: "smart", multiEpisodeStyle: "extend" });
    expect(saved.statusCode, saved.body).toBe(200);
    const read = await app.inject({ method: "GET", url: "/api/v1/naming/templates", headers: { cookie } });
    expect(read.json().overrides).toMatchObject({ movieColon: "delete", episodeColon: "smart", multiEpisodeStyle: "extend" });
    expect((await put({ movie: "delete", episode: "smart", multiEpisodeStyle: null })).statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: "/api/v1/naming/templates", headers: { cookie } });
    expect(after.json().overrides.multiEpisodeStyle).toBeUndefined();
    expect((await put({ movie: "dashes", episode: "smart" })).statusCode).toBe(400);
    expect((await put({ movie: "delete", episode: "smart", multiEpisodeStyle: "duplicate" })).statusCode).toBe(400);
    expect(
      (await app.inject({ method: "PUT", url: "/api/v1/naming/colon", payload: { movie: "delete", episode: "smart" } }))
        .statusCode
    ).toBe(401);
    await dbCtx.handle.db.deleteFrom("app_settings")
      .where("key", "in", ["naming.movieColon", "naming.episodeColon"]).execute();
  });
});

describe("policy lab", () => {
  it("edits a profile with cutoff validation", async () => {
    const profiles = await app.inject({
      method: "GET",
      url: "/api/v1/policy/profiles",
      headers: { cookie },
    });
    const profile = profiles.json().profiles[0];
    const bad = await app.inject({
      method: "PUT",
      url: `/api/v1/policy/profiles/${profile.id}`,
      headers: { cookie },
      payload: { allowed: ["WEBDL-1080p"], cutoff: "Remux-2160p" },
    });
    expect(bad.statusCode).toBe(400);

    const ok = await app.inject({
      method: "PUT",
      url: `/api/v1/policy/profiles/${profile.id}`,
      headers: { cookie },
      payload: {
        allowed: ["WEBDL-1080p", "Bluray-1080p"],
        cutoff: "Bluray-1080p",
        minFormatScore: 10,
      },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("applies custom formats through the versioned Config Studio and tests them live", async () => {
    const unsupported = await app.inject({
      method: "POST",
      url: "/api/v1/policy/formats/test",
      headers: { cookie },
      payload: {
        spec: { conditions: [{ type: "title", patterns: ["x265(?=-GRP)"] }] },
        title: "Movie.x265-GRP",
      },
    });
    expect(unsupported.statusCode).toBe(400);

    const spec = { conditions: [{ type: "title", patterns: ["x265", "h265"] }] };
    const apply = await app.inject({
      method: "POST",
      url: "/api/v1/policy/formats/apply",
      headers: { cookie },
      payload: {
        expectedVersion: (
          await app.inject({ method: "GET", url: "/api/v1/policy/formats", headers: { cookie } })
        ).json().version,
        formats: [{ name: "x265", spec }],
        comment: "studio test",
      },
    });
    expect(apply.json().version).toBeGreaterThanOrEqual(1);
    expect(apply.json().changes.some((c: { op: string }) => c.op === "add")).toBe(true);

    const test = await app.inject({
      method: "POST",
      url: "/api/v1/policy/formats/test",
      headers: { cookie },
      payload: { spec, title: "Parasite.2019.1080p.WEBRip.x265-RARBG" },
    });
    expect(test.json().evaluation.matched).toBe(true);
    expect(test.json().evaluation.conditions[0].passed).toBe(true);

    const miss = await app.inject({
      method: "POST",
      url: "/api/v1/policy/formats/test",
      headers: { cookie },
      payload: { spec, title: "Parasite.2019.1080p.WEBRip.x264-RARBG" },
    });
    expect(miss.json().evaluation.matched).toBe(false);
  });

  it("compares releases through the production parser and decision engine without persisting snapshots", async () => {
    const spec = {
      conditions: [
        { type: "videoCodec", codecs: ["x265"] },
        { type: "hdr", formats: ["DV"] },
      ],
    };
    await app.inject({
      method: "POST",
      url: "/api/v1/policy/formats/apply",
      headers: { cookie },
      payload: {
        expectedVersion: (
          await app.inject({ method: "GET", url: "/api/v1/policy/formats", headers: { cookie } })
        ).json().version,
        formats: [{ name: "Lab DV x265", spec }],
        comment: "release lab test",
      },
    });
    const formats = await app.inject({
      method: "GET",
      url: "/api/v1/policy/formats",
      headers: { cookie },
    });
    const format = formats
      .json()
      .formats.find((item: { name: string }) => item.name === "Lab DV x265");
    const profiles = await app.inject({
      method: "GET",
      url: "/api/v1/policy/profiles",
      headers: { cookie },
    });
    const profile = profiles.json().profiles[0];
    await app.inject({
      method: "PUT",
      url: `/api/v1/policy/profiles/${profile.id}`,
      headers: { cookie },
      payload: {
        allowed: ["WEBDL-1080p", "Remux-2160p"],
        cutoff: "Remux-2160p",
        minFormatScore: 0,
        formatScores: { [format.id]: 25 },
      },
    });
    const before = await dbCtx.handle.db
      .selectFrom("decision_snapshots")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .executeTakeFirstOrThrow();

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/policy/release-lab",
      headers: { cookie },
      payload: {
        profileId: profile.id,
        targetTitle: "Dune Part Two",
        targetYear: 2024,
        candidates: [
          {
            title: "Dune.Part.Two.2024.2160p.UHD.BluRay.REMUX.DV.HDR10.x265-FLUX",
            sizeBytes: 70 * 1024 ** 3,
            seeders: 20,
            protocol: "torrent",
          },
          {
            title: "Dune.Part.Two.2024.1080p.WEB-DL.x264-GROUP",
            sizeBytes: 8 * 1024 ** 3,
            seeders: 50,
            protocol: "torrent",
          },
          {
            title: "Dune.Part.Two.2024.CAM.x264-BAD",
            sizeBytes: 2 * 1024 ** 3,
            protocol: "usenet",
          },
        ],
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.evaluations[0].candidate.quality).toBe("Remux-2160p");
    expect(body.evaluations[0].candidate.parsed).toMatchObject({
      videoCodec: "x265",
      releaseGroup: "FLUX",
      hdr: expect.arrayContaining(["DV", "HDR10"]),
    });
    expect(body.evaluations[0].candidate.formatScore).toBe(25);
    expect(body.evaluations[0].customFormats[0]).toMatchObject({
      name: "Lab DV x265",
      matched: true,
      scoreContribution: 25,
    });
    expect(
      body.evaluations[0].customFormats[0].conditions.every(
        (item: { passed: boolean }) => item.passed
      )
    ).toBe(true);
    const cam = body.evaluations.find(
      (item: { candidate: { quality: string } }) => item.candidate.quality === "CAM"
    );
    expect(cam.decision).toBe("REJECT");
    expect(cam.candidate.rejections).toContain("quality CAM is not allowed by profile");

    const after = await dbCtx.handle.db
      .selectFrom("decision_snapshots")
      .select(({ fn }) => fn.countAll<number>().as("count"))
      .executeTakeFirstOrThrow();
    expect(Number(after.count)).toBe(Number(before.count));
  });

  it("Release Lab preserves current canonical identity rather than candidate or user-supplied identity", async () => {
    const id = await new MovieRepository(dbCtx.handle.db).create({
      title: "Arrival",
      year: 2016,
      status: "released",
      monitored: false,
    });
    const before = await dbCtx.handle.db.selectFrom("decision_snapshots").select("id").execute();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/policy/release-lab",
      headers: { cookie },
      payload: {
        resourceRef: `movie:${id}`,
        targetTitle: "Dune",
        targetYear: 2021,
        candidates: [{ title: "Dune.2021.1080p.WEB-DL.Group", protocol: "torrent", seeders: 10 }],
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().evaluations[0].candidate.accepted).toBe(false);
    expect(response.json().evaluations[0].candidate.rejections.join(" ")).toMatch(
      /title|identity/i
    );
    expect(await dbCtx.handle.db.selectFrom("decision_snapshots").select("id").execute()).toEqual(
      before
    );
  });

  it("Release Lab refuses anime for a standard Series and derives actual anime from its current parent", async () => {
    const repository = new SeriesRepository(dbCtx.handle.db);
    const id = await repository.create({ title: "Severance", year: 2022, monitored: false });
    await repository.addSeason(id, 1);
    const episode = await repository.addEpisode(id, {
      seasonNumber: 1,
      episodeNumber: 1,
      title: "Good News",
    });
    const input = {
      resourceRef: `episode:${episode}`,
      domain: "anime",
      candidates: [
        { title: "Severance.S01E01.1080p.WEB-DL.Group", protocol: "torrent", seeders: 10 },
      ],
    };
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/policy/release-lab",
          headers: { cookie },
          payload: input,
        })
      ).statusCode
    ).toBe(400);
    await dbCtx.handle.db
      .updateTable("series")
      .set({ monitor_policy: '{"seriesType":"anime"}' })
      .where("identity_id", "=", id)
      .execute();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/policy/release-lab",
          headers: { cookie },
          payload: input,
        })
      ).statusCode
    ).toBe(200);
    await dbCtx.handle.db
      .updateTable("series")
      .set({ monitor_policy: '{"seriesType":["anime"]}' })
      .where("identity_id", "=", id)
      .execute();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/policy/release-lab",
          headers: { cookie },
          payload: input,
        })
      ).statusCode
    ).toBe(400);
  });

  it.each(["movie", "episode", "season"] as const)(
    "canonical Release Lab infers the selected %s representation quality policy",
    async (kind) => {
      const db = dbCtx.handle.db;
      const quality = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
      const qualityId = randomUUID();
      await db
        .insertInto("quality_profiles")
        .values({ ...quality, id: qualityId, name: "Selected Lab quality" })
        .execute();
      const profiles = new RepresentationProfileRepository(db);
      const profileId = await profiles.create({
        name: "Selected Lab representation",
        domain: kind === "movie" ? "movie" : "series",
        slots: [
          {
            key: "hd",
            label: "HD",
            qualityProfileId: qualityId,
            rootFolderId: null,
            clientTag: "hd-routing",
            required: true,
          },
        ],
      });
      const repository = kind === "movie" ? new MovieRepository(db) : new SeriesRepository(db);
      const movieId = await repository.create({
        title: "Lab selected movie",
        year: 2024,
        monitored: false,
      });
      let resourceRef = `movie:${movieId}`;
      let releaseTitle = "Lab.selected.movie.2024.1080p.WEB-DL.Group";
      if (kind !== "movie") {
        const series = new SeriesRepository(db);
        await series.addSeason(movieId, 1);
        const episodeId = await series.addEpisode(movieId, {
          seasonNumber: 1,
          episodeNumber: 1,
          title: "Pilot",
        });
        resourceRef = kind === "episode" ? `episode:${episodeId}` : `season:${movieId}:1`;
        releaseTitle =
          kind === "episode"
            ? "Lab.selected.movie.S01E01.1080p.WEB-DL.Group"
            : "Lab.selected.movie.S01.1080p.WEB-DL.Group";
      }
      await db
        .updateTable(kind === "movie" ? "movies" : "series")
        .set({ representation_profile_id: profileId })
        .where("identity_id", "=", movieId)
        .execute();
      const rules = new ReleaseRestrictionRepository(db);
      const rule = await rules.create({
        name: "Selected Lab requires Dutch",
        enabled: true,
        mode: "require",
        scope: { type: "profile", id: qualityId },
        alternatives: [{ type: "phrase", value: "Dutch" }],
        preferenceScore: 0,
      });
      const snapshots = await db.selectFrom("decision_snapshots").select("id").execute();
      try {
        const response = await app.inject({
          method: "POST",
          url: "/api/v1/policy/release-lab",
          headers: { cookie },
          payload: {
            resourceRef,
            representationTag: "hd-routing",
            candidates: [
              {
                title: releaseTitle,
                protocol: "torrent",
                seeders: 10,
              },
            ],
          },
        });
        expect(response.statusCode).toBe(200);
        expect(response.json().profile.id).toBe(qualityId);
        expect(response.json().evaluations[0].candidate.restrictionEvidence).toContainEqual(
          expect.objectContaining({ ruleId: rule.id, status: "missing" })
        );
        expect(response.json().evaluations[0].candidate.accepted).toBe(false);
        expect(await db.selectFrom("decision_snapshots").select("id").execute()).toEqual(snapshots);
      } finally {
        await rules.remove(rule.id, 1);
        await db
          .updateTable(kind === "movie" ? "movies" : "series")
          .set({ representation_profile_id: null })
          .where("identity_id", "=", movieId)
          .execute();
        await profiles.remove(profileId);
        await db.deleteFrom("quality_profiles").where("id", "=", qualityId).execute();
      }
    }
  );

  it("Release Lab uses current restrictions without storing decision snapshots", async () => {
    const repo = new ReleaseRestrictionRepository(dbCtx.handle.db);
    const rule = await repo.create({
      name: "Lab requires Dutch",
      enabled: true,
      mode: "require",
      scope: { type: "global", id: null },
      alternatives: [{ type: "phrase", value: "Dutch" }],
      preferenceScore: 0,
    });
    const before = await dbCtx.handle.db.selectFrom("decision_snapshots").select("id").execute();
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/policy/release-lab",
        headers: { cookie },
        payload: {
          targetTitle: "Dune",
          targetYear: 2021,
          candidates: [{ title: "Dune.2021.1080p.WEB-DL.Group", protocol: "torrent", seeders: 10 }],
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().evaluations[0].candidate.restrictionEvidence).toContainEqual(
        expect.objectContaining({
          ruleId: rule.id,
          ruleName: "Lab requires Dutch",
          version: 1,
          status: "missing",
        })
      );
      expect(response.json().evaluations[0].candidate.accepted).toBe(false);
      expect(await dbCtx.handle.db.selectFrom("decision_snapshots").select("id").execute()).toEqual(
        before
      );
    } finally {
      await repo.remove(rule.id, 1);
    }
  });

  it("fences stale profile updates with CAS and denies policy mutations in SHADOW_OBSERVE", async () => {
    const profiles = await app.inject({
      method: "GET",
      url: "/api/v1/policy/profiles",
      headers: { cookie },
    });
    const profile = profiles.json().profiles[0];
    const first = await app.inject({
      method: "PUT",
      url: `/api/v1/policy/profiles/${profile.id}`,
      headers: { cookie },
      payload: {
        expectedUpdatedAt: profile.updatedAt,
        allowed: profile.allowed,
        cutoff: profile.cutoff,
        minFormatScore: profile.minFormatScore + 1,
      },
    });
    expect(first.statusCode).toBe(200);
    const stale = await app.inject({
      method: "PUT",
      url: `/api/v1/policy/profiles/${profile.id}`,
      headers: { cookie },
      payload: {
        expectedUpdatedAt: profile.updatedAt,
        allowed: profile.allowed,
        cutoff: profile.cutoff,
        minFormatScore: profile.minFormatScore + 2,
      },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().code).toBe("CONFLICT");

    await runtime.mode.setObserve(true);
    try {
      const deniedProfile = await app.inject({
        method: "PUT",
        url: `/api/v1/policy/profiles/${profile.id}`,
        headers: { cookie },
        payload: { allowed: profile.allowed, cutoff: profile.cutoff },
      });
      expect(deniedProfile.statusCode).toBe(503);
      expect(deniedProfile.json().code).toBe("EFFECT_DENIED");
      const currentFormats = await app.inject({
        method: "GET",
        url: "/api/v1/policy/formats",
        headers: { cookie },
      });
      const deniedFormats = await app.inject({
        method: "POST",
        url: "/api/v1/policy/formats/apply",
        headers: { cookie },
        payload: {
          expectedVersion: currentFormats.json().version,
          formats: currentFormats.json().formats.map((format: { name: string; spec: unknown }) => ({
            name: format.name,
            spec: format.spec,
          })),
        },
      });
      expect(deniedFormats.statusCode).toBe(503);
      expect(deniedFormats.json().code).toBe("EFFECT_DENIED");

      const readOnlyLab = await app.inject({
        method: "POST",
        url: "/api/v1/policy/release-lab",
        headers: { cookie },
        payload: {
          profileId: profile.id,
          candidates: [{ title: "Dune.Part.Two.2024.1080p.WEB-DL.x264-GROUP" }],
        },
      });
      expect(readOnlyLab.statusCode).toBe(200);
    } finally {
      await runtime.mode.setObserve(false);
    }
  });
});

describe("hunt campaigns", () => {
  it("accepts missing-only Book and Comics campaigns and rejects their other types", async () => {
    const before = await dbCtx.handle.db.selectFrom("campaigns").selectAll().execute();

    for (const domain of ["book", "comics"]) {
      for (const type of ["cutoff", "upgrade"]) {
        const rejected = await app.inject({
          method: "POST",
          url: "/api/v1/hunt/campaigns",
          headers: { cookie },
          payload: { name: `${domain} ${type}`, type, domain },
        });
        expect(rejected.statusCode, `${domain}/${type}: ${rejected.body}`).toBe(400);
        expect(await dbCtx.handle.db.selectFrom("campaigns").selectAll().execute()).toEqual(before);
      }
    }

    const unknownDomain = await app.inject({
      method: "POST",
      url: "/api/v1/hunt/campaigns",
      headers: { cookie },
      payload: { name: "Unknown domain", type: "missing", domain: "books" },
    });
    expect(unknownDomain.statusCode).toBe(400);
    expect(await dbCtx.handle.db.selectFrom("campaigns").selectAll().execute()).toEqual(before);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/hunt/campaigns",
      headers: { cookie },
      payload: { name: "Missing Book formats", type: "missing", domain: "book" },
    });
    expect(created.statusCode, created.body).toBe(201);
    const saved = await dbCtx.handle.db
      .selectFrom("campaigns")
      .select(["type", "domain"])
      .where("id", "=", created.json().id)
      .executeTakeFirstOrThrow();
    expect(saved).toEqual({ type: "missing", domain: "book" });

    const comicsCreated = await app.inject({
      method: "POST",
      url: "/api/v1/hunt/campaigns",
      headers: { cookie },
      payload: { name: "Missing comic issues", type: "missing", domain: "comics" },
    });
    expect(comicsCreated.statusCode, comicsCreated.body).toBe(201);
    const comicsSaved = await dbCtx.handle.db
      .selectFrom("campaigns")
      .select(["type", "domain"])
      .where("id", "=", comicsCreated.json().id)
      .executeTakeFirstOrThrow();
    expect(comicsSaved).toEqual({ type: "missing", domain: "comics" });

    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/hunt/campaigns",
      headers: { cookie },
    });
    expect(
      listed.json().campaigns.find((row: { id: string }) => row.id === created.json().id)
    ).toMatchObject({ domain: "book" });
    expect(
      listed.json().campaigns.find((row: { id: string }) => row.id === comicsCreated.json().id)
    ).toMatchObject({ domain: "comics" });

    await dbCtx.handle.db
      .deleteFrom("campaigns")
      .where("id", "=", comicsCreated.json().id)
      .execute();
    await dbCtx.handle.db.deleteFrom("campaigns").where("id", "=", created.json().id).execute();
  });

  it("keeps Hunt and integrity inspection available while Observe denies every mutation", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/hunt/campaigns",
      headers: { cookie },
      payload: { name: "Observe inspection fixture", type: "missing" },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id as string;
    const before = await dbCtx.handle.db
      .selectFrom("campaigns")
      .selectAll()
      .orderBy("id")
      .execute();
    const jobsBefore = await dbCtx.handle.db
      .selectFrom("jobs")
      .select("id")
      .orderBy("id")
      .execute();
    await runtime.mode.setObserve(true);
    try {
      for (const url of [
        "/hunt/campaigns",
        `/hunt/campaigns/${id}/preview`,
        "/library/integrity/report",
        "/library/conflicts",
      ]) {
        expect(
          (await app.inject({ method: "GET", url: `/api/v1${url}`, headers: { cookie } }))
            .statusCode
        ).toBe(200);
      }
      for (const request of [
        { url: "/hunt/campaigns", payload: { name: "Must not exist", type: "missing" } },
        { url: `/hunt/campaigns/${id}/state`, payload: { state: "paused" } },
        { url: "/hunt/tick" },
      ]) {
        const result = await app.inject({
          method: "POST",
          ...request,
          url: `/api/v1${request.url}`,
          headers: { cookie },
        });
        expect(result.statusCode).toBe(503);
      }
      expect(
        await dbCtx.handle.db.selectFrom("campaigns").selectAll().orderBy("id").execute()
      ).toEqual(before);
      expect(await dbCtx.handle.db.selectFrom("jobs").select("id").orderBy("id").execute()).toEqual(
        jobsBefore
      );
      // Owner decision 2026-11-12: the library scan is observation and may be started under Observe.
      const scan = await app.inject({
        method: "POST",
        url: "/api/v1/library/integrity/scan",
        headers: { cookie },
      });
      expect(scan.statusCode).toBe(202);
      // Only that one job was queued; it is removed so later tests start their own scan.
      const queued = (await dbCtx.handle.db.selectFrom("jobs").select(["id", "type"]).execute()).filter(
        (job) => !jobsBefore.some((known) => known.id === job.id)
      );
      expect(queued.map((job) => job.type)).toEqual(["library.integrity"]);
      await dbCtx.handle.db.deleteFrom("jobs").where("id", "=", queued[0]!.id).execute();
    } finally {
      await runtime.mode.setObserve(false);
      await dbCtx.handle.db.deleteFrom("campaigns").where("id", "=", id).execute();
    }
  });

  it("creates, lists, pauses and ticks campaigns", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/hunt/campaigns",
      headers: { cookie },
      payload: { name: "Backfill missing", type: "missing", batchSize: 3, cooldownHours: 12 },
    });
    expect(create.statusCode).toBe(201);
    const id = create.json().id;

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/hunt/campaigns",
      headers: { cookie },
    });
    const campaign = list.json().campaigns.find((c: { id: string }) => c.id === id);
    expect(campaign).toMatchObject({ name: "Backfill missing", state: "active", batchSize: 3 });

    const beforePreview = await dbCtx.handle.db
      .selectFrom("campaigns")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    const preview = await app.inject({
      method: "GET",
      url: `/api/v1/hunt/campaigns/${id}/preview?limit=2`,
      headers: { cookie },
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({
      campaignId: id,
      counts: { inspected: 0, eligibleNow: 0, coolingDown: 0, selected: 0 },
      queueBlocked: false,
      reason: "no eligible library targets",
    });
    expect(
      await dbCtx.handle.db
        .selectFrom("campaigns")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow()
    ).toEqual(beforePreview);

    const missingPreview = await app.inject({
      method: "GET",
      url: "/api/v1/hunt/campaigns/missing/preview",
      headers: { cookie },
    });
    expect(missingPreview.statusCode).toBe(404);

    const tick = await app.inject({
      method: "POST",
      url: "/api/v1/hunt/tick",
      headers: { cookie },
    });
    expect(tick.statusCode).toBe(200); // empty library → tick completes with nothing to do

    await app.inject({
      method: "POST",
      url: `/api/v1/hunt/campaigns/${id}/state`,
      headers: { cookie },
      payload: { state: "paused" },
    });
    const after = await app.inject({
      method: "GET",
      url: "/api/v1/hunt/campaigns",
      headers: { cookie },
    });
    expect(after.json().campaigns.find((c: { id: string }) => c.id === id).state).toBe("paused");
  });
});

describe("library integrity", () => {
  it("marks vanished files missing and reports supported cross-domain unknown media without touching anything", async () => {
    const movieRoot = runtime.libraryRoots.movie;
    mkdirSync(path.join(movieRoot, "Known Movie (2020)"), { recursive: true });
    const knownPath = path.join(movieRoot, "Known Movie (2020)", "known.mkv");
    const strayMovie = path.join(movieRoot, "Known Movie (2020)", "stray.mkv");
    writeFileSync(knownPath, "known-bytes");
    writeFileSync(strayMovie, "unknown-bytes");
    const crossDomainUnknown = [
      { domain: "comic", name: "Saga #1.cbz" },
      { domain: "book", name: "Le Guin - The Dispossessed.epub" },
      { domain: "audiobook", name: "An Audible Story.m4b" },
      { domain: "music", name: "01 - Track.flac" },
    ].map((fixture) => {
      const root = runtime.workbench
        .roots()
        .find((entry) => entry.kind === "library" && entry.domain === fixture.domain)!.path;
      const filePath = path.join(root, fixture.name);
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, `${fixture.domain} unknown bytes`);
      return filePath;
    });

    const db = dbCtx.handle.db;
    const asset = (p: string) => ({
      id: randomUUID(),
      path: p,
      size_bytes: 10,
      mtime: null,
      media_info: null,
      discovered_at: nowIso(),
      verified_at: null,
      missing_since: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    });
    await db.insertInto("file_assets").values(asset(knownPath)).execute();
    const vanished = asset(path.join(movieRoot, "Vanished (2019)", "gone.mkv"));
    await db.insertInto("file_assets").values(vanished).execute();

    // run the handler directly through the engine's registered catalog
    const jobId = await runtime.engine.enqueue("library.integrity", null, {});
    await runtime.engine.start();
    for (let i = 0; i < 100; i++) {
      const job = await runtime.engine.get(jobId);
      if (job?.status === "succeeded" || job?.status === "failed") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const job = await runtime.engine.get(jobId);
    expect(job?.status).toBe("succeeded");

    const report = await app.inject({
      method: "GET",
      url: "/api/v1/library/integrity/report",
      headers: { cookie },
    });
    const body = report.json();
    expect(body.markedMissing).toBe(1);
    expect(body.unknownFileCount).toBe(5);
    expect(body).not.toHaveProperty("unknownFiles");
    expect(body).not.toHaveProperty("unavailablePaths");
    expect(body).not.toContain(runtime.libraryRoots.series);
    expect(JSON.stringify(body)).not.toContain(strayMovie);
    for (const filePath of crossDomainUnknown) expect(JSON.stringify(body)).not.toContain(filePath);

    const row = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("id", "=", vanished.id)
      .executeTakeFirstOrThrow();
    expect(row.missing_since).not.toBeNull();
    const knownRow = await db
      .selectFrom("file_assets")
      .selectAll()
      .where("path", "=", knownPath)
      .executeTakeFirstOrThrow();
    expect(knownRow.missing_since).toBeNull();
  });

  it("returns filesystem-bearing integrity findings only as counts", async () => {
    const rawPaths = {
      unknown: "/private/media/unknown.mkv",
      unavailable: "/private/media/unavailable",
      collisionA: "/private/media/A.mkv",
      collisionB: "/private/media/a.mkv",
      library: "/private/library/movie.mkv",
      torrent: "/private/downloads/movie.mkv",
    };
    const value = JSON.stringify({
      scannedAt: nowIso(),
      filesOnDisk: 4,
      unknownFiles: [rawPaths.unknown],
      unavailablePaths: [{ path: rawPaths.unavailable, reason: "ENOENT" }],
      caseFoldCollisions: [{ a: rawPaths.collisionA, b: rawPaths.collisionB }],
      brokenHardlinks: [
        {
          libraryPath: rawPaths.library,
          torrentPath: rawPaths.torrent,
          sizeBytes: 10,
          wasteBytes: 10,
        },
      ],
    });
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({
        key: "integrity.lastReport",
        value,
        updated_at: nowIso(),
      })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({
          value,
          updated_at: nowIso(),
        })
      )
      .execute();

    const report = await app.inject({
      method: "GET",
      url: "/api/v1/library/integrity/report",
      headers: { cookie },
    });
    const body = report.json();
    expect(body).toMatchObject({
      filesOnDisk: 4,
      unknownFileCount: 1,
      unavailablePathCount: 1,
      caseFoldCollisionCount: 1,
      brokenHardlinkCount: 1,
    });
    expect(body).not.toHaveProperty("unknownFiles");
    expect(body).not.toHaveProperty("unavailablePaths");
    expect(body).not.toHaveProperty("caseFoldCollisions");
    expect(body).not.toHaveProperty("brokenHardlinks");
    for (const value of Object.values(rawPaths)) expect(JSON.stringify(body)).not.toContain(value);
  });

  it("exposes potential duplicate-copy evidence only below the registered library root", async () => {
    const movieRoot = runtime.workbench
      .roots()
      .find((root) => root.kind === "library" && root.domain === "movie")!;
    const libraryPath = path.join(movieRoot.path, "Integrity Fixture (2026)", "same-name.mkv");
    const torrentPath = path.join(tmp, "private-downloads", "same-name.mkv");
    const escapedLibraryPath = path.join(tmp, "private-outside", "same-name.mkv");
    const value = JSON.stringify({
      scannedAt: nowIso(),
      brokenHardlinks: [
        { libraryPath, torrentPath, sizeBytes: 1_024, wasteBytes: 1_024 },
        {
          libraryPath: escapedLibraryPath,
          torrentPath: path.join(tmp, "other-downloads", "same-name.mkv"),
          sizeBytes: 2_048,
          wasteBytes: 2_048,
        },
      ],
    });
    await dbCtx.handle.db
      .insertInto("app_settings")
      .values({ key: "integrity.lastReport", value, updated_at: nowIso() })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: nowIso() }))
      .execute();

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/library/integrity/report",
      headers: { cookie },
    });
    const body = response.json();
    expect(body).toMatchObject({
      potentialDuplicateCopyCount: 1,
      potentialDuplicateCopyWasteBytes: 1_024,
      potentialDuplicateCopies: [
        {
          rootId: movieRoot.id,
          domain: "movie",
          relativePath: "Integrity Fixture (2026)/same-name.mkv",
          suspectedCopies: 1,
          wasteBytes: 1_024,
        },
      ],
      potentialDuplicateCopiesTruncated: false,
    });
    const serialized = JSON.stringify(body);
    for (const privatePath of [movieRoot.path, torrentPath, escapedLibraryPath]) {
      expect(serialized).not.toContain(privatePath);
    }
  });

  it("projects only fresh, path-safe persisted full-decode corruption evidence for administrators", async () => {
    const db = dbCtx.handle.db;
    const movieRoot = runtime.workbench
      .roots()
      .find((root) => root.kind === "library" && root.domain === "movie")!;
    const fixtureDir = path.join(movieRoot.path, "Corruption Evidence Fixture");
    mkdirSync(fixtureDir, { recursive: true });
    const freshPath = path.join(fixtureDir, "fresh.mkv");
    const stalePath = path.join(fixtureDir, "stale.mkv");
    const unavailablePath = path.join(fixtureDir, "unavailable.mkv");
    const outsidePath = path.join(tmp, "private-root", "outside.mkv");
    for (const fixturePath of [freshPath, stalePath, unavailablePath, outsidePath]) {
      mkdirSync(path.dirname(fixturePath), { recursive: true });
      writeFileSync(fixturePath, `fixture bytes: ${fixturePath}`);
    }

    const captureCorruption = async (fixturePath: string) => {
      const captured = await captureDurableMediaIntegrityEvidence(fixturePath, {
        hasAudio: false,
        corruptionRunner: async () => ({
          ok: false,
          failureKind: "decode_frame_errors", contentProtection: "clear",
          diagnostics: [`private diagnostic for ${fixturePath} with token=secret-fixture`],
        }),
        toolVersionRunner: async () => "ffmpeg fixture decoder",
      });
      if (captured.status !== "captured") throw new Error("fixture source changed while capturing");
      return captured.record;
    };
    const freshRecord = await captureCorruption(freshPath);
    const staleRecord = await captureCorruption(stalePath);
    const unavailableRecord = await captureCorruption(unavailablePath);
    const outsideRecord = await captureCorruption(outsidePath);
    const invalidFullDecode = {
      ...freshRecord,
      evidence: { ...freshRecord.evidence, corruptionChecked: false },
    };
    writeFileSync(stalePath, "replacement bytes changed after the saved decode");
    unlinkSync(unavailablePath);

    const timestamp = nowIso();
    const fixtures: { assetPath: string; integrity: unknown }[] = [
      { assetPath: freshPath, integrity: freshRecord },
      { assetPath: stalePath, integrity: staleRecord },
      { assetPath: unavailablePath, integrity: unavailableRecord },
      { assetPath: outsidePath, integrity: outsideRecord },
      { assetPath: path.join(fixtureDir, "not-full-decode.mkv"), integrity: invalidFullDecode },
    ];
    const rows = fixtures.map(({ assetPath, integrity }) => ({
      id: randomUUID(),
      path: assetPath,
      size_bytes: 10,
      mtime: null,
      media_info: JSON.stringify({
        integrity,
        codec: "private-media-info-fixture",
        apiKey: "secret-fixture",
      }),
      discovered_at: timestamp,
      verified_at: null,
      missing_since: null,
      created_at: timestamp,
      updated_at: timestamp,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    }));
    integrityFixtureAssetIds.push(...rows.map((row) => row.id));
    await db.insertInto("file_assets").values(rows).execute();

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/library/integrity/report",
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.corruptionEvidence).toMatchObject({
      sampleLimit: 250,
      sampledAssetCount: 5,
      sampleTruncated: false,
      findingCount: 4,
      reviewableCount: 1,
      staleCount: 1,
      unavailableCount: 2,
      findingsTruncated: false,
      findings: expect.arrayContaining([
        expect.objectContaining({
          assetId: rows[0]!.id,
          rootId: movieRoot.id,
          domain: "movie",
          relativePath: "Corruption Evidence Fixture/fresh.mkv",
          status: "reviewable",
          reviewable: true,
        }),
        expect.objectContaining({
          assetId: rows[1]!.id,
          relativePath: "Corruption Evidence Fixture/stale.mkv",
          status: "stale",
          reviewable: false,
        }),
        expect.objectContaining({
          assetId: rows[2]!.id,
          relativePath: "Corruption Evidence Fixture/unavailable.mkv",
          status: "unavailable",
          reviewable: false,
          unavailableReason: "source_unavailable",
        }),
        expect.objectContaining({
          assetId: rows[3]!.id,
          status: "unavailable",
          reviewable: false,
          unavailableReason: "unregistered_root",
        }),
      ]),
    });
    const serialized = JSON.stringify(body);
    for (const privateValue of [
      movieRoot.path,
      outsidePath,
      "private diagnostic",
      "secret-fixture",
      "private-media-info-fixture",
      "audioFingerprint",
    ]) {
      expect(serialized).not.toContain(privateValue);
    }
    expect(
      body.corruptionEvidence.findings.some(
        (finding: { assetId: string }) => finding.assetId === rows[4]!.id
      )
    ).toBe(false);

    await createUser(db, {
      username: "integrity-reviewer",
      password: "correct-horse-reviewer",
      role: "user",
    });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "integrity-reviewer", password: "correct-horse-reviewer" },
    });
    const viewerCookie = `mediarr_session=${login.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    const denied = await app.inject({
      method: "GET",
      url: "/api/v1/library/integrity/report",
      headers: { cookie: viewerCookie },
    });
    expect(denied.statusCode).toBe(403);
  });

  it("bounds corruption evidence revalidation and reports both sample and list truncation", async () => {
    const db = dbCtx.handle.db;
    const outsidePath = path.join(tmp, "private-bound-fixture.mkv");
    writeFileSync(outsidePath, "bounded evidence fixture");
    const captured = await captureDurableMediaIntegrityEvidence(outsidePath, {
      hasAudio: false,
      corruptionRunner: async () => ({ ok: false, failureKind: "decode_frame_errors", contentProtection: "clear", diagnostics: ["fixture corruption"] }),
      toolVersionRunner: async () => "ffmpeg fixture decoder",
    });
    if (captured.status !== "captured") throw new Error("fixture source changed while capturing");
    const timestamp = nowIso();
    const rows = Array.from({ length: 251 }, (_, index) => ({
      id: randomUUID(),
      path: path.join(tmp, "unregistered-bound-fixture", `asset-${index}.mkv`),
      size_bytes: 10,
      mtime: null,
      media_info: JSON.stringify({ integrity: captured.record }),
      discovered_at: timestamp,
      verified_at: null,
      missing_since: null,
      created_at: timestamp,
      updated_at: timestamp,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    }));
    integrityFixtureAssetIds.push(...rows.map((row) => row.id));
    await db.insertInto("file_assets").values(rows).execute();

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/library/integrity/report",
      headers: { cookie },
    });
    const evidence = response.json().corruptionEvidence;
    expect(evidence).toMatchObject({
      sampleLimit: 250,
      sampledAssetCount: 50,
      sampleTruncated: true,
      findingCount: 50,
      unavailableCount: 50,
      findingsTruncated: false,
    });
    expect(evidence.findings).toHaveLength(50);
    const seen = new Set<string>(
      evidence.findings.map((finding: { assetId: string }) => finding.assetId)
    );
    let cursor: string | null = evidence.nextCursor;
    while (cursor !== null) {
      const nextPage = await app.inject({
        method: "GET",
        url: `/api/v1/library/integrity/report?corruptionAfterAssetId=${encodeURIComponent(cursor)}`,
        headers: { cookie },
      });
      expect(nextPage.statusCode).toBe(200);
      const page = nextPage.json().corruptionEvidence;
      expect(page.sampledAssetCount).toBeLessThanOrEqual(250);
      expect(page.findings.length).toBeLessThanOrEqual(50);
      for (const finding of page.findings as { assetId: string }[]) {
        expect(seen.has(finding.assetId)).toBe(false);
        seen.add(finding.assetId);
      }
      cursor = page.nextCursor;
    }
    expect(seen.size).toBe(251);
    expect(JSON.stringify(evidence)).not.toContain(tmp);
  });

  it("pages past ordinary metadata to reach later full-decode corruption evidence", async () => {
    const db = dbCtx.handle.db;
    const movieRoot = runtime.workbench
      .roots()
      .find((root) => root.kind === "library" && root.domain === "movie")!;
    const corruptPath = path.join(movieRoot.path, "late-corruption-fixture.mkv");
    mkdirSync(movieRoot.path, { recursive: true });
    writeFileSync(corruptPath, "late corrupt fixture bytes");
    const captured = await captureDurableMediaIntegrityEvidence(corruptPath, {
      hasAudio: false,
      corruptionRunner: async () => ({ ok: false, failureKind: "decode_frame_errors", contentProtection: "clear", diagnostics: ["private fixture diagnostic"] }),
      toolVersionRunner: async () => "ffmpeg fixture decoder",
    });
    if (captured.status !== "captured") throw new Error("fixture source changed while capturing");

    const timestamp = nowIso();
    const ordinaryRows = Array.from({ length: 250 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
      path: path.join(tmp, `ordinary-${index}.mkv`),
      size_bytes: 10,
      mtime: null,
      media_info: JSON.stringify({ codec: "ordinary fixture metadata" }),
      discovered_at: timestamp,
      verified_at: null,
      missing_since: null,
      created_at: timestamp,
      updated_at: timestamp,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    }));
    const corruptId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    integrityFixtureAssetIds.push(...ordinaryRows.map((row) => row.id), corruptId);
    await db.insertInto("file_assets").values(ordinaryRows).execute();
    await db
      .insertInto("file_assets")
      .values({
        ...ordinaryRows[0]!,
        id: corruptId,
        path: corruptPath,
        media_info: JSON.stringify({ integrity: captured.record }),
      })
      .execute();

    const first = await app.inject({
      method: "GET",
      url: "/api/v1/library/integrity/report",
      headers: { cookie },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().corruptionEvidence).toMatchObject({
      sampledAssetCount: 250,
      findingCount: 0,
      sampleTruncated: true,
    });
    const cursor = first.json().corruptionEvidence.nextCursor as string;
    expect(cursor).toMatch(/^[0-9a-f-]{36}$/);

    const second = await app.inject({
      method: "GET",
      url: `/api/v1/library/integrity/report?corruptionAfterAssetId=${cursor}`,
      headers: { cookie },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().corruptionEvidence).toMatchObject({
      findingCount: 1,
      reviewableCount: 1,
      sampleTruncated: false,
      nextCursor: null,
      findings: [expect.objectContaining({ assetId: corruptId, status: "reviewable" })],
    });
    expect(JSON.stringify(second.json())).not.toContain(movieRoot.path);

    const invalid = await app.inject({
      method: "GET",
      url: "/api/v1/library/integrity/report?corruptionAfterAssetId=not-a-uuid",
      headers: { cookie },
    });
    expect(invalid.statusCode).toBe(400);
  });
});

describe("subtitle studio", () => {
  it("keeps subtitle profile edits and clones centrally denied under Observe", async () => {
    const body = {
      name: "Guarded subtitle fixture",
      requirements: [{ language: "en", cutoffScore: 70 }],
    };
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/profiles",
      headers: { cookie },
      payload: body,
    });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/subtitles/profiles",
      headers: { cookie },
    });
    const profile = listed.json().profiles.find((row: { id: string }) => row.id === id);
    expect(profile.revision).toMatch(/^[a-f0-9]{64}$/);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: "/api/v1/operations/observe",
          headers: { cookie },
          payload: { enabled: true },
        })
      ).statusCode
    ).toBe(200);
    try {
      for (const request of [
        {
          method: "PUT" as const,
          url: `/api/v1/subtitles/profiles/${id}`,
          payload: { ...body, name: "Denied edit", expectedRevision: profile.revision },
        },
        {
          method: "POST" as const,
          url: `/api/v1/subtitles/profiles/${id}/clone`,
          payload: { name: "Denied clone", expectedRevision: profile.revision },
        },
      ])
        expect((await app.inject({ ...request, headers: { cookie } })).statusCode).toBe(503);
      const after = await app.inject({
        method: "GET",
        url: "/api/v1/subtitles/profiles",
        headers: { cookie },
      });
      expect(after.json().profiles.find((row: { id: string }) => row.id === id)).toEqual(profile);
      expect(
        after.json().profiles.some((row: { name: string }) => row.name === "Denied clone")
      ).toBe(false);
    } finally {
      await app.inject({
        method: "PUT",
        url: "/api/v1/operations/observe",
        headers: { cookie },
        payload: { enabled: false },
      });
    }
  });

  it("computes WANTED with zero available providers when an enabled legacy provider cannot load", async () => {
    const create = await app.inject({
      method: "POST",
      url: "/api/v1/subtitles/profiles",
      headers: { cookie },
      payload: {
        name: "English",
        requirements: [{ language: "en", forced: "no", hearingImpaired: "no", cutoffScore: 70 }],
      },
    });
    expect(create.statusCode).toBe(201);

    // a media file with analyzed media_info and NO subtitles → wanted
    const movies = new MovieRepository(dbCtx.handle.db);
    await movies.create({ title: "Subtitle Target", year: 2023, monitored: true });
    await dbCtx.handle.db
      .insertInto("file_assets")
      .values({
        id: randomUUID(),
        path: "/library/Subtitle Target (2023)/movie.mkv",
        size_bytes: 100,
        mtime: null,
        media_info: JSON.stringify({
          audio: [{ codec: "aac", channels: 2, language: "ja" }],
          subtitles: [],
        }),
        discovered_at: nowIso(),
        verified_at: null,
        missing_since: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();

    const providerId = randomUUID();
    const db = dbCtx.handle.db;
    await db.insertInto("subtitle_providers").values({
      id: providerId, kind: "removed-legacy-provider", name: "Legacy provider", enabled: 1,
      priority: 10, settings: "{}", created_at: nowIso(),
    }).execute();
    try {
      const jobId = await runtime.engine.enqueue("subtitles.sweep", null, {});
      await runtime.engine.start();
      for (let i = 0; i < 100; i++) {
        const job = await runtime.engine.get(jobId);
        if (job?.status === "succeeded" || job?.status === "failed") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");

      const wanted = await app.inject({
        method: "GET",
        url: "/api/v1/subtitles/wanted",
        headers: { cookie },
      });
      expect(wanted.json().wantedTotal).toBeGreaterThanOrEqual(1);
      expect(wanted.json().providersConfigured).toBe(0);
      expect(wanted.json().wanted[0].reason).toContain("no en subtitle");
    } finally {
      await db.deleteFrom("subtitle_providers").where("id", "=", providerId).execute();
    }
  });

  it("re-verify (adversarial): the sweep takes never-searched files first (newest first), then the oldest searches — no file starves and the order survives a restart", async () => {
    // Seed 450 sweepable files (> the 200 batch) with staggered creation times. The old cursor
    // walked random UUID order, so a new import in a big library waited weeks for its turn.
    const db = dbCtx.handle.db;
    const N = 450;
    const base = Date.now() - 10 * 24 * 60 * 60 * 1000;
    const fileRow = (id: string, createdAt: string) => ({
      id,
      path: `/library/${id}/movie.mkv`,
      size_bytes: 100,
      mtime: null,
      media_info: JSON.stringify({
        audio: [{ codec: "aac", channels: 2, language: "ja" }],
        subtitles: [],
      }),
      discovered_at: createdAt,
      verified_at: null,
      missing_since: null,
      created_at: createdAt,
      updated_at: createdAt,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    });
    const rows = Array.from({ length: N }, (_, i) =>
      fileRow(`subrot-${String(i).padStart(4, "0")}`, new Date(base + i * 60_000).toISOString())
    );
    for (let i = 0; i < rows.length; i += 150)
      await db.insertInto("file_assets").values(rows.slice(i, i + 150)).execute();
    const rotIds = rows.map((row) => row.id);

    const states = async () =>
      new Map(
        (await db.selectFrom("subtitle_search_state").select(["file_asset_id", "last_searched_at"]).execute())
          .map((row) => [row.file_asset_id, row.last_searched_at])
      );
    const runSweep = async () => {
      const jobId = await runtime.engine.enqueue("subtitles.sweep", null, {});
      // 200 evaluations per sweep: bounded by time, not by a poll count, on a loaded machine
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        const job = await runtime.engine.get(jobId);
        if (job?.status === "succeeded" || job?.status === "failed") break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");
    };
    const searchedIn = (before: Map<string, string>, after: Map<string, string>) =>
      [...after].filter(([id, at]) => before.get(id) !== at).map(([id]) => id);

    // sweep 1 → only never-searched files, the newest of them first
    const before1 = await states();
    await runSweep();
    const after1 = await states();
    const sweep1 = searchedIn(before1, after1);
    expect(sweep1).toHaveLength(200);
    expect(sweep1.filter((id) => before1.has(id))).toEqual([]);
    const rotInSweep1 = sweep1.filter((id) => id.startsWith("subrot-")).sort();
    expect(rotInSweep1.length).toBeGreaterThan(150);
    expect(rotInSweep1).toEqual(rotIds.slice(N - rotInSweep1.length));

    // a fresh import arrives: the very next sweep evaluates it, not when a cursor reaches it
    const fresh = fileRow("subrot-fresh", new Date().toISOString());
    await db.insertInto("file_assets").values(fresh).execute();
    await runSweep();
    const after2 = await states();
    const sweep2 = searchedIn(after1, after2);
    expect(sweep2).toContain("subrot-fresh");
    expect(sweep2.filter((id) => after1.has(id))).toEqual([]);

    // sweep 3 → the last never-searched files, then the oldest searches: nothing starves
    await runSweep();
    const after3 = await states();
    expect(rotIds.every((id) => after3.has(id))).toBe(true);

    // "restart": the order lives only in subtitle_search_state. Sweep 4 re-evaluates exactly the
    // files whose last search is oldest.
    const sweepable = await db
      .selectFrom("file_assets")
      .select("id")
      .where("missing_since", "is", null)
      .where("media_info", "is not", null)
      .execute();
    expect(sweepable.every((row) => after3.has(row.id))).toBe(true);
    const expected4 = sweepable
      .map((row) => ({ id: row.id, at: after3.get(row.id)! }))
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, 200)
      .map((row) => row.id)
      .sort();
    await runSweep();
    const after4 = await states();
    expect(searchedIn(after3, after4).sort()).toEqual(expected4);

    // the Wanted report is a query over every evaluated file, not the last batch's sample
    const wanted = await app.inject({
      method: "GET",
      url: "/api/v1/subtitles/wanted?limit=10",
      headers: { cookie },
    });
    expect(wanted.statusCode).toBe(200);
    expect(wanted.json().wantedTotal).toBeGreaterThanOrEqual(N + 1);
    expect(wanted.json().wantedFiles).toBeGreaterThanOrEqual(N + 1);
    expect(wanted.json().wanted).toHaveLength(10);
    expect(wanted.json().wanted[0].reason).toContain("no en subtitle");
    const lastSweep = JSON.parse(
      (await db.selectFrom("app_settings").select("value").where("key", "=", "subtitles.lastSweep").executeTakeFirstOrThrow()).value
    ) as { wantedTotal: number; filesChecked: number };
    expect(lastSweep.filesChecked).toBe(200);
    expect(lastSweep.wantedTotal).toBe(wanted.json().wantedTotal);

    // a file that leaves the library leaves the report with it
    await db.deleteFrom("file_assets").where("id", "=", "subrot-fresh").execute();
    expect(
      await db.selectFrom("subtitle_wanted").select("file_asset_id").where("file_asset_id", "=", "subrot-fresh").execute()
    ).toEqual([]);
  }, 300_000);
});

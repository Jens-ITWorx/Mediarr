import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  FileAssetRepository,
  IdentityRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import {
  ensureDefaultRepresentations,
  SERVARR_HD_UHD_PROFILE,
} from "./services/representations.js";
import { activateSeriesRepresentation } from "./services/compatRepresentation.js";
import { qualityProfileDtos } from "./services/compat.js";

type TestDialect = Awaited<ReturnType<typeof testDialects>>[number];

async function withCompatFixture(
  dialect: TestDialect,
  run: (fixture: Awaited<ReturnType<typeof createCompatFixture>>) => Promise<void>
): Promise<void> {
  const fixture = await createCompatFixture(dialect);
  try {
    await run(fixture);
  } finally {
    await fixture.app.close();
    await fixture.runtime.stop();
    await fixture.ctx.cleanup();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
}

async function createCompatFixture(dialect: TestDialect) {
  const ctx = await dialect.create();
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-series-policy-contract-"));
  const roots = { movie: path.join(dir, "movies"), series: path.join(dir, "series") };
  mkdirSync(roots.series);
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, libraryRoots: roots });
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "error",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-dist"),
    });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const cookie = setup.cookies.find((entry) => entry.name === "mediarr_session")?.value;
    expect(cookie).toBeTruthy();
    const headers = { cookie: `mediarr_session=${cookie}` };
    const db = ctx.handle.db;
    await ensureDefaultPolicies(db);
    await ensureDefaultRepresentations(db, roots);
    const profile = (await new RepresentationProfileRepository(db).list("series")).find(
      (entry) => entry.name === SERVARR_HD_UHD_PROFILE
    );
    expect(profile).toBeTruthy();
    const token = await app.inject({
      method: "POST",
      url: "/api/v1/tokens",
      headers,
      payload: { name: "policy-contract", scopes: ["compat:sonarr"] },
    });
    expect(token.statusCode, token.body).toBe(201);
    return {
      ctx,
      dir,
      roots,
      runtime,
      app,
      db,
      headers,
      apiKey: token.json().token as string,
      profile: profile!,
    };
  } catch (error) {
    await app?.close();
    await runtime.stop();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

type CompatFixture = Awaited<ReturnType<typeof createCompatFixture>>;

async function createSecondQualityProfile(db: CompatFixture["db"]): Promise<{
  profileId: string;
  compatId: number;
  previousProfileId: string;
}> {
  const previous = await db
    .selectFrom("quality_profiles")
    .selectAll()
    .orderBy("created_at")
    .executeTakeFirstOrThrow();
  const profileId = randomUUID();
  const createdAt = "2099-01-01T00:00:00.000Z";
  await db
    .insertInto("quality_profiles")
    .values({
      ...previous,
      id: profileId,
      name: "Sonarr requested quality profile",
      created_at: createdAt,
      updated_at: createdAt,
    })
    .execute();
  const compatProfile = (await qualityProfileDtos(db)).find(
    (entry) => entry.name === "Sonarr requested quality profile"
  );
  expect(compatProfile).toBeTruthy();
  expect(Number.isSafeInteger(compatProfile!.id)).toBe(true);
  expect(compatProfile!.id).toBeGreaterThan(0);
  return { profileId, compatId: compatProfile!.id, previousProfileId: previous.id };
}

async function createNativeSeries(
  fixture: CompatFixture,
  tvdbId: number,
  assigned = true
): Promise<string> {
  const added = await fixture.app.inject({
    method: "POST",
    url: "/api/v1/series",
    headers: fixture.headers,
    payload: {
      title: `Native policy fixture ${tvdbId}`,
      ...(assigned
        ? {
            representationProfileId: fixture.profile.id,
            expectedRepresentationProfileUpdatedAt: fixture.profile.updatedAt,
          }
        : {}),
      seriesType: "anime",
      monitorMode: "future",
      episodes: [{ season: 1, episode: 1 }],
    },
  });
  expect(added.statusCode, added.body).toBe(201);
  const identityId = added.json().id as string;
  await new IdentityRepository(fixture.db).setExternalAlias(identityId, {
    provider: "tvdb",
    namespace: "series",
    value: String(tvdbId),
  });
  return identityId;
}

async function replayCompatSeries(fixture: CompatFixture, body: Record<string, unknown>) {
  return await fixture.app.inject({
    method: "POST",
    url: "/compat/sonarr/api/v3/series",
    headers: { "x-api-key": fixture.apiKey },
    payload: body,
  });
}

async function policyMutationSnapshot(db: CompatFixture["db"]) {
  return {
    identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
    aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
    series: await db.selectFrom("series").selectAll().orderBy("identity_id").execute(),
    seasons: await db.selectFrom("seasons").selectAll().orderBy("id").execute(),
    episodes: await db.selectFrom("episodes").selectAll().orderBy("identity_id").execute(),
  };
}

for (const dialect of await testDialects()) {
  describe(`Sonarr Series policy preservation [${dialect.name}]`, () => {
    it("keeps assigned season negatives scoped to the requesting persona", async () => {
      await withCompatFixture(dialect, async (fixture) => {
        const id = await createNativeSeries(fixture, 871004);
        await activateSeriesRepresentation(fixture.db, id, { slotKey: "1080p", label: "HD" });
        await activateSeriesRepresentation(fixture.db, id, { slotKey: "2160p", label: "UHD" });
        const episodesBefore = await fixture.db
          .selectFrom("episodes")
          .selectAll()
          .where("series_identity_id", "=", id)
          .execute();
        const response = await replayCompatSeries(fixture, {
          title: "Must not replace native title",
          tvdbId: 871004,
          seasons: [{ seasonNumber: 1, monitored: false }],
        });
        expect(response.statusCode, response.body).toBe(201);
        expect(
          (
            await fixture.db
              .selectFrom("seasons")
              .select("monitored")
              .where("series_identity_id", "=", id)
              .where("season_number", "=", 1)
              .executeTakeFirstOrThrow()
          ).monitored
        ).toBe(1);
        expect(
          await fixture.db
            .selectFrom("episodes")
            .selectAll()
            .where("series_identity_id", "=", id)
            .execute()
        ).toEqual(episodesBefore);
        expect(
          await fixture.db
            .selectFrom("series_slot_season_monitor_intents")
            .select(["slot_key", "monitored"])
            .where("series_identity_id", "=", id)
            .where("season_number", "=", 1)
            .execute()
        ).toEqual([{ slot_key: "1080p", monitored: 0 }]);
        const rows = await fixture.db
          .selectFrom("episode_representations")
          .innerJoin(
            "episodes",
            "episodes.identity_id",
            "episode_representations.episode_identity_id"
          )
          .select(["slot_key", "episode_representations.monitored"])
          .where("series_identity_id", "=", id)
          .orderBy("slot_key")
          .execute();
        expect(rows).toEqual([
          { slot_key: "1080p", monitored: 0 },
          { slot_key: "2160p", monitored: 1 },
        ]);
      });
    });
    it("preserves native future/anime options and actual policy context through Sonarr replay", async () => {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-series-policy-"));
      const roots = { movie: path.join(dir, "movies"), series: path.join(dir, "series") };
      mkdirSync(roots.series);
      const runtime = createRuntime(ctx.handle.db, { dataDir: dir, libraryRoots: roots });
      const app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-dist"),
      });
      try {
        await app.ready();
        const setup = await app.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "admin", password: "correct-horse-battery" },
        });
        const headers = {
          cookie: `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`,
        };
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        await ensureDefaultRepresentations(db, roots);
        const profile = (await new RepresentationProfileRepository(db).list("series")).find(
          (entry) => entry.name === SERVARR_HD_UHD_PROFILE
        )!;
        const added = await app.inject({
          method: "POST",
          url: "/api/v1/series",
          headers,
          payload: {
            title: "Native anime fixture",
            tmdbId: "870001",
            representationProfileId: profile.id,
            expectedRepresentationProfileUpdatedAt: profile.updatedAt,
            seriesType: "anime",
            monitorMode: "future",
            episodes: [{ season: 1, episode: 1 }],
          },
        });
        expect(added.statusCode, added.body).toBe(201);
        const id = added.json().id as string;
        await new IdentityRepository(db).setExternalAlias(id, {
          provider: "tvdb",
          namespace: "series",
          value: "870001",
        });
        const rawPolicy =
          '{ "seriesType": "anime", "monitorMode": "future", "kept": {"source":"fixture"} }';
        await db
          .updateTable("series")
          .set({ monitor_policy: rawPolicy })
          .where("identity_id", "=", id)
          .execute();
        await activateSeriesRepresentation(db, id, { slotKey: "1080p", label: "HD" });
        const episode = await db
          .selectFrom("episodes")
          .select("identity_id")
          .where("series_identity_id", "=", id)
          .executeTakeFirstOrThrow();
        const representation = await db
          .selectFrom("episode_representations")
          .selectAll()
          .where("episode_identity_id", "=", episode.identity_id)
          .where("slot_key", "=", "1080p")
          .executeTakeFirstOrThrow();
        const mediaPath = path.join(roots.series, "synthetic.mkv");
        const bytes = Buffer.from("synthetic kept Series policy bytes");
        writeFileSync(mediaPath, bytes);
        const asset = await new FileAssetRepository(db).upsertByPath({
          path: mediaPath,
          sizeBytes: bytes.length,
        });
        await new EpisodeRepresentationRepository(db).attachFile(representation.id, asset.id);
        await runtime.ownership.ingestLibraryFile(asset.id, mediaPath);
        // Distinct from wall-clock replay time, so unconditional timestamp writes cannot
        // pass merely because setup and replay happen in the same millisecond.
        await db
          .updateTable("episode_representations")
          .set({ updated_at: "2000-01-01T00:00:00.000Z" })
          .where("id", "=", representation.id)
          .execute();
        const restrictions = new ReleaseRestrictionRepository(db);
        const rule = await restrictions.create({
          name: "Anime requires Dutch",
          enabled: true,
          mode: "require",
          scope: { type: "domain", id: "anime" },
          alternatives: [{ type: "phrase", value: "Dutch" }],
          preferenceScore: 0,
        });
        const quality = await db
          .selectFrom("quality_profiles")
          .select("id")
          .executeTakeFirstOrThrow();
        const effective = () =>
          restrictions.effective(
            { domain: "series", resourceRef: `episode:${episode.identity_id}` },
            quality.id
          );
        expect((await effective()).rules.map((entry) => entry.id)).toContain(rule.id);
        const inventory = async () => ({
          episodes: await db.selectFrom("episodes").selectAll().execute(),
          seasons: await db.selectFrom("seasons").selectAll().execute(),
          reps: await db.selectFrom("episode_representations").selectAll().execute(),
          maps: await db.selectFrom("episode_representation_files").selectAll().execute(),
          assets: await db.selectFrom("file_assets").selectAll().execute(),
          owners: await db.selectFrom("ownership_claims").selectAll().execute(),
          jobs: await db.selectFrom("jobs").selectAll().execute(),
        });
        const baseline = await inventory();
        const token = await app.inject({
          method: "POST",
          url: "/api/v1/tokens",
          headers,
          payload: { name: "policy-fixture", scopes: ["compat:sonarr"] },
        });
        expect(token.statusCode, token.body).toBe(201);
        const request = await app.inject({
          method: "POST",
          url: "/compat/sonarr/api/v3/series",
          headers: { "x-api-key": token.json().token },
          payload: {
            title: "Must not replace native title",
            tvdbId: 870001,
            qualityProfileId: (await qualityProfileDtos(db))[0]!.id,
          },
        });
        expect(request.statusCode, request.body).toBe(201);
        const current = await db
          .selectFrom("series")
          .selectAll()
          .where("identity_id", "=", id)
          .executeTakeFirstOrThrow();
        expect(current.monitor_policy).toBe(rawPolicy);
        expect(current.representation_profile_id).toBe(profile.id);
        expect(current.title).toBe("Native anime fixture");
        expect((await effective()).rules.map((entry) => entry.id)).toContain(rule.id);
        expect(await inventory()).toEqual(baseline);
        expect(readFileSync(mediaPath)).toEqual(bytes);
      } finally {
        await app.close();
        await runtime.stop();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("rejects invalid or unmapped quality IDs before creating identities or seasons", async () => {
      await withCompatFixture(dialect, async (fixture) => {
        const actual = await fixture.db
          .selectFrom("quality_profiles")
          .selectAll()
          .executeTakeFirstOrThrow();
        const compat = (await qualityProfileDtos(fixture.db)).find(
          (entry) => entry.name === actual.name
        );
        expect(compat).toBeTruthy();
        expect(Number.isSafeInteger(compat!.id)).toBe(true);
        expect(compat!.id).toBeGreaterThan(0);

        const existingTvdbId = 871001;
        const existingId = await createNativeSeries(fixture, existingTvdbId);
        const before = await policyMutationSnapshot(fixture.db);
        const invalidIds: unknown[] = [
          0,
          -1,
          1.5,
          Number.MAX_SAFE_INTEGER + 1,
          987654321,
          String(compat!.id),
        ];
        for (const [index, qualityProfileId] of invalidIds.entries()) {
          const response = await replayCompatSeries(fixture, {
            title: `Rejected quality profile ${index}`,
            tvdbId: 872000 + index,
            qualityProfileId,
            seasons: [{ seasonNumber: 1, monitored: true }],
          });
          expect(response.statusCode, `${String(qualityProfileId)}: ${response.body}`).toBe(400);
          expect(await policyMutationSnapshot(fixture.db)).toEqual(before);
        }

        const existingSeason = await fixture.db
          .selectFrom("seasons")
          .selectAll()
          .where("series_identity_id", "=", existingId)
          .where("season_number", "=", 1)
          .executeTakeFirstOrThrow();
        expect(existingSeason.monitored).toBe(1);
        const unknownMappedId = await replayCompatSeries(fixture, {
          title: "Must not edit the existing season",
          tvdbId: existingTvdbId,
          qualityProfileId: 987654321,
          seasons: [{ seasonNumber: 1, monitored: false }],
        });
        expect(unknownMappedId.statusCode, unknownMappedId.body).toBe(400);
        expect(await policyMutationSnapshot(fixture.db)).toEqual(before);

        const stale = await createSecondQualityProfile(fixture.db);
        await fixture.db.deleteFrom("quality_profiles").where("id", "=", stale.profileId).execute();
        const afterDeletion = await policyMutationSnapshot(fixture.db);
        const staleMapping = await replayCompatSeries(fixture, {
          title: "Must not trust a stale numeric mapping",
          tvdbId: 872100,
          qualityProfileId: stale.compatId,
          seasons: [{ seasonNumber: 1, monitored: true }],
        });
        expect(staleMapping.statusCode, staleMapping.body).toBe(400);
        expect(await policyMutationSnapshot(fixture.db)).toEqual(afterDeletion);
      });
    });

    it("refuses malformed and unknown stored policies before season edits, but permits a valid edit", async () => {
      await withCompatFixture(dialect, async (fixture) => {
        const tvdbId = 871002;
        const identityId = await createNativeSeries(fixture, tvdbId, false);
        expect(
          (
            await fixture.db
              .selectFrom("series")
              .select("representation_profile_id")
              .where("identity_id", "=", identityId)
              .executeTakeFirstOrThrow()
          ).representation_profile_id
        ).toBeNull();
        const quality = (await qualityProfileDtos(fixture.db))[0]!;
        const rejectedPolicies = [
          "42",
          "null",
          '"anime"',
          "[]",
          "{not valid JSON",
          '{"seriesType":"limited"}',
          '{"seriesType":null}',
          '{"monitorMode":"unrecognized"}',
          '{"monitorMode":[]}',
          "legacy-quality-profile-that-is-not-present",
        ];

        for (const monitorPolicy of rejectedPolicies) {
          await fixture.db
            .updateTable("series")
            .set({ monitor_policy: monitorPolicy })
            .where("identity_id", "=", identityId)
            .execute();
          await fixture.db
            .updateTable("seasons")
            .set({ monitored: 1 })
            .where("series_identity_id", "=", identityId)
            .where("season_number", "=", 1)
            .execute();
          const before = await policyMutationSnapshot(fixture.db);
          const response = await replayCompatSeries(fixture, {
            title: "Must not replace native title",
            tvdbId,
            qualityProfileId: quality.id,
            seasons: [{ seasonNumber: 1, monitored: false }],
          });
          expect(response.statusCode, `${monitorPolicy}: ${response.body}`).toBe(409);
          expect(await policyMutationSnapshot(fixture.db)).toEqual(before);
        }

        const validRawPolicy =
          '{ "seriesType": "anime", "monitorMode": "future", "futureOption": {"kept":true} }';
        await fixture.db
          .updateTable("series")
          .set({ monitor_policy: validRawPolicy })
          .where("identity_id", "=", identityId)
          .execute();
        const permittedEdit = await replayCompatSeries(fixture, {
          title: "Must not replace native title",
          tvdbId,
          qualityProfileId: quality.id,
          seasons: [{ seasonNumber: 1, monitored: false }],
        });
        expect(permittedEdit.statusCode, permittedEdit.body).toBe(201);
        const current = await fixture.db
          .selectFrom("series")
          .selectAll()
          .where("identity_id", "=", identityId)
          .executeTakeFirstOrThrow();
        const season = await fixture.db
          .selectFrom("seasons")
          .selectAll()
          .where("series_identity_id", "=", identityId)
          .where("season_number", "=", 1)
          .executeTakeFirstOrThrow();
        expect(current.monitor_policy).toBe(validRawPolicy);
        expect(current.title).toBe("Native policy fixture 871002");
        expect(season.monitored).toBe(0);
      });
    });

    it("updates null and known legacy profile IDs without guessing policy options", async () => {
      await withCompatFixture(dialect, async (fixture) => {
        const requested = await createSecondQualityProfile(fixture.db);
        const requestedRow = await fixture.db
          .selectFrom("quality_profiles")
          .select("id")
          .where("id", "=", requested.profileId)
          .executeTakeFirst();
        expect(requestedRow?.id).toBe(requested.profileId);

        const tvdbId = 871003;
        const identityId = await createNativeSeries(fixture, tvdbId, false);
        expect(
          (
            await fixture.db
              .selectFrom("series")
              .select("representation_profile_id")
              .where("identity_id", "=", identityId)
              .executeTakeFirstOrThrow()
          ).representation_profile_id
        ).toBeNull();
        await fixture.db
          .updateTable("series")
          .set({ monitor_policy: null })
          .where("identity_id", "=", identityId)
          .execute();
        const nullPolicyReplay = await replayCompatSeries(fixture, {
          title: "Must not replace native title",
          tvdbId,
          qualityProfileId: requested.compatId,
          seasons: [{ seasonNumber: 1, monitored: false }],
        });
        expect(nullPolicyReplay.statusCode, nullPolicyReplay.body).toBe(201);
        let current = await fixture.db
          .selectFrom("series")
          .selectAll()
          .where("identity_id", "=", identityId)
          .executeTakeFirstOrThrow();
        expect(current.monitor_policy).toBe(requested.profileId);
        let season = await fixture.db
          .selectFrom("seasons")
          .selectAll()
          .where("series_identity_id", "=", identityId)
          .where("season_number", "=", 1)
          .executeTakeFirstOrThrow();
        expect(season.monitored).toBe(0);

        await fixture.db
          .updateTable("series")
          .set({ monitor_policy: requested.previousProfileId })
          .where("identity_id", "=", identityId)
          .execute();
        const legacyPolicyReplay = await replayCompatSeries(fixture, {
          title: "Must not replace native title",
          tvdbId,
          qualityProfileId: requested.compatId,
          seasons: [],
        });
        expect(legacyPolicyReplay.statusCode, legacyPolicyReplay.body).toBe(201);
        current = await fixture.db
          .selectFrom("series")
          .selectAll()
          .where("identity_id", "=", identityId)
          .executeTakeFirstOrThrow();
        expect(current.monitor_policy).toBe(requested.profileId);
        expect(current.monitor_policy).not.toContain("seriesType");
        season = await fixture.db
          .selectFrom("seasons")
          .selectAll()
          .where("series_identity_id", "=", identityId)
          .where("season_number", "=", 1)
          .executeTakeFirstOrThrow();
        expect(season.monitored).toBe(0);
      });
    });
  });
}

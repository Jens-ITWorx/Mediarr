import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { RepresentationProfileRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";

for (const dialect of await testDialects())
  describe(`Add commits chosen policy before jobs [${dialect.name}]`, () => {
    it.each([
      { domain: "movie" as const, failSync: false },
      { domain: "series" as const, failSync: false },
      { domain: "series" as const, failSync: true },
    ])(
      "commits $domain assignment before enqueue (sync admission fails: $failSync)",
      async ({ domain, failSync }) => {
        const ctx = await dialect.create();
        const dir = mkdtempSync(path.join(tmpdir(), "mediarr-add-policy-core-"));
        const config = loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        });
        const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
        const app = await buildApp({
          config,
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
          const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
          await ensureDefaultPolicies(ctx.handle.db);
          const sourceQuality = await ctx.handle.db
            .selectFrom("quality_profiles")
            .selectAll()
            .orderBy("created_at")
            .executeTakeFirstOrThrow();
          const selectedQualityId = randomUUID();
          await ctx.handle.db
            .insertInto("quality_profiles")
            .values({
              ...sourceQuality,
              id: selectedQualityId,
              name: "Explicit Add selected quality",
            })
            .execute();
          const profiles = new RepresentationProfileRepository(ctx.handle.db);
          const id = await profiles.create({
            name: "HD fixture",
            domain,
            slots: [
              {
                key: "hd",
                label: "HD",
                qualityProfileId: selectedQualityId,
                rootFolderId: null,
                clientTag: null,
                required: true,
              },
            ],
          });
          let profile = (await profiles.get(id))!;
          const endpoint = `/api/v1/${domain === "movie" ? "movies" : "series"}`;
          const post = (payload: Record<string, unknown>) =>
            app.inject({ method: "POST", url: endpoint, headers: { cookie }, payload });
          const counts = async () => ({
            identities: (await ctx.handle.db.selectFrom("media_identities").select("id").execute())
              .length,
            aliases: (await ctx.handle.db.selectFrom("external_aliases").select("id").execute())
              .length,
            jobs: (await ctx.handle.db.selectFrom("jobs").select("id").execute()).length,
          });
          const baseline = await counts();
          const otherDomain = await profiles.create({
            name: "Other domain fixture",
            domain: domain === "movie" ? "series" : "movie",
            slots: profile.slots,
          });
          const other = (await profiles.get(otherDomain))!;
          const invalidCases = [
            { representationProfileId: id },
            {
              representationProfileId: "b7b2fe09-0332-4895-91e0-ff20c1a61341",
              expectedRepresentationProfileUpdatedAt: profile.updatedAt,
            },
            {
              representationProfileId: other.id,
              expectedRepresentationProfileUpdatedAt: other.updatedAt,
            },
          ];
          for (const selection of invalidCases) {
            const invalid = await post({
              title: "Must not create",
              tmdbId: "999998",
              ...selection,
            });
            expect(invalid.statusCode).toBe(400);
            expect(await counts()).toEqual(baseline);
          }
          // A broken reference and malformed inherited default must fail before any identity/job.
          await profiles.update(id, {
            slots: profile.slots.map((slot) => ({
              ...slot,
              rootFolderId: "4d0656f5-5a30-4d3f-9e13-0b4d4f350317",
            })),
          });
          const broken = (await profiles.get(id))!;
          const brokenResponse = await post({
            title: "Broken root",
            tmdbId: "999998",
            representationProfileId: id,
            expectedRepresentationProfileUpdatedAt: broken.updatedAt,
          });
          expect(brokenResponse.statusCode).toBe(400);
          expect(await counts()).toEqual(baseline);
          await ctx.handle.db
            .updateTable("representation_profiles")
            .set({ slots: "{invalid-json", is_default: 1 })
            .where("id", "=", id)
            .execute();
          const brokenDefault = await post({ title: "Broken default", tmdbId: "999998" });
          expect(brokenDefault.statusCode).toBe(400);
          expect(await counts()).toEqual(baseline);
          await ctx.handle.db
            .updateTable("representation_profiles")
            .set({ slots: JSON.stringify(profile.slots), is_default: 0 })
            .where("id", "=", id)
            .execute();
          await profiles.update(id, { name: "Current setup" });
          const stale = await post({
            title: "Stale",
            tmdbId: "999998",
            representationProfileId: id,
            expectedRepresentationProfileUpdatedAt: profile.updatedAt,
          });
          expect(stale.statusCode).toBe(409);
          expect(await counts()).toEqual(baseline);
          profile = (await profiles.get(id))!;

          if (domain === "series" && !failSync) {
            const addEpisode = SeriesRepository.prototype.addEpisode;
            let addedEpisodes = 0;
            const failure = vi
              .spyOn(SeriesRepository.prototype, "addEpisode")
              .mockImplementation(async function (this: SeriesRepository, seriesId, episode) {
                if (++addedEpisodes === 2) throw new Error("fixture second episode insert failure");
                return addEpisode.call(this, seriesId, episode);
              });
            const partial = await post({
              title: "Rolled back",
              tmdbId: "999998",
              representationProfileId: id,
              expectedRepresentationProfileUpdatedAt: profile.updatedAt,
              episodes: [
                { season: 1, episode: 1 },
                { season: 1, episode: 2 },
              ],
            });
            expect(partial.statusCode).toBe(500);
            failure.mockRestore();
            expect(await counts()).toEqual(baseline);
            expect(await ctx.handle.db.selectFrom("seasons").select("id").execute()).toEqual([]);
            expect(
              await ctx.handle.db.selectFrom("episodes").select("identity_id").execute()
            ).toEqual([]);
          }
          const observations: { profileId: string | null; episodes: number; aliases: number }[] =
            [];
          const enqueue = runtime.engine.enqueueWithOutcome.bind(runtime.engine);
          vi.spyOn(runtime.engine, "enqueueWithOutcome").mockImplementation(async (...args) => {
            const ref = args[2]?.resourceRef;
            if (ref?.startsWith(`${domain}:`)) {
              const itemId = ref.slice(domain.length + 1);
              const row = await ctx.handle.db
                .selectFrom(domain === "movie" ? "movies" : "series")
                .select("representation_profile_id")
                .where("identity_id", "=", itemId)
                .executeTakeFirstOrThrow();
              const episodes = await ctx.handle.db
                .selectFrom("episodes")
                .select("identity_id")
                .where("series_identity_id", "=", itemId)
                .execute();
              const aliases = await ctx.handle.db
                .selectFrom("external_aliases")
                .select("id")
                .where("identity_id", "=", itemId)
                .execute();
              observations.push({
                profileId: row.representation_profile_id,
                episodes: episodes.length,
                aliases: aliases.length,
              });
            }
            if (failSync && args[0] === "series.sync-episodes")
              throw new Error("fixture admission failure");
            return enqueue(...args);
          });
          const result = await app.inject({
            method: "POST",
            url: `/api/v1/${domain === "movie" ? "movies" : "series"}`,
            headers: { cookie },
            payload: {
              title: "Policy fixture",
              tmdbId: "990991",
              representationProfileId: id,
              expectedRepresentationProfileUpdatedAt: profile.updatedAt,
              ...(domain === "series"
                ? { monitorMode: "all", episodes: [{ season: 1, episode: 1, title: "First" }] }
                : {}),
            },
          });
          expect(result.statusCode).toBe(201);
          if (failSync)
            expect(result.json()).toMatchObject({
              episodeSync: false,
              episodeSyncStatus: "failed",
            });
          expect(observations.length).toBeGreaterThan(0);
          expect(observations).toEqual(
            observations.map(() => ({
              profileId: id,
              episodes: domain === "series" ? 1 : 0,
              aliases: 1,
            }))
          );
          const reload = await app.inject({
            method: "GET",
            url: `/api/v1/${domain === "movie" ? "movies" : "series"}/${result.json<{ id: string }>().id}`,
            headers: { cookie },
          });
          expect(reload.json()).toMatchObject({ representationProfileId: id });
          const itemId = result.json<{ id: string }>().id;
          // Use the same canonical Lab context as manual acquisition, with no provider/media effect.
          const resourceRef =
            domain === "movie"
              ? `movie:${itemId}`
              : `episode:${
                  (
                    await ctx.handle.db
                      .selectFrom("episodes")
                      .select("identity_id")
                      .where("series_identity_id", "=", itemId)
                      .executeTakeFirstOrThrow()
                  ).identity_id
                }`;
          const rules = new ReleaseRestrictionRepository(ctx.handle.db);
          const rule = await rules.create({
            name: "Selected Add quality requires Dutch",
            enabled: true,
            mode: "require",
            scope: { type: "profile", id: selectedQualityId },
            alternatives: [{ type: "phrase", value: "Dutch" }],
            preferenceScore: 0,
          });
          const snapshots = await ctx.handle.db
            .selectFrom("decision_snapshots")
            .select("id")
            .execute();
          const labPayload = {
            resourceRef,
            representationTag: "hd",
            candidates: [
              {
                title:
                  domain === "movie"
                    ? "Policy.fixture.2026.1080p.WEB-DL-GRP"
                    : "Policy.fixture.S01E01.1080p.WEB-DL-GRP",
                protocol: "torrent",
                seeders: 10,
              },
            ],
          };
          const lab = await app.inject({
            method: "POST",
            url: "/api/v1/policy/release-lab",
            headers: { cookie },
            payload: labPayload,
          });
          expect(lab.statusCode).toBe(200);
          expect(lab.json().profile.id).toBe(selectedQualityId);
          expect(lab.json().evaluations[0].candidate.restrictionEvidence).toContainEqual(
            expect.objectContaining({ ruleId: rule.id, status: "missing" })
          );
          expect(lab.json().evaluations[0].candidate.accepted).toBe(false);
          const override = await app.inject({
            method: "POST",
            url: "/api/v1/policy/release-lab",
            headers: { cookie },
            payload: { ...labPayload, profileId: sourceQuality.id },
          });
          expect(override.statusCode).toBe(400);
          expect(
            await ctx.handle.db.selectFrom("decision_snapshots").select("id").execute()
          ).toEqual(snapshots);
          await rules.remove(rule.id, 1);
          const beforeDuplicate = await counts();
          const duplicate = await post({
            title: "Must not overwrite",
            tmdbId: "990991",
            representationProfileId: null,
          });
          expect(duplicate.statusCode).toBe(200);
          expect(duplicate.json()).toMatchObject({ id: itemId, existed: true });
          expect(await counts()).toEqual(beforeDuplicate);
          const current = await app.inject({
            method: "GET",
            url: `${endpoint}/${itemId}`,
            headers: { cookie },
          });
          expect(current.json()).toMatchObject({
            title: "Policy fixture",
            representationProfileId: id,
          });

          const raceBody = {
            title: "Concurrent fixture",
            tmdbId: "990992",
            representationProfileId: id,
            expectedRepresentationProfileUpdatedAt: profile.updatedAt,
            ...(domain === "series" ? { episodes: [{ season: 1, episode: 1 }] } : {}),
          };
          const raced = await Promise.all([post(raceBody), post(raceBody)]);
          expect(raced.map((r) => r.statusCode).sort()).toEqual([200, 201]);
          expect(raced[0]!.json<{ id: string }>().id).toBe(raced[1]!.json<{ id: string }>().id);
          expect(
            await ctx.handle.db
              .selectFrom("external_aliases")
              .select("id")
              .where("value", "=", "990992")
              .execute()
          ).toHaveLength(1);

          const assignmentUrl = `/api/v1/library/${domain}/${itemId}/representation-profile`;
          const put = (payload: Record<string, unknown>) =>
            app.inject({ method: "PUT", url: assignmentUrl, headers: { cookie }, payload });
          const wrongAssignment = await put({
            representationProfileId: other.id,
            expectedRepresentationProfileUpdatedAt: other.updatedAt,
            expectedCurrentRepresentationProfileId: id,
          });
          expect(wrongAssignment.statusCode).toBe(400);
          const staleAssignment = await put({
            representationProfileId: null,
            expectedCurrentRepresentationProfileId: null,
          });
          expect(staleAssignment.statusCode).toBe(409);
          expect(
            (
              await app.inject({ method: "GET", url: `${endpoint}/${itemId}`, headers: { cookie } })
            ).json()
          ).toMatchObject({ representationProfileId: id });
          const cleared = await put({
            representationProfileId: null,
            expectedCurrentRepresentationProfileId: id,
          });
          expect(cleared.statusCode).toBe(200);
          expect(
            (
              await app.inject({ method: "GET", url: `${endpoint}/${itemId}`, headers: { cookie } })
            ).json()
          ).toMatchObject({ representationProfileId: null });

          const beforeDenial = await counts();
          await ctx.handle.db
            .updateTable("users")
            .set({ role: "user" })
            .where("username", "=", "admin")
            .execute();
          expect((await post({ title: "Viewer forbidden" })).statusCode).toBe(403);
          expect(await counts()).toEqual(beforeDenial);
          await ctx.handle.db
            .updateTable("users")
            .set({ role: "admin" })
            .where("username", "=", "admin")
            .execute();
          const observe = await app.inject({
            method: "PUT",
            url: "/api/v1/operations/observe",
            headers: { cookie },
            payload: { enabled: true },
          });
          expect(observe.statusCode).toBe(200);
          expect((await post({ title: "Observe forbidden" })).statusCode).toBe(503);
          expect(
            (
              await put({
                representationProfileId: id,
                expectedCurrentRepresentationProfileId: null,
              })
            ).statusCode
          ).toBe(503);
          expect(await counts()).toEqual(beforeDenial);
        } finally {
          vi.restoreAllMocks();
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    );
  });

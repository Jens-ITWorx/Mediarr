import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { LIBRARY_TAG_LIMIT } from "@mediarr/contracts";
import { sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { createTag, renameTag, tagsFor } from "./services/compat.js";

for (const dialect of await testDialects()) {
  describe(`Add-time tags [${dialect.name}]`, () => {
    it("bounds the complete Add catalog and refuses corrupt snapshots without affecting legacy omission", async () => {
      const ctx = await dialect.create();
      const dir = mkdtempSync(path.join(tmpdir(), "mediarr-add-tags-boundary-"));
      const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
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
        expect(
          (await app.inject({ method: "GET", url: "/api/v1/library/tag-catalog" })).statusCode
        ).toBe(401);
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
        const rows = Array.from({ length: LIBRARY_TAG_LIMIT }, (_, index) => ({
          id: index + 1,
          label: `Scope ${index + 1}`,
        }));
        for (let offset = 0; offset < rows.length; offset += 500)
          await db
            .insertInto("compat_tags")
            .values(
              rows
                .slice(offset, offset + 500)
                .map((row) => ({ ...row, created_at: new Date().toISOString() }))
            )
            .execute();
        const get = () =>
          app.inject({ method: "GET", url: "/api/v1/library/tag-catalog", headers });
        const catalog = await get();
        expect(catalog.statusCode, catalog.body).toBe(200);
        expect(catalog.json().catalog).toEqual(rows);
        expect(catalog.json().catalogTruncated).toBe(false);
        const post = (payload: Record<string, unknown>) =>
          app.inject({ method: "POST", url: "/api/v1/movies", headers, payload });
        const body = {
          title: "Full supported selection",
          tagIds: rows.map((row) => row.id),
          expectedTagCatalogRevision: catalog.json().revision,
        };
        const added = await post(body);
        expect(added.statusCode, added.body).toBe(201);
        expect(await tagsFor(db, `movie:${added.json().id}`)).toEqual(rows.map((row) => row.id));
        const before = await db.selectFrom("media_identities").selectAll().orderBy("id").execute();
        const jobsBefore = await db.selectFrom("jobs").selectAll().orderBy("id").execute();
        for (const tagIds of [[...body.tagIds, 1], [-1], [1.5], [Number.MAX_SAFE_INTEGER + 1]]) {
          expect((await post({ ...body, tagIds })).statusCode).toBe(400);
          expect(
            await db.selectFrom("media_identities").selectAll().orderBy("id").execute()
          ).toEqual(before);
        }
        await db
          .insertInto("compat_tags")
          .values({
            id: LIBRARY_TAG_LIMIT + 1,
            label: "Overflow",
            created_at: new Date().toISOString(),
          })
          .execute();
        expect((await get()).statusCode).toBe(409);
        expect((await post({ ...body, tagIds: [] })).statusCode).toBe(409);
        await db
          .deleteFrom("compat_tags")
          .where("id", "=", LIBRARY_TAG_LIMIT + 1)
          .execute();
        await db.updateTable("compat_tags").set({ label: "   " }).where("id", "=", 1).execute();
        expect((await get()).statusCode).toBe(409);
        expect((await post({ ...body, tagIds: [] })).statusCode).toBe(409);
        expect(await db.selectFrom("media_identities").selectAll().orderBy("id").execute()).toEqual(
          before
        );
        expect(await db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(jobsBefore);
        expect(await tagsFor(db, `movie:${added.json().id}`)).toEqual(body.tagIds);
        const omitted = await post({ title: "Legacy omission remains allowed" });
        expect(omitted.statusCode, omitted.body).toBe(201);
        expect(omitted.json()).not.toHaveProperty("tagsApplied");
      } finally {
        await app.close();
        await runtime.stop();
        await ctx.cleanup();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each(["movie", "series"] as const)(
      "commits %s tags before jobs and rolls back every new item on tag rejection",
      async (domain) => {
        const ctx = await dialect.create();
        const dir = mkdtempSync(path.join(tmpdir(), "mediarr-add-tags-"));
        const runtime = createRuntime(ctx.handle.db, { dataDir: dir });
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
          const quality = await db
            .selectFrom("quality_profiles")
            .select("id")
            .executeTakeFirstOrThrow();
          const profiles = new RepresentationProfileRepository(db);
          const profileId = await profiles.create({
            name: "Tags fixture setup",
            domain,
            slots: [
              {
                key: "default",
                label: "Default",
                qualityProfileId: quality.id,
                rootFolderId: null,
                clientTag: null,
                required: true,
              },
            ],
          });
          const profile = (await profiles.get(profileId))!;
          const tag = await createTag(db, "Required acquisition scope");
          const other = await createTag(db, "Other acquisition scope");
          const restrictions = new ReleaseRestrictionRepository(db);
          const rule = await restrictions.create({
            name: "Add-time tags require Dutch",
            enabled: true,
            mode: "require",
            scope: { type: "tag", id: String(tag.id) },
            alternatives: [{ type: "phrase", value: "Dutch" }],
            preferenceScore: 0,
          });
          const catalogResponse = await app.inject({
            method: "GET",
            url: "/api/v1/library/tag-catalog",
            headers,
          });
          expect(catalogResponse.statusCode, catalogResponse.body).toBe(200);
          const catalog = catalogResponse.json();
          const body = {
            title: "Add tags fixture",
            tmdbId: "980001",
            representationProfileId: profileId,
            expectedRepresentationProfileUpdatedAt: profile.updatedAt,
            tagIds: [tag.id],
            expectedTagCatalogRevision: catalog.revision,
            ...(domain === "series"
              ? {
                  episodes: [
                    { season: 1, episode: 1 },
                    { season: 2, episode: 1 },
                  ],
                  monitorMode: "future",
                  seriesType: "anime",
                }
              : {}),
          };
          const endpoint = `/api/v1/${domain === "movie" ? "movies" : "series"}`;
          const post = (payload: Record<string, unknown>) =>
            app.inject({ method: "POST", url: endpoint, headers, payload });
          const graph = async () => ({
            identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
            movies: await db.selectFrom("movies").selectAll().execute(),
            editions: await db.selectFrom("movie_editions").selectAll().execute(),
            series: await db.selectFrom("series").selectAll().execute(),
            seasons: await db.selectFrom("seasons").selectAll().execute(),
            episodes: await db.selectFrom("episodes").selectAll().execute(),
            aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
            tags: await db
              .selectFrom("resource_tags")
              .selectAll()
              .orderBy("resource_ref")
              .orderBy("tag_id")
              .execute(),
            jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
          });
          const baseline = await graph();
          const enqueue = runtime.engine.enqueueWithOutcome.bind(runtime.engine);
          const observations: number[][] = [];
          const effectiveRuleIds: string[][] = [];
          const spy = vi
            .spyOn(runtime.engine, "enqueueWithOutcome")
            .mockImplementation(async (...args) => {
              if (args[2]?.resourceRef?.startsWith(`${domain}:`)) {
                observations.push(await tagsFor(db, args[2].resourceRef));
                effectiveRuleIds.push(
                  (
                    await restrictions.effective(
                      { domain, resourceRef: args[2].resourceRef },
                      quality.id
                    )
                  ).rules.map((entry) => entry.id)
                );
              }
              return enqueue(...args);
            });
          const invalid = await post({ ...body, tagIds: [999999] });
          expect(invalid.statusCode).toBe(400);
          expect(await graph()).toEqual(baseline);
          expect(spy).not.toHaveBeenCalled();
          const mismatchedPair = await post({ ...body, expectedTagCatalogRevision: undefined });
          expect(mismatchedPair.statusCode).toBe(400);
          expect(await graph()).toEqual(baseline);
          await renameTag(db, tag.id, "Newly renamed scope");
          const stale = await post(body);
          expect(stale.statusCode, stale.body).toBe(409);
          expect(await graph()).toEqual(baseline);
          expect(spy).not.toHaveBeenCalled();
          const currentCatalog = (
            await app.inject({ method: "GET", url: "/api/v1/library/tag-catalog", headers })
          ).json();
          const trigger =
            dialect.name === "sqlite"
              ? `CREATE TRIGGER add_tag_failure BEFORE INSERT ON resource_tags WHEN NEW.tag_id = ${tag.id} BEGIN SELECT RAISE(ABORT, 'fixture Add tag failure'); END`
              : `CREATE FUNCTION add_tag_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.tag_id = ${tag.id} THEN RAISE EXCEPTION 'fixture Add tag failure'; END IF; RETURN NEW; END; $$`;
          await sql.raw(trigger).execute(db);
          if (dialect.name !== "sqlite")
            await sql
              .raw(
                "CREATE TRIGGER add_tag_failure BEFORE INSERT ON resource_tags FOR EACH ROW EXECUTE FUNCTION add_tag_failure()"
              )
              .execute(db);
          const failed = await post({
            ...body,
            expectedTagCatalogRevision: currentCatalog.revision,
          });
          expect(failed.statusCode).toBe(500);
          expect(await graph()).toEqual(baseline);
          expect(spy).not.toHaveBeenCalled();
          await sql
            .raw(
              dialect.name === "sqlite"
                ? "DROP TRIGGER add_tag_failure"
                : "DROP TRIGGER add_tag_failure ON resource_tags"
            )
            .execute(db);
          const result = await post({
            ...body,
            expectedTagCatalogRevision: currentCatalog.revision,
          });
          expect(result.statusCode, result.body).toBe(201);
          expect(result.json().tagsApplied).toBe(true);
          expect(observations.length).toBeGreaterThan(0);
          expect(observations.every((ids) => ids.length === 1 && ids[0] === tag.id)).toBe(true);
          expect(effectiveRuleIds.every((ids) => ids.includes(rule.id))).toBe(true);
          const resourceRef = `${domain}:${result.json().id}`;
          expect(await tagsFor(db, resourceRef)).toEqual([tag.id]);
          const itemId = result.json().id as string;
          const policyRef =
            domain === "movie"
              ? resourceRef
              : `episode:${
                  (
                    await db
                      .selectFrom("episodes")
                      .select("identity_id")
                      .where("series_identity_id", "=", itemId)
                      .executeTakeFirstOrThrow()
                  ).identity_id
                }`;
          const policy = await app.inject({
            method: "POST",
            url: "/api/v1/policy/release-lab",
            headers,
            payload: {
              resourceRef: policyRef,
              representationTag: "default",
              candidates: [
                {
                  title:
                    domain === "movie"
                      ? "Add.tags.fixture.2026.1080p.WEB-DL-GRP"
                      : "Add.tags.fixture.S01E01.1080p.WEB-DL-GRP",
                  protocol: "torrent",
                  seeders: 10,
                },
              ],
            },
          });
          expect(policy.statusCode, policy.body).toBe(200);
          expect(policy.json().evaluations[0].candidate.restrictionEvidence).toContainEqual(
            expect.objectContaining({ ruleId: rule.id, status: "missing" })
          );
          expect(policy.json().evaluations[0].candidate.accepted).toBe(false);
          if (domain === "series") {
            const row = await db
              .selectFrom("series")
              .select("monitor_policy")
              .where("identity_id", "=", itemId)
              .executeTakeFirstOrThrow();
            expect(JSON.parse(row.monitor_policy!)).toEqual({
              monitorMode: "future",
              seriesType: "anime",
            });
            expect(
              await db
                .selectFrom("episodes")
                .select("identity_id")
                .where("series_identity_id", "=", itemId)
                .execute()
            ).toHaveLength(2);
          }
          const duplicateGraph = await graph();
          spy.mockClear();
          const duplicate = await post({
            ...body,
            title: "Must not replace",
            tagIds: [other.id],
            expectedTagCatalogRevision: "0".repeat(64),
          });
          expect(duplicate.statusCode).toBe(200);
          expect(duplicate.json()).toMatchObject({ existed: true, tagsApplied: false });
          expect(await graph()).toEqual(duplicateGraph);
          expect(spy).not.toHaveBeenCalled();
          // Explicit empty, duplicate IDs and omitted tags retain existing Add/setup semantics.
          const empty = await post({
            ...body,
            tmdbId: "980002",
            tagIds: [],
            expectedTagCatalogRevision: currentCatalog.revision,
          });
          expect(empty.statusCode, empty.body).toBe(201);
          expect(empty.json().tagsApplied).toBe(true);
          expect(await tagsFor(db, `${domain}:${empty.json().id}`)).toEqual([]);
          const deduplicated = await post({
            ...body,
            tmdbId: "980003",
            tagIds: [tag.id, tag.id],
            expectedTagCatalogRevision: currentCatalog.revision,
          });
          expect(deduplicated.statusCode, deduplicated.body).toBe(201);
          expect(await tagsFor(db, `${domain}:${deduplicated.json().id}`)).toEqual([tag.id]);
          await db
            .updateTable("representation_profiles")
            .set({ is_default: 1 })
            .where("id", "=", profileId)
            .execute();
          const inherited = await post({
            title: "Inherited default tags",
            tmdbId: "980004",
            tagIds: [tag.id],
            expectedTagCatalogRevision: currentCatalog.revision,
          });
          expect(inherited.statusCode, inherited.body).toBe(201);
          expect(await tagsFor(db, `${domain}:${inherited.json().id}`)).toEqual([tag.id]);
          const omitted = await post({ title: "Omitted tags", tmdbId: "980005" });
          expect(omitted.statusCode, omitted.body).toBe(201);
          expect(omitted.json()).not.toHaveProperty("tagsApplied");
          expect(await tagsFor(db, `${domain}:${omitted.json().id}`)).toEqual([]);
          await db
            .updateTable("representation_profiles")
            .set({ is_default: 0 })
            .where("id", "=", profileId)
            .execute();
          const unconfigured = await post({
            title: "No default tags",
            tmdbId: "980006",
            tagIds: [tag.id],
            expectedTagCatalogRevision: currentCatalog.revision,
          });
          expect(unconfigured.statusCode, unconfigured.body).toBe(201);
          expect(await tagsFor(db, `${domain}:${unconfigured.json().id}`)).toEqual([tag.id]);
          const beforeDenial = await graph();
          spy.mockClear();
          await db
            .updateTable("users")
            .set({ role: "user" })
            .where("username", "=", "admin")
            .execute();
          expect(
            (await app.inject({ method: "GET", url: "/api/v1/library/tag-catalog", headers }))
              .statusCode
          ).toBe(200);
          expect(
            (
              await post({
                ...body,
                tmdbId: "980007",
                expectedTagCatalogRevision: currentCatalog.revision,
              })
            ).statusCode
          ).toBe(403);
          expect(await graph()).toEqual(beforeDenial);
          expect(spy).not.toHaveBeenCalled();
          await db
            .updateTable("users")
            .set({ role: "admin" })
            .where("username", "=", "admin")
            .execute();
          expect(
            (
              await app.inject({
                method: "PUT",
                url: "/api/v1/operations/observe",
                headers,
                payload: { enabled: true },
              })
            ).statusCode
          ).toBe(200);
          expect(
            (await app.inject({ method: "GET", url: "/api/v1/library/tag-catalog", headers }))
              .statusCode
          ).toBe(200);
          expect(
            (
              await post({
                ...body,
                tmdbId: "980007",
                expectedTagCatalogRevision: currentCatalog.revision,
              })
            ).statusCode
          ).toBe(503);
          expect(await graph()).toEqual(beforeDenial);
          expect(spy).not.toHaveBeenCalled();
          spy.mockRestore();
        } finally {
          vi.restoreAllMocks();
          await app.close();
          await runtime.stop();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    );
  });
}

import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { EpisodeRepresentationRepository, FileAssetRepository } from "@mediarr/domain";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";
import { activateSeriesRepresentation } from "./services/compatRepresentation.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import { ensureDefaultRepresentations } from "./services/representations.js";

type Dialect = Awaited<ReturnType<typeof testDialects>>[number];
async function fixture(dialect: Dialect) {
  const ctx = await dialect.create();
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-series-options-"));
  const roots = { movie: path.join(dir, "movies"), series: path.join(dir, "series") };
  mkdirSync(roots.series);
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, libraryRoots: roots });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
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
  const headers = {
    cookie: `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`,
  };
  await ensureDefaultPolicies(ctx.handle.db);
  await ensureDefaultRepresentations(ctx.handle.db, roots);
  const added = await app.inject({
    method: "POST",
    url: "/api/v1/series",
    headers,
    payload: {
      title: "Synthetic option fixture",
      seriesType: "anime",
      monitorMode: "future",
      episodes: [{ season: 1, episode: 1 }],
    },
  });
  expect(added.statusCode, added.body).toBe(201);
  const id = added.json().id as string;
  return {
    db: ctx.handle.db,
    app,
    runtime,
    id,
    headers,
    roots,
    dir,
    close: async () => {
      await app.close();
      await runtime.stop();
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const optionsUrl = (f: Fixture) => `/api/v1/library/series/${f.id}/options`;
const read = (f: Fixture) =>
  f.app.inject({ method: "GET", url: optionsUrl(f), headers: f.headers });
const put = (f: Fixture, payload: Record<string, unknown>) =>
  f.app.inject({ method: "PUT", url: optionsUrl(f), headers: f.headers, payload });
const row = (f: Fixture) =>
  f.db.selectFrom("series").selectAll().where("identity_id", "=", f.id).executeTakeFirstOrThrow();
const graph = async (f: Fixture) => ({
  identities: await f.db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
  aliases: await f.db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
  seasons: await f.db.selectFrom("seasons").selectAll().orderBy("id").execute(),
  episodes: await f.db.selectFrom("episodes").selectAll().orderBy("identity_id").execute(),
  reps: await f.db.selectFrom("episode_representations").selectAll().orderBy("id").execute(),
  maps: await f.db
    .selectFrom("episode_representation_files")
    .selectAll()
    .orderBy("representation_id")
    .orderBy("file_asset_id")
    .execute(),
  assets: await f.db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
  owners: await f.db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
  jobs: await f.db.selectFrom("jobs").selectAll().orderBy("id").execute(),
});

for (const dialect of await testDialects()) {
  describe(`native Series options [${dialect.name}]`, () => {
    it("edits the stored sync preference with CAS while retaining manual monitoring, graph and jobs", async () => {
      const f = await fixture(dialect);
      try {
        await f.db
          .updateTable("series")
          .set({
            monitor_policy: JSON.stringify({
              seriesType: "anime",
              monitorMode: "future",
              extra: { retained: true },
            }),
          })
          .where("identity_id", "=", f.id)
          .execute();
        const baseline = await graph(f);
        const initial = (await read(f)).json();
        let current = initial;
        for (const storedMonitorMode of [
          "all",
          "future",
          "missing",
          "firstSeason",
          "lastSeason",
          "none",
        ] as const) {
          const saved = await put(f, {
            expectedRevision: current.revision,
            seriesType: "anime",
            storedMonitorMode,
          });
          expect(saved.statusCode, saved.body).toBe(200);
          expect(saved.json()).toMatchObject({ seriesType: "anime", storedMonitorMode });
          expect(saved.json().revision).not.toBe(current.revision);
          expect(JSON.parse((await row(f)).monitor_policy!)).toEqual({
            seriesType: "anime",
            monitorMode: storedMonitorMode,
            extra: { retained: true },
          });
          expect(await graph(f)).toEqual(baseline);
          current = saved.json();
        }
        const before = await row(f);
        const stale = await put(f, {
          expectedRevision: initial.revision,
          seriesType: "anime",
          storedMonitorMode: "none",
        });
        expect(stale.statusCode).toBe(409);
        const noop = await put(f, {
          expectedRevision: current.revision,
          seriesType: "anime",
          storedMonitorMode: "none",
        });
        expect(noop.statusCode).toBe(200);
        expect(noop.json()).toEqual(current);
        expect(await row(f)).toEqual(before);
        for (const storedMonitorMode of [null, "invalid", 1]) {
          expect(
            (
              await put(f, {
                expectedRevision: current.revision,
                seriesType: "anime",
                storedMonitorMode,
              })
            ).statusCode
          ).toBe(400);
        }
        expect(await row(f)).toEqual(before);
      } finally {
        await f.close();
      }
    });

    it("switches season folders off and on without touching the other stored options", async () => {
      const f = await fixture(dialect);
      try {
        await f.db.updateTable("series")
          .set({ monitor_policy: JSON.stringify({ seriesType: "daily", monitorMode: "future" }) })
          .where("identity_id", "=", f.id).execute();
        const initial = (await read(f)).json();
        expect(initial.seasonFolder).toBe(true);
        const off = await put(f, { expectedRevision: initial.revision, seriesType: "daily", seasonFolder: false });
        expect(off.statusCode, off.body).toBe(200);
        expect(off.json()).toMatchObject({ seasonFolder: false, storedMonitorMode: "future" });
        expect(JSON.parse((await row(f)).monitor_policy!)).toEqual({ seriesType: "daily", monitorMode: "future", seasonFolder: false });
        const on = await put(f, { expectedRevision: off.json().revision, seriesType: "daily", seasonFolder: true });
        expect(on.json().seasonFolder).toBe(true);
        expect(JSON.parse((await row(f)).monitor_policy!)).toEqual({ seriesType: "daily", monitorMode: "future" });
      } finally {
        await f.close();
      }
    });

    it("refuses legacy/corrupt policies without guessing a conversion and preserves every valid stored monitor mode", async () => {
      const f = await fixture(dialect);
      try {
        const quality = await f.db
          .selectFrom("quality_profiles")
          .select("id")
          .executeTakeFirstOrThrow();
        for (const [raw, state] of [
          [quality.id, "legacy"],
          [randomUUID(), "invalid"],
          ["{", "invalid"],
          ["{}", "invalid"],
          ["[]", "invalid"],
          ["true", "invalid"],
          ['"anime"', "invalid"],
          ['{"seriesType":"unknown"}', "invalid"],
          ['{"seriesType":"standard","monitorMode":null}', "invalid"],
          ['{"seriesType":"anime","monitorMode":"invalid"}', "invalid"],
        ]) {
          await f.db
            .updateTable("series")
            .set({ monitor_policy: raw! })
            .where("identity_id", "=", f.id)
            .execute();
          const before = await row(f);
          const snapshot = await read(f);
          expect(snapshot.statusCode, snapshot.body).toBe(200);
          expect(snapshot.json()).toMatchObject({
            policyState: state,
            seriesType: null,
            storedMonitorMode: null,
            editable: false,
          });
          const result = await put(f, {
            expectedRevision: snapshot.json().revision,
            seriesType: "standard",
          });
          expect(result.statusCode, result.body).toBe(409);
          expect(await row(f)).toEqual(before);
        }
        for (const mode of [
          undefined,
          "all",
          "future",
          "missing",
          "firstSeason",
          "lastSeason",
          "none",
        ]) {
          const policy = {
            seriesType: "standard",
            ...(mode === undefined ? {} : { monitorMode: mode }),
            futureKey: ["kept"],
          };
          await f.db
            .updateTable("series")
            .set({ monitor_policy: JSON.stringify(policy) })
            .where("identity_id", "=", f.id)
            .execute();
          const snapshot = await read(f);
          expect(snapshot.json().storedMonitorMode).toBe(mode ?? null);
          const result = await put(f, {
            expectedRevision: snapshot.json().revision,
            seriesType: "anime",
          });
          expect(result.statusCode, result.body).toBe(200);
          expect(JSON.parse((await row(f)).monitor_policy!)).toEqual({
            ...policy,
            seriesType: "anime",
          });
        }
      } finally {
        await f.close();
      }
    });

    it("classifies null as standard, changes actual Episode anime rules, and keeps graph, ownership, jobs and synthetic bytes", async () => {
      const f = await fixture(dialect);
      try {
        await f.db
          .updateTable("series")
          .set({ monitor_policy: null })
          .where("identity_id", "=", f.id)
          .execute();
        await activateSeriesRepresentation(f.db, f.id, { slotKey: "1080p", label: "HD" });
        const episode = await f.db
          .selectFrom("episodes")
          .select("identity_id")
          .where("series_identity_id", "=", f.id)
          .executeTakeFirstOrThrow();
        const representation = await f.db
          .selectFrom("episode_representations")
          .select("id")
          .where("episode_identity_id", "=", episode.identity_id)
          .where("slot_key", "=", "1080p")
          .executeTakeFirstOrThrow();
        const file = path.join(f.roots.series, "synthetic.mkv");
        const bytes = Buffer.from("synthetic Series options bytes, never live media");
        writeFileSync(file, bytes);
        const asset = await new FileAssetRepository(f.db).upsertByPath({
          path: file,
          sizeBytes: bytes.length,
        });
        await new EpisodeRepresentationRepository(f.db).attachFile(representation.id, asset.id);
        await f.runtime.ownership.ingestLibraryFile(asset.id, file);
        const restrictions = new ReleaseRestrictionRepository(f.db);
        const rule = await restrictions.create({
          name: "Anime fixture",
          enabled: true,
          mode: "require",
          scope: { type: "domain", id: "anime" },
          alternatives: [{ type: "phrase", value: "Dutch" }],
          preferenceScore: 0,
        });
        const quality = await f.db
          .selectFrom("quality_profiles")
          .select("id")
          .executeTakeFirstOrThrow();
        const effective = () =>
          restrictions.effective(
            { domain: "series", resourceRef: `episode:${episode.identity_id}` },
            quality.id
          );
        expect((await effective()).rules.map((r) => r.id)).not.toContain(rule.id);
        const baseline = await graph(f);
        const before = await row(f);
        const snapshot = await read(f);
        expect(snapshot.json()).toMatchObject({
          policyState: "default",
          seriesType: "standard",
          storedMonitorMode: null,
          editable: true,
        });
        const noop = await put(f, {
          expectedRevision: snapshot.json().revision,
          seriesType: "standard",
        });
        expect(noop.statusCode, noop.body).toBe(200);
        expect(noop.json()).toEqual(snapshot.json());
        expect(await row(f)).toEqual(before);
        const saved = await put(f, {
          expectedRevision: snapshot.json().revision,
          seriesType: "anime",
        });
        expect(saved.statusCode, saved.body).toBe(200);
        expect(saved.json()).toMatchObject({
          policyState: "options",
          seriesType: "anime",
          storedMonitorMode: null,
        });
        expect(JSON.parse((await row(f)).monitor_policy!)).toEqual({ seriesType: "anime" });
        expect((await effective()).rules.map((r) => r.id)).toContain(rule.id);
        expect(await graph(f)).toEqual(baseline);
        expect(readFileSync(file)).toEqual(bytes);
      } finally {
        await f.close();
      }
    });

    it("serializes competing reviewed HTTP writes and rolls back a real SQL failure including the configuration fence", async () => {
      const f = await fixture(dialect);
      try {
        const snapshot = await read(f);
        const results = await Promise.all(
          ["standard", "daily"].map((seriesType, index) =>
            put(f, {
              expectedRevision: snapshot.json().revision,
              seriesType,
              storedMonitorMode: index ? "none" : "all",
            })
          )
        );
        expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
        const winner = results.find((r) => r.statusCode === 200)!;
        expect(JSON.parse((await row(f)).monitor_policy!).seriesType).toBe(
          winner.json().seriesType
        );
        expect(JSON.parse((await row(f)).monitor_policy!).monitorMode).toBe(
          winner.json().storedMonitorMode
        );
        const before = await row(f);
        const baseline = await graph(f);
        const settings = await f.db.selectFrom("app_settings").selectAll().orderBy("key").execute();
        await sql
          .raw(
            dialect.name === "sqlite"
              ? "CREATE TRIGGER series_options_failure BEFORE UPDATE OF monitor_policy ON series BEGIN SELECT RAISE(ABORT, 'fixture policy write failure'); END"
              : "CREATE FUNCTION series_options_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture policy write failure'; END; $$"
          )
          .execute(f.db);
        if (dialect.name !== "sqlite")
          await sql
            .raw(
              "CREATE TRIGGER series_options_failure BEFORE UPDATE OF monitor_policy ON series FOR EACH ROW EXECUTE FUNCTION series_options_failure()"
            )
            .execute(f.db);
        const failed = await put(f, {
          expectedRevision: winner.json().revision,
          seriesType: "anime",
          storedMonitorMode: "missing",
        });
        expect(failed.statusCode, failed.body).toBe(500);
        expect(await row(f)).toEqual(before);
        expect(await graph(f)).toEqual(baseline);
        expect(await f.db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(
          settings
        );
        await sql
          .raw(
            dialect.name === "sqlite"
              ? "DROP TRIGGER series_options_failure"
              : "DROP TRIGGER series_options_failure ON series"
          )
          .execute(f.db);
        if (dialect.name !== "sqlite")
          await sql.raw("DROP FUNCTION series_options_failure()").execute(f.db);
        expect(
          (await put(f, { expectedRevision: winner.json().revision, seriesType: "anime" }))
            .statusCode
        ).toBe(200);
      } finally {
        await f.close();
      }
    });

    it("validates schema/item identity, requires authenticated administrator writes, and keeps reads available under Observe", async () => {
      const f = await fixture(dialect);
      try {
        const snapshot = await read(f);
        const payload = {
          expectedRevision: snapshot.json().revision,
          seriesType: "daily",
          storedMonitorMode: "none",
        };
        const before = await row(f);
        expect((await f.app.inject({ method: "GET", url: optionsUrl(f) })).statusCode).toBe(401);
        expect(
          (await f.app.inject({ method: "PUT", url: optionsUrl(f), payload })).statusCode
        ).toBe(401);
        expect(
          (
            await f.app.inject({
              method: "GET",
              url: `/api/v1/library/series/${randomUUID()}/options`,
              headers: f.headers,
            })
          ).statusCode
        ).toBe(404);
        expect(
          (
            await f.app.inject({
              method: "PUT",
              url: `/api/v1/library/series/${randomUUID()}/options`,
              headers: f.headers,
              payload,
            })
          ).statusCode
        ).toBe(404);
        expect(
          (
            await f.app.inject({
              method: "GET",
              url: "/api/v1/library/series/invalid/options",
              headers: f.headers,
            })
          ).statusCode
        ).toBe(400);
        for (const invalid of [
          { ...payload, monitorMode: "all" },
          { ...payload, seriesType: "wrong" },
          { ...payload, expectedRevision: "wrong" },
        ])
          expect((await put(f, invalid)).statusCode).toBe(400);
        await f.db
          .updateTable("users")
          .set({ role: "user" })
          .where("username", "=", "admin")
          .execute();
        expect((await read(f)).statusCode).toBe(200);
        expect((await put(f, payload)).statusCode).toBe(403);
        await f.db
          .updateTable("users")
          .set({ role: "admin" })
          .where("username", "=", "admin")
          .execute();
        expect(
          (
            await f.app.inject({
              method: "PUT",
              url: "/api/v1/operations/observe",
              headers: f.headers,
              payload: { enabled: true },
            })
          ).statusCode
        ).toBe(200);
        expect((await read(f)).statusCode).toBe(200);
        expect((await put(f, payload)).statusCode).toBe(503);
        expect(await row(f)).toEqual(before);
      } finally {
        await f.close();
      }
    });
    it("reads a review snapshot and changes only the explicit type while preserving monitor preference and extra fields", async () => {
      const f = await fixture(dialect);
      try {
        const raw = '{ "seriesType":"anime", "monitorMode":"future", "extra":{"keep":true} }';
        await f.db
          .updateTable("series")
          .set({ monitor_policy: raw })
          .where("identity_id", "=", f.id)
          .execute();
        const url = `/api/v1/library/series/${f.id}/options`;
        const before = await f.db
          .selectFrom("series")
          .selectAll()
          .where("identity_id", "=", f.id)
          .executeTakeFirstOrThrow();
        const read = await f.app.inject({ method: "GET", url, headers: f.headers });
        expect(read.statusCode, read.body).toBe(200);
        expect(read.json()).toMatchObject({
          domain: "series",
          identityId: f.id,
          policyState: "options",
          seriesType: "anime",
          storedMonitorMode: "future",
          editable: true,
        });
        expect(read.json().revision).toMatch(/^[a-f0-9]{64}$/);
        const noop = await f.app.inject({
          method: "PUT",
          url,
          headers: f.headers,
          payload: { expectedRevision: read.json().revision, seriesType: "anime" },
        });
        expect(noop.statusCode, noop.body).toBe(200);
        expect(noop.json()).toEqual(read.json());
        expect(
          await f.db
            .selectFrom("series")
            .selectAll()
            .where("identity_id", "=", f.id)
            .executeTakeFirstOrThrow()
        ).toEqual(before);
        const saved = await f.app.inject({
          method: "PUT",
          url,
          headers: f.headers,
          payload: { expectedRevision: read.json().revision, seriesType: "daily" },
        });
        expect(saved.statusCode, saved.body).toBe(200);
        expect(saved.json()).toMatchObject({
          seriesType: "daily",
          storedMonitorMode: "future",
          editable: true,
        });
        expect(saved.json().revision).not.toBe(read.json().revision);
        const current = await f.db
          .selectFrom("series")
          .selectAll()
          .where("identity_id", "=", f.id)
          .executeTakeFirstOrThrow();
        expect(JSON.parse(current.monitor_policy!)).toEqual({
          seriesType: "daily",
          monitorMode: "future",
          extra: { keep: true },
        });
        expect({
          ...current,
          monitor_policy: before.monitor_policy,
          updated_at: before.updated_at,
        }).toEqual(before);
        const stale = await f.app.inject({
          method: "PUT",
          url,
          headers: f.headers,
          payload: { expectedRevision: read.json().revision, seriesType: "daily" },
        });
        expect(stale.statusCode, stale.body).toBe(409);
        expect(
          await f.db
            .selectFrom("series")
            .selectAll()
            .where("identity_id", "=", f.id)
            .executeTakeFirstOrThrow()
        ).toEqual(current);
      } finally {
        await f.close();
      }
    });
  });
}

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import type { ReleaseGroup } from "@mediarr/indexers";
import { DecisionEngine, type DecisionTarget } from "@mediarr/release-engine";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";

/** ST040: delay profiles scoped to media domains and/or tags, resolved at decision time. */
for (const dialect of await testDialects())
  describe(`Delay profile scope [${dialect.name}]`, () => {
    let cleanup: () => Promise<void>;
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let db: Awaited<ReturnType<typeof dialect.create>>["handle"]["db"];
    let cookie: string;
    let tmp: string;
    const tagged = randomUUID();
    const plain = randomUUID();
    beforeAll(async () => {
      tmp = mkdtempSync(path.join(tmpdir(), "mediarr-delay-scope-"));
      const ctx = await dialect.create();
      db = ctx.handle.db;
      cleanup = ctx.cleanup;
      runtime = createRuntime(db, { dataDir: tmp });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: tmp,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(tmp, "no-dist"),
      });
      await app.ready();
      await ensureDefaultPolicies(db);
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      for (const id of [tagged, plain]) {
        await db
          .insertInto("media_identities")
          .values({ id, kind: "movie", created_at: nowIso(), updated_at: nowIso() })
          .execute();
        await db
          .insertInto("movies")
          .values({
            identity_id: id,
            title: "Dune",
            sort_title: "dune",
            year: 2021,
            status: "released",
            monitored: 1,
            added_at: nowIso(),
            updated_at: nowIso(),
          })
          .execute();
      }
      await db
        .insertInto("compat_tags")
        .values({ id: 7, label: "4K", created_at: nowIso() })
        .execute();
      await db
        .insertInto("resource_tags")
        .values({ resource_ref: `movie:${tagged}`, tag_id: 7, created_at: nowIso() })
        .execute();
    });
    afterAll(async () => {
      await runtime.stop();
      await app.close();
      await cleanup();
      rmSync(tmp, { recursive: true, force: true });
    });

    type Profile = {
      id: string;
      name: string;
      preferredProtocol: string;
      torrentDelayMinutes: number;
      usenetDelayMinutes: number;
      bypassAboveFormatScore: number | null;
      mediaDomains: string[] | null;
      tagIds: number[] | null;
    };
    type List = { profiles: Profile[]; activeProfileId: string; revision: string; createdId?: string };
    const request = (method: "GET" | "POST" | "PUT" | "DELETE", suffix = "", payload?: object) =>
      app.inject({
        method,
        url: `/api/v1/studio/delay-profiles${suffix}`,
        headers: { cookie },
        ...(payload ? { payload } : {}),
      });
    const list = async (): Promise<List> => (await request("GET")).json();
    const scoped = async (
      name: string,
      minutes: number,
      scope: { mediaDomains?: string[] | null; tagIds?: number[] | null }
    ) => {
      const created = await request("POST", "", { name, expectedRevision: (await list()).revision });
      expect(created.statusCode, created.body).toBe(201);
      const body: List = created.json();
      const saved = await request("PUT", `/${body.createdId}`, {
        name,
        preferredProtocol: "either",
        torrentDelayMinutes: minutes,
        usenetDelayMinutes: minutes,
        bypassAboveFormatScore: null,
        ...scope,
        expectedRevision: body.revision,
      });
      expect(saved.statusCode, saved.body).toBe(200);
      return body.createdId!;
    };

    const recent = new Date(Date.now() - 10 * 60_000).toISOString();
    const group = (title: string): ReleaseGroup => ({
      key: title,
      title,
      sizeBytes: 4 * 1024 ** 3,
      infohash: null,
      bestSeeders: 25,
      sources: [
        {
          indexerId: "fixture",
          indexerName: "Fixture",
          title,
          guid: title,
          downloadUrl: null,
          magnetUrl: "magnet:fixture",
          infohash: null,
          sizeBytes: 4 * 1024 ** 3,
          publishDate: recent,
          seeders: 25,
          leechers: 0,
          categories: [2000],
          flags: [],
          protocol: "torrent",
        },
      ],
    });
    const movie = (id: string): DecisionTarget => ({
      resourceRef: `movie:${id}`,
      domain: "movie",
      title: "Dune",
      year: 2021,
    });
    const series: DecisionTarget = {
      resourceRef: `series:${randomUUID()}`,
      domain: "series",
      title: "Show",
      season: 1,
      episode: 1,
    };
    const evaluate = async (target: DecisionTarget) => {
      const title =
        target.domain === "movie" ? "Dune.2021.1080p.WEB-DL.Group" : "Show.S01E01.1080p.WEB-DL.Group";
      const { candidates, effectivePolicy } = await new DecisionEngine(db).evaluateCurrent(
        [group(title)],
        target,
        await loadDefaultPolicy(db)
      );
      return { candidate: candidates[0]!, policy: effectivePolicy };
    };

    it("leaves existing profiles unscoped and decisions unchanged", async () => {
      const current = await list();
      expect(current.profiles).toHaveLength(1);
      expect(current.profiles[0]).toMatchObject({ mediaDomains: null, tagIds: null });
      const { candidate, policy } = await evaluate(movie(tagged));
      expect(candidate.rejections).toEqual([]);
      expect(candidate.accepted).toBe(true);
      expect(policy.delayScope).toBeUndefined();
    });

    it("validates scope through the guarded routes", async () => {
      const current = await list();
      const active = current.profiles.find((p) => p.id === current.activeProfileId)!;
      const scopingDefault = await request("PUT", `/${active.id}`, {
        ...active,
        mediaDomains: ["movie"],
        expectedRevision: current.revision,
      });
      expect(scopingDefault.statusCode).toBe(409);
      const id = await scoped("Unknown tag probe", 5, {});
      const after = await list();
      const probe = after.profiles.find((p) => p.id === id)!;
      const unknownTag = await request("PUT", `/${id}`, {
        ...probe,
        tagIds: [999],
        expectedRevision: after.revision,
      });
      expect(unknownTag.statusCode).toBe(404);
      const badDomain = await request("PUT", `/${id}`, {
        ...probe,
        mediaDomains: ["podcast"],
        expectedRevision: after.revision,
      });
      expect(badDomain.statusCode).toBe(400);
      const withScope = await request("PUT", `/${id}`, {
        ...probe,
        mediaDomains: ["series", "movie", "movie"],
        expectedRevision: after.revision,
      });
      expect(withScope.statusCode, withScope.body).toBe(200);
      const saved: List = withScope.json();
      expect(saved.profiles.find((p) => p.id === id)!.mediaDomains).toEqual(["movie", "series"]);
      // an older client that omits the scope keeps it
      const { mediaDomains: _d, tagIds: _t, ...legacy } = saved.profiles.find((p) => p.id === id)!;
      const kept = await request("PUT", `/${id}`, {
        ...legacy,
        name: "Unknown tag probe",
        expectedRevision: saved.revision,
      });
      expect(kept.statusCode, kept.body).toBe(200);
      const keptList: List = kept.json();
      expect(keptList.profiles.find((p) => p.id === id)!.mediaDomains).toEqual(["movie", "series"]);
      const activate = await request("PUT", "/active", {
        profileId: id,
        expectedRevision: keptList.revision,
      });
      expect(activate.statusCode).toBe(409);
      const removed = await request("DELETE", `/${id}`, { expectedRevision: keptList.revision });
      expect(removed.statusCode).toBe(200);
    });

    it("uses the most specific matching profile at decision time and the default otherwise", async () => {
      const seriesWait = await scoped("Series wait", 120, { mediaDomains: ["series"] });
      const tagWait = await scoped("4K wait", 240, { tagIds: [7] });
      const both = await scoped("4K movies", 360, { mediaDomains: ["movie"], tagIds: [7] });
      const defaultId = (await list()).activeProfileId;

      const taggedMovie = await evaluate(movie(tagged));
      expect(taggedMovie.candidate.pending).toBe(true);
      expect(taggedMovie.policy.delay.torrentDelayMinutes).toBe(360);
      expect(taggedMovie.policy.delayScope).toMatchObject({
        profileId: both,
        matchedBy: "tag+domain",
        tagIds: [7],
      });

      const plainMovie = await evaluate(movie(plain));
      expect(plainMovie.candidate.accepted).toBe(true);
      expect(plainMovie.policy.delay.torrentDelayMinutes).toBe(0);
      expect(plainMovie.policy.delayScope).toMatchObject({
        profileId: defaultId,
        matchedBy: "default",
      });

      const show = await evaluate(series);
      expect(show.candidate.pending).toBe(true);
      expect(show.policy.delayScope).toMatchObject({ profileId: seriesWait, matchedBy: "domain" });

      // Without the tag+domain profile the tag-only profile is next most specific.
      const current = await list();
      expect(
        (await request("DELETE", `/${both}`, { expectedRevision: current.revision })).statusCode
      ).toBe(200);
      const fallback = await evaluate(movie(tagged));
      expect(fallback.policy.delayScope).toMatchObject({ profileId: tagWait, matchedBy: "tag" });
      expect(fallback.candidate.pendingUntil).toBe(
        new Date(new Date(recent).getTime() + 240 * 60_000).toISOString()
      );

      // The persisted grab decision records the scoped delay it used.
      const decision = await new DecisionEngine(db).decide(
        [group("Dune.2021.1080p.WEB-DL.Group")],
        movie(tagged),
        await loadDefaultPolicy(db)
      );
      expect(decision.winner).toBeNull();
      const snapshot = await db
        .selectFrom("decision_snapshots")
        .select("policy")
        .where("resource_ref", "=", `movie:${tagged}`)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(snapshot.policy ?? "{}").delayScope).toMatchObject({ profileId: tagWait });
    });

    it("counts a movie as tagged when a tag rule names its quality profile", async () => {
      const profileId = (await loadDefaultPolicy(db)).profileId;
      const before = await evaluate(movie(plain));
      expect(before.policy.delayScope?.tagIds).toEqual([]);
      const bad = await request("PUT", "/tag-rules", {
        rules: [{ tagId: 999, qualityProfileId: profileId }],
        expectedRevision: (await list()).revision,
      });
      expect(bad.statusCode).toBe(409);
      const saved = await request("PUT", "/tag-rules", {
        rules: [{ tagId: 7, qualityProfileId: profileId }],
        expectedRevision: (await list()).revision,
      });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().tagRules).toEqual([{ tagId: 7, qualityProfileId: profileId }]);
      const after = await evaluate(movie(plain));
      expect(after.candidate.pending).toBe(true);
      expect(after.policy.delayScope).toMatchObject({ matchedBy: "tag", tagIds: [7] });
      // The old revision no longer saves, and an empty list removes the rule.
      expect((await request("PUT", "/tag-rules", { rules: [], expectedRevision: before.policy.delayScope ? "0".repeat(64) : "" })).statusCode).toBe(409);
      const cleared = await request("PUT", "/tag-rules", { rules: [], expectedRevision: (await list()).revision });
      expect(cleared.json().tagRules).toEqual([]);
      expect((await evaluate(movie(plain))).policy.delayScope?.tagIds).toEqual([]);
    });
  });

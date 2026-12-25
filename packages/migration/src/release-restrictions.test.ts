import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { HttpRequestError, type HttpRequester } from "@mediarr/networking";
import { planFromArr } from "./plan.js";
import { applyPlan } from "./apply.js";
import { readArrSnapshot, type ArrSnapshot } from "./arr.js";
import { planHash } from "./types.js";
import { nowIso } from "@mediarr/database";
import { randomUUID } from "node:crypto";
import { ReleaseRestrictionRepository } from "@mediarr/release-engine";

const profile = (changes = {}) => ({
  id: 7,
  name: "Dutch",
  enabled: true,
  required: ["Dutch", "NL"],
  ignored: ["BadGroup"],
  tags: [],
  indexerId: 0,
  ...changes,
});
function snapshot(releaseProfiles: ArrSnapshot["releaseProfiles"]): ArrSnapshot {
  return {
    source: { app: "sonarr", version: "fixture", location: "https://source.invalid" },
    movies: [],
    series: [],
    episodesBySeriesId: new Map(),
    artists: [],
    albumsByArtistId: new Map(),
    tracksByAlbumId: new Map(),
    authors: [],
    qualityProfiles: [],
    customFormats: [],
    namingConfig: null,
    delayProfiles: [],
    tags: [],
    rootFolders: [],
    indexers: [],
    downloadClients: [],
    languageProfiles: [],
    releaseProfiles,
  } as ArrSnapshot;
}
for (const dialect of await testDialects())
  describe(`safe Arr release restriction migration [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    it("maps OR alternatives to separate required/rejected domain rules preserving disabled state", async () => {
      const plan = await planFromArr(ctx.handle.db, snapshot([profile({ enabled: false })]));
      const items = plan.items.filter((i) => String(i.kind) === "release-restriction");
      expect(items).toHaveLength(2);
      expect(items.map((i) => i.payload)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            spec: expect.objectContaining({
              enabled: false,
              mode: "require",
              scope: { type: "domain", id: "series" },
              alternatives: [
                { type: "phrase", value: "Dutch" },
                { type: "phrase", value: "NL" },
              ],
            }),
          }),
          expect.objectContaining({
            spec: expect.objectContaining({ enabled: false, mode: "reject" }),
          }),
        ])
      );
      const result = await applyPlan(ctx.handle.db, plan);
      expect(result.failed).toEqual([]);
      expect(result.created).toBe(2);
      const rows = await ctx.handle.db.selectFrom("release_restrictions").selectAll().execute();
      expect(rows.every((row) => row.enabled === 0 && JSON.parse(row.provenance!).sourceId)).toBe(
        true
      );
      expect((await applyPlan(ctx.handle.db, plan)).skipped).toBe(2);
      expect(await ctx.handle.db.selectFrom("release_restrictions").selectAll().execute()).toEqual(
        rows
      );
    });
    it("retains unsupported scoped/regex/preference evidence and never guesses global rules", async () => {
      const plan = await planFromArr(
        ctx.handle.db,
        snapshot([
          profile({ id: 1, tags: [3] }),
          profile({ id: 2, indexerId: 9 }),
          profile({ id: 3, required: ["/foo(?=bar)/i"] }),
          profile({ id: 4, preferred: [{ key: "good", value: 100 }] }),
          profile({ id: 5, required: [" space-sensitive "] }),
          profile({ id: 6, tags: undefined }),
          profile({ id: 8, name: 42 }),
        ])
      );
      expect(plan.items.some((i) => String(i.kind) === "release-restriction")).toBe(false);
      expect(plan.unsupported.filter((n) => n.area === "release-restriction")).toHaveLength(7);
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      expect(await ctx.handle.db.selectFrom("release_restrictions").selectAll().execute()).toEqual(
        []
      );
    });
    it("preserves supported unnamed donor restrictions and plans their dependent media", async () => {
      const source = snapshot([
        profile({ name: null, required: [], ignored: ["BadGroup", "OtherGroup"] }),
        profile({ id: 9, name: "   ", required: [], ignored: ["AnotherGroup"] }),
      ]);
      source.series = [{ id: 1, tvdbId: 123, title: "Dependent series" }];
      const plan = await planFromArr(ctx.handle.db, source);
      expect(plan.unsupported.filter((note) => note.area === "release-restriction")).toEqual([]);
      expect(plan.items.some((item) => item.kind === "series")).toBe(true);
      const rules = plan.items.filter((item) => item.kind === "release-restriction");
      expect(rules.map((item) => item.name)).toEqual([
        "sonarr release profile 7 (reject)",
        "sonarr release profile 9 (reject)",
      ]);
      expect(rules[0]?.payload).toMatchObject({
        spec: {
          enabled: true,
          mode: "reject",
          scope: { type: "domain", id: "series" },
          alternatives: [
            { type: "phrase", value: "BadGroup" },
            { type: "phrase", value: "OtherGroup" },
          ],
        },
      });
      expect(planHash(await planFromArr(ctx.handle.db, source))).toBe(planHash(plan));
    });
    it("changes the reviewed plan hash on donor rule drift and refuses forged unsupported scopes on apply", async () => {
      const first = await planFromArr(ctx.handle.db, snapshot([profile()]));
      const changed = await planFromArr(ctx.handle.db, snapshot([profile({ ignored: ["Other"] })]));
      expect(planHash(first)).not.toBe(planHash(changed));
      const item = first.items.find((i) => String(i.kind) === "release-restriction")!;
      expect(item).toBeDefined();
      const payload = item.payload as { spec: object };
      item.payload = { ...payload, spec: { ...payload.spec, scope: { type: "global", id: null } } };
      const result = await applyPlan(ctx.handle.db, first);
      expect(result.failed.length).toBeGreaterThan(0);
      expect(await ctx.handle.db.selectFrom("release_restrictions").selectAll().execute()).toEqual(
        []
      );
    });
    it("blocks media import when enabled donor restrictions cannot be represented", async () => {
      const source = snapshot([profile({ tags: [3] })]);
      source.series = [{ id: 1, tvdbId: 123, title: "Scoped series" }];
      const plan = await planFromArr(ctx.handle.db, source);
      expect(plan.items.some((i) => i.kind === "series")).toBe(false);
      expect(
        plan.unsupported.some((n) => n.area === "series" && /restriction/i.test(n.reason))
      ).toBe(true);
    });
    it("rolls back the whole Require/Reject unit at capacity and withholds dependent media", async () => {
      const db = ctx.handle.db;
      const rows = Array.from({ length: 255 }, (_, index) => ({
        id: randomUUID(),
        name: `Existing ${index}`,
        enabled: 0,
        mode: "reject",
        scope_type: "global",
        scope_id: null,
        alternatives: '[{"type":"phrase","value":"bad"}]',
        preference_score: 0,
        version: 1,
        provenance: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      }));
      await db.insertInto("release_restrictions").values(rows).execute();
      const source = snapshot([profile()]);
      source.series = [{ id: 1, tvdbId: 123, title: "Dependent series" }];
      const result = await applyPlan(db, await planFromArr(db, source));
      expect(result.failed.filter((item) => item.kind === "release-restriction")).toHaveLength(2);
      expect(result.failed.some((item) => item.kind === "series")).toBe(true);
      expect(
        await db.selectFrom("release_restrictions").selectAll().orderBy("id").execute()
      ).toEqual(rows.sort((a, b) => a.id.localeCompare(b.id)));
      expect(await db.selectFrom("series").selectAll().execute()).toEqual([]);
      expect(
        await db
          .selectFrom("events")
          .selectAll()
          .where("type", "=", "release.restriction.imported")
          .execute()
      ).toEqual([]);
    });
    it("lets an untouched imported rule follow donor changes, until an operator edits it", async () => {
      const db = ctx.handle.db;
      const repo = new ReleaseRestrictionRepository(db);
      expect((await applyPlan(db, await planFromArr(db, snapshot([profile()])))).created).toBe(2);
      const reject = async () =>
        (await repo.list()).find((rule) => rule.spec?.mode === "reject")!;
      const terms = async () =>
        (await reject()).spec!.alternatives.map((term) => term.value);

      const second = await applyPlan(db, await planFromArr(db, snapshot([profile({ ignored: ["BadGroup", "german"] })])));
      expect(second.failed).toEqual([]);
      expect(second.merged).toBe(1);
      expect(await terms()).toEqual(["BadGroup", "german"]);

      const third = await applyPlan(db, await planFromArr(db, snapshot([profile({ ignored: ["german"] })])));
      expect(third.failed).toEqual([]);
      expect(await terms()).toEqual(["german"]);

      const rule = await reject();
      await repo.update(rule.id, rule.version!, { ...rule.spec!, enabled: false });
      const edited = await applyPlan(db, await planFromArr(db, snapshot([profile({ ignored: ["other"] })])));
      expect(edited.failed.length).toBeGreaterThan(0);
      expect(await terms()).toEqual(["german"]);
      expect((await reject()).spec!.enabled).toBe(false);
    });

    it("preserves an operator-edited imported rule and reports replay conflict", async () => {
      const db = ctx.handle.db;
      const plan = await planFromArr(db, snapshot([profile()]));
      expect((await applyPlan(db, plan)).created).toBe(2);
      const repo = new ReleaseRestrictionRepository(db);
      const rule = (await repo.list())[0]!;
      await repo.update(rule.id, rule.version, { ...rule.spec!, enabled: false });
      const before = await db
        .selectFrom("release_restrictions")
        .selectAll()
        .orderBy("id")
        .execute();
      expect((await applyPlan(db, plan)).failed).toHaveLength(2);
      expect(
        await db.selectFrom("release_restrictions").selectAll().orderBy("id").execute()
      ).toEqual(before);
    });
    it("treats only endpoint 404 as an explicit capability gap; other donor failures abort the read", async () => {
      const http = (status: number): HttpRequester => ({
        async request(rawUrl) {
          const url = String(rawUrl);
          if (url.endsWith("/releaseprofile"))
            throw new HttpRequestError("fixture failure", url, status);
          const value = url.endsWith("/system/status") ? { version: "fixture" } : [];
          return {
            statusCode: 200,
            url,
            headers: {},
            body: Buffer.from(JSON.stringify(value)),
            text: () => JSON.stringify(value),
            json: () => value,
          };
        },
      });
      const connection = {
        app: "sonarr" as const,
        url: "https://source.invalid",
        apiKey: "synthetic",
      };
      const unavailable = await readArrSnapshot(http(404), connection);
      expect(
        (unavailable as ArrSnapshot & { releaseProfiles: unknown }).releaseProfiles
      ).toBeNull();
      expect(
        (await planFromArr(ctx.handle.db, unavailable)).unsupported.some(
          (n) => n.area === "release-restriction"
        )
      ).toBe(true);
      await expect(readArrSnapshot(http(503), connection)).rejects.toThrow("fixture failure");
    });
  });

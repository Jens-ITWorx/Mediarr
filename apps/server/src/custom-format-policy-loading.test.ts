import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { DecisionEngine } from "@mediarr/release-engine";
import type { ReleaseGroup } from "@mediarr/indexers";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";

const title = "Dune.2021.1080p.WEBDL-GRP";
const candidate: ReleaseGroup = {
  key: "fixture",
  title,
  infohash: null,
  bestSeeders: 10,
  sizeBytes: 1000,
  sources: [
    {
      indexerId: "fixture",
      indexerName: "Fixture",
      title,
      guid: "fixture",
      protocol: "torrent",
      downloadUrl: null,
      magnetUrl: null,
      infohash: null,
      sizeBytes: 1000,
      publishDate: null,
      seeders: 10,
      leechers: 0,
      categories: [],
      flags: [],
    },
  ],
};
const valid = JSON.stringify({
  conditions: [],
  version: 2,
  expression: { op: "condition", condition: { type: "title", patterns: ["Dune"] } },
});

for (const dialect of await testDialects())
  describe(`Persisted custom-format policy [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
      await ensureDefaultPolicies(ctx.handle.db);
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    async function store(spec: string, scope: string | null, score?: number) {
      const db = ctx.handle.db;
      await db
        .insertInto("custom_formats")
        .values({
          id: "fixture",
          name: "Persisted penalty",
          spec,
          media_domains: scope,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      if (score !== undefined)
        await db
          .updateTable("quality_profiles")
          .set({ format_scores: JSON.stringify({ fixture: score }) })
          .execute();
    }
    async function decide(domain: "movie" | "series" = "movie") {
      const db = ctx.handle.db;
      const policy = await loadDefaultPolicy(db);
      return new DecisionEngine(db).evaluate(
        [candidate],
        { resourceRef: `${domain}:fixture`, domain, title: "Dune", year: 2021 },
        policy
      )[0]!;
    }
    it("loads persisted media scope and applies the same penalty only inside its domain", async () => {
      await store(valid, JSON.stringify(["movie"]), -100);
      expect((await loadDefaultPolicy(ctx.handle.db)).formats[0]?.mediaDomains).toEqual(["movie"]);
      expect(await decide()).toMatchObject({ accepted: false, formatScore: -100 });
      expect(await decide("series")).toMatchObject({ accepted: true, formatScore: 0 });
    });
    it("retains malformed JSON on a negative scored format as an actionable rejection", async () => {
      await store("{broken", null, -100);
      const result = await decide();
      expect(result.accepted).toBe(false);
      expect(
        result.rejections.some((reason) => reason.includes("Persisted penalty is invalid"))
      ).toBe(true);
    });
    it("does not abort policy loading or acquisition for an unscored malformed format", async () => {
      await store("{broken", null);
      expect((await loadDefaultPolicy(ctx.handle.db)).formats).toHaveLength(1);
      expect(await decide()).toMatchObject({ accepted: true, formatScore: 0, rejections: [] });
    });
    it.each(["{broken", JSON.stringify(["movies"]), JSON.stringify([])])(
      "rejects invalid persisted scope %# rather than losing its negative score",
      async (scope) => {
        await store(valid, scope, -100);
        const result = await decide();
        expect(result.accepted).toBe(false);
        expect(result.rejections.some((reason) => reason.includes("invalid media scope"))).toBe(
          true
        );
      }
    );
  });

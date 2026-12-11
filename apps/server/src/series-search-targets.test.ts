import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import {
  AcquisitionExclusionRepository,
  EpisodeRepresentationRepository,
  MovieRepository,
  RepresentationProfileRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { listSeriesSearchTargets, seriesSearchTargetStillWanted } from "./services/huntTargets.js";
import { ensureDefaultPolicies } from "./services/policy.js";

const page = (db: Db, seriesIdentityId: string, after: string | null = null, limit = 50) =>
  listSeriesSearchTargets(db, seriesIdentityId, after, limit).then((result) => result.targets);

async function seriesFixture(db: Db, count = 1) {
  const repository = new SeriesRepository(db);
  const seriesId = await repository.create({ title: "Synthetic scoped series" });
  await repository.addSeason(seriesId, 1);
  const episodes: string[] = [];
  for (let index = 0; index < count; index++)
    episodes.push(
      await repository.addEpisode(seriesId, {
        seasonNumber: 1,
        episodeNumber: index + 1,
        title: `Episode ${index + 1}`,
        airDate: "2020-01-01",
      })
    );
  return { repository, seriesId, episodes };
}

async function dualProfile(db: Db) {
  return new RepresentationProfileRepository(db).create({
    name: "Required scoped siblings",
    domain: "series",
    isDefault: true,
    slots: ["default", "uhd"].map((key) => ({
      key,
      label: key,
      clientTag: key,
      qualityProfileId: null,
      rootFolderId: null,
      required: true,
    })),
  });
}

for (const dialect of await testDialects()) {
  describe(`Series-scoped canonical search targets [${dialect.name}]`, () => {
    it("revalidates a selected required slot beyond the first fifty siblings", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        await new RepresentationProfileRepository(db).create({
          name: "Many required siblings",
          domain: "series",
          isDefault: true,
          slots: Array.from({ length: 51 }, (_, index) => ({
            key: `slot-${String(index).padStart(3, "0")}`,
            label: `Slot ${index}`,
            clientTag: `slot-${index}`,
            qualityProfileId: null,
            rootFolderId: null,
            required: true,
          })),
        });
        const fixture = await seriesFixture(db);
        const first = await listSeriesSearchTargets(db, fixture.seriesId, null);
        const second = await listSeriesSearchTargets(db, fixture.seriesId, first.nextCursor);
        expect(first.targets).toHaveLength(50);
        expect(second.targets).toHaveLength(1);
        expect(await seriesSearchTargetStillWanted(db, fixture.seriesId, second.targets[0]!)).toBe(
          true
        );
        expect(
          await seriesSearchTargetStillWanted(db, fixture.seriesId, {
            resourceRef: `episode:${fixture.episodes[0]}`,
            representationSlot: "removed-slot",
          })
        ).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });
    it("does not enumerate unrelated Series or another media domain and creates no work", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        const selected = await seriesFixture(db);
        await seriesFixture(db);
        await new MovieRepository(db).create({ title: "Unrelated Movie" });
        const jobs = await db.selectFrom("jobs").selectAll().execute();
        expect(await page(db, selected.seriesId)).toEqual([
          {
            resourceRef: `episode:${selected.episodes[0]}`,
            cursorKey: `e:${selected.episodes[0]}`,
            representationSlot: "default",
          },
        ]);
        expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
      } finally {
        await ctx.cleanup();
      }
    });

    it("shares aired and parent/season/episode monitoring eligibility", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        const { repository, seriesId, episodes } = await seriesFixture(db);
        await repository.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: 2,
          airDate: "2099-01-01",
        });
        await repository.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 3 });
        await repository.addEpisode(seriesId, {
          seasonNumber: 1,
          episodeNumber: 4,
          airDate: "2020-01-01",
          monitored: false,
        });
        await repository.addSeason(seriesId, 2);
        await repository.addEpisode(seriesId, {
          seasonNumber: 2,
          episodeNumber: 1,
          airDate: "2020-01-01",
        });
        await repository.setSeasonMonitored(seriesId, 2, false);
        expect((await page(db, seriesId)).map((target) => target.resourceRef)).toEqual([
          `episode:${episodes[0]}`,
        ]);
        await repository.setSeriesMonitored(seriesId, false);
        expect(await page(db, seriesId)).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("keeps the missing required sibling when one representation already has a file", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        await dualProfile(db);
        const fixture = await seriesFixture(db);
        const fileId = randomUUID();
        const now = nowIso();
        await db
          .insertInto("file_assets")
          .values({
            id: fileId,
            path: "/synthetic/scoped-hd.mkv",
            size_bytes: 100,
            mtime: null,
            media_info: null,
            discovered_at: now,
            verified_at: now,
            missing_since: null,
            created_at: now,
            updated_at: now,
            device_id: null,
            inode: null,
            link_count: null,
            quick_hash: null,
            import_quality: "Bluray-1080p",
            post_processing_until: null,
          })
          .execute();
        const reps = new EpisodeRepresentationRepository(db);
        const hd = await reps.ensureSlot({
          episodeIdentityId: fixture.episodes[0]!,
          slotKey: "default",
          monitored: true,
        });
        await reps.attachFile(hd, fileId);
        expect(await page(db, fixture.seriesId)).toEqual([
          {
            resourceRef: `episode:${fixture.episodes[0]}`,
            cursorKey: `e:${fixture.episodes[0]}:r:uhd`,
            representationSlot: "uhd",
          },
        ]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("pages more than fifty slot targets without dropping siblings at a cursor boundary", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        await dualProfile(db);
        const fixture = await seriesFixture(db, 53);
        await seriesFixture(db, 3);
        const actual = [];
        let cursor: string | null = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          const result = await listSeriesSearchTargets(db, fixture.seriesId, cursor, 49);
          const batch = result.targets;
          expect(batch.length).toBeLessThanOrEqual(49);
          actual.push(...batch);
          cursor = result.nextCursor;
          if (result.complete) break;
        }
        expect(actual).toHaveLength(106);
        expect(new Set(actual.map((target) => target.cursorKey)).size).toBe(106);
        const expected = fixture.episodes.flatMap((id) =>
          ["default", "uhd"].map((slot) => `e:${id}:r:${slot}`)
        );
        expect(new Set(actual.map((target) => target.cursorKey))).toEqual(new Set(expected));
        expect(await page(db, fixture.seriesId, cursor)).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("honors a parent-Series exclusion before projecting child acquisition targets", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        const fixture = await seriesFixture(db);
        await new AcquisitionExclusionRepository(db).record({
          scopeType: "item",
          resourceRef: `series:${fixture.seriesId}`,
          title: "Held Series",
          reason: "Synthetic reviewed exclusion",
        });
        expect(await page(db, fixture.seriesId)).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("uses the encoded cursor order for non-ASCII representation slot names", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        const keys = ["a", "z", "\u00e9"];
        await new RepresentationProfileRepository(db).create({
          name: "Encoded cursor siblings",
          domain: "series",
          isDefault: true,
          slots: keys.map((key) => ({
            key,
            label: key,
            clientTag: key,
            qualityProfileId: null,
            rootFolderId: null,
            required: true,
          })),
        });
        const fixture = await seriesFixture(db);
        const cursors: string[] = [];
        let after: string | null = null;
        for (let attempt = 0; attempt < 5; attempt++) {
          const batch = await page(db, fixture.seriesId, after, 1);
          if (!batch.length) break;
          cursors.push(batch[0]!.cursorKey);
          after = batch[0]!.cursorKey;
        }
        const expected = keys
          .map((key) => `e:${fixture.episodes[0]}:r:${encodeURIComponent(key)}`)
          .sort((a, b) => a.localeCompare(b));
        expect(cursors).toEqual(expected);
      } finally {
        await ctx.cleanup();
      }
    });

    it("bounds each candidate read for a large selected Series", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        const fixture = await seriesFixture(db, 231);
        const queries = new WeakSet<object>();
        const sizes: number[] = [];
        const plugin: Parameters<Db["withPlugin"]>[0] = {
          transformQuery(args) {
            if (
              args.node.kind === "SelectQueryNode" &&
              JSON.stringify(args.node.from).includes('"episodes"')
            )
              queries.add(args.queryId);
            return args.node;
          },
          async transformResult(args) {
            if (queries.has(args.queryId)) sizes.push(args.result.rows.length);
            return args.result;
          },
        };
        expect(await page(db.withPlugin(plugin), fixture.seriesId, null, 1)).toHaveLength(1);
        expect(sizes).toHaveLength(1);
        expect(Math.max(...sizes)).toBeLessThanOrEqual(200);
      } finally {
        await ctx.cleanup();
      }
    });

    it("preserves child and representation exclusion semantics", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        await dualProfile(db);
        const fixture = await seriesFixture(db, 2);
        const blocks = new AcquisitionExclusionRepository(db);
        await blocks.record({
          scopeType: "item",
          resourceRef: `episode:${fixture.episodes[0]}`,
          title: "Held Episode",
          reason: "Synthetic item fence",
        });
        await blocks.record({
          scopeType: "representation",
          resourceRef: `episode:${fixture.episodes[1]}`,
          representationSlot: "uhd",
          title: "Held UHD",
          reason: "Synthetic slot fence",
        });
        expect(await page(db, fixture.seriesId)).toEqual([
          {
            resourceRef: `episode:${fixture.episodes[1]}`,
            cursorKey: `e:${fixture.episodes[1]}:r:default`,
            representationSlot: "default",
          },
        ]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("progresses a zero-target page without scanning the entire selected Series", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        await new RepresentationProfileRepository(db).create({
          name: "No required slots",
          domain: "series",
          isDefault: true,
          slots: [
            {
              key: "default",
              label: "Optional",
              clientTag: "optional",
              qualityProfileId: null,
              rootFolderId: null,
              required: false,
            },
          ],
        });
        const fixture = await seriesFixture(db, 231);
        // A4: the "has a live file / wanted slot" test runs in SQL, so episodes without any
        // wanted slot are never fetched; the scan completes at once instead of paging through
        // 231 ineligible rows (which the old JS filter had to do 200 at a time).
        const first = await listSeriesSearchTargets(db, fixture.seriesId, null, 1);
        expect(first.targets).toEqual([]);
        expect(first.complete).toBe(true);
        expect(first.nextCursor).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });

    it("honors a parent-Series representation exclusion without hiding its required sibling", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        await dualProfile(db);
        const fixture = await seriesFixture(db);
        await new AcquisitionExclusionRepository(db).record({
          scopeType: "representation",
          resourceRef: `series:${fixture.seriesId}`,
          representationSlot: "uhd",
          title: "Held Series UHD",
          reason: "Synthetic parent slot fence",
        });
        expect(
          (await page(db, fixture.seriesId)).map((target) => target.representationSlot)
        ).toEqual(["default"]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("does not infer targets for an unknown or deleted canonical Series", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        const fixture = await seriesFixture(db);
        expect(await page(db, randomUUID())).toEqual([]);
        await db.deleteFrom("series").where("identity_id", "=", fixture.seriesId).execute();
        expect(await page(db, fixture.seriesId)).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("rejects an invalid scope, wrong domain and unbounded page size", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        await ensureDefaultPolicies(db);
        const id = randomUUID();
        await expect(page(db, "")).rejects.toThrow(/identity/i);
        await expect(page(db, id, null, 0)).rejects.toThrow(/limit/i);
        await expect(page(db, id, null, 201)).rejects.toThrow(/limit/i);
        await expect(page(db, id, null, 51)).rejects.toThrow(/limit/i);
        await expect(page(db, id, "m:unrelated")).rejects.toThrow(/cursor/i);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

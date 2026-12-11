import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { sql } from "@mediarr/database";
import { IdentityRepository, MovieRepository, RepresentationProfileRepository, RootFolderRepository } from "@mediarr/domain";
import { QUALITIES, lockCustomFormats } from "@mediarr/release-engine";
import { planFromArr } from "./plan.js";
import type { ArrSnapshot } from "./arr.js";
import { applyPlan } from "./apply.js";
import { arrProfileRootRepairKey } from "./arr-profile-root-repair.js";
import { readArrDefaultSetup } from "./arr-policy-repair.js";
import { planHash } from "./types.js";
import {
  listArrProfileTargets,
  readArrProfileTarget,
  type ArrProfileAssignment,
} from "./arr-profile-policy.js";

const native = {
  id: "native-target",
  name: "One",
  items: JSON.stringify(["WEBDL-1080p"]),
  quality_groups: null,
  cutoff: "WEBDL-1080p",
  upgrades_allowed: 0,
  min_format_score: 0,
  cutoff_format_score: null,
  format_scores: "{}",
  size_limits: "{}",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

function donor(): ArrSnapshot {
  const items = QUALITIES.map((name, id) => ({ quality: { id: id + 1, name }, allowed: true }));
  return {
    source: { app: "radarr", version: "fixture", location: "http://fixture" },
    movies: [{ tmdbId: 123, title: "Mapped", qualityProfileId: 1 }],
    series: [],
    episodesBySeriesId: new Map(),
    artists: [],
    albumsByArtistId: new Map(),
    tracksByAlbumId: new Map(),
    authors: [],
    qualityProfiles: [{ id: 1, name: "One", items, cutoff: 1 }],
    qualityDefinitions: items.map(({ quality }) => ({
      id: quality.id + 100,
      quality,
      minSize: 1,
      preferredSize: 10,
      maxSize: 20,
    })),
    customFormats: [],
    namingConfig: null,
    delayProfiles: [],
    tags: [],
    rootFolders: [],
    indexers: [],
    downloadClients: [],
    languageProfiles: [],
  };
}
for (const dialect of await testDialects())
  describe(`Explicit Arr profile targets [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await ctx.cleanup();
    });
    async function choice(snapshot = donor()): Promise<ArrProfileAssignment> {
      const plan = await planFromArr(ctx.handle.db, snapshot, { arrSizePolicy: "native-reviewed" });
      const target = (await listArrProfileTargets(ctx.handle.db)).find(
        (row) => row.id === native.id
      )!;
      return {
        source: plan.arrProfileCandidates![0]!.source,
        target: { id: target.id, revision: target.revision },
      };
    }
    it("copies a reviewed native quality policy with the held donor scores", async () => {
      const db = ctx.handle.db;
      await db.insertInto("quality_profiles").values(native).execute();
      const snapshot = donor();
      snapshot.customFormats = [
        {
          id: 13,
          name: "Codec",
          specifications: [
            { implementation: "ReleaseTitleSpecification", fields: { value: "x265" } },
          ],
        },
      ];
      snapshot.qualityProfiles[0]!.items = [
        { quality: { id: 1, name: "Unsupported" }, allowed: true },
      ];
      snapshot.qualityProfiles[0]!.formatItems = [{ format: 13, name: "Codec", score: -42 }];
      snapshot.qualityProfiles[0]!.minFormatScore = -10;
      const preview = await planFromArr(db, snapshot, { arrSizePolicy: "native-reviewed" });
      expect(preview.items.some((item) => item.kind === "movie")).toBe(false);
      expect(preview.arrProfileCandidates).toEqual([
        expect.objectContaining({ name: "One", qualityBasis: true }),
      ]);
      const mapping = await choice(snapshot);
      const options = {
        arrSizePolicy: "native-reviewed" as const,
        arrProfileAssignments: [mapping],
      };
      const reviewed = await planFromArr(db, snapshot, options);
      expect(reviewed.items.find((item) => item.kind === "quality-profile")).toMatchObject({
        action: "create",
        payload: {
          allowed: ["WEBDL-1080p"],
          cutoff: "WEBDL-1080p",
          minFormatScore: -10,
          qualityBasis: { id: native.id, revision: mapping.target.revision },
        },
      });
      const changed = structuredClone(snapshot);
      changed.qualityProfiles[0]!.formatItems = [{ format: 13, name: "Codec", score: -43 }];
      await expect(planFromArr(db, changed, options)).rejects.toThrow(/review/i);
      expect((await applyPlan(db, reviewed)).failed).toEqual([]);
      const profiles = await db.selectFrom("quality_profiles").selectAll().execute();
      expect(profiles.find((row) => row.id === native.id)).toEqual(expect.objectContaining(native));
      const copy = profiles.find((row) => row.id !== native.id)!;
      const format = await db
        .selectFrom("custom_formats")
        .select("id")
        .where("name", "=", "Codec")
        .executeTakeFirstOrThrow();
      expect(JSON.parse(copy.format_scores)).toEqual({ [format.id]: -42 });
      const movie = await db
        .selectFrom("movies")
        .select("representation_profile_id")
        .executeTakeFirstOrThrow();
      const representation = await db
        .selectFrom("representation_profiles")
        .select("slots")
        .where("id", "=", movie.representation_profile_id!)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(representation.slots)[0].qualityProfileId).toEqual(copy.id);
      expect(await applyPlan(db, await planFromArr(db, snapshot, options))).toMatchObject({
        failed: [],
        created: 0,
      });
      await db
        .updateTable("quality_profiles")
        .set({ size_limits: JSON.stringify({ "WEBDL-1080p": { unit: "MiB/min", max: 99 } }) })
        .where("id", "=", native.id)
        .execute();
      expect(
        (await applyPlan(db, reviewed)).failed.some((row) => row.kind === "quality-profile")
      ).toBe(true);
    });
    it("preserves the exact legacy video revision when nullable audio policy is added", async () => {
      await ctx.handle.db.insertInto("quality_profiles").values(native).execute();
      const legacyRow = Object.fromEntries(
        Object.entries(native).sort(([a], [b]) => a.localeCompare(b))
      );
      const expectedRevision = createHash("sha256")
        .update(JSON.stringify({ archived: null, formats: {}, row: legacyRow }))
        .digest("hex");
      const original = await readArrProfileTarget(ctx.handle.db, native.id);
      expect(original.revision).toBe(expectedRevision);
      await sql`update quality_profiles set audio_policy = ${JSON.stringify({ version: 1, target: { version: 1, tier: "lossy" } })} where id = ${native.id}`.execute(
        ctx.handle.db
      );
      expect(await readArrProfileTarget(ctx.handle.db, native.id)).toEqual(original);
    });

    it("retains the qualified source for an explicit choice when a same-name native policy differs", async () => {
      await ctx.handle.db
        .insertInto("quality_profiles")
        .values({
          id: "native-target",
          name: "One",
          items: JSON.stringify(["WEBDL-1080p"]),
          quality_groups: null,
          cutoff: "WEBDL-1080p",
          upgrades_allowed: 0,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        })
        .execute();
      const plan = await planFromArr(ctx.handle.db, donor(), { arrSizePolicy: "native-reviewed" });
      expect(plan.items.some((item) => item.kind === "movie")).toBe(false);
      expect((plan as unknown as { arrProfileCandidates: unknown[] }).arrProfileCandidates).toEqual(
        [
          {
            name: "One",
            source: {
              key: '["radarr","http://fixture",1]',
              app: "radarr",
              location: "http://fixture",
              sourceId: 1,
              fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
            },
          },
        ]
      );
    });
    for (const app of ["radarr", "sonarr"] as const)
      it(`assigns a reviewed ${app} source to a different existing policy without updating it or defaults`, async () => {
        await ctx.handle.db.insertInto("quality_profiles").values(native).execute();
        const snapshot = donor();
        snapshot.source.app = app;
        const mapping = await choice(snapshot);
        const plan = await planFromArr(ctx.handle.db, snapshot, {
          arrSizePolicy: "native-reviewed",
          arrProfileAssignments: [mapping],
        });
        expect(plan.unsupported).toEqual([]);
        expect(plan.items.find((item) => item.kind === "quality-profile")!.action).toBe(
          "skip-exists"
        );
        const before = await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute();
        expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
        const movie = await ctx.handle.db
          .selectFrom("movies")
          .selectAll()
          .executeTakeFirstOrThrow();
        const representation = await ctx.handle.db
          .selectFrom("representation_profiles")
          .selectAll()
          .where("id", "=", movie.representation_profile_id!)
          .executeTakeFirstOrThrow();
        expect(representation.is_default).toBe(0);
        expect(JSON.parse(representation.slots)[0].qualityProfileId).toBe(native.id);
        expect(await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute()).toEqual(
          before
        );
        // Replay keeps both the representation and pre-existing entity unchanged.
        const existing = await ctx.handle.db.selectFrom("movies").selectAll().execute();
        await applyPlan(
          ctx.handle.db,
          await planFromArr(ctx.handle.db, snapshot, {
            arrSizePolicy: "native-reviewed",
            arrProfileAssignments: [mapping],
          })
        );
        expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toEqual(existing);
        expect(
          await ctx.handle.db.selectFrom("representation_profiles").selectAll().execute()
        ).toHaveLength(1);
      });
    it("replays a recorded root repair and assigns a new title to the same imported profile", async () => {
      const db = ctx.handle.db;
      await db.insertInto("quality_profiles").values(native).execute();
      const roots = new RootFolderRepository(db);
      const old = await roots.create({ domain: "movie", path: "/config/media/movies", label: "Old" });
      const target = await roots.create({ domain: "movie", path: "/Films", label: "Native" });
      const profiles = new RepresentationProfileRepository(db);
      await profiles.create({ name: "Global", domain: "movie", isDefault: true, slots: [{
        key: "default", label: "Standard", qualityProfileId: native.id,
        rootFolderId: old, clientTag: null, required: true,
      }] });
      const snapshot = donor();
      const mapping = await choice(snapshot);
      const preview = async () => ({
        ...await planFromArr(db, snapshot, {
          arrSizePolicy: "native-reviewed", arrProfileAssignments: [mapping],
        }),
        arrDefaultSetupRevision: (await readArrDefaultSetup(db, "movie")).revision,
      });
      const apply = async () => applyPlan(db, await preview());
      expect((await apply()).failed).toEqual([]);
      const first = await db.selectFrom("movies").selectAll().executeTakeFirstOrThrow();
      const profileId = first.representation_profile_id!;
      const stored = await db.selectFrom("representation_profiles").selectAll()
        .where("id", "=", profileId).executeTakeFirstOrThrow();
      const original = JSON.parse(stored.slots)[0];
      snapshot.movies.push({ tmdbId: 124, title: "New title", qualityProfileId: 1 });
      const superseded = await preview();
      await profiles.update(profileId, { slots: [{ ...original, rootFolderId: target }] });
      await db.insertInto("app_settings").values({
        key: arrProfileRootRepairKey(profileId),
        value: JSON.stringify({ sourceKey: mapping.source.key, previousRootFolderId: old, rootFolderId: target }),
        updated_at: native.updated_at,
      }).execute();
      expect(planHash(await preview())).not.toBe(planHash(superseded));
      expect((await applyPlan(db, superseded)).failed).toEqual([
        expect.objectContaining({ name: "New title", error: expect.stringMatching(/layout changed/i) }),
      ]);
      expect((await apply()).failed).toEqual([]);
      const movies = await db.selectFrom("movies").selectAll().orderBy("title").execute();
      expect(movies.map(row => row.representation_profile_id)).toEqual([profileId, profileId]);
      expect(movies[0]).toEqual(first);
      expect(await db.selectFrom("representation_profiles").selectAll().execute()).toHaveLength(2);
      await profiles.update(profileId, { slots: [{ ...original, rootFolderId: target, clientTag: "unreviewed" }] });
      snapshot.movies.push({ tmdbId: 125, title: "Wrong profile", qualityProfileId: 1 });
      expect((await apply()).failed).toHaveLength(1);
      expect(await db.selectFrom("movies").selectAll().execute()).toHaveLength(2);
    });

    it("renews exact Arr assignments after both the default and imported roots have been repaired", async () => {
      const db = ctx.handle.db;
      await db.insertInto("quality_profiles").values(native).execute();
      const roots = new RootFolderRepository(db);
      const old = await roots.create({ domain: "movie", path: "/config/media/movies", label: "Old" });
      const target = await roots.create({ domain: "movie", path: "/Films", label: "Native" });
      const profiles = new RepresentationProfileRepository(db);
      const slot = { key: "default", label: "Standard", qualityProfileId: native.id,
        rootFolderId: old, clientTag: null, required: true };
      const defaultId = await profiles.create({ name: "Global", domain: "movie", isDefault: true, slots: [slot] });
      const snapshot = donor();
      snapshot.customFormats = [{
        id: 13, name: "Codec", specifications: [
          { implementation: "ReleaseTitleSpecification", fields: { value: "x265" } },
        ],
      }];
      snapshot.qualityProfiles[0]!.items = [{ quality: { id: 1, name: "Unsupported" }, allowed: true }];
      snapshot.qualityProfiles[0]!.formatItems = [{ format: 13, name: "Codec", score: -42 }];
      const mode = { arrSizePolicy: "native-reviewed" as const, arrPolicyRepair: true as const };
      const source = (await planFromArr(db, snapshot, mode)).arrProfileCandidates![0]!.source;
      const mapping = { ...await choice(snapshot), source };
      const options = { ...mode, arrProfileAssignments: [mapping] };
      const movieId = await new MovieRepository(db).create({ title: "Mapped" });
      await new IdentityRepository(db).setExternalAlias(movieId, { provider: "tmdb", namespace: "movie", value: "123" });
      const initial = await applyPlan(db, await planFromArr(db, snapshot, options), undefined, {
        assignExistingArrProfile: async (trx, _kind, id, profileId) => {
          await trx.updateTable("movies").set({ representation_profile_id: profileId }).where("identity_id", "=", id).execute();
        },
      });
      expect(initial.failed).toEqual([]);
      const movie = await db.selectFrom("movies").selectAll().executeTakeFirstOrThrow();
      const profileId = movie.representation_profile_id!;
      const imported = await db.selectFrom("representation_profiles").selectAll()
        .where("id", "=", profileId).executeTakeFirstOrThrow();
      const repaired = { ...JSON.parse(imported.slots)[0], rootFolderId: target };
      await profiles.update(defaultId, { slots: [{ ...slot, rootFolderId: target }] });
      await profiles.update(profileId, { slots: [repaired] });
      await db.insertInto("app_settings").values({
        key: arrProfileRootRepairKey(profileId),
        value: JSON.stringify({ sourceKey: mapping.source.key, previousRootFolderId: old, rootFolderId: target }),
        updated_at: native.updated_at,
      }).execute();
      const assign = vi.fn(async () => { throw new Error("Existing assignments must be preserved"); });
      const preview = async () => planFromArr(db, snapshot, { ...options, arrPolicyRepair: true });
      const renewed = await preview();
      expect(renewed.items.find(item => item.kind === "movie")).toMatchObject({
        action: "merge", existingIdentityId: movie.identity_id,
      });
      const result = await applyPlan(db, renewed, undefined, { assignExistingArrProfile: assign });
      expect(result.failed).toEqual([]);
      expect(assign).not.toHaveBeenCalled();
      expect(await db.selectFrom("movies").selectAll().execute()).toEqual([movie]);
      expect(await db.selectFrom("representation_profiles").select("id").execute()).toHaveLength(2);
      await profiles.update(profileId, { slots: [{ ...repaired, clientTag: "unreviewed" }] });
      expect((await applyPlan(db, await preview(), undefined, { assignExistingArrProfile: assign })).failed)
        .toEqual([expect.objectContaining({ error: expect.stringMatching(/manual review/) })]);
    });

    it("rejects unused, duplicate, tampered and unsupported mappings rather than silently dropping them", async () => {
      await ctx.handle.db.insertInto("quality_profiles").values(native).execute();
      const mapping = await choice();
      for (const mappings of [
        [mapping, mapping],
        [{ ...mapping, source: { ...mapping.source, sourceId: 9 } }],
        [{ ...mapping, source: { ...mapping.source, location: "http://other" } }],
        [{ ...mapping, source: { ...mapping.source, fingerprint: "a".repeat(64) } }],
        [{ ...mapping, target: { ...mapping.target, revision: "b".repeat(64) } }],
      ])
        await expect(
          planFromArr(ctx.handle.db, donor(), {
            arrSizePolicy: "native-reviewed",
            arrProfileAssignments: mappings,
          })
        ).rejects.toThrow();
      for (const changed of [
        { qualityDefinitions: null },
        { qualityProfiles: [] },
        { qualityProfilesReadFailed: true },
        { source: { app: "lidarr" as const, version: "fixture", location: "http://fixture" } },
      ])
        await expect(
          planFromArr(
            ctx.handle.db,
            { ...donor(), ...changed },
            { arrSizePolicy: "native-reviewed", arrProfileAssignments: [mapping] }
          )
        ).rejects.toThrow();
      await expect(
        planFromArr(ctx.handle.db, donor(), { arrProfileAssignments: [mapping] })
      ).rejects.toThrow();
      expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toEqual([]);
    });
    it("assigns a real Sonarr-shaped series/episode import to the selected native policy", async () => {
      await ctx.handle.db.insertInto("quality_profiles").values(native).execute();
      const snapshot = donor();
      snapshot.source.app = "sonarr";
      snapshot.movies = [];
      snapshot.series = [
        { id: 7, tvdbId: 123, title: "Mapped series", qualityProfileId: 1, monitored: false },
      ];
      snapshot.episodesBySeriesId.set(7, [
        { seasonNumber: 1, episodeNumber: 1, title: "Mapped episode", runtime: 45 },
      ]);
      const mapping = await choice(snapshot);
      const plan = await planFromArr(ctx.handle.db, snapshot, {
        arrSizePolicy: "native-reviewed",
        arrProfileAssignments: [mapping],
      });
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      const series = await ctx.handle.db.selectFrom("series").selectAll().executeTakeFirstOrThrow();
      expect(series.monitored).toBe(0);
      const representation = await ctx.handle.db
        .selectFrom("representation_profiles")
        .selectAll()
        .where("id", "=", series.representation_profile_id!)
        .executeTakeFirstOrThrow();
      expect(representation.domain).toBe("series");
      expect(representation.is_default).toBe(0);
      expect(JSON.parse(representation.slots)[0].qualityProfileId).toBe(native.id);
      expect(await ctx.handle.db.selectFrom("episodes").selectAll().execute()).toHaveLength(1);
      expect(await ctx.handle.db.selectFrom("movies").selectAll().execute()).toEqual([]);
      expect(await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute()).toEqual([
        { ...native, audio_policy: null, comic_policy: null },
      ]);
    });
    for (const drift of ["edit", "rename", "archive", "delete"] as const)
      it(`refuses target ${drift} at rebuild and transaction-time without identities or aliases`, async () => {
        await ctx.handle.db.insertInto("quality_profiles").values(native).execute();
        const mapping = await choice();
        const options = {
          arrSizePolicy: "native-reviewed" as const,
          arrProfileAssignments: [mapping],
        };
        const plan = await planFromArr(ctx.handle.db, donor(), options);
        if (drift === "edit")
          await ctx.handle.db
            .updateTable("quality_profiles")
            .set({ upgrades_allowed: 1 })
            .where("id", "=", native.id)
            .execute();
        if (drift === "rename")
          await ctx.handle.db
            .updateTable("quality_profiles")
            .set({ name: "Operator renamed" })
            .where("id", "=", native.id)
            .execute();
        if (drift === "archive")
          await ctx.handle.db
            .insertInto("app_settings")
            .values({
              key: `policy.profile.archived:${native.id}`,
              value: "fixture",
              updated_at: native.updated_at,
            })
            .execute();
        if (drift === "delete")
          await ctx.handle.db.deleteFrom("quality_profiles").where("id", "=", native.id).execute();
        await expect(planFromArr(ctx.handle.db, donor(), options)).rejects.toThrow();
        const result = await applyPlan(ctx.handle.db, plan);
        expect(result.failed.some((row) => row.kind === "movie")).toBe(true);
        for (const table of [
          "movies",
          "media_identities",
          "external_aliases",
          "representation_profiles",
        ] as const)
          expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
      });
    it("rechecks the target in each media transaction after the policy batch committed", async () => {
      await ctx.handle.db.insertInto("quality_profiles").values(native).execute();
      const mapping = await choice();
      const plan = await planFromArr(ctx.handle.db, donor(), {
        arrSizePolicy: "native-reviewed",
        arrProfileAssignments: [mapping],
      });
      const db = ctx.handle.db;
      const transaction = db.transaction.bind(db);
      let count = 0;
      vi.spyOn(db, "transaction").mockImplementation(() => {
        const builder = transaction();
        const wrapper = Object.create(builder) as typeof builder;
        wrapper.execute = async (callback) => {
          if (++count === 2)
            await db
              .updateTable("quality_profiles")
              .set({ upgrades_allowed: 1 })
              .where("id", "=", native.id)
              .execute();
          return builder.execute(callback);
        };
        return wrapper;
      });
      const result = await applyPlan(db, plan);
      expect(count).toBe(2);
      expect(result.failed.some((row) => row.kind === "quality-profile")).toBe(false);
      expect(result.failed.some((row) => row.kind === "movie")).toBe(true);
      expect(await db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
      expect(await db.selectFrom("external_aliases").selectAll().execute()).toEqual([]);
    });
    it("witnesses target custom-format semantics even when the donor has no scored formats", async () => {
      await ctx.handle.db
        .insertInto("custom_formats")
        .values({
          id: "native-format",
          name: "Native penalty",
          spec: JSON.stringify({ conditions: [{ type: "title", patterns: ["OLD"] }] }),
          media_domains: JSON.stringify(["movie"]),
          trash_id: null,
          created_at: native.created_at,
          updated_at: native.updated_at,
        })
        .execute();
      await ctx.handle.db
        .insertInto("quality_profiles")
        .values({ ...native, format_scores: JSON.stringify({ "native-format": -100 }) })
        .execute();
      const mapping = await choice();
      const targetBefore = (await listArrProfileTargets(ctx.handle.db))[0]!;
      const options = {
        arrSizePolicy: "native-reviewed" as const,
        arrProfileAssignments: [mapping],
      };
      const plan = await planFromArr(ctx.handle.db, donor(), options);
      await ctx.handle.db
        .updateTable("custom_formats")
        .set({ spec: JSON.stringify({ conditions: [{ type: "title", patterns: ["NEW"] }] }) })
        .where("id", "=", "native-format")
        .execute();
      const targetAfter = (await listArrProfileTargets(ctx.handle.db))[0]!;
      expect(targetAfter.revision).not.toBe(targetBefore.revision);
      expect(targetAfter.fingerprint).not.toBe(targetBefore.fingerprint);
      await expect(planFromArr(ctx.handle.db, donor(), options)).rejects.toThrow();
      expect(
        (await applyPlan(ctx.handle.db, plan)).failed.some((row) => row.kind === "movie")
      ).toBe(true);
      expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
      await ctx.handle.db
        .updateTable("custom_formats")
        .set({ media_domains: JSON.stringify(["series"]) })
        .where("id", "=", "native-format")
        .execute();
      expect((await listArrProfileTargets(ctx.handle.db))[0]!.fingerprint).not.toBe(
        targetAfter.fingerprint
      );
    });
    it("does not advertise archived, malformed, non-video or missing-format targets", async () => {
      await ctx.handle.db
        .insertInto("quality_profiles")
        .values([
          native,
          { ...native, id: "archived", name: "Archived" },
          { ...native, id: "malformed", name: "Malformed", items: "{" },
          { ...native, id: "book", name: "Book", items: '["EPUB"]', cutoff: "EPUB" },
          {
            ...native,
            id: "missing-format",
            name: "Missing format",
            format_scores: '{"missing":100}',
          },
        ])
        .execute();
      await ctx.handle.db
        .insertInto("app_settings")
        .values({
          key: "policy.profile.archived:archived",
          value: "fixture",
          updated_at: native.updated_at,
        })
        .execute();
      expect((await listArrProfileTargets(ctx.handle.db)).map((row) => row.id)).toEqual([
        native.id,
      ]);
    });
    it.skipIf(dialect.name !== "postgres")(
      "waits for a concurrent Studio-lock writer then refuses its changed policy",
      async () => {
        await ctx.handle.db.insertInto("quality_profiles").values(native).execute();
        const mapping = await choice();
        const plan = await planFromArr(ctx.handle.db, donor(), {
          arrSizePolicy: "native-reviewed",
          arrProfileAssignments: [mapping],
        });
        let release!: () => void;
        let ready!: () => void;
        const held = new Promise<void>((resolve) => {
          ready = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const writer = ctx.handle.db.transaction().execute(async (tx) => {
          await lockCustomFormats(tx);
          ready();
          await gate;
          await tx
            .updateTable("quality_profiles")
            .set({ upgrades_allowed: 1 })
            .where("id", "=", native.id)
            .execute();
        });
        await held;
        const applying = applyPlan(ctx.handle.db, plan);
        try {
          let blocked = false;
          for (let attempt = 0; attempt < 40 && !blocked; attempt++) {
            const result = await sql<{
              count: string;
            }>`select count(*)::text as count from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query ilike '%app_settings%'`.execute(
              ctx.handle.db
            );
            blocked = Number(result.rows[0]!.count) > 0;
            if (!blocked) await new Promise((resolve) => setTimeout(resolve, 50));
          }
          expect(blocked, "actual policy SQL must be waiting on the Studio lock").toBe(true);
        } finally {
          release();
          await writer;
        }
        const result = await applying;
        expect(result.failed.some((row) => row.kind === "movie")).toBe(true);
        expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual(
          []
        );
        expect(await ctx.handle.db.selectFrom("external_aliases").selectAll().execute()).toEqual(
          []
        );
      }
    );
    it("binds the target to representation identity without changing previously imported routing", async () => {
      await ctx.handle.db.insertInto("quality_profiles").values(native).execute();
      const first = await choice();
      await applyPlan(
        ctx.handle.db,
        await planFromArr(ctx.handle.db, donor(), {
          arrSizePolicy: "native-reviewed",
          arrProfileAssignments: [first],
        })
      );
      const prior = await ctx.handle.db
        .selectFrom("representation_profiles")
        .selectAll()
        .executeTakeFirstOrThrow();
      await ctx.handle.db
        .insertInto("quality_profiles")
        .values({ ...native, id: "other-target", name: "Another policy" })
        .execute();
      const other = (await listArrProfileTargets(ctx.handle.db)).find(
        (row) => row.id === "other-target"
      )!;
      const second = { source: first.source, target: { id: other.id, revision: other.revision } };
      const snapshot = donor();
      snapshot.movies.push({ tmdbId: 456, title: "Later", qualityProfileId: 1 });
      const plan = await planFromArr(ctx.handle.db, snapshot, {
        arrSizePolicy: "native-reviewed",
        arrProfileAssignments: [second],
      });
      expect((await applyPlan(ctx.handle.db, plan)).failed).toEqual([]);
      expect(
        await ctx.handle.db
          .selectFrom("representation_profiles")
          .selectAll()
          .where("id", "=", prior.id)
          .executeTakeFirstOrThrow()
      ).toEqual(prior);
      expect(
        await ctx.handle.db.selectFrom("representation_profiles").selectAll().execute()
      ).toHaveLength(2);
      const unmapped = await planFromArr(ctx.handle.db, snapshot, {
        arrSizePolicy: "native-reviewed",
      });
      expect(planHash(plan)).not.toBe(planHash(unmapped));
    });
  });

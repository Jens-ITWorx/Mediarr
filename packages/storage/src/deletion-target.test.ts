import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { DeletionExecutor } from "./deletion.js";
import {
  assertDeletionTargetCurrent,
  hasOtherDeletionTargetReferences,
  hasOtherAudiobookPartReferences,
  DeletionTargetConflict,
  parseDeletionTargetWitness,
  type DeletionTargetWitness,
} from "./deletion-target.js";
import { sourceContentSnapshot, verifiedMove } from "./fsops.js";
import { OwnershipGraph } from "./ownership.js";
import { RecycleBin } from "./recycle.js";
import { testRecycler } from "./testing.js";
import * as deletionTargets from "./deletion-target.js";

const valid = {
  kind: "podcast-episode",
  episodeId: "episode-a",
  showId: "show-a",
  fileAssetId: "opaque-file-a",
} as const;

type PodcastWitness = Extract<DeletionTargetWitness, { kind: "podcast-episode" }>;

describe("deletion target schema", () => {
  it.each([
    null,
    undefined,
    {},
    Buffer.from("binary"),
    { ...valid, kind: "movie" },
    { ...valid, extra: true },
    { ...valid, episodeId: undefined },
    { ...valid, showId: null },
    { ...valid, fileAssetId: Buffer.from("binary") },
    { ...valid, episodeId: "" },
    { ...valid, showId: "x".repeat(201) },
    { ...valid, fileAssetId: 42 },
    { ...valid, fileAssetId: "x".repeat(201) },
  ])("refuses malformed witness %j", (value) => {
    expect(() => parseDeletionTargetWitness(value)).toThrow(DeletionTargetConflict);
  });

  it("returns an immutable independent witness, preserving bounded opaque IDs", () => {
    const input = { ...valid, fileAssetId: "\u8b58".repeat(150) };
    const target = parseDeletionTargetWitness(input);
    input.fileAssetId = "replacement";
    expect(Object.isFrozen(target)).toBe(true);
    expect(target.fileAssetId).toBe("\u8b58".repeat(150));
    expect(Reflect.set(target, "showId", "other-show")).toBe(false);
  });
});

for (const dialect of await testDialects()) {
  describe(`deletion target lifecycle (${dialect.name})`, () => {
    let ctx: TestDbContext;
    let root: string;
    let scopes: {
      target: PodcastWitness;
      file: { id: string; path: string };
      bytes: Buffer;
    }[];

    it("reports even the owning canonical consumer for a detached derived-file inspection", async () => {
      const { target, file } = scopes[0]!;
      expect(await hasOtherDeletionTargetReferences(ctx.handle.db, target)).toBe(false);
      expect(await deletionTargets.hasCanonicalFileReferences(ctx.handle.db, file.id)).toBe(true);
      expect(
        await ctx.handle.db
          .selectFrom("podcast_episodes")
          .select("file_asset_id")
          .where("identity_id", "=", target.episodeId)
          .executeTakeFirstOrThrow()
      ).toEqual({ file_asset_id: file.id });
    });
    it("reports no canonical consumer after the actual detached mapping is cleared", async () => {
      const { target, file } = scopes[0]!;
      await ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: null })
        .where("identity_id", "=", target.episodeId)
        .execute();
      expect(await deletionTargets.hasCanonicalFileReferences(ctx.handle.db, file.id)).toBe(false);
      expect(existsSync(file.path)).toBe(true);
    });

    beforeEach(async () => {
      root = mkdtempSync(path.join(tmpdir(), "mediarr-deletion-target-"));
      ctx = await dialect.create();
      scopes = [];
      const db = ctx.handle.db;
      const now = "2020-01-01T00:00:00.000Z";
      for (const name of ["a", "b"]) {
        const showId = randomUUID(),
          episodeId = randomUUID(),
          fileAssetId = `opaque-${randomUUID()}`;
        const file = { id: fileAssetId, path: path.join(root, `${name}.mp3`) };
        const bytes = Buffer.from(`exact synthetic ${name} bytes`);
        writeFileSync(file.path, bytes);
        await db
          .insertInto("media_identities")
          .values([
            { id: showId, kind: "podcast-show", created_at: now, updated_at: now },
            { id: episodeId, kind: "podcast-episode", created_at: now, updated_at: now },
          ])
          .execute();
        await db
          .insertInto("podcast_shows")
          .values({
            identity_id: showId,
            title: name,
            feed_url: `https://fixture.invalid/${name}.xml`,
            author: null,
            description: null,
            image_url: null,
            language: null,
            monitored: 1,
            root_folder: null,
            retention_keep_recent: null,
            created_at: now,
            updated_at: now,
            link: null,
            categories: null,
            explicit: null,
            feed_etag: null,
            feed_last_modified: null,
            feed_auth: null,
            extras: null,
          })
          .execute();
        await db
          .insertInto("file_assets")
          .values({
            id: fileAssetId,
            path: file.path,
            size_bytes: bytes.length,
            mtime: now,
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
            import_quality: null,
            post_processing_until: null,
          })
          .execute();
        await db
          .insertInto("podcast_episodes")
          .values({
            identity_id: episodeId,
            show_identity_id: showId,
            guid: name,
            title: name,
            enclosure_url: null,
            enclosure_type: null,
            published_at: null,
            duration_seconds: null,
            season: null,
            episode: null,
            description: null,
            monitored: 1,
            wanted: 0,
            file_asset_id: fileAssetId,
            created_at: now,
            updated_at: now,
            image_url: null,
            episode_type: null,
            link: null,
            enclosure_length: null,
            chapters_url: null,
            transcript_url: null,
            last_attempt_at: null,
            last_error: null,
            extras: null,
          })
          .execute();
        scopes.push({
          target: parseDeletionTargetWitness({
            kind: "podcast-episode",
            showId,
            episodeId,
            fileAssetId,
          }) as PodcastWitness,
          file,
          bytes,
        });
      }
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await ctx?.cleanup();
      if (root) rmSync(root, { recursive: true, force: true });
    });

    const inventory = async () => {
      const db = ctx.handle.db;
      return {
        identities: await db.selectFrom("media_identities").selectAll().orderBy("id").execute(),
        shows: await db.selectFrom("podcast_shows").selectAll().orderBy("identity_id").execute(),
        episodes: await db
          .selectFrom("podcast_episodes")
          .selectAll()
          .orderBy("identity_id")
          .execute(),
        files: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        claims: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
        physical: await db.selectFrom("physical_files").selectAll().orderBy("id").execute(),
        plans: await db.selectFrom("import_plans").selectAll().orderBy("id").execute(),
        operations: await db.selectFrom("file_operations").selectAll().orderBy("id").execute(),
        intents: await db.selectFrom("recycle_intents").selectAll().orderBy("id").execute(),
        receipts: await db.selectFrom("recycle_items").selectAll().orderBy("id").execute(),
      };
    };
    const storage = () => {
      const move = vi.fn(verifiedMove);
      const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"), 14, move);
      const executor = new DeletionExecutor(
        ctx.handle.db,
        new OwnershipGraph(ctx.handle.db),
        testRecycler(bin)
      );
      return { move, bin, executor };
    };
    const planInput = () => ({
      targetWitness: scopes[0]!.target,
      resourceRef: `podcast-episode:${scopes[0]!.target.episodeId}`,
      files: [scopes[0]!.file],
      correlationId: randomUUID(),
    });
    const drift = async (value: "replacement" | "null") =>
      ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: value === "replacement" ? scopes[1]!.file.id : null })
        .where("identity_id", "=", scopes[0]!.target.episodeId)
        .execute();

    it("accepts two exact canonical scopes with only constant SQL projection and no writes", async () => {
      const before = await inventory();
      const hydrated: unknown[] = [];
      const db = ctx.handle.db.withPlugin({
        transformQuery({ node }) {
          return node;
        },
        async transformResult({ result }) {
          hydrated.push(...result.rows);
          return result;
        },
      });
      for (const scope of scopes) await assertDeletionTargetCurrent(db, scope.target);
      expect(hydrated).toEqual([{ present: 1 }, { present: 1 }]);
      expect(await inventory()).toEqual(before);
    });

    it.each(["foreign show", "foreign file", "unknown episode", "episode kind", "show kind"])(
      "refuses %s without SQL/domain effects",
      async (caseName) => {
        const a = scopes[0]!.target,
          b = scopes[1]!.target;
        let target = a;
        if (caseName === "foreign show") target = { ...a, showId: b.showId };
        if (caseName === "foreign file") target = { ...a, fileAssetId: b.fileAssetId };
        if (caseName === "unknown episode") target = { ...a, episodeId: randomUUID() };
        if (caseName.endsWith("kind"))
          await ctx.handle.db
            .updateTable("media_identities")
            .set({ kind: "movie" })
            .where("id", "=", caseName === "episode kind" ? a.episodeId : a.showId)
            .execute();
        const before = await inventory();
        await expect(assertDeletionTargetCurrent(ctx.handle.db, target)).rejects.toBeInstanceOf(
          DeletionTargetConflict
        );
        expect(await inventory()).toEqual(before);
      }
    );

    it.each(["null", "wrong resource", "wrong file", "multiple files"])(
      "producer refuses %s witness binding before planning effects",
      async (caseName) => {
        const { executor } = storage();
        const input = planInput();
        if (caseName === "null") input.targetWitness = null as unknown as PodcastWitness;
        if (caseName === "wrong resource")
          input.resourceRef = `podcast-episode:${scopes[1]!.target.episodeId}`;
        if (caseName === "wrong file") input.files = [scopes[1]!.file];
        if (caseName === "multiple files") input.files.push(scopes[1]!.file);
        const before = await inventory();
        await expect(executor.createPlan(input)).rejects.toBeInstanceOf(DeletionTargetConflict);
        expect(await inventory()).toEqual(before);
        for (const scope of scopes) expect(readFileSync(scope.file.path)).toEqual(scope.bytes);
      }
    );

    it.each(["replacement", "null"] as const)(
      "holds %s drift before execute without moving or adopting metadata",
      async (value) => {
        const { executor, move } = storage();
        const plan = await executor.createPlan(planInput());
        await drift(value);
        const before = await inventory();
        expect((await executor.execute(plan.id, "test")).status).toBe("needs_review");
        const after = await inventory();
        expect(move).not.toHaveBeenCalled();
        for (const key of [
          "episodes",
          "files",
          "claims",
          "physical",
          "operations",
          "intents",
          "receipts",
        ] as const)
          expect(after[key]).toEqual(before[key]);
        expect(after.plans[0]).toMatchObject({
          status: "needs_review",
          plan: before.plans[0]!.plan,
        });
        for (const scope of scopes) expect(readFileSync(scope.file.path)).toEqual(scope.bytes);
      }
    );

    it("preserves a shared canonical attachment and its library claim after owning detach", async () => {
      const { executor, move } = storage();
      const a = scopes[0]!,
        b = scopes[1]!;
      await ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: a.file.id })
        .where("identity_id", "=", b.target.episodeId)
        .execute();
      const plan = await executor.createPlan(planInput());
      expect(plan.files[0]).toMatchObject({ action: "preserve_shared", otherOwners: [] });
      expect((await executor.execute(plan.id, "test")).preservedSharedFiles).toEqual([a.file.path]);
      await drift("null");
      await executor.finalize(plan.id);
      expect(move).not.toHaveBeenCalled();
      expect(readFileSync(a.file.path)).toEqual(a.bytes);
      expect((await inventory()).claims).toMatchObject([{ owner_ref: a.file.id, active: 1 }]);
      expect((await inventory()).files.every((file) => file.missing_since === null)).toBe(true);
    });

    it("holds new canonical sharing after a private recycle was planned", async () => {
      const { executor, move } = storage();
      const a = scopes[0]!,
        b = scopes[1]!;
      const plan = await executor.createPlan(planInput());
      expect(plan.files[0]!.action).toBe("recycle");
      await ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: a.file.id })
        .where("identity_id", "=", b.target.episodeId)
        .execute();
      const before = await inventory();
      expect((await executor.execute(plan.id, "test")).status).toBe("needs_review");
      const after = await inventory();
      expect(move).not.toHaveBeenCalled();
      expect(after.receipts).toEqual(before.receipts);
      expect(after.intents).toEqual(before.intents);
      expect(after.files).toEqual(before.files);
      expect(after.operations).toEqual(before.operations);
      expect(readFileSync(a.file.path)).toEqual(a.bytes);
    });

    it("never upgrades a shared preview to physical removal if the last other consumer disappears", async () => {
      const { executor, move } = storage();
      const a = scopes[0]!,
        b = scopes[1]!;
      await ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: a.file.id })
        .where("identity_id", "=", b.target.episodeId)
        .execute();
      const plan = await executor.createPlan(planInput());
      await ctx.handle.db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: null })
        .where("identity_id", "=", b.target.episodeId)
        .execute();
      expect((await executor.execute(plan.id, "test")).preservedSharedFiles).toEqual([a.file.path]);
      await drift("null");
      await executor.finalize(plan.id);
      expect(move).not.toHaveBeenCalled();
      expect(readFileSync(a.file.path)).toEqual(a.bytes);
      expect((await inventory()).claims).toMatchObject([{ owner_ref: a.file.id, active: 0 }]);
    });

    it("uses one scalar statement for known canonical references without hydrating media rows", async () => {
      const before = await inventory();
      let statements = 0;
      const hydrated: unknown[] = [];
      const db = ctx.handle.db.withPlugin({
        transformQuery({ node }) {
          statements++;
          return node;
        },
        async transformResult({ result }) {
          hydrated.push(...result.rows);
          return result;
        },
      });
      expect(await hasOtherDeletionTargetReferences(db, scopes[0]!.target)).toBe(false);
      expect(statements).toBe(1);
      expect(hydrated).toHaveLength(1);
      expect(Object.keys(hydrated[0] as object)).toEqual(["referenced"]);
      expect(await inventory()).toEqual(before);
    });

    it("excludes only the exact Audiobook part while retaining other canonical consumers", async () => {
      const db = ctx.handle.db;
      const assetId = scopes[0]!.file.id;
      const now = "2026-10-16T00:00:00.000Z";
      const author = randomUUID(),
        work = randomUUID(),
        edition = randomUUID();
      const representation = randomUUID(),
        otherRepresentation = randomUUID();
      const part = randomUUID(),
        otherPart = randomUUID();
      await db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: null })
        .where("identity_id", "=", scopes[0]!.target.episodeId)
        .execute();
      await db
        .insertInto("media_identities")
        .values([
          { id: author, kind: "author", created_at: now, updated_at: now },
          { id: work, kind: "work", created_at: now, updated_at: now },
          { id: edition, kind: "audiobook-edition", created_at: now, updated_at: now },
        ])
        .execute();
      await db
        .insertInto("authors")
        .values({
          identity_id: author,
          name: "Source reference author",
          sort_name: "Source reference author",
          monitored: 1,
          added_at: now,
        })
        .execute();
      await db
        .insertInto("works")
        .values({
          identity_id: work,
          author_identity_id: author,
          title: "Source reference work",
          series_name: null,
          series_position: null,
          first_published_year: null,
          monitored: 1,
        })
        .execute();
      await db
        .insertInto("audiobook_editions")
        .values({
          identity_id: edition,
          work_identity_id: work,
          subtitle: null,
          language: "en",
          abridged: null,
          publisher: null,
          publication_date: null,
          isbn: null,
          total_duration_seconds: null,
          expected_part_count: null,
          quality_profile_id: null,
          monitored: 1,
          manual_locks: "[]",
          created_at: now,
          updated_at: now,
        })
        .execute();
      const rep = {
        edition_identity_id: edition,
        kind: "single-file",
        container: "mpeg-audio",
        quality: null,
        source: "acquired",
        total_duration_seconds: null,
        part_count: 1,
        is_default: 0,
        status: "filled",
        provenance: null,
        created_at: now,
        updated_at: now,
      } as const;
      await db
        .insertInto("audiobook_representations")
        .values([
          { ...rep, id: representation },
          { ...rep, id: otherRepresentation },
        ])
        .execute();
      const binding = {
        disc_number: 1,
        part_number: 1,
        file_asset_id: assetId,
        title: null,
        duration_seconds: null,
        status: "present",
      } as const;
      await db
        .insertInto("audiobook_parts")
        .values({ ...binding, id: part, representation_id: representation })
        .execute();
      let statements = 0;
      const hydrated: unknown[] = [];
      const bounded = db.withPlugin({
        transformQuery({ node }) {
          statements++;
          return node;
        },
        async transformResult({ result }) {
          hydrated.push(...result.rows);
          return result;
        },
      });
      expect(await hasOtherAudiobookPartReferences(bounded, assetId, part)).toBe(false);
      expect(statements).toBe(1);
      expect(hydrated).toHaveLength(1);
      expect(Object.keys(hydrated[0] as object)).toEqual(["referenced"]);
      expect(await hasOtherAudiobookPartReferences(db, assetId, "unknown-part")).toBe(true);
      await db
        .insertInto("audiobook_parts")
        .values({ ...binding, id: otherPart, representation_id: otherRepresentation })
        .execute();
      expect(await hasOtherAudiobookPartReferences(db, assetId, part)).toBe(true);
      await db.deleteFrom("audiobook_parts").where("id", "=", otherPart).execute();
      expect(await hasOtherAudiobookPartReferences(db, assetId, part)).toBe(false);
      await db
        .updateTable("podcast_episodes")
        .set({ file_asset_id: assetId })
        .where("identity_id", "=", scopes[0]!.target.episodeId)
        .execute();
      expect(await hasOtherAudiobookPartReferences(db, assetId, part)).toBe(true);
    });

    if (dialect.name === "sqlite") {
      it.each(["book", "music"] as const)(
        "detects a foreign-key-valid %s file binding",
        async (domain) => {
          const db = ctx.handle.db;
          const now = "2026-10-14T00:00:00.000Z";
          const fileAssetId = scopes[0]!.file.id;

          if (domain === "book") {
            const authorId = randomUUID();
            const workId = randomUUID();
            const editionId = randomUUID();
            await db
              .insertInto("media_identities")
              .values([
                { id: authorId, kind: "author", created_at: now, updated_at: now },
                { id: workId, kind: "work", created_at: now, updated_at: now },
              ])
              .execute();
            await db
              .insertInto("authors")
              .values({
                identity_id: authorId,
                name: "Fixture Author",
                sort_name: "Fixture Author",
                monitored: 1,
                added_at: now,
              })
              .execute();
            await db
              .insertInto("works")
              .values({
                identity_id: workId,
                author_identity_id: authorId,
                title: "Fixture Work",
                series_name: null,
                series_position: null,
                first_published_year: null,
                monitored: 1,
              })
              .execute();
            await db
              .insertInto("book_editions")
              .values({
                id: editionId,
                work_identity_id: workId,
                isbn: null,
                language: "en",
                edition_name: null,
                kind: "ebook",
                narrator: null,
                monitored: 1,
              })
              .execute();
            await db
              .insertInto("edition_format_assets")
              .values({
                edition_id: editionId,
                file_asset_id: fileAssetId,
                format: "epub",
                part_number: null,
              })
              .execute();
          } else {
            const artistId = randomUUID();
            const albumId = randomUUID();
            const editionId = randomUUID();
            await db
              .insertInto("media_identities")
              .values([
                { id: artistId, kind: "artist", created_at: now, updated_at: now },
                { id: albumId, kind: "album", created_at: now, updated_at: now },
              ])
              .execute();
            await db
              .insertInto("artists")
              .values({
                identity_id: artistId,
                name: "Fixture Artist",
                sort_name: "Fixture Artist",
                monitored: 1,
                added_at: now,
                updated_at: now,
              })
              .execute();
            await db
              .insertInto("album_groups")
              .values({
                identity_id: albumId,
                artist_identity_id: artistId,
                title: "Fixture Album",
                release_year: null,
                first_release_date: null,
                album_type: "album",
                monitored: 1,
              })
              .execute();
            await db
              .insertInto("album_editions")
              .values({
                id: editionId,
                album_group_identity_id: albumId,
                name: null,
                is_default: 1,
                disc_count: 1,
                external_release_id: null,
              })
              .execute();
            await db
              .insertInto("music_file_assignments")
              .values({
                file_asset_id: fileAssetId,
                album_identity_id: albumId,
                edition_id: editionId,
                revision: "fixture-revision",
                updated_at: now,
              })
              .execute();
          }

          expect(await hasOtherDeletionTargetReferences(db, scopes[0]!.target)).toBe(true);
        }
      );

      it("counts only a live external subtitle path, not embedded or superseded artifacts", async () => {
        const db = ctx.handle.db;
        const target = scopes[0]!;
        const now = "2026-10-14T00:00:00.000Z";
        const supersededId = randomUUID();
        const liveId = randomUUID();
        await db
          .insertInto("subtitle_artifacts")
          .values([
            {
              id: randomUUID(),
              media_file_asset_id: target.file.id,
              language: "en",
              forced: 0,
              hearing_impaired: 0,
              kind: "embedded",
              origin: "original",
              parent_artifact_id: null,
              path: null,
              stream_index: 0,
              provider: null,
              score: null,
              format: null,
              superseded_at: null,
              created_at: now,
            },
            {
              id: supersededId,
              media_file_asset_id: target.file.id,
              language: "fr",
              forced: 0,
              hearing_impaired: 0,
              kind: "external",
              origin: "original",
              parent_artifact_id: null,
              path: target.file.path,
              stream_index: null,
              provider: null,
              score: null,
              format: "srt",
              superseded_at: now,
              created_at: now,
            },
          ])
          .execute();
        expect(await hasOtherDeletionTargetReferences(db, target.target)).toBe(false);

        // The path collides with the target asset even though the subtitle's media FK points elsewhere.
        await db
          .insertInto("subtitle_artifacts")
          .values({
            id: liveId,
            media_file_asset_id: scopes[1]!.file.id,
            language: "nl",
            forced: 0,
            hearing_impaired: 0,
            kind: "external",
            origin: "downloaded",
            parent_artifact_id: null,
            path: target.file.path,
            stream_index: null,
            provider: null,
            score: 80,
            format: "srt",
            superseded_at: null,
            created_at: now,
          })
          .execute();
        expect(await hasOtherDeletionTargetReferences(db, target.target)).toBe(true);

        await db
          .updateTable("subtitle_artifacts")
          .set({ superseded_at: now })
          .where("id", "=", liveId)
          .execute();
        expect(await hasOtherDeletionTargetReferences(db, target.target)).toBe(false);
      });
    }

    it("real pre-rename hook refuses a newly introduced canonical consumer", async () => {
      const a = scopes[0]!,
        b = scopes[1]!;
      let hookInvoked = false;
      const move = vi.fn<typeof verifiedMove>(async (source, destination, options) =>
        verifiedMove(source, destination, {
          ...options,
          beforeRename: async () => {
            hookInvoked = true;
            await ctx.handle.db
              .updateTable("podcast_episodes")
              .set({ file_asset_id: a.file.id })
              .where("identity_id", "=", b.target.episodeId)
              .execute();
            await options?.beforeRename?.();
          },
        })
      );
      const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"), 14, move);
      const snapshot = await sourceContentSnapshot(a.file.path);
      const cap = await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.canonical-sharing");
      await expect(
        bin.recycleFile(cap, a.file.path, "test", {
          targetWitness: a.target,
          intentId: randomUUID(),
          expectedSource: snapshot.identity,
          sha256: snapshot.sha256,
        })
      ).rejects.toBeInstanceOf(DeletionTargetConflict);
      expect(hookInvoked).toBe(true);
      expect(readFileSync(a.file.path)).toEqual(a.bytes);
      expect((await inventory()).receipts).toEqual([]);
    });

    it("persists an independent witness and replays completed physical proof after owning detach", async () => {
      const { executor, move } = storage();
      const input = planInput();
      const mutable = { ...input.targetWitness };
      const plan = await executor.createPlan({ ...input, targetWitness: mutable });
      mutable.fileAssetId = scopes[1]!.file.id;
      expect(plan.targetWitness).toEqual(scopes[0]!.target);
      expect(Object.isFrozen(plan.targetWitness)).toBe(true);
      expect((await executor.getPlan(plan.id))?.targetWitness).toEqual(scopes[0]!.target);
      expect((await executor.execute(plan.id, "test")).status).toBe("completed");
      expect(move).toHaveBeenCalledTimes(1);
      expect(existsSync(scopes[0]!.file.path)).toBe(false);
      await drift("null");
      await executor.finalize(plan.id);
      const before = await inventory();
      expect((await executor.execute(plan.id, "test")).status).toBe("completed");
      expect(await inventory()).toEqual(before);
      expect(move).toHaveBeenCalledTimes(1);
    });

    it.each(["replacement", "null"] as const)(
      "real mover invokes final target hook and refuses %s drift before rename",
      async (value) => {
        let hookInvoked = false;
        const move = vi.fn<typeof verifiedMove>(async (source, destination, options) =>
          verifiedMove(source, destination, {
            ...options,
            beforeRename: async () => {
              hookInvoked = true;
              await drift(value);
              await options?.beforeRename?.();
            },
          })
        );
        const bin = new RecycleBin(ctx.handle.db, path.join(root, "recycle"), 14, move);
        const a = scopes[0]!;
        const snapshot = await sourceContentSnapshot(a.file.path);
        const reviewed = {
          targetWitness: a.target,
          intentId: randomUUID(),
          expectedSource: snapshot.identity,
          sha256: snapshot.sha256,
        };
        const cap = await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.target-before-rename");
        await expect(bin.recycleFile(cap, a.file.path, "test", reviewed)).rejects.toBeInstanceOf(
          DeletionTargetConflict
        );
        expect(hookInvoked).toBe(true);
        expect(move).toHaveBeenCalledTimes(1);
        expect(move.mock.calls[0]![2]?.beforeRename).toBeTypeOf("function");
        for (const scope of scopes) expect(readFileSync(scope.file.path)).toEqual(scope.bytes);
        expect(await ctx.handle.db.selectFrom("recycle_items").selectAll().execute()).toEqual([]);
        expect(
          (await ctx.handle.db.selectFrom("recycle_intents").selectAll().execute())[0]?.state
        ).toBe("planned");
      }
    );

    it.each(["replacement", "null"] as const)(
      "recovers exact moved receipt after persistence loss with current pointer %s",
      async (value) => {
        let failReceipt = true;
        const db = ctx.handle.db.withPlugin({
          transformQuery({ node }) {
            if (
              failReceipt &&
              node.kind === "InsertQueryNode" &&
              (node as { into?: { table: { identifier: { name: string } } } }).into?.table
                .identifier.name === "recycle_items"
            ) {
              failReceipt = false;
              throw new Error("synthetic receipt persistence loss");
            }
            return node;
          },
          async transformResult({ result }) {
            return result;
          },
        });
        const move = vi.fn(verifiedMove);
        const bin = new RecycleBin(db, path.join(root, "recycle"), 14, move);
        const a = scopes[0]!;
        const snapshot = await sourceContentSnapshot(a.file.path);
        const reviewed = {
          targetWitness: a.target,
          intentId: randomUUID(),
          expectedSource: snapshot.identity,
          sha256: snapshot.sha256,
        };
        const cap = await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.target-receipt");
        await expect(bin.recycleFile(cap, a.file.path, "test", reviewed)).rejects.toThrow(
          "persistence loss"
        );
        expect(failReceipt).toBe(false);
        expect(existsSync(a.file.path)).toBe(false);
        expect(move).toHaveBeenCalledTimes(1);
        await drift(value);
        const before = await inventory();
        const receipt = await bin.recoverIntent(reviewed.intentId);
        expect(receipt).toMatchObject({ id: reviewed.intentId, original_path: a.file.path });
        expect(readFileSync(receipt!.recycle_path)).toEqual(a.bytes);
        expect(readFileSync(scopes[1]!.file.path)).toEqual(scopes[1]!.bytes);
        const recovered = await inventory();
        expect(recovered.episodes).toEqual(before.episodes);
        expect(recovered.files).toEqual(before.files);
        expect(recovered.receipts).toHaveLength(1);
        expect(JSON.parse(recovered.intents[0]!.expected).targetWitness).toEqual(a.target);
        expect(await bin.recoverIntent(reviewed.intentId)).toEqual(receipt);
        expect(await bin.recycleFile(cap, a.file.path, "test", reviewed)).toEqual(receipt);
        expect(await inventory()).toEqual(recovered);
        const { targetWitness: _target, ...witnessless } = reviewed;
        await expect(bin.recycleFile(cap, a.file.path, "test", witnessless)).rejects.toThrow(
          "does not match"
        );
        await expect(
          bin.recycleFile(cap, a.file.path, "test", {
            ...reviewed,
            targetWitness: scopes[1]!.target,
          })
        ).rejects.toThrow("does not match");
        expect(move).toHaveBeenCalledTimes(1);
      }
    );
  });
}

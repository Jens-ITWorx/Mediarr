import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import {
  MusicRepository,
  FileAssetRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  withMusicEditionWrite,
} from "@mediarr/domain";
import {
  hasMusicRepresentationWriteAdmission,
  hasMusicRepresentationFileWriteAdmission,
  withMusicRepresentationWrite,
} from "./music-representation-write.js";
import * as renditionWriters from "./music-representation-write.js";
import { withMusicFileWrite } from "./music.js";

describe.each(await testDialects())("scoped Music rendition admission [$name]", ({ create }) => {
  async function fixture() {
    const ctx = await create();
    const db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Scoped artist" });
    const album = await music.addAlbum(artist, {
      title: "Scoped album",
      tracks: [{ disc: 1, track: 1, title: "Track" }],
    });
    const root = await new RootFolderRepository(db).create({
      domain: "music",
      path: "/disposable/scoped",
      label: "Scoped",
    });
    const profile = await new RepresentationProfileRepository(db).create({
      name: "Scoped",
      domain: "music",
      slots: [
        {
          key: "flac",
          label: "FLAC",
          qualityProfileId: null,
          rootFolderId: root,
          clientTag: null,
          required: true,
        },
      ],
    });
    const representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: album.editionId,
        slot_key: "flac",
        profile_id: profile,
        root_folder_id: root,
        audio_target: JSON.stringify({ version: 1, tier: "lossless", codec: "flac" }),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
    return {
      ...ctx,
      db,
      scope: { albumId: album.albumId, editionId: album.editionId, representationId },
    };
  }

  async function fileFixture() {
    const ctx = await fixture();
    const track = await ctx.db
      .selectFrom("tracks")
      .select("id")
      .where("album_edition_id", "=", ctx.scope.editionId)
      .executeTakeFirstOrThrow();
    const file = await new FileAssetRepository(ctx.db).upsertByPath({
      path: `/disposable/scoped/${randomUUID()}.flac`,
      sizeBytes: 123,
    });
    await ctx.db
      .insertInto("music_representation_files")
      .values({
        representation_id: ctx.scope.representationId,
        edition_id: ctx.scope.editionId,
        track_id: track.id,
        file_asset_id: file.id,
      })
      .execute();
    return { ...ctx, fileScope: { ...ctx.scope, trackId: track.id, fileAssetId: file.id } };
  }
  const fileWriter = () => {
    const writer = (
      renditionWriters as unknown as {
        withMusicRepresentationFileWrite?: (
          db: Db,
          scope: {
            albumId: string;
            editionId: string;
            representationId: string;
            trackId: string;
            fileAssetId: string;
          },
          edit: (trx: Db) => Promise<unknown>,
          options?: { ownedStage?: { assertOwnedDerivation: StageValidator } }
        ) => Promise<unknown>;
      }
    ).withMusicRepresentationFileWrite;
    expect(writer, "An explicit file-first rendition writer is required").toBeTypeOf("function");
    return writer!;
  };
  type StageValidator = (
    trx: Db,
    activeStageIds: readonly string[],
    when: "before" | "after"
  ) => Promise<void>;
  type FileTestScope = Awaited<ReturnType<typeof fileFixture>>["fileScope"];
  const hasOwnedAdmission = (db: Db, scope: FileTestScope) => {
    const check = (
      renditionWriters as unknown as {
        hasMusicRepresentationOwnedStageAdmission?: (db: Db, scope: FileTestScope) => boolean;
      }
    ).hasMusicRepresentationOwnedStageAdmission;
    expect(check).toBeTypeOf("function");
    return check!(db, scope);
  };
  async function addStage(db: Db, scope: FileTestScope) {
    const id = randomUUID(),
      planId = randomUUID(),
      stamp = new Date().toISOString();
    await db
      .insertInto("import_plans")
      .values({
        id: planId,
        correlation_id: planId,
        plan: "{}",
        status: "planned",
        op_count: 0,
        error: null,
        created_at: stamp,
        updated_at: stamp,
        completed_at: null,
      })
      .execute();
    await db
      .insertInto("staged_derivations")
      .values({
        id,
        kind: "flac_tags",
        resource_ref: `album:${scope.albumId}`,
        request_key: id,
        source_file_asset_id: scope.fileAssetId,
        active_source_file_asset_id: scope.fileAssetId,
        copy_plan_id: planId,
        stage_path: `/disposable/${id}.stage`,
        target_path: `/disposable/${id}.target`,
        intent: "{}",
        phase: "planned",
        created_at: stamp,
        updated_at: stamp,
      })
      .execute();
    return id;
  }
  it("reuses owned stage admission only for the exact nested scope and validator", async () => {
    const ctx = await fileFixture();
    try {
      const stageId = await addStage(ctx.db, ctx.fileScope);
      let admitted: Db | undefined;
      const validate = vi.fn<StageValidator>(async (trx, ids) => {
        expect(trx.isTransaction).toBe(true);
        expect(ids).toEqual([stageId]);
      });
      const options = { ownedStage: { assertOwnedDerivation: validate } };
      const result = await fileWriter()(
        ctx.db,
        ctx.fileScope,
        async (trx) => {
          admitted = trx;
          expect(hasOwnedAdmission(trx, ctx.fileScope)).toBe(true);
          expect(hasOwnedAdmission(ctx.db, ctx.fileScope)).toBe(false);
          const nested = vi.fn(async () => "nested");
          await expect(fileWriter()(trx, ctx.fileScope, nested, options)).resolves.toBe("nested");
          await expect(fileWriter()(trx, ctx.fileScope, nested)).rejects.toThrow();
          await expect(
            fileWriter()(trx, ctx.fileScope, nested, {
              ownedStage: { assertOwnedDerivation: async () => {} },
            })
          ).rejects.toThrow();
          for (const field of [
            "albumId",
            "editionId",
            "representationId",
            "trackId",
            "fileAssetId",
          ] as const)
            await expect(
              fileWriter()(trx, { ...ctx.fileScope, [field]: randomUUID() }, nested, options)
            ).rejects.toThrow();
          expect(nested).toHaveBeenCalledOnce();
          return "outer";
        },
        options
      );
      expect(result).toBe("outer");
      expect(validate.mock.calls.map(([, , when]) => when)).toEqual([
        "before",
        "before",
        "after",
        "after",
      ]);
      expect(hasOwnedAdmission(admitted!, ctx.fileScope)).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });
  it("refuses owned stage nesting inside an ordinary file admission", async () => {
    const ctx = await fileFixture();
    try {
      const callback = vi.fn(async () => "unsafe");
      await fileWriter()(ctx.db, ctx.fileScope, async (trx) => {
        expect(hasOwnedAdmission(trx, ctx.fileScope)).toBe(false);
        await expect(
          fileWriter()(trx, ctx.fileScope, callback, {
            ownedStage: { assertOwnedDerivation: async () => {} },
          })
        ).rejects.toThrow();
      });
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await ctx.cleanup();
    }
  });
  it("lets the owned stage validator reject a competing persisted claim before edits", async () => {
    const ctx = await fileFixture();
    try {
      const stageId = await addStage(ctx.db, ctx.fileScope);
      const edit = vi.fn(async () => "unsafe");
      const validate = vi.fn<StageValidator>(async (_trx, ids) => {
        expect(ids).toEqual([stageId]);
        throw new Error("foreign stage intent");
      });
      await expect(
        fileWriter()(ctx.db, ctx.fileScope, edit, {
          ownedStage: { assertOwnedDerivation: validate },
        })
      ).rejects.toThrow("foreign stage intent");
      expect(edit).not.toHaveBeenCalled();
      expect(validate).toHaveBeenCalledOnce();
    } finally {
      await ctx.cleanup();
    }
  });
  it.each(["validator", "mapping", "new-stage"] as const)(
    "rolls back owned stage writes after %s validation fails",
    async (failure) => {
      const ctx = await fileFixture();
      try {
        const files = await ctx.db.selectFrom("file_assets").selectAll().orderBy("id").execute();
        const mappings = await ctx.db
          .selectFrom("music_representation_files")
          .selectAll()
          .execute();
        const plans = await ctx.db.selectFrom("import_plans").selectAll().execute();
        let admitted: Db | undefined;
        const validate: StageValidator = async (_trx, ids, when) => {
          if (when === "after" && (failure === "validator" || ids.length))
            throw new Error("post-write ownership lost");
        };
        await expect(
          fileWriter()(
            ctx.db,
            ctx.fileScope,
            async (trx) => {
              admitted = trx;
              await trx
                .updateTable("file_assets")
                .set({ media_info: "changed" })
                .where("id", "=", ctx.fileScope.fileAssetId)
                .execute();
              if (failure === "mapping")
                await trx
                  .deleteFrom("music_representation_files")
                  .where("file_asset_id", "=", ctx.fileScope.fileAssetId)
                  .execute();
              if (failure === "new-stage") await addStage(trx, ctx.fileScope);
            },
            { ownedStage: { assertOwnedDerivation: validate } }
          )
        ).rejects.toThrow();
        expect(await ctx.db.selectFrom("file_assets").selectAll().orderBy("id").execute()).toEqual(
          files
        );
        expect(await ctx.db.selectFrom("music_representation_files").selectAll().execute()).toEqual(
          mappings
        );
        expect(await ctx.db.selectFrom("import_plans").selectAll().execute()).toEqual(plans);
        expect(await ctx.db.selectFrom("staged_derivations").selectAll().execute()).toEqual([]);
        expect(hasOwnedAdmission(admitted!, ctx.fileScope)).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    }
  );
  it("admits an exact rendition file while legacy file writers remain closed", async () => {
    const ctx = await fileFixture();
    try {
      let admitted: typeof ctx.db | undefined;
      expect(
        await fileWriter()(ctx.db, ctx.fileScope, async (trx) => {
          admitted = trx;
          expect(hasMusicRepresentationWriteAdmission(trx, ctx.scope.representationId)).toBe(true);
          expect(hasMusicRepresentationFileWriteAdmission(trx, ctx.fileScope)).toBe(true);
          expect(
            hasMusicRepresentationFileWriteAdmission(trx, {
              ...ctx.fileScope,
              fileAssetId: randomUUID(),
            })
          ).toBe(false);
          await expect(
            withMusicFileWrite(trx, ctx.fileScope.fileAssetId, async () => "unsafe")
          ).rejects.toThrow(/representation-aware/);
          return "admitted";
        })
      ).toBe("admitted");
      expect(hasMusicRepresentationWriteAdmission(admitted!, ctx.scope.representationId)).toBe(
        false
      );
      expect(hasMusicRepresentationFileWriteAdmission(admitted!, ctx.fileScope)).toBe(false);
    } finally {
      await ctx.cleanup();
    }
  });
  it.each(["albumId", "editionId", "representationId", "trackId", "fileAssetId"] as const)(
    "refuses a foreign file-admission %s before callbacks",
    async (field) => {
      const ctx = await fileFixture();
      try {
        const callback = vi.fn(async () => "unsafe");
        await expect(
          fileWriter()(ctx.db, { ...ctx.fileScope, [field]: randomUUID() }, callback)
        ).rejects.toThrow();
        expect(callback).not.toHaveBeenCalled();
      } finally {
        await ctx.cleanup();
      }
    }
  );
  it("rolls back mapping drift introduced inside the admitted callback", async () => {
    const ctx = await fileFixture();
    try {
      const replacement = await new FileAssetRepository(ctx.db).upsertByPath({
        path: `/disposable/scoped/${randomUUID()}.flac`,
        sizeBytes: 456,
      });
      const before = await ctx.db.selectFrom("music_representation_files").selectAll().execute();
      await expect(
        fileWriter()(ctx.db, ctx.fileScope, async (trx) => {
          await trx
            .updateTable("music_representation_files")
            .set({ file_asset_id: replacement.id })
            .where("representation_id", "=", ctx.scope.representationId)
            .execute();
        })
      ).rejects.toThrow();
      expect(await ctx.db.selectFrom("music_representation_files").selectAll().execute()).toEqual(
        before
      );
    } finally {
      await ctx.cleanup();
    }
  });
  it("retains the active staged-derivation fence before callbacks", async () => {
    const ctx = await fileFixture();
    try {
      const stamp = new Date().toISOString();
      const planId = randomUUID();
      await ctx.db
        .insertInto("import_plans")
        .values({
          id: planId,
          correlation_id: planId,
          plan: "{}",
          status: "planned",
          op_count: 0,
          error: null,
          created_at: stamp,
          updated_at: stamp,
          completed_at: null,
        })
        .execute();
      await ctx.db
        .insertInto("staged_derivations")
        .values({
          id: randomUUID(),
          kind: "flac_title",
          resource_ref: `album:${ctx.scope.albumId}`,
          request_key: randomUUID(),
          source_file_asset_id: ctx.fileScope.fileAssetId,
          active_source_file_asset_id: ctx.fileScope.fileAssetId,
          copy_plan_id: planId,
          stage_path: "/disposable/stage.flac",
          target_path: "/disposable/target.flac",
          intent: "{}",
          phase: "planned",
          created_at: stamp,
          updated_at: stamp,
        })
        .execute();
      const callback = vi.fn(async () => "unsafe");
      await expect(fileWriter()(ctx.db, ctx.fileScope, callback)).rejects.toThrow();
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await ctx.cleanup();
    }
  });

  it("admits only its locked transaction and exact slot while legacy writers still refuse", async () => {
    const ctx = await fixture();
    try {
      expect(hasMusicRepresentationWriteAdmission(ctx.db, ctx.scope.representationId)).toBe(false);
      let transaction: typeof ctx.db | undefined;
      expect(
        await withMusicRepresentationWrite(ctx.db, ctx.scope, async (trx) => {
          transaction = trx;
          expect(hasMusicRepresentationWriteAdmission(trx, ctx.scope.representationId)).toBe(true);
          expect(hasMusicRepresentationWriteAdmission(trx, randomUUID())).toBe(false);
          expect(hasMusicRepresentationWriteAdmission(ctx.db, ctx.scope.representationId)).toBe(
            false
          );
          return "admitted";
        })
      ).toBe("admitted");
      expect(hasMusicRepresentationWriteAdmission(transaction!, ctx.scope.representationId)).toBe(
        false
      );
      await expect(
        withMusicEditionWrite(ctx.db, ctx.scope.editionId, async () => "unsafe")
      ).rejects.toThrow(/representation-aware/);
      expect(await ctx.db.selectFrom("music_representation_files").selectAll().execute()).toEqual(
        []
      );
    } finally {
      await ctx.cleanup();
    }
  });

  it.each(["albumId", "editionId", "representationId"] as const)(
    "refuses a foreign %s before the callback",
    async (field) => {
      const ctx = await fixture();
      try {
        const callback = vi.fn(async () => "unsafe");
        await expect(
          withMusicRepresentationWrite(ctx.db, { ...ctx.scope, [field]: randomUUID() }, callback)
        ).rejects.toThrow(/rendition/);
        expect(callback).not.toHaveBeenCalled();
      } finally {
        await ctx.cleanup();
      }
    }
  );

  it("refuses malformed scope and nested cross-slot admission before callbacks", async () => {
    const ctx = await fixture();
    try {
      const callback = vi.fn(async () => "unsafe");
      const before = await ctx.db.selectFrom("app_settings").selectAll().orderBy("key").execute();
      await expect(
        withMusicRepresentationWrite(ctx.db, { ...ctx.scope, albumId: "invalid" }, callback)
      ).rejects.toThrow(/rendition/);
      await expect(
        withMusicRepresentationWrite(
          ctx.db,
          {
            wrong: randomUUID(),
            editionId: ctx.scope.editionId,
            representationId: ctx.scope.representationId,
          } as unknown as typeof ctx.scope,
          callback
        )
      ).rejects.toThrow(/rendition/);
      expect(callback).not.toHaveBeenCalled();
      expect(await ctx.db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(
        before
      );
      await expect(
        withMusicRepresentationWrite(ctx.db, ctx.scope, (trx) =>
          withMusicRepresentationWrite(
            trx,
            { ...ctx.scope, representationId: randomUUID() },
            callback
          )
        )
      ).rejects.toThrow(/rendition/);
      expect(callback).not.toHaveBeenCalled();
    } finally {
      await ctx.cleanup();
    }
  });

  it("rolls back callback writes and clears admission after a refused audit", async () => {
    const ctx = await fixture();
    try {
      let transaction: typeof ctx.db | undefined;
      const before = await ctx.db.selectFrom("app_settings").selectAll().orderBy("key").execute();
      await expect(
        withMusicRepresentationWrite(ctx.db, ctx.scope, async (trx) => {
          transaction = trx;
          await trx
            .updateTable("music_representations")
            .set({ configuration_revision: "b".repeat(64) })
            .where("id", "=", ctx.scope.representationId)
            .execute();
          throw new Error("fixture audit refusal");
        })
      ).rejects.toThrow("fixture audit refusal");
      expect(hasMusicRepresentationWriteAdmission(transaction!, ctx.scope.representationId)).toBe(
        false
      );
      expect(
        (
          await ctx.db
            .selectFrom("music_representations")
            .select("configuration_revision")
            .executeTakeFirstOrThrow()
        ).configuration_revision
      ).toBe("a".repeat(64));
      expect(await ctx.db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(
        before
      );
    } finally {
      await ctx.cleanup();
    }
  });

  it("refuses a successful callback that rewrites its immutable slot configuration", async () => {
    const ctx = await fixture();
    try {
      await expect(
        withMusicRepresentationWrite(ctx.db, ctx.scope, async (trx) => {
          await trx
            .updateTable("music_representations")
            .set({ slot_key: "rewritten" })
            .where("id", "=", ctx.scope.representationId)
            .execute();
        })
      ).rejects.toThrow(/rendition/);
      expect(
        (
          await ctx.db
            .selectFrom("music_representations")
            .select("slot_key")
            .executeTakeFirstOrThrow()
        ).slot_key
      ).toBe("flac");
    } finally {
      await ctx.cleanup();
    }
  });
});

import { describe, expect, it } from "vitest";
import { LIBRARY_TAG_LIMIT } from "@mediarr/contracts";
import { nowIso, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { applyPlan, type MigrationPlan } from "@mediarr/migration";
import { createTag, renameTag, setTags, tagsFor } from "./services/compat.js";
import { createLibraryTag, getLibraryTags, saveLibraryTags } from "./services/library-tags.js";

for (const dialect of await testDialects()) {
  describe(`library Tags core [${dialect.name}]`, () => {
    it("serializes concurrent imported and native catalog allocation and preserves import replay", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const plan = (label: string): MigrationPlan => ({
          source: { app: "radarr", version: "fixture", location: "synthetic-loopback" },
          unsupported: [],
          conflicts: [],
          items: [
            {
              kind: "tag",
              name: label,
              action: "create",
              provenance: "synthetic tag import",
              payload: { label },
            },
          ],
        });
        const [first, second, native] = await Promise.all([
          applyPlan(db, plan("Imported A")),
          applyPlan(db, plan("Imported B")),
          createTag(db, "Native"),
        ]);
        expect(first.failed).toEqual([]);
        expect(second.failed).toEqual([]);
        expect(first.created).toBe(1);
        expect(second.created).toBe(1);
        const catalog = await db.selectFrom("compat_tags").selectAll().orderBy("id").execute();
        expect(catalog.map((entry) => entry.label).sort()).toEqual([
          "Imported A",
          "Imported B",
          "Native",
        ]);
        expect(new Set(catalog.map((entry) => entry.id)).size).toBe(3);
        expect(catalog.find((entry) => entry.label === "Native")!.id).toBe(native.id);
        expect(await applyPlan(db, plan("Imported A"))).toMatchObject({
          skipped: 1,
          created: 0,
          failed: [],
        });
        expect(await db.selectFrom("compat_tags").selectAll().orderBy("id").execute()).toEqual(
          catalog
        );
      } finally {
        await ctx.cleanup();
      }
    });
    it("serializes catalog allocation and preserves stable IDs across rename", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const created = await Promise.all([
          createTag(db, "Same"),
          createTag(db, "Other"),
          createTag(db, "Same"),
        ]);
        expect(created[0]!.id).toBe(created[2]!.id);
        expect(created[1]!.id).not.toBe(created[0]!.id);
        expect(await renameTag(db, created[0]!.id, "Renamed")).toEqual({
          id: created[0]!.id,
          label: "Renamed",
        });
        const before = await db.selectFrom("compat_tags").selectAll().orderBy("id").execute();
        await expect(renameTag(db, created[0]!.id, "Other")).rejects.toMatchObject({
          statusCode: 409,
        });
        await expect(renameTag(db, 999999, "Absent")).rejects.toMatchObject({ statusCode: 404 });
        await expect(createTag(db, " ")).rejects.toMatchObject({ statusCode: 400 });
        expect(await db.selectFrom("compat_tags").selectAll().orderBy("id").execute()).toEqual(
          before
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses an oversized catalog without truncation or replacement", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Bounded catalog" });
        const rows = Array.from({ length: LIBRARY_TAG_LIMIT + 1 }, (_, i) => ({
          id: i + 1,
          label: `Scope ${i + 1}`,
          created_at: nowIso(),
        }));
        for (let i = 0; i < rows.length; i += 250)
          await db
            .insertInto("compat_tags")
            .values(rows.slice(i, i + 250))
            .execute();
        await setTags(db, `movie:${id}`, [1]);
        await expect(getLibraryTags(db, "movie", id)).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining("limit"),
        });
        await expect(saveLibraryTags(db, "movie", id, "0".repeat(64), [])).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(await tagsFor(db, `movie:${id}`)).toEqual([1]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("permits a known catalog entry at capacity but refuses a new one", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Full catalog" });
        const rows = Array.from({ length: LIBRARY_TAG_LIMIT }, (_, i) => ({
          id: i + 1,
          label: `Scope ${i + 1}`,
          created_at: nowIso(),
        }));
        for (let i = 0; i < rows.length; i += 250)
          await db
            .insertInto("compat_tags")
            .values(rows.slice(i, i + 250))
            .execute();
        const current = await getLibraryTags(db, "movie", id);
        expect(
          (await createLibraryTag(db, "movie", id, current.revision, "Scope 1")).createdTagId
        ).toBe(1);
        await expect(
          createLibraryTag(db, "movie", id, current.revision, "New scope")
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(await getLibraryTags(db, "movie", id)).toEqual(current);
        const filled = await saveLibraryTags(
          db,
          "movie",
          id,
          current.revision,
          rows.map((row) => row.id)
        );
        expect(filled.selectedTagIds).toEqual(rows.map((row) => row.id));
        expect((await getLibraryTags(db, "movie", id)).selectedTagIds).toHaveLength(
          LIBRARY_TAG_LIMIT
        );
      } finally {
        await ctx.cleanup();
      }
    });

    it("refuses corrupt catalog labels and orphan selected IDs without silently dropping them", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Invalid retained evidence" });
        const tag = await createTag(db, "Valid");
        await setTags(db, `movie:${id}`, [tag.id]);
        await db.updateTable("compat_tags").set({ label: "" }).where("id", "=", tag.id).execute();
        await expect(getLibraryTags(db, "movie", id)).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining("invalid"),
        });
        await db
          .updateTable("compat_tags")
          .set({ label: "Valid" })
          .where("id", "=", tag.id)
          .execute();
        // Deliberately corrupt this isolated fixture; normal FK enforcement prevents this state.
        await sql
          .raw(
            dialect.name === "sqlite"
              ? "PRAGMA foreign_keys = OFF"
              : "ALTER TABLE resource_tags DROP CONSTRAINT resource_tags_tag_id_fkey"
          )
          .execute(db);
        await db
          .insertInto("resource_tags")
          .values({ resource_ref: `movie:${id}`, tag_id: 999999, created_at: nowIso() })
          .execute();
        await expect(getLibraryTags(db, "movie", id)).rejects.toMatchObject({
          statusCode: 409,
          message: expect.stringContaining("unknown"),
        });
        await expect(saveLibraryTags(db, "movie", id, "0".repeat(64), [])).rejects.toMatchObject({
          statusCode: 409,
        });
        expect((await tagsFor(db, `movie:${id}`)).sort((a, b) => a - b)).toEqual([tag.id, 999999]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("serializes a native CAS save with a concurrent compatibility assignment", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const id = await new MovieRepository(db).create({ title: "Concurrent native and compat" });
        const a = await createTag(db, "Native");
        const b = await createTag(db, "Compat");
        const current = await getLibraryTags(db, "movie", id);
        const [native, compat] = await Promise.allSettled([
          saveLibraryTags(db, "movie", id, current.revision, [a.id]),
          setTags(db, `movie:${id}`, [b.id]),
        ]);
        expect(compat.status).toBe("fulfilled");
        if (native.status === "rejected") expect(native.reason).toMatchObject({ statusCode: 409 });
        else expect(native.value.selectedTagIds).toEqual([a.id]);
        expect(await tagsFor(db, `movie:${id}`)).toEqual([b.id]);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

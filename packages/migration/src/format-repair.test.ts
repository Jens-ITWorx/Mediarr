import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { applyFormatRepair, previewFormatRepair, FormatRepairConflict } from "./format-repair.js";

for (const dialect of await testDialects())
  describe(`Reviewed format repair [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    const legacy = { conditions: [{ type: "title", patterns: ["OLD"] }] };
    const request = {
      formatId: "existing",
      sourceApp: "radarr" as const,
      donorFormat: {
        name: "Imported",
        specifications: [
          { name: "Title", implementation: "ReleaseTitleSpecification", fields: { value: "NEW" } },
        ],
      },
    };
    beforeEach(async () => {
      ctx = await dialect.create();
      await ctx.handle.db
        .insertInto("custom_formats")
        .values({
          id: "existing",
          name: "Imported",
          spec: JSON.stringify(legacy),
          media_domains: JSON.stringify(["movie"]),
          trash_id: "guide-id",
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });
    it("accepts actual Aonarr exported conditionGroups and preserves negative scores", async () => {
      const db = ctx.handle.db;
      await db
        .insertInto("quality_profiles")
        .values({
          id: "profile",
          name: "Penalty",
          items: "[]",
          cutoff: "unknown",
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: JSON.stringify({ existing: -100 }),
          size_limits: "{}",
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      const aonarr = {
        ...request,
        sourceApp: "aonarr" as const,
        donorFormat: {
          name: "Imported",
          conditionGroups: [{ type: "releaseFlags", flags: ["proper", "extended"], negate: true }],
        },
      };
      const preview = await previewFormatRepair(db, aonarr);
      expect(preview.affectedProfiles).toEqual([
        { id: "profile", name: "Penalty", scores: { existing: -100 } },
      ]);
      await applyFormatRepair(db, aonarr, preview.previewHash, true);
      expect(
        (await db.selectFrom("quality_profiles").select("format_scores").executeTakeFirstOrThrow())
          .format_scores
      ).toBe('{"existing":-100}');
    });
    it("invalidates the preview when a new negative profile reference is added", async () => {
      const db = ctx.handle.db;
      const preview = await previewFormatRepair(db, request);
      await db
        .insertInto("quality_profiles")
        .values({
          id: "new",
          name: "New penalty",
          items: "[]",
          cutoff: "unknown",
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: JSON.stringify({ existing: -100 }),
          size_limits: "{}",
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      await expect(
        applyFormatRepair(db, request, preview.previewHash, true)
      ).rejects.toBeInstanceOf(FormatRepairConflict);
      expect(await db.selectFrom("config_docs").selectAll().execute()).toEqual([]);
    });
    it("previews without writes, requires review and retains identity/scope/guide/history", async () => {
      const db = ctx.handle.db;
      const before = await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow();
      const settingsBefore = await db.selectFrom("app_settings").selectAll().execute();
      const preview = await previewFormatRepair(db, request);
      expect(preview).toMatchObject({ requiresReview: true, changed: true, historicalReports: [] });
      expect(await db.selectFrom("app_settings").selectAll().execute()).toEqual(settingsBefore);
      await expect(applyFormatRepair(db, request, preview.previewHash, false)).rejects.toThrow(
        "Explicit review"
      );
      expect(await applyFormatRepair(db, request, preview.previewHash, true)).toEqual({
        changed: true,
        version: 1,
      });
      const after = await db.selectFrom("custom_formats").selectAll().executeTakeFirstOrThrow();
      expect(after).toMatchObject({
        id: before.id,
        name: before.name,
        media_domains: before.media_domains,
        trash_id: before.trash_id,
        created_at: before.created_at,
      });
      expect(JSON.parse(after.spec)).toEqual(preview.after);
      const history = await db.selectFrom("config_docs").selectAll().executeTakeFirstOrThrow();
      expect(history.source_detail).toContain(
        `reviewed-repair:radarr:existing:${preview.previewHash}`
      );
      await expect(
        applyFormatRepair(db, request, preview.previewHash, true)
      ).rejects.toBeInstanceOf(FormatRepairConflict);
    });
    it("refuses source changes and concurrent manual edits without producing revisions", async () => {
      const db = ctx.handle.db;
      const preview = await previewFormatRepair(db, request);
      const changedSource = {
        ...request,
        donorFormat: {
          ...request.donorFormat,
          specifications: [
            {
              name: "Title",
              implementation: "ReleaseTitleSpecification",
              fields: { value: "DIFFERENT" },
            },
          ],
        },
      };
      await expect(
        applyFormatRepair(db, changedSource, preview.previewHash, true)
      ).rejects.toBeInstanceOf(FormatRepairConflict);
      await db
        .updateTable("custom_formats")
        .set({ spec: JSON.stringify({ conditions: [{ type: "title", patterns: ["MANUAL"] }] }) })
        .where("id", "=", "existing")
        .execute();
      await expect(
        applyFormatRepair(db, request, preview.previewHash, true)
      ).rejects.toBeInstanceOf(FormatRepairConflict);
      expect(await db.selectFrom("config_docs").selectAll().execute()).toEqual([]);
    });
    it("rejects unsupported source leaves and mismatched identities without partial writes", async () => {
      await expect(
        previewFormatRepair(ctx.handle.db, { ...request, donorFormat: { name: "Other" } })
      ).rejects.toThrow("exactly match");
      await expect(
        previewFormatRepair(ctx.handle.db, {
          ...request,
          donorFormat: {
            name: "Imported",
            specifications: [{ implementation: "Unknown", fields: { value: 1 } }],
          },
        })
      ).rejects.toThrow("semantic loss");
      expect(
        JSON.parse(
          (
            await ctx.handle.db
              .selectFrom("custom_formats")
              .select("spec")
              .executeTakeFirstOrThrow()
          ).spec
        )
      ).toEqual(legacy);
    });
    it("does not call an old name-only apply report proof of an untouched import", async () => {
      await ctx.handle.db
        .insertInto("migration_reports")
        .values({
          id: "old-report",
          source_app: "radarr",
          source_version: null,
          source_location: "fixture",
          mode: "apply",
          plan: JSON.stringify({
            items: [
              { kind: "custom-format", name: "Imported", payload: { apiKey: "never-return" } },
            ],
          }),
          result: JSON.stringify({ created: 1 }),
          created_at: nowIso(),
          plan_hash: null,
        })
        .execute();
      const preview = await previewFormatRepair(ctx.handle.db, request);
      expect(preview.historicalReports).toHaveLength(1);
      expect(preview.requiresReview).toBe(true);
      expect(JSON.stringify(preview)).not.toContain("never-return");
    });
  });

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import { SubtitleEngine, SubtitleInventory, scoreCandidate, type ScoredCandidate } from "@mediarr/subtitles";
import { createRuntime, type Runtime } from "./services/runtime.js";

function candidate(score: number, eligible = true): ScoredCandidate {
  return {
    score,
    eligible,
    rejection: eligible ? null : "wrong language",
    explanation: [],
    candidate: {
      provider: "fixture",
      providerPriority: 0,
      language: "pt-br",
      forced: false,
      hearingImpaired: false,
      releaseName: "Fixture",
      format: "srt",
      hashMatch: false,
      downloadRef: `fixture-${score}`,
    },
  };
}

for (const dialect of await testDialects())
  describe(`Subtitle sweep policy [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let runtime: Runtime;
    let dir: string;
    const files = new Map<string, string>();
    beforeEach(async () => {
      ctx = await dialect.create();
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-subtitle-policy-"));
      runtime = createRuntime(ctx.handle.db, { dataDir: dir, pollMs: 10 });
      const db = ctx.handle.db,
        now = nowIso();
      const defaultId = randomUUID(),
        assignedId = randomUUID(),
        representationProfile = randomUUID();
      await db
        .insertInto("language_profiles")
        .values([
          {
            id: defaultId,
            name: "Legacy fallback",
            requirements: JSON.stringify([{ language: "en", forced: "no", hearingImpaired: "no" }]),
            audio_exclusions: "[]",
            equivalences: JSON.stringify({ en: ["en-gb"] }),
            created_at: "2020-01-01T00:00:00.000Z",
          },
          {
            id: assignedId,
            name: "Representation Portuguese",
            requirements: JSON.stringify([
              {
                language: "pt",
                forced: "no",
                hearingImpaired: "no",
                minScore: 30,
                cutoffScore: 70,
              },
            ]),
            audio_exclusions: "[]",
            equivalences: JSON.stringify({ pt: ["pt-br"] }),
            created_at: now,
          },
        ])
        .execute();
      await db
        .insertInto("representation_profiles")
        .values({
          id: representationProfile,
          name: "Assigned",
          domain: "movie",
          is_default: 0,
          slots: JSON.stringify([{ key: "hd", lifecycle: { subtitleProfileId: assignedId } }]),
          created_at: now,
          updated_at: now,
        })
        .execute();
      // Register a supported keyless provider; search and placement are stubbed in the cases below.
      await db
        .insertInto("subtitle_providers")
        .values({
          id: randomUUID(),
          name: "Fixture",
          kind: "gestdown",
          settings: "{}",
          enabled: 1,
          priority: 0,
          created_at: now,
        })
        .execute();
      files.clear();
      for (const [name, score] of [
        ["missing", null],
        ["upgrade", 20],
        ["nonupgrade", 55],
        ["legacy", null],
      ] as const) {
        const file = await new FileAssetRepository(db).upsertByPath({
          path: path.join(dir, `${name}.mkv`),
          sizeBytes: 10,
        });
        files.set(name, file.id);
        await db
          .updateTable("file_assets")
          .set({ media_info: JSON.stringify({ audio: [], subtitles: [] }) })
          .where("id", "=", file.id)
          .execute();
        if (name === "legacy") continue;
        const movie = await new MovieRepository(db).create({ title: name });
        await db
          .updateTable("movies")
          .set({ representation_profile_id: representationProfile })
          .where("identity_id", "=", movie)
          .execute();
        const edition = await db
          .selectFrom("movie_editions")
          .select("id")
          .where("movie_identity_id", "=", movie)
          .executeTakeFirstOrThrow();
        const rep = randomUUID();
        await db
          .insertInto("movie_representations")
          .values({
            id: rep,
            edition_id: edition.id,
            slot_key: "hd",
            quality_profile_id: null,
            root_folder_id: null,
            monitored: 1,
            status: "filled",
            created_at: now,
            updated_at: now,
          })
          .execute();
        await db
          .insertInto("movie_representation_files")
          .values({ representation_id: rep, file_asset_id: file.id })
          .execute();
        if (score !== null)
          await db
            .insertInto("subtitle_artifacts")
            .values({
              id: randomUUID(),
              media_file_asset_id: file.id,
              language: "pt",
              forced: 0,
              hearing_impaired: 0,
              kind: "external",
              origin: "downloaded",
              parent_artifact_id: null,
              path: null,
              stream_index: null,
              provider: "fixture",
              score,
              format: "srt",
              superseded_at: null,
              created_at: now,
            })
            .execute();
      }
    });
    afterEach(async () => {
      await runtime?.stop();
      vi.restoreAllMocks();
      await ctx?.cleanup();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    async function sweep() {
      const id = await runtime.engine.enqueue("subtitles.sweep", null, {
        correlationId: "subtitle-policy",
      });
      await runtime.engine.start();
      await vi.waitFor(
        async () => {
          const job = await ctx.handle.db
            .selectFrom("jobs")
            .select(["status", "error"])
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          expect(job.status, JSON.stringify(job)).toBe("succeeded");
        },
        { timeout: 10000, interval: 20 }
      );
      const row = await ctx.handle.db
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "subtitles.lastSweep")
        .executeTakeFirstOrThrow();
      return JSON.parse(row.value) as { placed: number; wantedTotal: number; failures: number; failureSample: { stage: string; code: string }[] };
    }
    it("reports bounded inventory failures and one deduplicated Attention item instead of a false clean sweep", async () => {
      vi.spyOn(SubtitleInventory.prototype, "syncEmbedded").mockRejectedValue(
        Object.assign(new Error("Sensitive provider URL and file path must not enter the report"), { code: "EACCES" })
      );
      const report = await sweep();
      expect(report.failures).toBeGreaterThan(0);
      expect(report.placed).toBe(0);
      expect(report.failureSample).toEqual(expect.arrayContaining([{ fileAssetId: expect.any(String), stage: "inventory", code: "EACCES" }]));
      expect(JSON.stringify(report)).not.toContain("Sensitive provider");
      // an unreadable file still moves to the back of the sweep order, so it cannot starve the rest
      expect(
        (await ctx.handle.db.selectFrom("subtitle_search_state").select("file_asset_id").execute())
          .map((row) => row.file_asset_id).sort()
      ).toEqual([...files.values()].sort());
      expect(await ctx.handle.db.selectFrom("subtitle_wanted").select("file_asset_id").execute()).toEqual([]);
      const first = await ctx.handle.db.selectFrom("attention_incidents").select("id")
        .where("fingerprint", "=", "subtitles:sweep-failures").execute();
      expect(first).toHaveLength(1);
      await sweep();
      expect(await ctx.handle.db.selectFrom("attention_incidents").select("id")
        .where("fingerprint", "=", "subtitles:sweep-failures").execute()).toEqual(first);
    });
    it("selects eligible upgrades below cutoff, preserves per-file equivalences and defaults legacy scores", async () => {
      const search = vi
        .spyOn(SubtitleEngine.prototype, "search")
        .mockImplementation(async (requirement) => ({
          candidates:
            requirement.language === "en"
              ? [candidate(10)]
              : [candidate(100, false), candidate(50), candidate(40), candidate(25)],
          providerErrors: [],
        }));
      const place = vi.spyOn(SubtitleEngine.prototype, "downloadAndPlace").mockResolvedValue({
        artifactId: "fixture",
        path: "fixture.srt",
        backedUp: null,
        detectedCharset: "utf-8",
      });
      expect(await sweep()).toMatchObject({ wantedTotal: 4, placed: 3 });
      expect(search).toHaveBeenCalledTimes(4);
      for (const call of search.mock.calls) {
        expect(call[2]).toEqual({
          equivalences: call[0].language === "pt" ? { pt: ["pt-br"] } : { en: ["en-gb"] },
        });
        expect(call[0]).toMatchObject({
          minScore: call[0].language === "pt" ? 30 : 0,
          cutoffScore: 70,
        });
      }
      expect(place.mock.calls.map(([picked, file]) => [file, picked.score])).toEqual(
        expect.arrayContaining([
          [files.get("missing"), 50],
          [files.get("upgrade"), 50],
          [files.get("legacy"), 10],
        ])
      );
      expect(place.mock.calls.some(([, file]) => file === files.get("nonupgrade"))).toBe(false);
    });
    it("guards real placement before provider download for ineligible or below-minimum candidates", async () => {
      const engine = new SubtitleEngine(ctx.handle.db);
      const download = vi.fn(async () => new Uint8Array());
      engine.register({ key: "fixture", search: async () => [], download });
      const requirement = {
        language: "pt",
        forced: "no" as const,
        hearingImpaired: "no" as const,
        minScore: 30,
        cutoffScore: 70,
      };
      for (const rejected of [candidate(100, false), candidate(25)]) {
        await expect(
          engine.downloadAndPlace(
            rejected,
            files.get("missing")!,
            path.join(dir, "missing.mkv"),
            requirement
          )
        ).rejects.toThrow("not eligible for placement");
      }
      expect(download).not.toHaveBeenCalled();
    });

    it("rejects below-minimum and ineligible candidates even when a requirement has no existing subtitle", async () => {
      vi.spyOn(SubtitleEngine.prototype, "search").mockImplementation(
        async (requirement, context, profile) => ({
          candidates: [
            candidate(100, false),
            scoreCandidate(
              {
                ...candidate(0).candidate,
                language: requirement.language,
                releaseName: "Unrelated",
              },
              requirement,
              context,
              profile.equivalences
            ),
          ],
          providerErrors: [],
        })
      );
      const place = vi.spyOn(SubtitleEngine.prototype, "downloadAndPlace").mockResolvedValue({
        artifactId: "fixture",
        path: "fixture.srt",
        backedUp: null,
        detectedCharset: "utf-8",
      });
      expect(await sweep()).toMatchObject({ wantedTotal: 4, placed: 1 });
      expect(place).toHaveBeenCalledTimes(1);
      expect(place.mock.calls[0]![1]).toBe(files.get("legacy"));
    });
  });

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  EpisodeRepresentationRepository,
  FileAssetRepository,
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  SeriesRepository,
  type RepresentationSlot,
} from "@mediarr/domain";
import { AcquisitionDelays } from "@mediarr/acquisition";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";

for (const dialect of await testDialects())
  describe(`Edit configured setup compatibility [${dialect.name}]`, () => {
    it.each(["movie", "series"] as const)(
      "preserves %s state through refused and compatible assignments",
      async (kind) => {
        const ctx = await dialect.create();
        const db = ctx.handle.db;
        const dir = mkdtempSync(path.join(tmpdir(), "mediarr-edit-setup-"));
        const runtime = createRuntime(db, { dataDir: dir });
        const app = await buildApp({
          config: loadConfig({
            MEDIARR_ENV: "test",
            MEDIARR_DATA_DIR: dir,
            MEDIARR_LOG_LEVEL: "error",
          }),
          dbHandle: ctx.handle,
          runtime,
          webDistDir: path.join(dir, "no-dist"),
        });
        try {
          await app.ready();
          const auth = await app.inject({
            method: "POST",
            url: "/api/v1/auth/setup",
            payload: { username: "admin", password: "correct-horse-battery" },
          });
          const cookie = `mediarr_session=${auth.cookies.find((c) => c.name === "mediarr_session")!.value}`;
          await ensureDefaultPolicies(db);
          const quality = await db
            .selectFrom("quality_profiles")
            .selectAll()
            .executeTakeFirstOrThrow();
          const alternativeQualityId = randomUUID();
          await db
            .insertInto("quality_profiles")
            .values({ ...quality, id: alternativeQualityId, name: "Other fixture quality" })
            .execute();
          const roots = new RootFolderRepository(db);
          const rootId = await roots.create({
            domain: kind,
            path: path.join(dir, "original"),
            label: "Original fixture",
          });
          const otherRootId = await roots.create({
            domain: kind,
            path: path.join(dir, "other"),
            label: "Other fixture",
          });
          const slot: RepresentationSlot = {
            key: "hd",
            label: "HD",
            clientTag: "hd",
            rootFolderId: rootId,
            qualityProfileId: quality.id,
            required: true,
          };
          const retained: RepresentationSlot = {
            ...slot,
            key: "sd",
            label: "Retained SD",
            clientTag: "sd",
          };
          const profiles = new RepresentationProfileRepository(db);
          const oldProfileId = await profiles.create({
            name: "Original fixture",
            domain: kind,
            slots: [slot, retained],
          });
          const createSetup = (name: string, slots: RepresentationSlot[], isDefault = false) =>
            profiles.create({ name, domain: kind, slots, isDefault });
          const movies = new MovieRepository(db);
          const series = new SeriesRepository(db);
          const parentId =
            kind === "movie"
              ? await movies.create({ title: "Synthetic Movie" })
              : await series.create({ title: "Synthetic Series" });
          let firstOwner: string;
          let secondOwner: string;
          if (kind === "movie") {
            firstOwner = (await movies.get(parentId))!.editions[0]!.id;
            secondOwner = await movies.addEdition(parentId, "Other edition");
          } else {
            await series.addSeason(parentId, 1);
            firstOwner = await series.addEpisode(parentId, { seasonNumber: 1, episodeNumber: 1 });
            secondOwner = await series.addEpisode(parentId, { seasonNumber: 1, episodeNumber: 2 });
          }
          const parentTable = kind === "movie" ? "movies" : "series";
          const rowTable = kind === "movie" ? "movie_representations" : "episode_representations";
          const mappingTable =
            kind === "movie" ? "movie_representation_files" : "episode_representation_files";
          await db
            .updateTable(parentTable)
            .set({ representation_profile_id: oldProfileId })
            .where("identity_id", "=", parentId)
            .execute();
          const movieReps = new MovieRepresentationRepository(db);
          const episodeReps = new EpisodeRepresentationRepository(db);
          const firstRep =
            kind === "movie"
              ? await movieReps.ensureSlot({
                  editionId: firstOwner,
                  slotKey: slot.key,
                  rootFolderId: slot.rootFolderId,
                  qualityProfileId: slot.qualityProfileId,
                })
              : await episodeReps.ensureSlot({
                  episodeIdentityId: firstOwner,
                  slotKey: slot.key,
                  rootFolderId: slot.rootFolderId,
                  qualityProfileId: slot.qualityProfileId,
                });
          const secondRep =
            kind === "movie"
              ? await movieReps.ensureSlot({
                  editionId: secondOwner,
                  slotKey: retained.key,
                  rootFolderId: retained.rootFolderId,
                  qualityProfileId: retained.qualityProfileId,
                  monitored: false,
                })
              : await episodeReps.ensureSlot({
                  episodeIdentityId: secondOwner,
                  slotKey: retained.key,
                  rootFolderId: retained.rootFolderId,
                  qualityProfileId: retained.qualityProfileId,
                  monitored: false,
                });
          await fsp.mkdir(path.join(dir, "original"), { recursive: true });
          const fixturePath = path.join(dir, "original", "preserved.mkv");
          const bytes = Buffer.from("synthetic owned original bytes");
          await fsp.writeFile(fixturePath, bytes);
          const asset = await new FileAssetRepository(db).upsertByPath({
            path: fixturePath,
            sizeBytes: bytes.length,
          });
          await runtime.ownership.ingestLibraryFile(asset.id, fixturePath);
          expect(await db.selectFrom("ownership_claims").selectAll().execute()).toHaveLength(1);
          if (kind === "movie") {
            await movies.attachFile(firstOwner, asset.id);
            await movieReps.attachFile(firstRep, asset.id);
          } else {
            await series.mapFileToEpisodes(asset.id, [firstOwner]);
            await episodeReps.attachFile(firstRep, asset.id);
          }
          const snapshot = async () => ({
            parent: await db
              .selectFrom(parentTable)
              .selectAll()
              .where("identity_id", "=", parentId)
              .executeTakeFirstOrThrow(),
            rows: await db.selectFrom(rowTable).selectAll().orderBy("id").execute(),
            maps: await db
              .selectFrom(mappingTable)
              .selectAll()
              .orderBy("representation_id")
              .execute(),
            legacyMaps:
              kind === "movie"
                ? await db
                    .selectFrom("movie_edition_files")
                    .selectAll()
                    .orderBy("edition_id")
                    .orderBy("file_asset_id")
                    .execute()
                : await db
                    .selectFrom("episode_file_mappings")
                    .selectAll()
                    .orderBy("episode_identity_id")
                    .orderBy("file_asset_id")
                    .execute(),
            assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
            ownership: await db.selectFrom("ownership_claims").selectAll().orderBy("id").execute(),
            physicalFiles: await db
              .selectFrom("physical_files")
              .selectAll()
              .orderBy("id")
              .execute(),
            grabs: await db.selectFrom("grabs").selectAll().orderBy("id").execute(),
            delays: await db.selectFrom("acquisition_delays").selectAll().orderBy("id").execute(),
            jobs: await db.selectFrom("jobs").selectAll().orderBy("id").execute(),
            bytes: await fsp.readFile(fixturePath),
          });
          let currentAssignment: string | null = oldProfileId;
          const put = async (profileId: string | null) => {
            const selected = profileId ? await profiles.get(profileId) : null;
            return app.inject({
              method: "PUT",
              url: `/api/v1/library/${kind}/${parentId}/representation-profile`,
              headers: { cookie },
              payload: {
                representationProfileId: profileId,
                expectedCurrentRepresentationProfileId: currentAssignment,
                ...(selected ? { expectedRepresentationProfileUpdatedAt: selected.updatedAt } : {}),
              },
            });
          };
          const refuse = async (profileId: string | null, message: RegExp) => {
            const before = await snapshot();
            const response = await put(profileId);
            expect(response.statusCode).toBe(409);
            expect(response.body).toMatch(message);
            expect(response.body).not.toContain(dir);
            expect(await snapshot()).toEqual(before);
          };
          const rootMismatch = await createSetup("Root mismatch", [
            { ...slot, rootFolderId: otherRootId },
            retained,
          ]);
          const qualityMismatch = await createSetup("Quality mismatch", [
            { ...slot, qualityProfileId: alternativeQualityId },
            retained,
          ]);
          const removedKey = await createSetup("Removed second owner key", [slot]);
          await refuse(rootMismatch, /existing representation|binding/i);
          await refuse(qualityMismatch, /existing representation|binding/i);
          await refuse(removedKey, /existing representation|retained|slot/i);

          const compatible = await createSetup("Compatible with extra wanted key", [
            slot,
            retained,
            { ...slot, key: "extra", clientTag: "extra", rootFolderId: otherRootId },
          ]);
          // An asset represented for a sibling edition/episode does not prove this mapping.
          await db.deleteFrom(mappingTable).where("representation_id", "=", firstRep).execute();
          if (kind === "movie") await movieReps.attachFile(secondRep, asset.id);
          else await episodeReps.attachFile(secondRep, asset.id);
          await refuse(compatible, /representation mapping|unrepresented|existing files/i);
          await db.deleteFrom(mappingTable).where("representation_id", "=", secondRep).execute();
          if (kind === "movie") await movieReps.attachFile(firstRep, asset.id);
          else await episodeReps.attachFile(firstRep, asset.id);

          const resourceRef = kind === "movie" ? `movie:${parentId}` : `episode:${firstOwner}`;
          const grabId = randomUUID();
          await db
            .insertInto("grabs")
            .values({
              id: grabId,
              release_title: "Synthetic awaiting import",
              resource_ref: resourceRef,
              indexer_id: null,
              download_client_id: null,
              external_client_job_id: null,
              status: "completed",
              grabbed_at: nowIso(),
              completed_at: nowIso(),
              import_plan_id: null,
              correlation_id: "edit-fixture",
              stall_strikes: null,
              last_progress: null,
              last_progress_at: null,
              failure_reason: null,
              output_path: null,
            })
            .execute();
          await refuse(compatible, /acquisition|download|active|import/i);
          await db
            .updateTable("grabs")
            .set({ status: "reconciliation_required" })
            .where("id", "=", grabId)
            .execute();
          await refuse(compatible, /acquisition|unresolved|active/i);
          await db.deleteFrom("grabs").where("id", "=", grabId).execute();
          const policy = await loadDefaultPolicy(db);
          const delayRef = kind === "movie" ? resourceRef : `season:${parentId}:1`;
          await new AcquisitionDelays(db).defer(
            { resourceRef: delayRef, representationSlotKey: "hd" },
            policy,
            "2020-01-01T00:00:00.000Z",
            "edit-fixture"
          );
          await db
            .updateTable("acquisition_delays")
            .set({ state: "running", lease_until: "2020-01-01T00:00:00.000Z" })
            .execute();
          await refuse(compatible, /acquisition|delayed|active/i);
          await db.deleteFrom("acquisition_delays").execute();

          await db
            .insertInto("app_settings")
            .values({ key: "representation.placement", value: "merged", updated_at: nowIso() })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: "merged" }))
            .execute();
          const nullPrimary = await createSetup("Null primary with retained bindings", [
            { ...slot, key: "first", clientTag: "first", rootFolderId: null },
            slot,
            retained,
          ]);
          const originalSlots = (
            await db
              .selectFrom("representation_profiles")
              .select("slots")
              .where("id", "=", oldProfileId)
              .executeTakeFirstOrThrow()
          ).slots;
          await db
            .updateTable("representation_profiles")
            .set({ slots: "[]" })
            .where("id", "=", oldProfileId)
            .execute();
          try {
            await refuse(nullPrimary, /current setup|configuration|invalid/i);
          } finally {
            await db
              .updateTable("representation_profiles")
              .set({ slots: originalSlots })
              .where("id", "=", oldProfileId)
              .execute();
          }
          for (const primaryRoot of [null, otherRootId]) {
            const regrouped = await createSetup(`Regrouped ${primaryRoot ?? "null"}`, [
              { ...slot, key: "first", clientTag: "first", rootFolderId: primaryRoot },
              slot,
              retained,
            ]);
            await refuse(regrouped, /merged|grouping|primary root/i);
          }
          await db
            .updateTable("app_settings")
            .set({ value: "split" })
            .where("key", "=", "representation.placement")
            .execute();
          // A historical missing asset remains evidence; it does not block a safe assignment.
          const historical = await new FileAssetRepository(db).upsertByPath({
            path: path.join(dir, "original", "already-missing.mkv"),
            sizeBytes: 10,
          });
          await db
            .updateTable("file_assets")
            .set({ missing_since: nowIso() })
            .where("id", "=", historical.id)
            .execute();
          if (kind === "movie") await movies.attachFile(secondOwner, historical.id);
          else await series.mapFileToEpisodes(historical.id, [secondOwner]);
          // Similar Season prefixes belong to another owner and must not falsely block this item.
          await db
            .insertInto("grabs")
            .values({
              id: grabId,
              release_title: "Unrelated active work",
              resource_ref:
                kind === "movie" ? `movie:${parentId}-other` : `season:${parentId}-other:1`,
              indexer_id: null,
              download_client_id: null,
              external_client_job_id: null,
              status: "pending",
              grabbed_at: nowIso(),
              completed_at: null,
              import_plan_id: null,
              correlation_id: "edit-unrelated",
              stall_strikes: null,
              last_progress: null,
              last_progress_at: null,
              failure_reason: null,
              output_path: null,
            })
            .execute();
          const beforeCompatible = await snapshot();
          expect((await put(compatible)).statusCode).toBe(200);
          currentAssignment = compatible;
          const afterCompatible = await snapshot();
          expect(afterCompatible).toEqual({
            ...beforeCompatible,
            parent: { ...beforeCompatible.parent, representation_profile_id: compatible },
          });
          const reload = await app.inject({
            method: "GET",
            url: `/api/v1/${kind === "movie" ? "movies" : "series"}/${parentId}`,
            headers: { cookie },
          });
          expect(reload.json().representationProfileId).toBe(compatible);
          await db.deleteFrom("grabs").execute();
          const inherited = await createSetup("Compatible domain default", [slot, retained], true);
          expect(inherited).toBeTruthy();
          expect((await put(null)).statusCode).toBe(200);
          currentAssignment = null;
          expect(
            (
              await db
                .selectFrom(parentTable)
                .select("representation_profile_id")
                .where("identity_id", "=", parentId)
                .executeTakeFirstOrThrow()
            ).representation_profile_id
          ).toBeNull();
          expect(await fsp.readFile(fixturePath)).toEqual(bytes);
        } finally {
          await runtime.stop();
          await app.close();
          await ctx.cleanup();
          rmSync(dir, { recursive: true, force: true });
        }
      }
    );
  });

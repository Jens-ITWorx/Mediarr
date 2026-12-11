import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository } from "./movies.js";
import { SeriesRepository } from "./series.js";
import { RepresentationProfileRepository, RootFolderRepository } from "./representations.js";
import {
  beginVideoRootOverride,
  readVideoRootOverrides,
  resolveVideoRoots,
  settleVideoRootOverride,
  type VideoRootOwner,
  assertVideoPlacementWritable,
} from "./video-root-overrides.js";
import { down } from "../../database/src/migrations/0139_video_root_overrides.js";

for (const dialect of await testDialects())
  describe(`video root overrides [${dialect.name}]`, () => {
    it.each(["movie", "series"] as const)(
      "keeps %s overrides local, blocks pending acquisition, and preserves clear revisions",
      async (domain) => {
        const ctx = await dialect.create();
        try {
          const db = ctx.handle.db;
          const item = domain === "movie" ? new MovieRepository(db) : new SeriesRepository(db);
          const id = await item.create({ title: "Override fixture", year: 2026 });
          const other = await item.create({ title: "Unchanged fixture", year: 2026 });
          const owner: VideoRootOwner = { domain, id };
          const roots = new RootFolderRepository(db);
          const base = await roots.create({ domain, path: `/${domain}/base`, label: "Base" });
          const uhd = await roots.create({ domain, path: `/${domain}/uhd`, label: "UHD" });
          const custom = await roots.create({ domain, path: `/${domain}/custom`, label: "Custom" });
          const profiles = new RepresentationProfileRepository(db);
          const profileId = await profiles.create({
            domain,
            name: "Dual fixture",
            isDefault: true,
            slots: [
              {
                key: "hd",
                label: "HD",
                rootFolderId: base,
                qualityProfileId: null,
                clientTag: null,
                required: true,
              },
              {
                key: "uhd",
                label: "UHD",
                rootFolderId: uhd,
                qualityProfileId: null,
                clientTag: null,
                required: false,
              },
            ],
          });
          const profile = (await profiles.get(profileId))!;
          const wrongRoot = await roots.create({
            domain: domain === "movie" ? "series" : "movie",
            path: "/wrong-domain",
            label: "Wrong domain",
          });
          await expect(
            beginVideoRootOverride(db, owner, {
              slotKey: "hd",
              rootFolderId: wrongRoot,
              expectedRevision: 0,
              pendingMoveToken: "e".repeat(64),
            })
          ).rejects.toThrow("UNAVAILABLE");
          await expect(
            beginVideoRootOverride(db, owner, {
              slotKey: "missing",
              rootFolderId: custom,
              expectedRevision: 0,
              pendingMoveToken: "e".repeat(64),
            })
          ).rejects.toThrow("SLOT_UNAVAILABLE");
          expect(await readVideoRootOverrides(db, owner)).toEqual([]);
          expect(await resolveVideoRoots(db, owner, profile, "hd", "split")).toMatchObject({
            configuredRootFolderId: base,
            overrideRevision: 0,
          });
          await beginVideoRootOverride(db, owner, {
            slotKey: "hd",
            rootFolderId: custom,
            expectedRevision: 0,
            pendingMoveToken: "a".repeat(64),
          });
          await expect(
            profiles.update(profileId, { name: "Changed while moving" })
          ).rejects.toThrow("PENDING");
          await expect(assertVideoPlacementWritable(db, "merged")).rejects.toThrow("PENDING");
          await expect(
            beginVideoRootOverride(db, owner, {
              slotKey: "uhd",
              rootFolderId: custom,
              expectedRevision: 0,
              pendingMoveToken: "e".repeat(64),
            })
          ).rejects.toThrow("CONFLICT");
          await expect(
            db.deleteFrom("root_folders").where("id", "=", custom).execute()
          ).rejects.toThrow();
          await expect(resolveVideoRoots(db, owner, profile, "hd", "split")).rejects.toThrow(
            "PENDING"
          );
          expect(
            await resolveVideoRoots(db, owner, profile, "hd", "split", "a".repeat(64))
          ).toMatchObject({ configuredRootFolderId: custom, source: "item", overrideRevision: 1 });
          await settleVideoRootOverride(db, owner, "hd", "a".repeat(64));
          expect(await resolveVideoRoots(db, owner, profile, "uhd", "split")).toMatchObject({
            configuredRootFolderId: uhd,
            placementRootFolderId: uhd,
          });
          expect(await resolveVideoRoots(db, owner, profile, "uhd", "merged")).toMatchObject({
            configuredRootFolderId: uhd,
            placementRootFolderId: custom,
          });
          expect(
            await resolveVideoRoots(db, { domain, id: other }, profile, "hd", "split")
          ).toMatchObject({ configuredRootFolderId: base, overrideRevision: 0 });
          await beginVideoRootOverride(db, owner, {
            slotKey: "hd",
            rootFolderId: null,
            expectedRevision: 2,
            pendingMoveToken: "b".repeat(64),
          });
          await settleVideoRootOverride(db, owner, "hd", "b".repeat(64));
          expect(await resolveVideoRoots(db, owner, profile, "hd", "split")).toMatchObject({
            configuredRootFolderId: base,
            overrideRevision: 4,
            source: "profile",
          });
          await expect(
            beginVideoRootOverride(db, owner, {
              slotKey: "hd",
              rootFolderId: custom,
              expectedRevision: 0,
              pendingMoveToken: "c".repeat(64),
            })
          ).rejects.toThrow("CONFLICT");
          await beginVideoRootOverride(db, owner, {
            slotKey: "hd",
            rootFolderId: custom,
            expectedRevision: 4,
            pendingMoveToken: "d".repeat(64),
          });
          await settleVideoRootOverride(db, owner, "hd", "d".repeat(64), true);
          expect((await readVideoRootOverrides(db, owner))[0]).toMatchObject({
            root_folder_id: null,
            revision: 6,
            pending_move_token: null,
          });
          await expect(down(db as unknown as Parameters<typeof down>[0])).rejects.toThrow(
            "Cannot remove persisted"
          );
        } finally {
          await ctx.cleanup();
        }
      }
    );
  });

for (const dialect of await testDialects())
  describe(`video root override CAS [${dialect.name}]`, () => {
    it("serializes concurrent first writes and refuses a secondary override under merged placement", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db,
          id = await new MovieRepository(db).create({ title: "CAS owner", year: 2026 });
        const owner = { domain: "movie" as const, id },
          roots = new RootFolderRepository(db),
          profiles = new RepresentationProfileRepository(db);
        const first = await roots.create({ domain: "movie", path: "/first", label: "First" }),
          second = await roots.create({ domain: "movie", path: "/second", label: "Second" });
        const profileId = await profiles.create({
          domain: "movie",
          name: "CAS profile",
          isDefault: true,
          slots: [
            {
              key: "hd",
              label: "HD",
              rootFolderId: first,
              qualityProfileId: null,
              clientTag: null,
              required: true,
            },
            {
              key: "uhd",
              label: "UHD",
              rootFolderId: first,
              qualityProfileId: null,
              clientTag: null,
              required: true,
            },
          ],
        });
        const outcomes = await Promise.allSettled([
          beginVideoRootOverride(db, owner, {
            slotKey: "uhd",
            rootFolderId: first,
            expectedRevision: 0,
            pendingMoveToken: "a".repeat(64),
          }),
          beginVideoRootOverride(db, owner, {
            slotKey: "uhd",
            rootFolderId: second,
            expectedRevision: 0,
            pendingMoveToken: "b".repeat(64),
          }),
        ]);
        expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome.status === "rejected")).toHaveLength(1);
        const row = (await readVideoRootOverrides(db, owner))[0]!;
        expect(row.revision).toBe(1);
        await settleVideoRootOverride(db, owner, "uhd", row.pending_move_token!);
        const profile = (await profiles.get(profileId))!;
        await expect(resolveVideoRoots(db, owner, profile, "uhd", "merged")).rejects.toThrow(
          "SECONDARY"
        );
        await expect(assertVideoPlacementWritable(db, "merged")).rejects.toThrow("SECONDARY");
        await expect(profiles.update(profileId, { slots: [profile.slots[0]!] })).rejects.toThrow(
          "SLOT_REMOVED"
        );
        expect(
          (await resolveVideoRoots(db, owner, profile, "uhd", "split")).configuredRootFolderId
        ).toBe(row.root_folder_id);
        await db
          .updateTable("movie_representation_root_overrides")
          .set({ revision: 2_147_483_646 })
          .where("movie_identity_id", "=", id)
          .where("slot_key", "=", "uhd")
          .execute();
        await expect(
          beginVideoRootOverride(db, owner, {
            slotKey: "uhd",
            rootFolderId: first,
            expectedRevision: 2_147_483_646,
            pendingMoveToken: "c".repeat(64),
          })
        ).rejects.toThrow("REVISION_EXHAUSTED");
        expect((await readVideoRootOverrides(db, owner))[0]).toMatchObject({
          revision: 2_147_483_646,
          pending_move_token: null,
        });
      } finally {
        await ctx.cleanup();
      }
    });
  });

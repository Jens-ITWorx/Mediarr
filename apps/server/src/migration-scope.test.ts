import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import {
  MovieRepository,
  SeriesRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  beginVideoRootOverride,
  settleVideoRootOverride,
} from "@mediarr/domain";
import {
  captureMigrationDiscoveryScope,
  captureMigrationScope,
  resolveMigrationScopeResource,
  validateMigrationScopeDestinations,
} from "./services/migrationScope.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
async function fixture(domain: "movie" | "series" = "movie") {
  const ctx = await createSqliteTestDb();
  const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-scope-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });
  const rootPath = path.join(tmp, "library");
  const otherPath = path.join(tmp, "other");
  mkdirSync(rootPath);
  mkdirSync(otherPath);
  const db = ctx.handle.db;
  const roots = new RootFolderRepository(db);
  const rootId = await roots.create({ domain, path: rootPath, label: "Allowed" });
  const otherId = await roots.create({ domain, path: otherPath, label: "Other" });
  const profiles = new RepresentationProfileRepository(db);
  const slot = {
    key: "hd",
    label: "HD",
    rootFolderId: rootId,
    qualityProfileId: null,
    clientTag: "video-hd",
    required: true,
  };
  const profileId = await profiles.create({
    domain,
    name: "Scoped",
    isDefault: true,
    slots: [slot],
  });
  let itemId: string;
  let resourceRef: string;
  if (domain === "movie") {
    itemId = await new MovieRepository(db).create({ title: "Fixture" });
    resourceRef = `movie:${itemId}`;
  } else {
    const series = new SeriesRepository(db);
    itemId = await series.create({ title: "Fixture" });
    await series.addSeason(itemId, 1);
    resourceRef = `episode:${await series.addEpisode(itemId, { seasonNumber: 1, episodeNumber: 1 })}`;
  }
  const scope = await captureMigrationScope(db, { domain, rootFolderIds: [rootId] });
  return {
    db,
    tmp,
    rootPath,
    otherPath,
    rootId,
    otherId,
    profiles,
    profileId,
    slot,
    itemId,
    resourceRef,
    scope,
  };
}

describe("trusted Partial takeover scope", () => {
  it.each(["movie", "series"] as const)(
    "keeps %s override roots inside explicit scope and invalidates same-root revision drift",
    async (domain) => {
      const f = await fixture(domain),
        owner = { domain, id: f.itemId };
      await beginVideoRootOverride(f.db, owner, {
        slotKey: "hd",
        rootFolderId: f.otherId,
        expectedRevision: 0,
        pendingMoveToken: "a".repeat(64),
      });
      await expect(
        resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, "hd")
      ).rejects.toThrow("PENDING");
      await settleVideoRootOverride(f.db, owner, "hd", "a".repeat(64));
      await expect(
        resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, "hd")
      ).rejects.toThrow(/root/i);
      const scope = await captureMigrationScope(f.db, {
        version: 2,
        domain,
        rootFolderIds: [f.otherId],
        selections: [{ resourceRef: f.resourceRef, slotKey: "hd" }],
      });
      const pin = await resolveMigrationScopeResource(f.db, scope, f.resourceRef, "hd");
      expect(pin).toMatchObject({ rootFolderId: f.otherId, rootOverrideRevision: 2 });
      await validateMigrationScopeDestinations(f.db, scope, pin, [
        path.join(f.otherPath, "future.mkv"),
      ]);
      await beginVideoRootOverride(f.db, owner, {
        slotKey: "hd",
        rootFolderId: f.otherId,
        expectedRevision: 2,
        pendingMoveToken: "b".repeat(64),
      });
      await settleVideoRootOverride(f.db, owner, "hd", "b".repeat(64));
      await expect(resolveMigrationScopeResource(f.db, scope, f.resourceRef, "hd")).rejects.toThrow(
        "changed"
      );
    }
  );

  it("documents legacy root-wide authority for a second same-root movie", async () => {
    const f = await fixture();
    const other = await new MovieRepository(f.db).create({ title: "Unselected same-root movie" });
    expect(f.scope.version).toBe(1);
    await expect(
      resolveMigrationScopeResource(f.db, f.scope, `movie:${other}`, "hd")
    ).resolves.toMatchObject({ slotKey: "hd" });
  });
  it.each(["movie", "series"] as const)(
    "pins selected %s item and slot, denying same-root siblings and future items",
    async (domain) => {
      const f = await fixture(domain);
      await f.profiles.update(f.profileId, {
        slots: [f.slot, { ...f.slot, key: "uhd", label: "UHD", clientTag: "video-uhd" }],
      });
      const scope = await captureMigrationScope(f.db, {
        version: 2,
        domain,
        rootFolderIds: [f.rootId],
        selections: [{ resourceRef: f.resourceRef, slotKey: "hd" }],
      });
      expect(scope.version).toBe(2);
      expect(scope.resourcePins).toHaveLength(1);
      await expect(
        resolveMigrationScopeResource(f.db, scope, f.resourceRef, "hd")
      ).resolves.toMatchObject({ slotKey: "hd" });
      await expect(
        resolveMigrationScopeResource(f.db, scope, f.resourceRef, "uhd")
      ).rejects.toThrow("outside the reviewed selection");
      const sibling =
        domain === "movie"
          ? `movie:${await new MovieRepository(f.db).create({ title: "Added later" })}`
          : `episode:${await new SeriesRepository(f.db).addEpisode(f.itemId, { seasonNumber: 1, episodeNumber: 2 })}`;
      await expect(
        resolveMigrationScopeResource(f.db, f.scope, sibling, "hd")
      ).resolves.toMatchObject({ slotKey: "hd" });
      await expect(resolveMigrationScopeResource(f.db, scope, sibling, "hd")).rejects.toThrow(
        "outside the reviewed selection"
      );
      await expect(
        resolveMigrationScopeResource(f.db, scope, f.resourceRef, "video-hd")
      ).rejects.toThrow();
      const replacement = await f.profiles.create({
        domain,
        name: "Changed profile",
        slots: [f.slot],
      });
      await f.db
        .updateTable(domain === "movie" ? "movies" : "series")
        .set({ representation_profile_id: replacement })
        .where("identity_id", "=", f.itemId)
        .execute();
      await expect(resolveMigrationScopeResource(f.db, scope, f.resourceRef, "hd")).rejects.toThrow(
        "changed after review"
      );
    }
  );

  it("rejects empty, widened, wrong-root and wrong-domain selections and canonicalizes duplicates", async () => {
    const f = await fixture();
    const base = { version: 2 as const, domain: "movie" as const, rootFolderIds: [f.rootId] };
    const selected = { resourceRef: f.resourceRef, slotKey: "hd" };
    await expect(captureMigrationScope(f.db, { ...base, selections: [] })).rejects.toThrow();
    await expect(
      captureMigrationScope(f.db, {
        ...base,
        selections: Array.from({ length: 101 }, () => selected),
      })
    ).rejects.toThrow();
    await expect(
      captureMigrationScope(f.db, {
        ...base,
        selections: [
          { ...selected, resourceRef: selected.resourceRef.replace("movie:", "episode:") },
        ],
      })
    ).rejects.toThrow();
    await expect(
      captureMigrationScope(f.db, { ...base, rootFolderIds: [f.otherId], selections: [selected] })
    ).rejects.toThrow();
    await expect(
      captureMigrationScope(f.db, { ...base, version: 1, selections: [selected] })
    ).rejects.toThrow();
    expect(
      (await captureMigrationScope(f.db, { ...base, selections: [selected, selected] })).selections
    ).toEqual([selected]);
  });
  it.each(["movie", "series"] as const)(
    "resolves %s from durable identity/profile and accepts future paths beneath the real root",
    async (domain) => {
      const f = await fixture(domain);
      const resource = await resolveMigrationScopeResource(
        f.db,
        f.scope,
        f.resourceRef,
        "video-hd"
      );
      expect(resource).toMatchObject({ domain, rootFolderId: f.rootId, slotKey: "hd" });
      await expect(
        validateMigrationScopeDestinations(f.db, f.scope, resource, [
          path.join(f.rootPath, "Future", "episode.mkv"),
        ])
      ).resolves.toEqual(resource);
    }
  );

  it("rejects forged kinds/identities, wrong domains and unmonitored items", async () => {
    const f = await fixture();
    for (const ref of [
      "series:unknown",
      "movie:unknown",
      `${f.resourceRef}:root`,
      "creator:unknown",
    ])
      await expect(resolveMigrationScopeResource(f.db, f.scope, ref)).rejects.toThrow(
        "scope denied"
      );
    await expect(
      resolveMigrationScopeResource(f.db, { ...f.scope, domain: "series" }, f.resourceRef)
    ).rejects.toThrow("domain");
    await f.db
      .updateTable("movies")
      .set({ monitored: 0 })
      .where("identity_id", "=", f.itemId)
      .execute();
    await expect(resolveMigrationScopeResource(f.db, f.scope, f.resourceRef)).rejects.toThrow(
      "unmonitored"
    );
  });

  it("does not guess a slot when routing tags collide or the requested slot is absent", async () => {
    const f = await fixture();
    await f.profiles.update(f.profileId, { slots: [f.slot, { ...f.slot, key: "uhd" }] });
    for (const slot of [undefined, "video-hd", "missing"])
      await expect(
        resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, slot)
      ).rejects.toThrow("ambiguous");
  });

  it("rechecks profile and root changes after admission, including changes to another allowed root", async () => {
    const f = await fixture();
    const scope = await captureMigrationScope(f.db, {
      domain: "movie",
      rootFolderIds: [f.rootId, f.otherId],
    });
    const admitted = await resolveMigrationScopeResource(f.db, scope, f.resourceRef, "hd");
    await f.profiles.update(f.profileId, { slots: [{ ...f.slot, rootFolderId: f.otherId }] });
    await expect(
      validateMigrationScopeDestinations(f.db, scope, admitted, [
        path.join(f.otherPath, "movie.mkv"),
      ])
    ).rejects.toThrow("changed after admission");
    await expect(resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, "hd")).rejects.toThrow(
      "outside the reviewed scope"
    );
  });

  it("rejects replaced and moved registered roots against their reviewed physical identity", async () => {
    const f = await fixture();
    renameSync(f.rootPath, path.join(f.tmp, "held-original"));
    mkdirSync(f.rootPath);
    await expect(resolveMigrationScopeResource(f.db, f.scope, f.resourceRef)).rejects.toThrow(
      "remounted"
    );
    await f.db
      .updateTable("root_folders")
      .set({ path: path.join(f.tmp, "held-original") })
      .where("id", "=", f.rootId)
      .execute();
    await expect(resolveMigrationScopeResource(f.db, f.scope, f.resourceRef)).rejects.toThrow(
      "changed"
    );
  });

  it("rejects mixed-root plans, sibling-prefix escapes and symlinked destination parents", async () => {
    const f = await fixture();
    const resource = await resolveMigrationScopeResource(f.db, f.scope, f.resourceRef);
    await expect(
      validateMigrationScopeDestinations(f.db, f.scope, resource, [
        path.join(f.rootPath, "good.mkv"),
        path.join(f.otherPath, "bad.mkv"),
      ])
    ).rejects.toThrow("escapes");
    await expect(
      validateMigrationScopeDestinations(f.db, f.scope, resource, [`${f.rootPath}-other/movie.mkv`])
    ).rejects.toThrow("escapes");
    symlinkSync(
      f.otherPath,
      path.join(f.rootPath, "redirect"),
      process.platform === "win32" ? "junction" : "dir"
    );
    await expect(
      validateMigrationScopeDestinations(f.db, f.scope, resource, [
        path.join(f.rootPath, "redirect", "new", "bad.mkv"),
      ])
    ).rejects.toThrow("symlink");
    await expect(validateMigrationScopeDestinations(f.db, f.scope, resource, [])).rejects.toThrow(
      "no verifiable"
    );
  });
});

describe("scope version 3 (2026-10-29 owner decisions)", () => {
  const uuid = "00000000-0000-4000-8000-000000000001";
  it("never resolves a v3 unit under a v1 or v2 scope and keeps v1/v2 behavior", async () => {
    const f = await fixture("series");
    for (const ref of [
      `seasons:${f.itemId}:1-2`,
      `music-rendition:${uuid}`,
      `book-edition:${uuid}`,
      `audiobook-edition:${uuid}`,
    ]) {
      await expect(resolveMigrationScopeResource(f.db, f.scope, ref, "hd")).rejects.toThrow(
        "requires scope version 3"
      );
      await expect(
        captureMigrationScope(f.db, {
          version: 2,
          domain: "series",
          rootFolderIds: [f.rootId],
          selections: [{ resourceRef: ref, slotKey: "hd" }],
        })
      ).rejects.toThrow("requires scope version 3");
    }
    // v1 root-wide and v2 single-episode scopes are unchanged
    expect(f.scope.version).toBe(1);
    await expect(
      resolveMigrationScopeResource(f.db, f.scope, f.resourceRef, "hd")
    ).resolves.toMatchObject({
      resourceRef: f.resourceRef,
      slotKey: "hd",
    });
    const v2 = await captureMigrationScope(f.db, {
      version: 2,
      domain: "series",
      rootFolderIds: [f.rootId],
      selections: [{ resourceRef: f.resourceRef, slotKey: "hd" }],
    });
    expect(v2.version).toBe(2);
    expect(v2.resourcePins?.[0]?.seasonNumbers).toBeUndefined();
  });

  it("requires v3 for Music, Book and Audiobook domains and a discovery scope grants nothing", async () => {
    const f = await fixture("series");
    for (const domain of ["music", "book", "audiobook"] as const)
      await expect(
        captureMigrationScope(f.db, { domain, rootFolderIds: [f.rootId] })
      ).rejects.toThrow("require scope version 3");
    // a series discovery scope is the unchanged v1 root capture
    expect((await captureMigrationDiscoveryScope(f.db, "series", [f.rootId])).version).toBe(1);
    // a root of another domain is refused for a v3 discovery
    await expect(captureMigrationDiscoveryScope(f.db, "music", [f.rootId])).rejects.toThrow(
      "another domain"
    );
  });

  it("a v3 scope still resolves its reviewed episodes and single-season packs", async () => {
    const f = await fixture("series");
    const v3 = await captureMigrationScope(f.db, {
      version: 3,
      domain: "series",
      rootFolderIds: [f.rootId],
      selections: [{ resourceRef: `season:${f.itemId}:1`, slotKey: "hd" }],
    });
    expect(v3.version).toBe(3);
    expect(
      (await resolveMigrationScopeResource(f.db, v3, `season:${f.itemId}:1`, "hd")).episodeRefs
    ).toEqual([f.resourceRef]);
    await expect(resolveMigrationScopeResource(f.db, v3, f.resourceRef, "hd")).rejects.toThrow(
      "outside the reviewed selection"
    );
  });
});

import { mkdtempSync, mkdirSync, rmSync, writeFileSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  hasActiveStagedDerivationClaim,
  OwnershipGraph,
  OwnershipIdentityChangedError,
  statIdentity,
  type StatRunner,
  type TorrentInfo,
} from "./index.js";
import type { StatIdentity } from "./fsops.js";
import { randomUUID } from "node:crypto";
import { sql, type Db } from "@mediarr/database";

async function stagedClaim(
  db: Db,
  paths: { source: string; stage: string; target: string },
  createdIdentity: unknown = null
) {
  // Ledger-only ownership fixture; these rows do not prove filesystem execution.
  const source = randomUUID(),
    id = randomUUID(),
    stamp = new Date().toISOString();
  await sql`insert into file_assets (id, path, size_bytes, discovered_at, created_at, updated_at, device_id, inode, link_count)
    values (${source}, ${paths.source}, 1000, ${stamp}, ${stamp}, ${stamp}, '1', '10', 1)`.execute(
    db
  );
  await db
    .insertInto("import_plans")
    .values({
      id,
      correlation_id: id,
      plan: "{}",
      status: "planned",
      op_count: 0,
      error: null,
      created_at: stamp,
      updated_at: stamp,
      completed_at: null,
    })
    .execute();
  await sql`insert into staged_derivations (id, kind, resource_ref, request_key, source_file_asset_id, active_source_file_asset_id,
    copy_plan_id, stage_path, target_path, intent, phase, created_identity, created_at, updated_at)
    values (${id}, 'flac_title', 'music:synthetic', ${id}, ${source}, ${source}, ${id}, ${paths.stage}, ${paths.target}, '{}', 'needs_review',
      ${createdIdentity === null ? null : JSON.stringify(createdIdentity)}, ${stamp}, ${stamp})`.execute(
    db
  );
  return { id, source };
}

/** A scripted stat: path → identity, or "MISSING" to make stat throw (file removed / fs unavailable). */
function scriptedStat(map: Map<string, StatIdentity | "MISSING">): StatRunner {
  return async (p) => {
    const v = map.get(p);
    if (!v || v === "MISSING") throw new Error(`ENOENT ${p}`);
    return v;
  };
}
const idOf = (device: string, inode: string, size = 1000, nlink = 1): StatIdentity => ({
  deviceId: device,
  inode,
  sizeBytes: size,
  linkCount: nlink,
  mtime: "2024-01-01T00:00:00Z",
});

const torrent = (hash: string, absPath: string, over: Partial<TorrentInfo> = {}): TorrentInfo => ({
  clientId: "qbit",
  hash,
  name: hash,
  content: [{ relPath: path.basename(absPath), absPath, sizeBytes: 1000 }],
  ...over,
});

for (const dialect of await testDialects()) {
  describe(`OwnershipGraph [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it.each(["source", "source-alias", "stage", "partial", "target", "stage-alias"])(
      "blocks deletion of an active derivation %s independent of the requested owner",
      async (location) => {
        const paths = {
          source: "/library/original.flac",
          stage: "/stage/owned.flac",
          target: "/library/corrected.flac",
        };
        await stagedClaim(ctx.handle.db, paths, {
          deviceId: "1",
          inode: "20",
          type: "file",
          sizeBytes: 0,
          linkCount: 1,
        });
        const candidate =
          location === "source"
            ? paths.source
            : location === "stage"
              ? paths.stage
              : location === "partial"
                ? "/stage/.owned.flac.mediarr-partial"
                : location === "target"
                  ? paths.target
                  : "/elsewhere/alias.flac";
        const identity = idOf("1", location.startsWith("source") ? "10" : "20");
        const g = new OwnershipGraph(ctx.handle.db, scriptedStat(new Map([[candidate, identity]])));
        await g.observeFile(candidate, { ownerKind: "torrent", ownerRef: "qbit:staged-claim" });
        const result = await g.planDeletion({
          ownerKind: "torrent",
          ownerRef: "qbit:staged-claim",
        });
        expect(result).toMatchObject({ safe: false, action: "blocked-ambiguous", freedBytes: 0 });
        expect(result.items[0]!.removable).toBe(false);
        expect(result.items[0]!.reason).toMatch(/derivation/);
      }
    );

    it("blocks claimed originals even without a reconciled graph and resumes only after explicit claim release", async () => {
      const paths = {
        source: "/library/original.flac",
        stage: "/stage/owned.flac",
        target: "/library/corrected.flac",
      };
      const claim = await stagedClaim(ctx.handle.db, paths);
      const g = new OwnershipGraph(
        ctx.handle.db,
        scriptedStat(new Map([[paths.source, idOf("1", "10")]]))
      );
      expect(await g.planDeletion({ ownerKind: "library", ownerRef: claim.source })).toMatchObject({
        safe: false,
        action: "blocked-ambiguous",
      });
      await g.ingestLibraryFile(claim.source, paths.source);
      await ctx.handle.db
        .updateTable("staged_derivations")
        .set({ phase: "cancelled", active_source_file_asset_id: null })
        .where("id", "=", claim.id)
        .execute();
      expect(await g.planDeletion({ ownerKind: "library", ownerRef: claim.source })).toMatchObject({
        safe: true,
        action: "data-removable-after-contracts",
      });
    });

    it("holds deletion when stored owned-artifact identity is malformed or exceeds its hydration bound", async () => {
      const paths = {
        source: "/library/original.flac",
        stage: "/stage/owned.flac",
        target: "/library/corrected.flac",
      };
      const claim = await stagedClaim(ctx.handle.db, paths);
      const candidate = "/unrelated/file.flac",
        g = new OwnershipGraph(
          ctx.handle.db,
          scriptedStat(new Map([[candidate, idOf("1", "30")]]))
        );
      await g.observeFile(candidate, { ownerKind: "torrent", ownerRef: "qbit:unknown-artifact" });
      for (const created_identity of ["not-json", "x".repeat(1025)]) {
        await ctx.handle.db
          .updateTable("staged_derivations")
          .set({ created_identity })
          .where("id", "=", claim.id)
          .execute();
        expect(
          await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:unknown-artifact" })
        ).toMatchObject({ safe: false, action: "blocked-ambiguous" });
      }
    });

    it("fails closed beyond 128 active derivations without hydrating unbounded history", async () => {
      for (let i = 0; i < 129; i++) {
        await stagedClaim(ctx.handle.db, {
          source: `/library/original-${i}.flac`,
          stage: `/stage/owned-${i}.flac`,
          target: `/library/corrected-${i}.flac`,
        });
      }
      expect(await hasActiveStagedDerivationClaim(ctx.handle.db, { path: "/unrelated.flac" })).toBe(
        true
      );
      await ctx.handle.db
        .updateTable("staged_derivations")
        .set({ phase: "cancelled", active_source_file_asset_id: null })
        .where(
          "id",
          "=",
          (
            await ctx.handle.db
              .selectFrom("staged_derivations")
              .select("id")
              .orderBy("id")
              .executeTakeFirstOrThrow()
          ).id
        )
        .execute();
      expect(await hasActiveStagedDerivationClaim(ctx.handle.db, { path: "/unrelated.flac" })).toBe(
        false
      );
    });

    it.each([null, "not-an-inode"])(
      "holds deletion when the active source inode is unknown (%s)",
      async (inode) => {
        const claim = await stagedClaim(ctx.handle.db, {
          source: "/library/original.flac",
          stage: "/stage/owned.flac",
          target: "/library/corrected.flac",
        });
        await ctx.handle.db
          .updateTable("file_assets")
          .set({ inode })
          .where("id", "=", claim.source)
          .execute();
        const candidate = "/elsewhere/possible-source-alias.flac";
        const graph = new OwnershipGraph(
          ctx.handle.db,
          scriptedStat(new Map([[candidate, idOf("1", "10")]]))
        );
        await graph.observeFile(candidate, {
          ownerKind: "torrent",
          ownerRef: "qbit:unknown-source",
        });
        expect(
          await graph.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:unknown-source" })
        ).toMatchObject({ safe: false, action: "blocked-ambiguous" });
      }
    );

    it("one torrent + one library hardlink → ONE physical file, owned-by-library", async () => {
      // library path + torrent path are hardlinks: SAME (device,inode)
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/movie.mkv", idOf("d1", "100", 1000, 2)],
        ["/lib/Movie/movie.mkv", idOf("d1", "100", 1000, 2)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(torrent("A", "/dl/movie.mkv"));
      const { physicalFileId } = await g.ingestLibraryFile("fa1", "/lib/Movie/movie.mkv");
      expect(physicalFileId).toBeTruthy();
      expect(await g.classify(physicalFileId!)).toBe("owned-by-library");
      expect((await g.ownersOf(physicalFileId!)).length).toBe(2);
    });

    it("refuses a library ownership claim when the caller's exact file evidence drifted", async () => {
      const expected = idOf("d1", "100", 1000, 1);
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/lib/replaced.mkv", idOf("d1", "101", 1000, 1)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));

      await expect(
        g.ingestLibraryFile("fa1", "/lib/replaced.mkv", expected)
      ).rejects.toBeInstanceOf(OwnershipIdentityChangedError);
      expect(await ctx.handle.db.selectFrom("physical_files").select("id").execute()).toEqual([]);
      expect(await ctx.handle.db.selectFrom("ownership_claims").select("id").execute()).toEqual([]);
    });

    it("keeps only the current physical file active for one library asset", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/lib/old-path.mkv", idOf("d1", "100", 1000, 1)],
        ["/lib/current-path.mkv", idOf("d1", "101", 1000, 1)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));

      await g.ingestLibraryFile("fa1", "/lib/old-path.mkv");
      await g.ingestLibraryFile("fa1", "/lib/current-path.mkv");
      expect(
        await ctx.handle.db
          .selectFrom("ownership_claims")
          .innerJoin("physical_files", "physical_files.id", "ownership_claims.physical_file_id")
          .select(["physical_files.inode", "ownership_claims.active"])
          .where("ownership_claims.owner_kind", "=", "library")
          .where("ownership_claims.owner_ref", "=", "fa1")
          .orderBy("physical_files.inode")
          .execute()
      ).toEqual([
        { inode: "100", active: 0 },
        { inode: "101", active: 1 },
      ]);
    });

    it("follows a remount to a new device number without duplicating the physical file", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/movie.mkv", idOf("70", "100", 1000, 2)],
        ["/lib/movie.mkv", idOf("70", "100", 1000, 2)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(torrent("A", "/dl/movie.mkv"));
      const first = await g.ingestLibraryFile("fa1", "/lib/movie.mkv");

      // The mounts come back as device 72; inode and size are unchanged.
      map.set("/dl/movie.mkv", idOf("72", "100", 1000, 2));
      map.set("/lib/movie.mkv", idOf("72", "100", 1000, 2));
      const again = await g.ingestLibraryFile("fa1", "/lib/movie.mkv");
      await g.ingestTorrent(torrent("A", "/dl/movie.mkv"));

      expect(again.physicalFileId).toBe(first.physicalFileId);
      const files = await ctx.handle.db
        .selectFrom("physical_files")
        .select(["id", "device_id"])
        .execute();
      expect(files).toEqual([{ id: first.physicalFileId, device_id: "72" }]);
      const claims = await ctx.handle.db
        .selectFrom("ownership_claims")
        .select(["owner_kind", "active"])
        .orderBy("owner_kind")
        .execute();
      expect(claims).toEqual([
        { owner_kind: "library", active: 1 },
        { owner_kind: "torrent", active: 1 },
      ]);
      expect(await g.classify(first.physicalFileId!)).toBe("owned-by-library");
    });

    it("records a new physical file when the remounted path holds a different file", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/lib/movie.mkv", idOf("70", "100", 1000, 1)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      const first = await g.ingestLibraryFile("fa1", "/lib/movie.mkv");
      // Same inode number on the new device but another size: not provably the same file.
      map.set("/lib/movie.mkv", idOf("72", "100", 2000, 1));
      const again = await g.ingestLibraryFile("fa1", "/lib/movie.mkv");
      expect(again.physicalFileId).not.toBe(first.physicalFileId);
      expect(
        await ctx.handle.db
          .selectFrom("ownership_claims")
          .select("active")
          .orderBy("active")
          .execute()
      ).toEqual([{ active: 0 }, { active: 1 }]);
    });

    it("two cross-seeded torrents + one library rep → cross-seeded; removals preserve bytes", async () => {
      const shared = idOf("d1", "200", 2000, 3);
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/a/f.mkv", shared],
        ["/dl/b/f.mkv", shared],
        ["/lib/f.mkv", shared],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(torrent("A", "/dl/a/f.mkv"));
      await g.ingestTorrent(torrent("B", "/dl/b/f.mkv"));
      const { physicalFileId: pf } = await g.ingestLibraryFile("fa1", "/lib/f.mkv");
      expect(await g.classify(pf!)).toBe("cross-seeded");

      // removing ONE torrent preserves bytes (B + library still own)
      const planA = await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:A" });
      expect(planA.action).toBe("remove-registration-only");
      expect(planA.safe).toBe(true);
      expect(planA.freedBytes).toBe(0);

      // removing the FINAL torrent while library remains preserves bytes
      await g.deactivateOwner({ ownerKind: "torrent", ownerRef: "qbit:A" });
      const planB = await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:B" });
      expect(planB.action).toBe("remove-registration-only"); // library still owns

      // removing the LIBRARY while seeding remains preserves bytes
      const planLib = await g.planDeletion({ ownerKind: "library", ownerRef: "fa1" });
      expect(planLib.action).toBe("remove-registration-only");
    });

    it("no-owner case → a safe removable plan (gated downstream)", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/only.mkv", idOf("d1", "300", 5000)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(torrent("A", "/dl/only.mkv"));
      const plan = await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:A" });
      expect(plan.action).toBe("data-removable-after-contracts");
      expect(plan.items[0]!.removable).toBe(true);
      expect(plan.freedBytes).toBe(5000);
      expect(plan.safe).toBe(true);
    });

    it("R12: a full client snapshot deactivates a torrent removed from the client (no phantom owner)", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/a.mkv", idOf("d1", "500", 4000)],
        ["/dl/b.mkv", idOf("d1", "501", 4000)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      // first snapshot: two torrents present
      await g.reconcileClientSnapshot("qbit", [
        torrent("A", "/dl/a.mkv"),
        torrent("B", "/dl/b.mkv"),
      ]);
      expect(
        (await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:A" })).items[0]!.removable
      ).toBe(true);

      // next snapshot: torrent A was removed from the client — only B remains present
      const res = await g.reconcileClientSnapshot("qbit", [torrent("B", "/dl/b.mkv")]);
      expect(res.deactivated).toBe(1);

      // A's claim is now inactive: it no longer participates as an owner of its bytes
      const planA = await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:A" });
      expect(planA.action).toBe("nothing-owned"); // A owns nothing anymore
      const ownedA = await ctx.handle.db
        .selectFrom("owned_torrents")
        .select(["missing"])
        .where("id", "=", "qbit:A")
        .executeTakeFirstOrThrow();
      expect(ownedA.missing).toBe(1);
      // B is untouched and still owns its file
      expect(
        (await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:B" })).items[0]!.removable
      ).toBe(true);
    });

    it("FAILS CLOSED when a claimed path was replaced by a copy (inode drift)", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([["/dl/x.mkv", idOf("d1", "400")]]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(torrent("A", "/dl/x.mkv"));
      // hardlink replaced by a copy → same path now resolves to a DIFFERENT inode
      map.set("/dl/x.mkv", idOf("d1", "999"));
      const plan = await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:A" });
      expect(plan.action).toBe("blocked-ambiguous");
      expect(plan.safe).toBe(false);
    });

    it("FAILS CLOSED when files were removed externally", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([["/dl/y.mkv", idOf("d1", "500")]]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(torrent("A", "/dl/y.mkv"));
      map.set("/dl/y.mkv", "MISSING"); // deleted on disk
      const plan = await g.planDeletion({ ownerKind: "torrent", ownerRef: "qbit:A" });
      expect(plan.action).toBe("blocked-ambiguous");
      expect(plan.safe).toBe(false);
    });

    it("partial torrent (missing content) is flagged missing-data", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/part1.mkv", idOf("d1", "600")],
        ["/dl/part2.mkv", "MISSING"],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      const res = await g.ingestTorrent(
        torrent("A", "/dl/part1.mkv", {
          content: [
            { relPath: "part1.mkv", absPath: "/dl/part1.mkv", sizeBytes: 1000 },
            { relPath: "part2.mkv", absPath: "/dl/part2.mkv", sizeBytes: 1000 },
          ],
        })
      );
      expect(res.missing).toBe(true);
      const row = await ctx.handle.db
        .selectFrom("owned_torrents")
        .select(["missing"])
        .where("id", "=", "qbit:A")
        .executeTakeFirst();
      expect(row!.missing).toBe(1);
    });

    it("cross-seed added after import, then one removed, updates classification", async () => {
      const shared = idOf("d1", "700");
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/a.mkv", shared],
        ["/dl/b.mkv", shared],
        ["/lib/a.mkv", shared],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(torrent("A", "/dl/a.mkv"));
      const { physicalFileId: pf } = await g.ingestLibraryFile("fa1", "/lib/a.mkv");
      expect(await g.classify(pf!)).toBe("owned-by-library");
      await g.ingestTorrent(torrent("B", "/dl/b.mkv")); // cross-seed added
      expect(await g.classify(pf!)).toBe("cross-seeded");
      await g.deactivateOwner({ ownerKind: "torrent", ownerRef: "qbit:B" }); // removed
      expect(await g.classify(pf!)).toBe("owned-by-library");
    });

    it("detects a broken hardlink / duplicate copy and quantifies waste", async () => {
      // library + torrent same basename + size but DIFFERENT inode = a copy, not a hardlink
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/movie.mkv", idOf("d1", "800", 4000)],
        ["/lib/movie.mkv", idOf("d1", "801", 4000)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(
        torrent("A", "/dl/movie.mkv", {
          content: [{ relPath: "movie.mkv", absPath: "/dl/movie.mkv", sizeBytes: 4000 }],
        })
      );
      await g.ingestLibraryFile("fa1", "/lib/movie.mkv");
      const broken = await g.detectBrokenHardlinks();
      expect(broken).toHaveLength(1);
      expect(broken[0]!.wasteBytes).toBe(4000);
    });

    it("never reports a library file hardlinked to one seeding torrent as broken because of a second copy", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/a/movie.mkv", idOf("d1", "900", 4000)],
        ["/lib/movie.mkv", idOf("d1", "900", 4000)],
        ["/dl/b/movie.mkv", idOf("d1", "901", 4000)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      for (const [hash, file] of [
        ["A", "/dl/a/movie.mkv"],
        ["B", "/dl/b/movie.mkv"],
      ] as const)
        await g.ingestTorrent(
          torrent(hash, file, {
            content: [{ relPath: "movie.mkv", absPath: file, sizeBytes: 4000 }],
          })
        );
      await g.ingestLibraryFile("fa-x", "/lib/movie.mkv");
      expect(await g.detectBrokenHardlinks()).toEqual([]);
    });

    it("returns bounded internal broken-link candidates with physical and owner evidence", async () => {
      const map = new Map<string, StatIdentity | "MISSING">([
        ["/dl/a/movie.mkv", idOf("d1", "810", 4000)],
        ["/lib/a/movie.mkv", idOf("d1", "811", 4000)],
        ["/dl/b/episode.mkv", idOf("d1", "820", 5000)],
        ["/lib/b/episode.mkv", idOf("d1", "821", 5000)],
      ]);
      const g = new OwnershipGraph(ctx.handle.db, scriptedStat(map));
      await g.ingestTorrent(
        torrent("A", "/dl/a/movie.mkv", {
          content: [{ relPath: "movie.mkv", absPath: "/dl/a/movie.mkv", sizeBytes: 4000 }],
        })
      );
      await g.ingestLibraryFile("fa-a", "/lib/a/movie.mkv");
      await g.ingestTorrent(
        torrent("B", "/dl/b/episode.mkv", {
          content: [{ relPath: "episode.mkv", absPath: "/dl/b/episode.mkv", sizeBytes: 5000 }],
        })
      );
      await g.ingestLibraryFile("fa-b", "/lib/b/episode.mkv");

      const result = await g.findBrokenHardlinkCandidates(1);
      expect(result.truncated).toBe(true);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({
        library: { owner: { ownerKind: "library" } },
        torrent: { owner: { ownerKind: "torrent" } },
      });
      expect(result.candidates[0]!.library.physicalFileId).not.toBe(
        result.candidates[0]!.torrent.physicalFileId
      );
    });
  });
}

describe("OwnershipGraph — real filesystem (orphans + hardlink truth)", () => {
  let ctx: TestDbContext;
  let tmp: string;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-own-"));
  });
  afterEach(async () => {
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("detects orphan files under a root that no owner claims", async () => {
    const g = new OwnershipGraph(ctx.handle.db, statIdentity);
    mkdirSync(path.join(tmp, "root"), { recursive: true });
    const owned = path.join(tmp, "root", "owned.mkv");
    const orphan = path.join(tmp, "root", "orphan.mkv");
    writeFileSync(owned, Buffer.from("data-owned"));
    writeFileSync(orphan, Buffer.from("data-orphan"));
    await g.ingestLibraryFile("fa1", owned);
    const orphans = await g.detectOrphans([path.join(tmp, "root")]);
    expect(orphans.map((o) => path.basename(o.path))).toEqual(["orphan.mkv"]);
  });

  it("never reports the per-root recycle bin as orphans or waste (S2)", async () => {
    const g = new OwnershipGraph(ctx.handle.db, statIdentity);
    const recycled = path.join(tmp, "root", ".mediarr-recycle", "2026-10-29");
    mkdirSync(recycled, { recursive: true });
    writeFileSync(path.join(recycled, "intent-Old.mkv"), Buffer.from("recycled"));
    writeFileSync(path.join(tmp, "root", "orphan.mkv"), Buffer.from("data-orphan"));
    const orphans = await g.detectOrphans([path.join(tmp, "root")]);
    expect(orphans.map((o) => path.basename(o.path))).toEqual(["orphan.mkv"]);
  });

  it("hardlinkTruth uses filesystem identity, not name+size", async () => {
    const g = new OwnershipGraph(ctx.handle.db, statIdentity);
    const a = path.join(tmp, "a.mkv");
    const linked = path.join(tmp, "b.mkv"); // real hardlink
    const copy = path.join(tmp, "c.mkv"); // separate copy, same content+size
    writeFileSync(a, Buffer.from("hello-world-bytes"));
    linkSync(a, linked);
    writeFileSync(copy, Buffer.from("hello-world-bytes"));
    expect((await g.hardlinkTruth(a, linked)).same).toBe(true); // shared inode
    expect((await g.hardlinkTruth(a, copy)).same).toBe(false); // same bytes, different inode
  });

  it("does not offer active owned stages, partials, targets or their physical aliases as orphans", async () => {
    const root = path.join(tmp, "root");
    mkdirSync(root);
    const source = path.join(tmp, "source.flac"),
      stage = path.join(root, "owned.flac"),
      partial = path.join(root, ".owned.flac.mediarr-partial"),
      target = path.join(root, "target.flac"),
      alias = path.join(root, "alias.flac"),
      unrelated = path.join(root, "orphan.flac");
    for (const file of [source, stage, partial, target, unrelated]) writeFileSync(file, "data");
    const identity = await statIdentity(stage);
    await stagedClaim(
      ctx.handle.db,
      { source, stage, target },
      {
        deviceId: identity.deviceId,
        inode: identity.inode,
        type: "file",
        sizeBytes: 0,
        linkCount: 1,
      }
    );
    linkSync(stage, alias);
    const graph = new OwnershipGraph(ctx.handle.db);
    expect((await graph.detectOrphans([root])).map((file) => file.path)).toEqual([unrelated]);
    expect((await statIdentity(stage)).linkCount).toBe(2);
  });
});

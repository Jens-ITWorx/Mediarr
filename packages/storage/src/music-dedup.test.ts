import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MusicDedupExecutor, type MusicDedupOptions } from "./music-dedup.js";
import { testDestructiveAuthorizer } from "./testing.js";

for (const dialect of await testDialects())
  describe(`journaled exact music deduplication [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let root: string;
    let canonical: string;
    let duplicate: string;
    beforeEach(async () => {
      ctx = await dialect.create();
      root = await fs.mkdtemp(path.join(os.tmpdir(), "mediarr-music-dedup-"));
      canonical = path.join(root, "album-a.flac");
      duplicate = path.join(root, "album-b.flac");
      await fs.writeFile(canonical, "identical-audio-and-tags");
      await fs.copyFile(canonical, duplicate);
    });
    afterEach(async () => {
      await ctx.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    });
    function executor(options: Partial<MusicDedupOptions> = {}) {
      return new MusicDedupExecutor(ctx.handle.db, {
        authorizeWrite: testDestructiveAuthorizer(),
        ...options,
      });
    }
    function plan(service: MusicDedupExecutor) {
      return service.createPlan({
        root,
        canonical: { assetId: "a", path: canonical },
        duplicate: { assetId: "b", path: duplicate },
        correlationId: "fixture",
      });
    }
    async function samePhysical() {
      const [a, b] = await Promise.all([
        fs.stat(canonical, { bigint: true }),
        fs.stat(duplicate, { bigint: true }),
      ]);
      return a.dev === b.dev && a.ino === b.ino;
    }

    async function seedRecoveryLock(overrides: Record<string, unknown>) {
      const normalized =
        process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root);
      const key = `music.dedup.lock:${createHash("sha256").update(JSON.stringify(normalized)).digest("hex")}`;
      const value = JSON.stringify({
        token: "owned-fixture-token",
        hostname: os.hostname(),
        pid: process.pid,
        processNamespace:
          process.platform === "linux"
            ? await fs.readlink("/proc/self/ns/pid")
            : `${process.platform}:global-process-ids`,
        ...overrides,
      });
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key, value, updated_at: new Date().toISOString() })
        .execute();
      return key;
    }
    it("explicitly releases only a lock owned by a proven dead local subprocess", async () => {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const pid = child.pid;
      expect(pid).toBeTypeOf("number");
      await once(child, "exit");
      await seedRecoveryLock({ pid });
      expect(await executor().recoverAbandonedLock(root)).toMatchObject({ released: true });
      expect(await executor().recoverAbandonedLock(root)).toMatchObject({ released: false });
    });
    it.each([
      {},
      { hostname: "foreign-fixture-host" },
      { processNamespace: "foreign-pid-namespace" },
      { pid: -1 },
      { token: null },
    ])("refuses recovery without dead local-owner proof: %j", async (owner) => {
      const key = await seedRecoveryLock(owner);
      expect(await executor().recoverAbandonedLock(root)).toMatchObject({ released: false });
      expect(
        await ctx.handle.db
          .selectFrom("app_settings")
          .select("key")
          .where("key", "=", key)
          .executeTakeFirst()
      ).toBeTruthy();
    });
    it("retains album paths and an original backup, then separately finalizes real savings and retries", async () => {
      const service = executor();
      const review = await plan(service);
      const applied = await service.execute(review.id, review.revision);
      expect(applied).toMatchObject({ status: "completed", retainedBytes: 24, reclaimedBytes: 0 });
      expect(await samePhysical()).toBe(true);
      expect(await fs.readFile(review.backupPath, "utf8")).toBe("identical-audio-and-tags");
      expect((await service.finalize(review.id, review.revision)).status).toBe("completed");
      await expect(fs.stat(review.backupPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await service.execute(review.id, review.revision)).toMatchObject({
        status: "completed",
        retainedBytes: 0,
        reclaimedBytes: 24,
      });
      expect((await service.finalize(review.id, review.revision)).status).toBe("completed");
    });
    it("repairs an exact-byte duplicate across independently contained download and library roots", async () => {
      const downloadRoot = path.join(root, "downloads");
      const libraryRoot = path.join(root, "library");
      await fs.mkdir(downloadRoot);
      await fs.mkdir(libraryRoot);
      const download = path.join(downloadRoot, "release.mkv");
      const libraryCopy = path.join(libraryRoot, "Movie.mkv");
      await fs.writeFile(download, "generic exact bytes");
      await fs.copyFile(download, libraryCopy);
      const originalLibrary = await fs.stat(libraryCopy, { bigint: true });
      const service = executor({
        verifyOwnership: async (ownerRef, filePath, ownerKind) =>
          (ownerKind === "torrent" && ownerRef === "client:torrent" && filePath === download) ||
          (ownerKind === "library" && ownerRef === "asset" && filePath === libraryCopy),
      });

      const review = await service.createCrossRootPlan({
        canonicalRoot: downloadRoot,
        duplicateRoot: libraryRoot,
        canonical: { assetId: "client:torrent", ownerKind: "torrent", path: download },
        duplicate: { assetId: "asset", ownerKind: "library", path: libraryCopy },
        correlationId: "generic-fixture",
      });

      expect(review.version).toBe(2);
      expect((await service.execute(review.id, review.revision)).status).toBe("completed");
      const [downloadStat, libraryStat] = await Promise.all([
        fs.stat(download, { bigint: true }),
        fs.stat(libraryCopy, { bigint: true }),
      ]);
      expect(libraryStat.ino).toBe(downloadStat.ino);
      expect((await fs.stat(review.backupPath, { bigint: true })).ino).toBe(originalLibrary.ino);
      expect(await fs.readFile(download, "utf8")).toBe("generic exact bytes");
      expect((await service.finalize(review.id, review.revision)).reclaimedBytes).toBe(19);
      await expect(fs.stat(review.backupPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
    it("fails closed when either side of a cross-root repair escapes its reviewed root", async () => {
      const downloadRoot = path.join(root, "downloads");
      const libraryRoot = path.join(root, "library");
      await fs.mkdir(downloadRoot);
      await fs.mkdir(libraryRoot);
      const download = path.join(downloadRoot, "release.mkv");
      const libraryCopy = path.join(libraryRoot, "Movie.mkv");
      await fs.writeFile(download, "same bytes");
      await fs.copyFile(download, libraryCopy);
      const service = executor();

      await expect(
        service.createCrossRootPlan({
          canonicalRoot: path.join(root, "wrong-download-root"),
          duplicateRoot: libraryRoot,
          canonical: { assetId: "torrent", ownerKind: "torrent", path: download },
          duplicate: { assetId: "asset", ownerKind: "library", path: libraryCopy },
          correlationId: "generic-fixture",
        })
      ).rejects.toThrow(/outside/);
      await expect(
        service.createCrossRootPlan({
          canonicalRoot: downloadRoot,
          duplicateRoot: path.join(root, "wrong-library-root"),
          canonical: { assetId: "torrent", ownerKind: "torrent", path: download },
          duplicate: { assetId: "asset", ownerKind: "library", path: libraryCopy },
          correlationId: "generic-fixture",
        })
      ).rejects.toThrow(/outside/);
      expect(await ctx.handle.db.selectFrom("file_operations").select("id").execute()).toEqual([]);
    });
    it("rechecks canonical ownership after staging and before replacing the library path", async () => {
      const downloadRoot = path.join(root, "downloads");
      const libraryRoot = path.join(root, "library");
      await fs.mkdir(downloadRoot);
      await fs.mkdir(libraryRoot);
      const download = path.join(downloadRoot, "release.mkv");
      const libraryCopy = path.join(libraryRoot, "Movie.mkv");
      await fs.writeFile(download, "ownership race bytes");
      await fs.copyFile(download, libraryCopy);
      const original = await fs.stat(libraryCopy, { bigint: true });
      let canonicalChecks = 0;
      const service = executor({
        verifyOwnership: async (_ownerRef, _filePath, ownerKind) => {
          if (ownerKind === "library") return true;
          canonicalChecks++;
          return canonicalChecks < 3;
        },
      });
      const review = await service.createCrossRootPlan({
        canonicalRoot: downloadRoot,
        duplicateRoot: libraryRoot,
        canonical: { assetId: "torrent", ownerKind: "torrent", path: download },
        duplicate: { assetId: "asset", ownerKind: "library", path: libraryCopy },
        correlationId: "ownership-race",
      });

      expect(await service.execute(review.id, review.revision)).toMatchObject({
        status: "needs_review",
        reason: "Ownership no longer matches the reviewed file",
      });
      expect((await fs.stat(libraryCopy, { bigint: true })).ino).toBe(original.ino);
    });
    it("S20: proves the replaced duplicate after the capability await, never before it", async () => {
      let authorizations = 0;
      const grant = testDestructiveAuthorizer();
      const service = executor({
        authorizeWrite: async () => {
          authorizations++;
          // the replacing rename's authorization: the duplicate changes while the broker answers
          if (authorizations === 3) await fs.writeFile(duplicate, "rewritten-during-authorize");
          return grant();
        },
      });
      const review = await plan(service);
      const result = await service.execute(review.id, review.revision);
      expect(result.status).not.toBe("completed");
      expect(await samePhysical()).toBe(false);
      expect(await fs.readFile(duplicate, "utf8")).toBe("rewritten-during-authorize");
    });
    it("rejects similar audio with different bytes and existing aliases", async () => {
      await fs.writeFile(duplicate, "same-song-other-album-tag");
      await expect(plan(executor())).rejects.toThrow("not byte-identical");
      await fs.unlink(duplicate);
      await fs.link(canonical, duplicate);
      await expect(plan(executor())).rejects.toThrow("already share");
    });
    it("refuses differing permissions and permission drift after preview", async ({ skip }) => {
      await fs.chmod(canonical, 0o600);
      await fs.chmod(duplicate, 0o644);
      const permissionBits = async (file: string) => (await fs.stat(file)).mode & 0o7777;
      if ((await permissionBits(canonical)) === (await permissionBits(duplicate))) {
        if (process.platform === "win32") {
          skip(
            "Windows does not expose these POSIX permission differences; Linux CI enforces them"
          );
          return;
        }
        throw new Error("Fixture filesystem did not apply distinct file permissions");
      }
      await expect(plan(executor())).rejects.toThrow("different permissions or owners");
      await fs.chmod(duplicate, 0o600);
      const service = executor();
      const review = await plan(service);
      await fs.chmod(duplicate, 0o644);
      expect((await service.execute(review.id, review.revision)).reason).toMatch(
        /permissions or ownership have changed/
      );
      expect(await samePhysical()).toBe(false);
      expect(await fs.readdir(root)).toHaveLength(2);
    });
    it("rejects duplicate files with unreviewed hardlink owners", async () => {
      await fs.link(duplicate, path.join(root, "seed.flac"));
      await expect(plan(executor())).rejects.toThrow("other hardlink owners");
    });
    it("denies Observe before writing stage, backup or replacing an album path", async () => {
      const service = executor({ authorizeWrite: async () => null });
      const review = await plan(service);
      expect(await service.execute(review.id, review.revision)).toMatchObject({
        status: "needs_review",
      });
      expect((await fs.readdir(root)).sort()).toEqual(["album-a.flac", "album-b.flac"]);
      expect(await samePhysical()).toBe(false);
    });
    it("rejects a stale digest even when inode and size stay unchanged", async () => {
      const service = executor();
      const review = await plan(service);
      await fs.writeFile(duplicate, "Identical-audio-and-tags");
      expect(await service.execute(review.id, review.revision)).toMatchObject({
        status: "needs_review",
        reason: "Reviewed file content has changed",
      });
      expect(await samePhysical()).toBe(false);
    });
    it("refuses missing source and a foreign stage occupant", async () => {
      const service = executor();
      const review = await plan(service);
      await fs.writeFile(review.stagePath, "foreign");
      expect((await service.execute(review.id, review.revision)).status).toBe("needs_review");
      expect(await fs.readFile(review.stagePath, "utf8")).toBe("foreign");
      await fs.unlink(canonical);
      expect((await service.execute(review.id, review.revision)).status).toBe("needs_review");
      expect(await fs.readFile(duplicate, "utf8")).toBe("identical-audio-and-tags");
    });
    it.each(["stage", "backup", "replace"] as const)(
      "resumes safely after a process interruption following %s",
      async (step) => {
        const interrupted = executor({
          failpoint: (current) => {
            if (current === step) throw new Error("simulated process interruption");
          },
        });
        const review = await plan(interrupted);
        expect((await interrupted.execute(review.id, review.revision)).status).toBe("needs_review");
        const resumed = executor();
        expect((await resumed.execute(review.id, review.revision)).status).toBe("completed");
        expect(await samePhysical()).toBe(true);
        expect(await fs.readFile(review.backupPath, "utf8")).toBe("identical-audio-and-tags");
      }
    );
    it("resumes finalization after unlink and refuses finalization after alias content changes", async () => {
      const service = executor();
      const review = await plan(service);
      await service.execute(review.id, review.revision);
      const interrupted = executor({
        failpoint: (step) => {
          if (step === "finalize") throw new Error("simulated interruption");
        },
      });
      expect((await interrupted.finalize(review.id, review.revision)).status).toBe("needs_review");
      expect((await service.finalize(review.id, review.revision)).status).toBe("completed");
      await fs.writeFile(canonical, "changed");
      expect((await service.finalize(review.id, review.revision)).status).toBe("needs_review");
    });
    it("checks revision, ownership and complete journal before mutation", async () => {
      const service = executor();
      const review = await plan(service);
      await expect(service.execute(review.id, "wrong")).rejects.toThrow("revision");
      expect(
        (await executor({ verifyOwnership: async () => false }).execute(review.id, review.revision))
          .status
      ).toBe("needs_review");
      await ctx.handle.db
        .updateTable("file_operations")
        .set({ kind: "unlink", source_path: review.canonical.path, target_path: null })
        .where("plan_id", "=", review.id)
        .where("step_index", "=", 1)
        .execute();
      await expect(service.execute(review.id, review.revision)).rejects.toThrow("incomplete");
      await ctx.handle.db
        .deleteFrom("file_operations")
        .where("plan_id", "=", review.id)
        .where("step_index", "=", 1)
        .execute();
      await expect(service.execute(review.id, review.revision)).rejects.toThrow("incomplete");
      expect(await samePhysical()).toBe(false);
    });
    it("rejects a symlink ancestor without following it", async () => {
      const linked = path.join(root, "linked");
      await fs.symlink(root, linked, process.platform === "win32" ? "junction" : "dir");
      await expect(
        executor().createPlan({
          root,
          canonical: { assetId: "a", path: canonical },
          duplicate: { assetId: "b", path: path.join(linked, "album-b.flac") },
          correlationId: "fixture",
        })
      ).rejects.toThrow("Symlink");
    });
    it("preserves the backup when finalization is denied or its journal is incomplete", async () => {
      const service = executor();
      const review = await plan(service);
      await service.execute(review.id, review.revision);
      expect(
        (await executor({ authorizeWrite: async () => null }).finalize(review.id, review.revision))
          .status
      ).toBe("needs_review");
      expect(await fs.readFile(review.backupPath, "utf8")).toBe("identical-audio-and-tags");
      await ctx.handle.db
        .deleteFrom("file_operations")
        .where("plan_id", "=", `${review.id}:finalize`)
        .execute();
      expect((await service.finalize(review.id, review.revision)).reason).toBe(
        "Finalization journal is incomplete"
      );
      expect(await fs.readFile(review.backupPath, "utf8")).toBe("identical-audio-and-tags");
      expect(
        await ctx.handle.db
          .selectFrom("import_plans")
          .select(["status", "error"])
          .where("id", "=", `${review.id}:finalize`)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ status: "needs_review", error: "Finalization journal is incomplete" });
    });
    it("excludes concurrent executor instances and does not clobber the successful owner", async () => {
      let started!: () => void;
      const entered = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const paused = new Promise<void>((resolve) => {
        release = resolve;
      });
      const auth = testDestructiveAuthorizer();
      let first = true;
      const owner = executor({
        authorizeWrite: async () => {
          if (first) {
            first = false;
            started();
            await paused;
          }
          return auth();
        },
      });
      const review = await plan(owner);
      const applying = owner.execute(review.id, review.revision);
      await entered;
      try {
        const competing = await executor().execute(review.id, review.revision);
        expect(competing).toMatchObject({ status: "needs_review" });
        expect(competing.reason).toMatch(/locked/);
        expect(
          (
            await ctx.handle.db
              .selectFrom("import_plans")
              .select("status")
              .where("id", "=", review.id)
              .executeTakeFirstOrThrow()
          ).status
        ).toBe("executing");
      } finally {
        release();
      }
      expect((await applying).status).toBe("completed");
      expect(
        await ctx.handle.db
          .selectFrom("app_settings")
          .select("key")
          .where("key", "like", "music.dedup.lock:%")
          .execute()
      ).toHaveLength(0);
      expect(await samePhysical()).toBe(true);
    });
    it("does not steal a stale foreign lock or overwrite a completed plan on contention", async () => {
      const service = executor();
      const review = await plan(service);
      await service.execute(review.id, review.revision);
      const { createHash } = await import("node:crypto");
      const normalized = process.platform === "win32" ? review.root.toLowerCase() : review.root;
      const key = `music.dedup.lock:${createHash("sha256").update(JSON.stringify(normalized)).digest("hex")}`;
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key, value: "foreign-process-token", updated_at: "2000-01-01T00:00:00.000Z" })
        .execute();
      expect((await service.execute(review.id, review.revision)).reason).toMatch(
        /explicit recovery/
      );
      expect((await service.finalize(review.id, review.revision)).reason).toMatch(
        /explicit recovery/
      );
      expect(
        (
          await ctx.handle.db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", key)
            .executeTakeFirstOrThrow()
        ).value
      ).toBe("foreign-process-token");
      expect(
        (
          await ctx.handle.db
            .selectFrom("import_plans")
            .select("status")
            .where("id", "=", review.id)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("completed");
      expect(await fs.readFile(review.backupPath, "utf8")).toBe("identical-audio-and-tags");
    });
  });

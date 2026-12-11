import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { NamingEngine } from "@mediarr/naming";
import { statIdentity } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import type { RenamePreviewResult } from "./services/renamePreview.js";
import { RenameEvidenceService } from "./services/renameEvidence.js";

type OrganizationPreview = RenamePreviewResult & {
  page: { offset: number; nextCursor: string | null; revision: string };
  executionSupported: boolean;
};
type FixtureFile = { id: string; trackId: string; source: string };
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const fileId = (index: number) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;

async function settledFixtureBatch<T>(tasks: Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(tasks);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

it("drains a failed filesystem batch before allowing fixture cleanup", async () => {
  let release!: () => void;
  const sibling = new Promise<void>((resolve) => (release = resolve));
  const failure = new Error("synthetic fixture I/O failure");
  let siblingFinished = false;
  const pending = settledFixtureBatch([
    Promise.reject(failure),
    sibling.then(() => {
      siblingFinished = true;
    }),
  ]);
  let rejected = false;
  const observed = pending.catch(() => {
    rejected = true;
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rejected).toBe(false);
    release();
    await expect(pending).rejects.toBe(failure);
    expect(siblingFinished).toBe(true);
  } finally {
    release();
    await observed;
  }
});

async function measured<T>(phase: string, operation: () => Promise<T>): Promise<T> {
  if (process.env["MEDIARR_ACCEPTANCE_TRACE"] !== "1") return operation();
  const started = performance.now(),
    cpu = process.cpuUsage(),
    test = expect.getState().currentTestName;
  let tick = started;
  const report = (state: string) => {
    const now = performance.now();
    process.stderr.write(
      JSON.stringify({
        fixture: "music-organize-pagination",
        test,
        pid: process.pid,
        phase,
        state,
        elapsedMs: Math.round(now - started),
        cpuMicros: process.cpuUsage(cpu),
        timerLagMs: state === "pending" ? Math.max(0, Math.round(now - tick - 5000)) : null,
      }) + "\n"
    );
    tick = now;
  };
  report("start");
  const timer = setInterval(() => report("pending"), 5000);
  timer.unref();
  try {
    return await operation();
  } finally {
    clearInterval(timer);
    report("finish");
  }
}

for (const dialect of await testDialects()) {
  async function fixture(
    count: number,
    options: {
      titles?: Record<number, string>;
      titleTemplate?: boolean;
      missingOccupant?: boolean;
      countGlobalScans?: boolean;
    } = {}
  ) {
    const ctx = await measured("database-create", () => dialect.create());
    let globalScans = 0;
    const db = options.countGlobalScans
        ? ctx.handle.db.withPlugin({
            transformQuery({ node }) {
              // Each complete collision scan starts with this membership-union query.
              if (
                node.kind === "SelectQueryNode" &&
                node.limit?.limit.kind === "ValueNode" &&
                "value" in node.limit.limit &&
                node.limit.limit.value === 10001 &&
                node.from?.froms.some(
                  (from) =>
                    "alias" in from &&
                    from.alias &&
                    typeof from.alias === "object" &&
                    "name" in from.alias &&
                    from.alias.name === "members"
                )
              )
                globalScans++;
              return node;
            },
            async transformResult({ result }) {
              return result;
            },
          })
        : ctx.handle.db,
      directory = await mkdtemp(path.join(tmpdir(), "mediarr-music-organize-pagination-")),
      root = path.join(directory, "music");
    let app: Awaited<ReturnType<typeof buildApp>> | undefined,
      runtime: ReturnType<typeof createRuntime> | undefined,
      closed = false;
    const cleanup = async () => {
      if (closed) return;
      closed = true;
      try {
        await measured("app-close", async () => app?.close());
      } finally {
        try {
          await measured("runtime-stop", async () => runtime?.stop());
        } finally {
          await measured("database-cleanup", () => ctx.cleanup());
          const relative = path.relative(path.resolve(tmpdir()), path.resolve(directory));
          if (
            !relative ||
            relative.startsWith("..") ||
            path.isAbsolute(relative) ||
            !path.basename(directory).startsWith("mediarr-music-organize-pagination-")
          )
            throw new Error("Unsafe pagination fixture cleanup");
          await measured("directory-cleanup", () =>
            rm(directory, { recursive: true, force: true })
          );
        }
      }
    };
    try {
      await mkdir(root);
      const loaded = loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: directory,
        MEDIARR_LOG_LEVEL: "fatal",
      });
      const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
      const actualRuntime = createRuntime(db, { dataDir: directory, appConfig: config });
      runtime = actualRuntime;
      const actualApp = await measured("app-build", () =>
        buildApp({
          config,
          dbHandle: { ...ctx.handle, db },
          runtime: actualRuntime,
          webDistDir: path.join(directory, "no-web"),
        })
      );
      app = actualApp;
      await measured("app-ready", async () => actualApp.ready());
      const setup = await measured("auth-setup", async () =>
        actualApp.inject({
          method: "POST",
          url: "/api/v1/auth/setup",
          payload: { username: "pagination-admin", password: "Disposable-pagination-password!" },
        })
      );
      expect(setup.statusCode, setup.body).toBe(200);
      const headers = {
        cookie: setup.cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
      };
      const music = new MusicRepository(db),
        artistName = "Pagination Artist",
        albumTitle = "Pagination Album",
        artistId = await music.createArtist({ name: artistName });
      const tracks = Array.from({ length: count }, (_, index) => ({
        disc: Math.floor(index / 25) + 1,
        track: (index % 25) + 1,
        title: options.titles?.[index] ?? `Track ${String(index + 1).padStart(3, "0")}`,
      }));
      const album = await music.addAlbum(artistId, {
        title: albumTitle,
        releaseYear: 2001,
        tracks,
      });
      const setTemplate = async (key: string, value: string) => {
        await db
          .insertInto("app_settings")
          .values({ key: `naming.${key}`, value, updated_at: nowIso() })
          .onConflict((oc) => oc.column("key").doUpdateSet({ value, updated_at: nowIso() }))
          .execute();
      };
      if (options.titleTemplate) {
        await setTemplate("trackFile", "{Title}");
        await setTemplate("albumFolder", "{Album}");
      }
      const titleTarget = (title: string) =>
        new NamingEngine({ templates: { trackFile: "{Title}", albumFolder: "{Album}" } })
          .track({
            artist: artistName,
            album: albumTitle,
            edition: null,
            year: 2001,
            disc: 1,
            track: 1,
            title,
            extension: ".flac",
          })
          .fullPath(root);
      const files: FixtureFile[] = [];
      const stageFile = async (source: string, index: number) => {
        await writeFile(source, `Synthetic pagination fixture ${index}`);
        return { source, identity: await statIdentity(source) };
      };
      const registerPreparedFile = async (
        trackId: string,
        editionId: string,
        { source, identity }: Awaited<ReturnType<typeof stageFile>>
      ) => {
        const asset = await new FileAssetRepository(db).upsertByPath({ path: source, ...identity });
        // Fix ordering before any mapping/ownership reference, never rely on random UUID order.
        const id = fileId(files.length);
        await db.updateTable("file_assets").set({ id }).where("id", "=", asset.id).execute();
        await music.mapFileToTracks(id, [trackId]);
        await db
          .insertInto("music_file_assignments")
          .values({
            file_asset_id: id,
            album_identity_id: album.albumId,
            edition_id: editionId,
            revision: "a".repeat(64),
            updated_at: nowIso(),
          })
          .execute();
        await actualRuntime.ownership.ingestLibraryFile(id, source, identity);
        const file = { id, trackId, source };
        files.push(file);
        return file;
      };
      const registerFile = async (trackId: string, editionId: string, source: string) => {
        await mkdir(path.dirname(source), { recursive: true });
        return registerPreparedFile(trackId, editionId, await stageFile(source, files.length));
      };
      const sources = Array.from({ length: count }, (_, index) =>
        options.missingOccupant && index === count - 1
          ? titleTarget(tracks[0]!.title)
          : path.join(root, `old-${String(index + 1).padStart(3, "0")}.flac`)
      );
      for (const directory of new Set(sources.map((source) => path.dirname(source))))
        if (directory !== root) await mkdir(directory, { recursive: true });
      const staged: Awaited<ReturnType<typeof stageFile>>[] = [];
      // Bound filesystem preparation without racing canonical IDs, mappings or fresh ownership checks.
      await measured("seed-stage-files", async () => {
        for (let offset = 0; offset < sources.length; offset += 8)
          staged.push(
            ...(await settledFixtureBatch(
              sources
                .slice(offset, offset + 8)
                .map((source, index) => stageFile(source, offset + index))
            ))
          );
      });
      await measured("seed-register-files", async () => {
        for (let index = 0; index < staged.length; index++)
          await registerPreparedFile(album.trackIds[index]!, album.editionId, staged[index]!);
      });
      if (options.missingOccupant) {
        const last = files.at(-1)!;
        const relative = path.relative(root, last.source);
        if (relative.startsWith("..") || path.isAbsolute(relative))
          throw new Error("Unsafe missing-file fixture path");
        await rm(last.source);
        await new FileAssetRepository(db).markMissing(last.id);
      }
      const resourceRef = `album:${album.albumId}`;
      const preview = async (after?: string, expectedRevision?: string) => {
        const query = new URLSearchParams({ resourceRef });
        if (after !== undefined) query.set("after", after);
        if (expectedRevision !== undefined) query.set("expectedRevision", expectedRevision);
        return measured("preview", async () =>
          actualApp.inject({
            url: `/api/v1/library/music-organize-preview?${query}`,
            headers,
          })
        );
      };
      const review = async (ids: string[], organizationRevision?: string) => {
        const query = new URLSearchParams({
          resourceRef,
          fileAssetIds: ids.join(","),
          mode: "organize",
        });
        if (organizationRevision !== undefined)
          query.set("organizationRevision", organizationRevision);
        return measured("review", async () =>
          actualApp.inject({
            url: `/api/v1/library/music-rename-batch-review?${query}`,
            headers,
          })
        );
      };
      const inventory = async () =>
        measured("inventory", async () => {
          const result: Record<string, string[]> = {};
          for (const table of [
            "file_assets",
            "track_file_mappings",
            "music_file_assignments",
            "ownership_claims",
            "physical_files",
            "rename_operations",
            "import_plans",
            "jobs",
            "events",
            "app_settings",
          ] as const)
            result[table] = (await db.selectFrom(table).selectAll().execute())
              .map((row) => JSON.stringify(row))
              .sort();
          return result;
        });
      const bytes = async () =>
        measured("byte-sweep", async () => {
          const result: (string | null)[] = [];
          for (let offset = 0; offset < files.length; offset += 8)
            result.push(
              ...(await settledFixtureBatch(
                files.slice(offset, offset + 8).map(async (file) => {
                  try {
                    return sha(await readFile(file.source));
                  } catch (error) {
                    if (
                      error &&
                      typeof error === "object" &&
                      "code" in error &&
                      error.code === "ENOENT"
                    )
                      return null;
                    throw error;
                  }
                })
              ))
            );
          return result;
        });
      const readOnly = async <T>(work: () => Promise<T>): Promise<T> => {
        const before = await inventory(),
          beforeBytes = await bytes();
        try {
          return await work();
        } finally {
          expect(await inventory()).toEqual(before);
          expect(await bytes()).toEqual(beforeBytes);
        }
      };
      return {
        db,
        app: actualApp,
        runtime: actualRuntime,
        headers,
        album,
        files,
        root,
        resourceRef,
        setTemplate,
        registerFile,
        preview,
        review,
        readOnly,
        globalScans: () => globalScans,
        cleanup,
      };
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const page = (response: Awaited<ReturnType<Fixture["preview"]>>) => {
    expect(response.statusCode, response.body).toBe(200);
    const value = response.json<OrganizationPreview>();
    expect(value.page).toMatchObject({
      offset: expect.any(Number),
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    return value;
  };
  const run = async (
    count: number,
    work: (f: Fixture) => Promise<void>,
    options?: Parameters<typeof fixture>[1]
  ) => {
    const f = await fixture(count, options);
    try {
      await work(f);
    } finally {
      await f.cleanup();
    }
  };

  describe(`Music organization pagination [${dialect.name}]`, () => {
    it("shares exactly two complete global SQL scans across 25 selected files in a 251-member album", () =>
      run(
        251,
        (f) =>
          f.readOnly(async () => {
            const first = page(await f.preview()),
              before = f.globalScans(),
              ids = f.files.slice(0, 25).map((file) => file.id),
              response = await f.review(ids, first.page.revision);
            expect(response.statusCode, response.body).toBe(200);
            expect(
              response.json().rows.map((row: { fileAssetId: string }) => row.fileAssetId)
            ).toEqual(ids);
            expect(response.json().organizationRevision).toBe(first.page.revision);
            expect(f.globalScans() - before).toBe(2);
          }),
        { countGlobalScans: true }
      ));

    it.each(["membership", "template"])(
      "rolls back late %s drift after selected evidence inside the borrowed review transaction",
      (kind) =>
        run(26, async (f) => {
          const first = await f.readOnly(async () => page(await f.preview())),
            original = RenameEvidenceService.prototype.review;
          let changed = false;
          const spy = vi
            .spyOn(RenameEvidenceService.prototype, "review")
            .mockImplementation(async function (this: RenameEvidenceService, ...args) {
              const result = await original.apply(this, args);
              if (!changed) {
                const context = args[3];
                expect(context?.db.isTransaction).toBe(true);
                expect(context?.scope.resourceRef).toBe(f.resourceRef);
                expect(context!.db).not.toBe(f.db);
                changed = true;
                if (kind === "membership")
                  await context!.db
                    .insertInto("track_file_mappings")
                    .values({
                      file_asset_id: f.files[25]!.id,
                      track_id: f.files[0]!.trackId,
                    })
                    .execute();
                else
                  await context!.db
                    .insertInto("app_settings")
                    .values({
                      key: "naming.trackFile",
                      value: "{Title} revised",
                      updated_at: nowIso(),
                    })
                    .execute();
              }
              return result;
            });
          try {
            await f.readOnly(async () => {
              const response = await f.review([f.files[0]!.id], first.page.revision);
              expect(changed).toBe(true);
              expect(response.statusCode, response.body).toBe(409);
            });
          } finally {
            spy.mockRestore();
          }
          await f.readOnly(async () => {
            expect(page(await f.preview()).page.revision).toBe(first.page.revision);
            const retry = await f.review([f.files[0]!.id], first.page.revision);
            expect(retry.statusCode, retry.body).toBe(200);
          });
        })
    );

    it("reaches and reviews the 251st file without lifting the whole-preview or selection caps", () =>
      run(251, (f) =>
        f.readOnly(async () => {
          const first = page(await f.preview());
          expect(first.resourceRef).toBe(f.resourceRef);
          expect(first.previewOnly).toBe(true);
          expect(first.executionSupported).toBe(process.platform === "linux");
          expect(first.totalFiles).toBe(251);
          expect(first.rows).toHaveLength(250);
          expect(first.rows.every((row) => row.status === "ready")).toBe(true);
          expect(first.page.offset).toBe(0);
          expect(first.page.nextCursor).toBe(f.files[249]!.id);
          const second = page(await f.preview(first.page.nextCursor!, first.page.revision));
          expect(second.page).toEqual({
            offset: 250,
            nextCursor: null,
            revision: first.page.revision,
          });
          expect(second.rows.map((row) => row.fileAssetId)).toEqual([f.files[250]!.id]);
          const selected = await f.review([f.files[250]!.id], first.page.revision);
          expect(selected.statusCode, selected.body).toBe(200);
          expect(selected.json().organizationRevision).toBe(first.page.revision);
          expect(
            selected.json().rows.map((row: { fileAssetId: string }) => row.fileAssetId)
          ).toEqual([f.files[250]!.id]);
          const legacy = await f.review([f.files[0]!.id]);
          expect(legacy.statusCode, legacy.body).toBe(409);
        })
      ));

    it("requires expectedRevision with an after cursor", () =>
      run(251, (f) =>
        f.readOnly(async () => {
          const response = await f.preview(f.files[249]!.id);
          expect(response.statusCode, response.body).toBe(400);
        })
      ));

    it.each(["missing", "stale"])("refuses a %s cursor review", (kind) =>
      run(251, (f) =>
        f.readOnly(async () => {
          const first = page(await f.preview());
          const response = await f.preview(
            kind === "missing" ? randomUUID() : first.page.nextCursor!,
            kind === "stale"
              ? (first.page.revision === "f".repeat(64) ? "e" : "f").repeat(64)
              : first.page.revision
          );
          expect(response.statusCode, response.body).toBe(409);
        })
      )
    );

    it.each(["membership", "template"])(
      "refuses stale page and selected review after %s drift",
      (kind) =>
        run(251, async (f) => {
          const first = await f.readOnly(async () => page(await f.preview()));
          if (kind === "membership")
            await f.registerFile(
              f.files[0]!.trackId,
              f.album.editionId,
              path.join(f.root, "additional.mp3")
            );
          else await f.setTemplate("trackFile", "{Title} revised");
          await f.readOnly(async () => {
            const stalePage = await f.preview(first.page.nextCursor!, first.page.revision);
            expect(stalePage.statusCode, stalePage.body).toBe(409);
            const staleReview = await f.review([f.files[0]!.id], first.page.revision);
            expect(staleReview.statusCode, staleReview.body).toBe(409);
          });
        })
    );

    it.each([
      ["duplicate", "Duet", "Duet"],
      ["case-fold", "Duet", "duet"],
      ["Unicode", "Cafe\u0301", "Caf\u00e9"],
    ])("holds a cross-page %s target collision", (_kind, firstTitle, lastTitle) =>
      run(
        251,
        (f) =>
          f.readOnly(async () => {
            const first = page(await f.preview());
            const selected = first.rows.find((row) => row.fileAssetId === f.files[0]!.id)!;
            expect(selected.status).toBe("needs_review");
            expect(selected.warnings.join(" ")).toMatch(/same target|collision/i);
            expect(first.rows.some((row) => row.fileAssetId === f.files[250]!.id)).toBe(false);
            const rejected = await f.review([selected.fileAssetId], first.page.revision);
            expect(rejected.statusCode, rejected.body).toBe(409);
          }),
        { titleTemplate: true, titles: { 0: firstTitle, 250: lastTitle } }
      )
    );

    it("holds a cross-page current occupant even when it is registered missing and absent on disk", () =>
      run(
        251,
        (f) =>
          f.readOnly(async () => {
            const first = page(await f.preview()),
              selected = first.rows.find((row) => row.fileAssetId === f.files[0]!.id)!;
            expect(selected.status).toBe("needs_review");
            expect(selected.warnings.join(" ")).toMatch(/occupied|collision/i);
            const occupant = await f.db
              .selectFrom("file_assets")
              .select(["path", "missing_since"])
              .where("id", "=", f.files[250]!.id)
              .executeTakeFirstOrThrow();
            expect(occupant.missing_since).not.toBeNull();
            expect(path.resolve(selected.proposedPath!)).toBe(path.resolve(occupant.path));
            await expect(readFile(occupant.path)).rejects.toMatchObject({ code: "ENOENT" });
            expect((await f.review([selected.fileAssetId], first.page.revision)).statusCode).toBe(
              409
            );
          }),
        { titleTemplate: true, missingOccupant: true }
      ));

    it("includes a hidden alternate edition in global target collisions", () =>
      run(
        251,
        async (f) => {
          const editionId = randomUUID(),
            trackId = randomUUID();
          await f.db
            .insertInto("album_editions")
            .values({
              id: editionId,
              album_group_identity_id: f.album.albumId,
              name: "Alternate",
              is_default: 0,
              disc_count: 1,
              external_release_id: null,
            })
            .execute();
          await f.db
            .insertInto("tracks")
            .values({
              id: trackId,
              album_edition_id: editionId,
              disc_number: 1,
              track_number: 1,
              title: "Track 001",
              recording_external_id: null,
              duration_seconds: null,
              monitored: 1,
            })
            .execute();
          const alternate = await f.registerFile(
            trackId,
            editionId,
            path.join(f.root, "alternate.flac")
          );
          await f.readOnly(async () => {
            const first = page(await f.preview()),
              selected = first.rows.find((row) => row.fileAssetId === f.files[0]!.id)!;
            expect(first.totalFiles).toBe(252);
            expect(first.rows.some((row) => row.fileAssetId === alternate.id)).toBe(false);
            expect(selected.status).toBe("needs_review");
            expect(selected.warnings.join(" ")).toMatch(/same target|collision/i);
            expect((await f.review([selected.fileAssetId], first.page.revision)).statusCode).toBe(
              409
            );
          });
        },
        { titleTemplate: true }
      ));

    it("preserves the 25-selection cap on review and apply without creating jobs or plans", () =>
      run(26, (f) =>
        f.readOnly(async () => {
          const review = await f.review(f.files.map((file) => file.id));
          expect(review.statusCode, review.body).toBe(400);
          const apply = await f.app.inject({
            method: "POST",
            url: "/api/v1/library/music-rename-batch-apply",
            headers: f.headers,
            payload: {
              resourceRef: f.resourceRef,
              mode: "organize",
              token: "b".repeat(64),
              items: f.files.map((file) => ({ fileAssetId: file.id, token: "a".repeat(64) })),
            },
          });
          expect(apply.statusCode, apply.body).toBe(400);
        })
      ));

    it("keeps small-album v1 row, proof bytes and legacy digest unchanged with optional page revision", () =>
      run(2, (f) =>
        f.readOnly(async () => {
          const original = await f.runtime.renameOperations.evidence.review(
            f.resourceRef,
            f.files[0]!.id,
            true
          );
          const oldTokenInput = {
            version: 1,
            resourceRef: original.resourceRef,
            fileAsset: original.fileAsset,
            row: original.row,
            bindings: original.bindings,
            files: original.files,
            afterCancellation: null,
          };
          expect(original.token).toBe(sha(JSON.stringify(oldTokenInput)));
          const originalProof = JSON.stringify({
            version: original.version,
            row: original.row,
            bindings: original.bindings,
            files: original.files,
            fileAsset: original.fileAsset,
            token: original.token,
          });
          const legacy = await f.review([f.files[0]!.id]);
          expect(legacy.statusCode, legacy.body).toBe(200);
          const legacyValue = legacy.json(),
            items = legacyValue.rows.map((row: { fileAssetId: string; token: string }) => ({
              fileAssetId: row.fileAssetId,
              token: row.token,
            }));
          expect(legacyValue.organizationRevision).toBeUndefined();
          expect(legacyValue.token).toBe(
            sha(JSON.stringify({ version: 1, resourceRef: f.resourceRef, items, mode: "organize" }))
          );
          const first = page(await f.preview()),
            revised = await f.review([f.files[0]!.id], first.page.revision);
          expect(revised.statusCode, revised.body).toBe(200);
          expect(revised.json().organizationRevision).toBe(first.page.revision);
          expect(revised.json().rows).toEqual(legacyValue.rows);
          expect(revised.json().token).not.toBe(legacyValue.token);
          const after = await f.runtime.renameOperations.evidence.review(
            f.resourceRef,
            f.files[0]!.id,
            true
          );
          expect(
            JSON.stringify({
              version: after.version,
              row: after.row,
              bindings: after.bindings,
              files: after.files,
              fileAsset: after.fileAsset,
              token: after.token,
            })
          ).toBe(originalProof);
          expect(Object.keys(after).sort()).toEqual(Object.keys(original).sort());
        })
      ));
  });
}

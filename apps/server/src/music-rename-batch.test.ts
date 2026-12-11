import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { NamingEngine } from "@mediarr/naming";
import { testDialects } from "@mediarr/database/testing";
import * as domain from "@mediarr/domain";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { JobDeferredError, JobEngine } from "@mediarr/jobs";
import { ImportExecutor, statIdentity, parseMusicRenameEvidence } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { reviewMusicRenameBatch, queueMusicRenameBatch } from "./services/musicRenameBatch.js";

for (const dialect of await testDialects()) {
  async function fixture(canonical = false) {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-music-rename-batch-"));
    const root = path.join(dir, "music");
    await mkdir(root);
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "fatal",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
    const runtime = createRuntime(db, { dataDir: dir, appConfig: config, pollMs: 20 });
    const app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "batch-admin", password: "correct-horse-battery" },
    });
    expect(setup.statusCode).toBe(200);
    const actor = await db.selectFrom("users").select("id").executeTakeFirstOrThrow();
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Batch Artist" });
    const album = await music.addAlbum(artist, {
      title: "Batch Album",
      tracks: [
        { disc: 1, track: 1, title: "First Track" },
        { disc: 1, track: 2, title: "Second Track" },
      ],
    });
    const files = [];
    if (canonical) await db.insertInto("app_settings").values({ key: "naming.albumFolder", value: "{Album}", updated_at: nowIso() }).execute();
    for (let index = 0; index < 2; index++) {
      const named = new NamingEngine({ templates: { albumFolder: "{Album}" } }).track({
        artist: "Batch Artist",
        album: "Batch Album",
        year: null,
        disc: 1,
        track: index + 1,
        title: index === 0 ? "First Track" : "Second Track",
        extension: ".flac",
      });
      const source = canonical
        ? path.join(root, ...named.folders, named.fileName)
        : path.join(root, `old-${index}.flac`);
      if (canonical) await mkdir(path.dirname(source), { recursive: true });
      await writeFile(source, `Synthetic unchanged track ${index}`);
      const identity = await statIdentity(source);
      const file = await new FileAssetRepository(db).upsertByPath({ path: source, ...identity });
      await music.mapFileToTracks(file.id, [album.trackIds[index]!]);
      await db
        .insertInto("music_file_assignments")
        .values({
          file_asset_id: file.id,
          album_identity_id: album.albumId,
          edition_id: album.editionId,
          revision: "a".repeat(64),
          updated_at: nowIso(),
        })
        .execute();
      await runtime.ownership.ingestLibraryFile(file.id, source, identity);
      files.push({ id: file.id, source, bytes: await readFile(source) });
    }
    const input = {
      resourceRef: `album:${album.albumId}`,
      fileAssetIds: files.map((file) => file.id),
    };
    return {
      db,
      runtime,
      app,
      actor,
      files,
      input,
      album,
      headers: { cookie: setup.cookies.map(({ name, value }) => `${name}=${value}`).join("; ") },
      review: () => reviewMusicRenameBatch(db, runtime, input),
      queue: (review: Awaited<ReturnType<typeof reviewMusicRenameBatch>>) =>
        queueMusicRenameBatch(db, runtime, {
          resourceRef: input.resourceRef,
          items: review.rows.map(({ fileAssetId, token }) => ({ fileAssetId, token })),
          token: review.token,
          actorUserId: actor.id,
        }),
      async cleanup() {
        await runtime.stop();
        await app.close();
        await ctx.cleanup();
        if (
          path.dirname(dir) !== tmpdir() ||
          !path.basename(dir).startsWith("mediarr-music-rename-batch-")
        )
          throw new Error("Unsafe fixture cleanup");
        await rm(dir, { recursive: true, force: true });
      },
    };
  }
  async function run(work: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, canonical = false) {
    const f = await fixture(canonical);
    try {
      await work(f);
    } finally {
      await f.cleanup();
    }
  }
  describe(`reviewed Music rename batches [${dialect.name}]`, () => {
    it.each(["cue", "playlist", "lyrics"])("keeps an exact organized no-op with %s read-only and non-reviewable", (kind) =>
      run(async (f) => {
        const first = f.files[0]!;
        const sidecar = path.join(path.dirname(first.source), kind === "cue" ? "album.cue" : kind === "playlist" ? "album.m3u" : `${path.parse(first.source).name}.lrc`);
        const url = `/api/v1/library/music-organize-preview?${new URLSearchParams({ resourceRef: f.input.resourceRef })}`;
          const snapshot = async () => ({
            files: await f.db.selectFrom("file_assets").selectAll().execute(),
            claims: await f.db.selectFrom("ownership_claims").selectAll().execute(),
            settings: await f.db.selectFrom("app_settings").selectAll().execute(),
          });
        const before = await snapshot();
        expect((await f.app.inject({ url, headers: f.headers })).json().rows.every((row: {status: string}) => row.status === "unchanged")).toBe(true);
        await writeFile(sidecar, "Synthetic companion references only");
        const preview = await f.app.inject({ url, headers: f.headers });
        expect(preview.statusCode).toBe(200);
        expect(preview.json().rows.every((row: {status: string}) => row.status === "unchanged")).toBe(true);
        await expect(f.runtime.renameOperations.evidence.review(f.input.resourceRef, first.id, true)).rejects.toMatchObject({ statusCode: 409 });
        await expect(reviewMusicRenameBatch(f.db, f.runtime, { ...f.input, mode: "organize" })).rejects.toMatchObject({ statusCode: 409 });
        expect(await snapshot()).toEqual(before);
        await f.db.updateTable("app_settings").set({ value: "Changed {Album}" }).where("key", "=", "naming.albumFolder").execute();
        const changed = await f.app.inject({ url, headers: f.headers });
        const changedRow = changed.json().rows.find((row: {fileAssetId: string}) => row.fileAssetId === first.id);
        expect(changedRow.status).toBe("needs_review");
        expect(changedRow.warnings.join(" ")).toMatch(/cue sheet|playlist|sidecar/);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
        expect(await readFile(sidecar, "utf8")).toBe("Synthetic companion references only");
        for (const table of ["jobs", "rename_operations", "file_operations"] as const)
          expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
      }, true));
    it.each(["missing", "ownership", "case-only"])("keeps an organized no-op fail-closed after %s drift", (kind) =>
      run(async (f) => {
        const first = f.files[0]!;
        const url = `/api/v1/library/music-organize-preview?${new URLSearchParams({ resourceRef: f.input.resourceRef })}`;
        await writeFile(path.join(path.dirname(first.source), "album.cue"), "Synthetic cue only");
        if (kind === "missing") await rm(first.source);
          if (kind === "ownership")
            await f.db
              .updateTable("ownership_claims")
              .set({ owner_ref: "corrupt" })
              .where("owner_ref", "=", first.id)
              .execute();
          if (kind === "case-only")
            await f.db
              .insertInto("app_settings")
              .values({
                key: "naming.trackFile",
                value: "{Disc:0}-{Track:00} - FIRST TRACK",
                updated_at: nowIso(),
              })
              .execute();
        const response = await f.app.inject({ url, headers: f.headers });
        expect(response.statusCode).toBe(200);
        const row = response.json().rows.find((item: {fileAssetId: string}) => item.fileAssetId === first.id);
        expect(row.status).toBe("needs_review");
        if (kind === "case-only") {
          expect(row.proposedPath).not.toBe(row.currentPath);
          expect(row.proposedPath.toLowerCase()).toBe(row.currentPath.toLowerCase());
          expect(row.warnings.join(" ")).toMatch(/cue sheet|playlist/);
        }
        await expect(f.runtime.renameOperations.evidence.review(f.input.resourceRef, first.id, true)).rejects.toMatchObject({ statusCode: 409 });
        for (const table of ["jobs", "rename_operations", "file_operations"] as const)
          expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
      }, true));
    it("reviews canonical folder organization separately without changing filename-only receipts", () =>
      run(async (f) => {
        const file = f.files[0]!;
        const ordinary = await f.runtime.renameOperations.evidence.review(
          f.input.resourceRef,
          file.id
        );
        const organized = await f.runtime.renameOperations.evidence.review(
          f.input.resourceRef,
          file.id,
          true
        );
        expect(path.dirname(ordinary.row.proposedPath!)).toBe(path.dirname(file.source));
        expect(path.dirname(organized.row.proposedPath!)).not.toBe(path.dirname(file.source));
        expect(organized.token).not.toBe(ordinary.token);
        expect(JSON.parse(ordinary.bindings).organization).toBeUndefined();
        expect(JSON.parse(organized.bindings).organization).toMatchObject({ version: 1 });
        expect(parseMusicRenameEvidence(JSON.stringify(organized)).row.proposedPath).toBe(
          organized.row.proposedPath
        );
        const bindings = JSON.parse(organized.bindings);
        for (const replacement of [
          { ...bindings, organization: undefined },
          {
            ...bindings,
            organization: { ...bindings.organization, relativePath: "../outside.flac" },
          },
          {
            ...bindings,
            organization: { ...bindings.organization, relativePath: "Other/track.flac" },
          },
          { ...bindings, organization: { ...bindings.organization, version: 2 } },
        ])
          expect(() =>
            parseMusicRenameEvidence(
              JSON.stringify({ ...organized, bindings: JSON.stringify(replacement) })
            )
          ).toThrow();
        await f.db
          .insertInto("app_settings")
          .values({
            key: "naming.artistFolder",
            value: "{Artist} - Collection",
            updated_at: nowIso(),
          })
          .execute();
        const changed = await f.runtime.renameOperations.evidence.review(
          f.input.resourceRef,
          file.id,
          true
        );
        expect(changed.token).not.toBe(organized.token);
        expect(
          await f.runtime.renameOperations.evidence.review(f.input.resourceRef, file.id)
        ).toEqual(ordinary);
        for (const table of ["jobs", "rename_operations", "file_operations"] as const)
          expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
        for (const entry of f.files) expect(await readFile(entry.source)).toEqual(entry.bytes);
      }));
    it("serves authenticated organization preview and binds batch mode without writes", () =>
      run(async (f) => {
        const url = `/api/v1/library/music-organize-preview?${new URLSearchParams({ resourceRef: f.input.resourceRef })}`;
        expect((await f.app.inject({ url })).statusCode).toBe(401);
        const preview = await f.app.inject({ url, headers: f.headers });
        expect(preview.statusCode, preview.body).toBe(200);
        expect(preview.json().executionSupported).toBe(process.platform === "linux");
        expect(preview.json().rows.every((row: { status: string }) => row.status === "ready")).toBe(
          true
        );
        const reviewUrl = `/api/v1/library/music-rename-batch-review?${new URLSearchParams({ resourceRef: f.input.resourceRef, fileAssetIds: f.input.fileAssetIds.join(","), mode: "organize" })}`;
        const response = await f.app.inject({ url: reviewUrl, headers: f.headers });
        expect(response.statusCode, response.body).toBe(200);
        const review = response.json();
        expect(review.mode).toBe("organize");
        const body = {
          resourceRef: review.resourceRef,
          token: review.token,
          items: review.rows.map(
            ({ fileAssetId, token }: { fileAssetId: string; token: string }) => ({
              fileAssetId,
              token,
            })
          ),
        };
        const wrongMode = await f.app.inject({
          method: "POST",
          url: "/api/v1/library/music-rename-batch-apply",
          headers: f.headers,
          payload: body,
        });
        expect(wrongMode.statusCode).toBe(409);
        if (process.platform !== "linux") {
          const refused = await f.app.inject({
            method: "POST",
            url: "/api/v1/library/music-rename-batch-apply",
            headers: f.headers,
            payload: { ...body, mode: "organize" },
          });
          expect(refused.statusCode, refused.body).toBe(503);
        }
        for (const table of [
          "jobs",
          "rename_operations",
          "file_operations",
          "import_plans",
        ] as const)
          expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
      }));
    it("does not swallow a materialization failure after operation registration in the owning transaction", () =>
      run(async (f) => {
        const review = await f.review();
        const createPlan = ImportExecutor.prototype.createPlan;
        const hook = vi.spyOn(ImportExecutor.prototype, "createPlan").mockImplementation(function (
          this: ImportExecutor,
          plan,
          onMaterialized
        ) {
          return createPlan.call(this, plan, async (trx) => {
            await onMaterialized?.(trx);
            throw new Error("Synthetic post-registration materialization failure");
          });
        });
        try {
          await expect(f.queue(review)).rejects.toThrow(
            "Synthetic post-registration materialization failure"
          );
        } finally {
          hook.mockRestore();
        }
        for (const table of [
          "jobs",
          "rename_operations",
          "file_operations",
          "import_plans",
        ] as const)
          expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
      }));
    it("serves a strict authenticated review and queues the exact reviewed selection through HTTP", () =>
      run(async (f) => {
        const url = `/api/v1/library/music-rename-batch-review?${new URLSearchParams({
          resourceRef: f.input.resourceRef,
          fileAssetIds: f.input.fileAssetIds.join(","),
        })}`;
        expect((await f.app.inject({ url })).statusCode).toBe(401);
        const response = await f.app.inject({ url, headers: f.headers });
        expect(response.statusCode).toBe(200);
        const review = response.json();
        expect(review).toEqual(await f.review());
        const queued = await f.app.inject({
          method: "POST",
          url: "/api/v1/library/music-rename-batch-apply",
          headers: f.headers,
          payload: {
            resourceRef: review.resourceRef,
            token: review.token,
            items: review.rows.map(
              ({ fileAssetId, token }: { fileAssetId: string; token: string }) => ({
                fileAssetId,
                token,
              })
            ),
          },
        });
        expect(queued.statusCode).toBe(202);
        expect(queued.json().operations).toHaveLength(2);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
      }));
    for (const refusal of [
      "viewer",
      "observe",
      "foreign-origin",
      "caller-path",
      "duplicate",
      "foreign-token",
      "over-limit",
      "foreign-album",
    ] as const)
      it(`refuses ${refusal} through HTTP without jobs or plans`, () =>
        run(async (f) => {
          const review = await f.review();
          if (refusal === "viewer")
            await f.db
              .updateTable("users")
              .set({ role: "user" })
              .where("id", "=", f.actor.id)
              .execute();
          if (refusal === "observe")
            await f.runtime.mode.setObserve(true);
          const items = review.rows.map(({ fileAssetId, token }) => ({ fileAssetId, token }));
          const payload = {
            resourceRef:
              refusal === "foreign-album"
                ? "album:00000000-0000-4000-8000-000000000001"
                : review.resourceRef,
            token: refusal === "foreign-token" ? "f".repeat(64) : review.token,
            items:
              refusal === "duplicate"
                ? [items[0], items[0]]
                : refusal === "over-limit"
                  ? Array(26).fill(items[0])
                  : items,
            ...(refusal === "caller-path" ? { targetPath: "injected.flac" } : {}),
          };
          const result = await f.app.inject({
            method: "POST",
            url: "/api/v1/library/music-rename-batch-apply",
            headers: {
              ...f.headers,
              ...(refusal === "foreign-origin" ? { origin: "https://foreign.invalid" } : {}),
            },
            payload,
          });
          const expected =
            refusal === "observe"
              ? 503
              : ["viewer", "foreign-origin"].includes(refusal)
                ? 403
                : ["foreign-token", "foreign-album"].includes(refusal)
                  ? 409
                  : 400;
          expect(result.statusCode).toBe(expected);
          if (refusal === "observe") expect(result.json().code).toBe("EFFECT_DENIED");
          for (const table of [
            "jobs",
            "rename_operations",
            "file_operations",
            "import_plans",
          ] as const)
            expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
          for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
        }));
    for (const boundary of ["last-job-failure", "late-observe", "late-role"] as const)
      it(`rolls back the whole batch on ${boundary}`, () =>
        run(async (f) => {
          const review = await f.review();
          const enqueue = JobEngine.prototype.enqueueInTransaction;
          let calls = 0;
          const hook = vi
            .spyOn(JobEngine.prototype, "enqueueInTransaction")
            .mockImplementation(async function (this: JobEngine, db, type, payload, options) {
              const receipt = await enqueue.call(this, db, type, payload, options);
              if (++calls === 2) {
                if (boundary === "last-job-failure")
                  throw new Error("Synthetic final job registration failure");
                if (boundary === "late-role") {
                  await db
                    .updateTable("users")
                    .set({ role: "user" })
                    .where("id", "=", f.actor.id)
                    .execute();
                  return receipt;
                }
                await db
                  .insertInto("app_settings")
                  .values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() })
                  .onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" }))
                  .execute();
              }
              return receipt;
            });
          try {
            await expect(f.queue(review)).rejects.toThrow();
          } finally {
            hook.mockRestore();
          }
          expect(calls).toBe(2);
          for (const table of [
            "jobs",
            "rename_operations",
            "file_operations",
            "import_plans",
          ] as const)
            expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
          for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
        }));
    it("reviews exactly the selected files without effects and is stable across selection order", () =>
      run(async (f) => {
        const review = await f.review();
        expect(review.resourceRef).toBe(f.input.resourceRef);
        expect(review.rows).toHaveLength(2);
        expect(review.token).toMatch(/^[a-f0-9]{64}$/);
        const reordered = await reviewMusicRenameBatch(f.db, f.runtime, {
          ...f.input,
          fileAssetIds: [...f.input.fileAssetIds].reverse(),
        });
        expect(reordered).toEqual(review);
        for (const table of ["jobs", "rename_operations", "file_operations"] as const)
          expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
      }));
    it("queues all selected operations atomically and reuses exact active jobs", () =>
      run(async (f) => {
        const review = await f.review();
        const ack = await f.queue(review);
        expect(ack.operations).toHaveLength(2);
        expect((await f.queue(review)).operations).toEqual(ack.operations);
        expect(await f.db.selectFrom("jobs").select("id").execute()).toHaveLength(2);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
        const engine = new JobEngine(f.db, { pollMs: 20, governor: f.runtime.governor });
        engine.registerHandler("library.rename", async (job) => {
          const payload = job.payload as { planId: string };
          const result = await f.runtime.renameOperations.execute(payload.planId, false, job);
          const steps = await f.db
            .selectFrom("file_operations")
            .select(["kind", "state", "error"])
            .where("plan_id", "=", payload.planId)
            .execute();
          expect(result.status, JSON.stringify({ result, steps })).toBe("completed");
          return result;
        });
        await engine.start();
        try {
          await expect
            .poll(
              async () =>
                (
                  await Promise.all(ack.operations.map((operation) => engine.get(operation.jobId)))
                ).map((job) => job?.status),
              { timeout: 15000 }
            )
            .toEqual(["succeeded", "succeeded"])
            .catch(async (error) => { throw new Error(JSON.stringify({ error: String(error), jobs: await Promise.all(ack.operations.map((op) => engine.get(op.jobId))), steps: await f.db.selectFrom("file_operations").select(["plan_id", "kind", "state", "error"]).execute() })); });
        } finally {
          await engine.stop();
        }
        for (const file of f.files) {
          const stored = await f.db
            .selectFrom("file_assets")
            .select("path")
            .where("id", "=", file.id)
            .executeTakeFirstOrThrow();
          expect(stored.path).not.toBe(file.source);
          expect(await readFile(stored.path)).toEqual(file.bytes);
        }
      }));
    it.each(["executing", "metadata_pending"] as const)(
      "defers an untouched sibling while the album has an %s operation",
      (status) => run(async (f) => {
        const ack = await f.queue(await f.review());
        const first = ack.operations[0]!;
        const second = ack.operations[1]!;
        await f.db.updateTable("rename_operations").set({ status }).where("plan_id", "=", first.planId).execute();
        const before = await f.db.selectFrom("rename_operations").selectAll().where("plan_id", "=", second.planId).executeTakeFirstOrThrow();
        await expect(f.runtime.renameOperations.execute(second.planId, false, {
          jobId: second.jobId,
          signal: new AbortController().signal,
          assertActive: async () => {},
        })).rejects.toBeInstanceOf(JobDeferredError);
        expect(await f.db.selectFrom("rename_operations").selectAll().where("plan_id", "=", second.planId).executeTakeFirstOrThrow()).toEqual(before);
        const steps = await f.db.selectFrom("file_operations").select("state").where("plan_id", "=", second.planId).execute();
        expect(steps.length).toBeGreaterThan(0);
        expect(steps.every((step) => step.state === "pending")).toBe(true);
        expect(await f.db.selectFrom("jobs").select("id").execute()).toHaveLength(2);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
      })
    );
    it("does not defer expired metadata contention or retry permanent authority failures", () =>
      run(async (f) => {
        const review = await f.review();
        const ack = await f.queue(review);
        const selected = ack.operations[0]!;
        await f.db.updateTable("jobs").set({ queued_at: new Date(Date.now() - 60_000).toISOString() }).where("id", "=", selected.jobId).execute();
        const busy = new domain.LibraryMetadataError("Metadata is being changed; retry the complete operation", 409);
        const admission = vi.spyOn(domain, "withLibraryMetadataWrite").mockRejectedValueOnce(busy);
        try {
          await expect(f.runtime.renameOperations.execute(selected.planId, false, {
            jobId: selected.jobId, signal: new AbortController().signal, assertActive: async () => {},
          })).rejects.toBe(busy);
        } finally { admission.mockRestore(); }
        await f.db.updateTable("jobs").set({ queued_at: new Date().toISOString() }).where("id", "=", selected.jobId).execute();
        const permanent = new domain.LibraryMetadataError("Reviewed authority changed", 409);
        const denied = vi.spyOn(domain, "withLibraryMetadataWrite").mockRejectedValueOnce(permanent);
        try {
          await expect(f.runtime.renameOperations.execute(selected.planId, false, { jobId: selected.jobId, signal: new AbortController().signal, assertActive: async () => {} })).rejects.toBe(permanent);
        } finally { denied.mockRestore(); }
        const steps = await f.db.selectFrom("file_operations").select("state").where("plan_id", "=", selected.planId).execute();
        expect(steps.every((step) => step.state === "pending")).toBe(true);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
      }));
    it("rejects a stale selection without preparing any file or job", () =>
      run(async (f) => {
        const review = await f.review();
        await f.db
          .updateTable("tracks")
          .set({ title: "Changed after batch review" })
          .where("id", "=", f.album.trackIds[1]!)
          .execute();
        await expect(f.queue(review)).rejects.toMatchObject({ statusCode: 409 });
        for (const table of ["jobs", "rename_operations", "file_operations"] as const)
          expect(await f.db.selectFrom(table).selectAll().execute()).toEqual([]);
        for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
      }));
    it("refuses duplicate selections rather than silently broadening or deduplicating review", () =>
      run(async (f) => {
        await expect(
          reviewMusicRenameBatch(f.db, f.runtime, {
            ...f.input,
            fileAssetIds: [f.files[0]!.id, f.files[0]!.id],
          })
        ).rejects.toThrow();
        expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
      }));
    for (const mismatch of [
      "payload",
      "resource",
      "cancelled",
      "finished",
      "failed",
      "terminal-cancelled",
    ] as const)
      it(`refuses an existing ${mismatch} job instead of reporting a valid batch acknowledgement`, () =>
        run(async (f) => {
          const review = await f.review();
          const ack = await f.queue(review);
          const job = ack.operations[1]!;
          await f.db
            .updateTable("jobs")
            .set(
              mismatch === "payload"
                ? { payload: JSON.stringify({ planId: "unrelated-plan" }) }
                : mismatch === "resource"
                  ? { resource_ref: "album:00000000-0000-4000-8000-000000000001" }
                  : mismatch === "cancelled"
                    ? { cancel_requested: 1 }
                    : {
                        status:
                          mismatch === "failed"
                            ? "failed"
                            : mismatch === "terminal-cancelled"
                              ? "cancelled"
                              : "succeeded",
                      }
            )
            .where("id", "=", job.jobId)
            .execute();
          const before = await f.db.selectFrom("jobs").selectAll().orderBy("id").execute();
          await expect(f.queue(review)).rejects.toMatchObject({ statusCode: 409 });
          expect(await f.db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(before);
          expect(await f.db.selectFrom("rename_operations").selectAll().execute()).toHaveLength(2);
          for (const file of f.files) expect(await readFile(file.source)).toEqual(file.bytes);
        }));
  });
}

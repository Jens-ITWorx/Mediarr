import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AudiobookImport,
  AudiobookRepository,
  readAudiobookDesiredAssignment,
} from "@mediarr/audiobooks";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import type { AudiobookDesiredAssignmentValues } from "@mediarr/contracts";
import { mintTestCapability } from "@mediarr/effects/testing";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import type { RegisteredRoot } from "@mediarr/workbench";
import { ensureDefaultPolicies } from "./policy.js";
import { createRuntime } from "./runtime.js";
import {
  reviewAudiobookDesiredReconfiguration,
  saveAudiobookDesiredReconfiguration,
} from "./audiobookDesiredReconfiguration.js";

const target = (codec: "aac" | "flac") => ({
  version: 1 as const,
  tier: codec === "aac" ? ("lossy" as const) : ("lossless" as const),
  codec,
});

for (const dialect of await testDialects()) {
  describe(`populated Audiobook desired reconfiguration (${dialect.name})`, () => {
    let ctx: TestDbContext;
    let db: Db;
    let runtime: ReturnType<typeof createRuntime>;
    let dir: string;
    let fixtureParent: string;
    let editionId: string;
    let profileId: string;
    let rootId: string;
    let selectedRoot: string;
    let actorId: string;

    async function fixture() {
      ctx = await dialect.create();
      db = ctx.handle.db;
      const parent = await realpath(tmpdir());
      fixtureParent = parent;
      dir = await mkdtemp(path.join(parent, "mediarr-desired-reconfiguration-"));
      runtime = createRuntime(db, {
        dataDir: dir,
        appConfig: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_DB_DRIVER: dialect.name,
          ...(dialect.name === "postgres"
            ? { MEDIARR_DB_POSTGRES_URL: process.env.TEST_POSTGRES_URL! }
            : {}),
        }),
        audiobookProbeRunner: async (_file) =>
          JSON.stringify({
            format: {
              format_name: "aac",
              duration: "60",
              bit_rate: "128000",
              tags: { track: "1", disc: "1" },
            },
            streams: [
              { codec_type: "audio", codec_name: "aac", duration: "60", channels: 2, tags: {} },
            ],
            chapters: [],
          }),
      });
      await runtime.engine.stop();
      await ensureDefaultPolicies(db);
      const profile = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
      profileId = profile.id;
      await db
        .updateTable("quality_profiles")
        .set({
          audio_policy: JSON.stringify({
            version: 1,
            target: target("aac"),
          }),
        })
        .where("id", "=", profileId)
        .execute();
      await db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
        .onConflict((c) => c.column("key").doUpdateSet({ value: "0" }))
        .execute();
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Reconfiguration Author" });
      const work = await repo.findOrCreateWork(author, { title: "Reconfiguration Work" });
      editionId = await repo.createEdition({ workIdentityId: work, qualityProfileId: profileId });
      const source = path.join(dir, "Track1.aac");
      await writeFile(source, "synthetic retained Audio bytes");
      const imported = await new AudiobookImport(db, {
        libraryRoot: runtime.audiobookImports.libraryRoot,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
        probeRunner: async () =>
          JSON.stringify({
            format: { format_name: "aac", duration: "60", bit_rate: "128000", tags: {} },
            streams: [{ codec_type: "audio", codec_name: "aac", duration: "60", channels: 2 }],
            chapters: [],
          }),
      }).importRepresentation(editionId, { sourceFiles: [{ path: source }] });
      expect(imported.status, imported.reason ?? "").toBe("imported");
      selectedRoot = path.join(runtime.audiobookImports.libraryRoot, "Reconfiguration");
      await mkdir(selectedRoot, { recursive: true });
      rootId = randomUUID();
      await db
        .insertInto("root_folders")
        .values({
          id: rootId,
          domain: "audiobook",
          label: "Reconfiguration root",
          path: selectedRoot,
          created_at: nowIso(),
        })
        .execute();
      actorId = randomUUID();
    }

    afterEach(async () => {
      if (runtime) await runtime.stop();
      if (ctx) await ctx.cleanup();
      if (dir) {
        if (
          !path.isAbsolute(dir) ||
          path.dirname(path.resolve(dir)) !== fixtureParent ||
          !path.basename(dir).startsWith("mediarr-desired-reconfiguration-") ||
          (await lstat(dir)).isSymbolicLink() ||
          (await realpath(dir)) !== dir
        )
          throw new Error("Unsafe fixture cleanup");
        await rm(dir, { recursive: true, force: true });
      }
      vi.restoreAllMocks();
    });

    const assignment = (codec: "aac" | "flac" = "aac"): AudiobookDesiredAssignmentValues => ({
      qualityProfileId: profileId,
      rootFolderId: rootId,
      audioTarget: target(codec),
    });
    const review = (query = assignment()) =>
      reviewAudiobookDesiredReconfiguration(db, runtime, editionId, query);
    const save = (
      value: Awaited<ReturnType<typeof review>>,
      query = assignment(),
      authorize: (trx: Db) => Promise<void> = async () => {}
    ) =>
      saveAudiobookDesiredReconfiguration(
        db,
        runtime,
        editionId,
        { assignment: query, expectedRevision: value.revision },
        actorId,
        authorize
      );

    it("saves first wishes, changes them, and preserves exact no-op timestamps and event count", async () => {
      await fixture();
      const originalEdition = await db
        .selectFrom("audiobook_editions")
        .selectAll()
        .where("identity_id", "=", editionId)
        .executeTakeFirstOrThrow();
      const first = await review();
      expect(first.canSave).toBe(true);
      expect(first.settings.editable).toBe(false);
      const firstSaved = await save(first);
      const firstAssignment = await readAudiobookDesiredAssignment(db, editionId);
      expect(firstAssignment.sequence).toBe(1);
      expect(firstSaved.canSave).toBe(true);
      expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(1);
      expect(
        await db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", editionId)
          .executeTakeFirstOrThrow()
      ).toEqual(originalEdition);

      const changed = await review(assignment("flac"));
      await save(changed, assignment("flac"));
      const afterChange = await readAudiobookDesiredAssignment(db, editionId);
      expect(afterChange.sequence).toBe(2);
      expect(afterChange.assignment.audioTarget).toEqual(target("flac"));
      expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(2);

      const noOpReview = await review(assignment("flac"));
      let grants = 0;
      const beforeNoOp = await readAudiobookDesiredAssignment(db, editionId);
      await save(noOpReview, assignment("flac"), async () => void grants++);
      expect(grants).toBe(1);
      expect(await readAudiobookDesiredAssignment(db, editionId)).toEqual(beforeNoOp);
      expect(await db.selectFrom("events").selectAll().execute()).toHaveLength(2);
    });

    it("rejects stale source/target, active history, and unpopulated or readonly material", async () => {
      await fixture();
      const staleSource = await review();
      await saveAudiobookDesiredReconfiguration(
        db,
        runtime,
        editionId,
        { assignment: assignment(), expectedRevision: staleSource.revision },
        actorId,
        async () => {}
      );
      await expect(save(staleSource)).rejects.toMatchObject({ statusCode: 409 });

      const staleTarget = await review(assignment("aac"));
      const current = await readAudiobookDesiredAssignment(db, editionId);
      const another = { ...assignment("flac"), rootFolderId: null };
      await saveAudiobookDesiredReconfiguration(
        db,
        runtime,
        editionId,
        { assignment: another, expectedRevision: (await review(another)).revision },
        actorId,
        async () => {}
      );
      await expect(save(staleTarget)).rejects.toMatchObject({ statusCode: 409 });
      expect(current.revision).not.toBe(
        (await readAudiobookDesiredAssignment(db, editionId)).revision
      );

      const activeJobId = randomUUID();
      await db
        .insertInto("jobs")
        .values({
          id: activeJobId,
          type: "audiobooks.m4b",
          status: "queued",
          priority: 0,
          resource_ref: `audiobook-edition:${editionId}`,
          payload: JSON.stringify({ editionId }),
          idempotency_key: randomUUID(),
          attempt: 0,
          max_attempts: 1,
          backoff_base_ms: 1000,
          run_at: nowIso(),
          queued_at: nowIso(),
          cancel_requested: 0,
          correlation_id: randomUUID(),
          execution_generation: 0,
        })
        .execute();
      expect((await review()).canSave).toBe(false);
      await expect(save(await review())).rejects.toMatchObject({ statusCode: 409 });
      await db.deleteFrom("jobs").where("id", "=", activeJobId).execute();

      await db.updateTable("file_assets").set({ missing_since: nowIso() }).execute();
      const missing = await review();
      expect(missing.readiness.blockers).toContain("assets_missing");
      await expect(save(missing)).rejects.toMatchObject({ statusCode: 409 });
      await db.updateTable("file_assets").set({ missing_since: null }).execute();

      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Empty Author" });
      const work = await repo.findOrCreateWork(author, { title: "Empty Work" });
      const emptyEdition = await repo.createEdition({
        workIdentityId: work,
        qualityProfileId: profileId,
      });
      const empty = await reviewAudiobookDesiredReconfiguration(
        db,
        runtime,
        emptyEdition,
        assignment()
      );
      expect(empty.canSave).toBe(false);

      const roots = runtime.workbench.roots();
      const audio = roots.find((root) => root.kind === "library" && root.domain === "audiobook")!;
      vi.spyOn(runtime.workbench, "roots").mockReturnValue(
        roots.map((root) =>
          root === audio ? { ...root, writable: false } : root
        ) as RegisteredRoot[]
      );
      const readonly = await review();
      expect(readonly.canSave).toBe(false);
      expect(readonly.readiness.editable).toBe(true);
      expect(readonly.reason).toContain("writable");
    });

    it.each(["missing", "garbage"])("closes unknown runtime authority (%s)", async (mode) => {
      await fixture();
      if (mode === "missing")
        await db
          .deleteFrom("app_settings")
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
      else
        await db
          .updateTable("app_settings")
          .set({ value: "garbage" })
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
      const current = await review();
      expect(current.canSave).toBe(false);
      await expect(save(current)).rejects.toMatchObject({ statusCode: 409 });
      expect((await readAudiobookDesiredAssignment(db, editionId)).source).toBe("legacy");
    });

    it.each(["root", "policy", "observe", "job", "desired", "audit"] as const)(
      "rolls back %s drift after the final grant",
      async (kind) => {
        await fixture();
        const initialReview = await review(assignment("aac"));
        const initialAssignment = await readAudiobookDesiredAssignment(db, editionId);
        const initialEvents = await db.selectFrom("events").selectAll().execute();
        let grants = 0;
        await expect(
          save(initialReview, assignment("aac"), async (trx: Db) => {
            grants++;
            if (grants !== 3) return;
            if (kind === "root")
              await trx
                .updateTable("root_folders")
                .set({ label: "Changed" })
                .where("id", "=", rootId)
                .execute();
            if (kind === "policy")
              await trx
                .updateTable("quality_profiles")
                .set({ audio_policy: JSON.stringify({ version: 1, target: target("flac") }) })
                .where("id", "=", profileId)
                .execute();
            if (kind === "observe")
              await trx
                .updateTable("app_settings")
                .set({ value: "1" })
                .where("key", "=", "runtime.denyAllSideEffects")
                .execute();
            if (kind === "job")
              await trx
                .insertInto("jobs")
                .values({
                  id: randomUUID(),
                  type: "audiobooks.m4b",
                  status: "queued",
                  priority: 0,
                  resource_ref: `audiobook-edition:${editionId}`,
                  payload: JSON.stringify({ editionId }),
                  idempotency_key: randomUUID(),
                  attempt: 0,
                  max_attempts: 1,
                  backoff_base_ms: 1000,
                  run_at: nowIso(),
                  queued_at: nowIso(),
                  cancel_requested: 0,
                  correlation_id: randomUUID(),
                  execution_generation: 0,
                })
                .execute();
            if (kind === "desired")
              await trx
                .updateTable("audiobook_desired_assignments")
                .set({ revision: 99 })
                .where("edition_identity_id", "=", editionId)
                .execute();
            if (kind === "audit")
              await trx
                .updateTable("events")
                .set({ payload: "{}" })
                .where("type", "=", "audiobook.desired-reconfiguration.saved")
                .execute();
          })
        ).rejects.toMatchObject({ statusCode: 409 });
        expect(grants).toBe(3);
        expect(await readAudiobookDesiredAssignment(db, editionId)).toEqual(initialAssignment);
        expect(await db.selectFrom("events").selectAll().execute()).toEqual(initialEvents);
      }
    );
  });
}

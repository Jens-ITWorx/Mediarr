import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { loadConfig } from "@mediarr/config";
import { AudiobookImport, AudiobookRepository } from "@mediarr/audiobooks";
import { AudiobookDesiredReconfigurationReviewSchema } from "@mediarr/contracts";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { writeFile } from "node:fs/promises";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";

for (const dialect of await testDialects()) {
  it(`${dialect.name} changes populated future wishes without rewriting retained material`, async () => {
    const ctx = await dialect.create();
    const db = ctx.handle.db;
    const parent = await realpath(tmpdir());
    const directory = await mkdtemp(path.join(parent, "mediarr-populated-wishes-api-"));
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory,
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DB_DRIVER: dialect.name,
      ...(dialect.name === "postgres"
        ? { MEDIARR_DB_POSTGRES_URL: process.env.TEST_POSTGRES_URL! }
        : {}),
    });
    const runtime = createRuntime(db, { dataDir: directory, appConfig: config });
    const app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(directory, "none"),
    });
    try {
      await runtime.engine.stop();
      await app.ready();
      await ensureDefaultPolicies(db);
      await db
        .updateTable("quality_profiles")
        .set({
          audio_policy: JSON.stringify({
            version: 1,
            target: { version: 1, tier: "lossy", codec: "aac" },
          }),
        })
        .execute();
      await db
        .insertInto("app_settings")
        .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
        .onConflict((c) => c.column("key").doUpdateSet({ value: "0" }))
        .execute();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "synthetic-populated-wishes-only" },
      });
      expect(setup.statusCode).toBe(200);
      const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
      const repo = new AudiobookRepository(db);
      const work = await repo.findOrCreateWork(
        await repo.findOrCreateAuthor({ name: "Populated Wishes Author" }),
        { title: "Populated Wishes Work" }
      );
      const edition = await repo.createEdition({ workIdentityId: work });
      const library = runtime.audiobookImports.libraryRoot;
      const selected = path.join(library, "Future target");
      await mkdir(selected, { recursive: true });
      const rootId = randomUUID();
      await db
        .insertInto("root_folders")
        .values({
          id: rootId,
          domain: "audiobook",
          path: selected,
          label: "Future target",
          created_at: nowIso(),
        })
        .execute();
      const incoming = path.join(directory, "Part1.aac");
      await writeFile(incoming, "synthetic retained bytes for future wishes");
      const probe = vi.fn(async () =>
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
        })
      );
      const imported = await new AudiobookImport(db, {
        libraryRoot: library,
        probeRunner: probe,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: async () => mintTestCapability("DB_MUTATE"),
      }).importRepresentation(edition, { sourceFiles: [{ path: incoming }] });
      expect(imported.status, imported.reason ?? "").toBe("imported");
      const originalBytes = await readFile(imported.files[0]!);
      const material = async () => ({
        edition: await db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", edition)
          .executeTakeFirstOrThrow(),
        representations: await db
          .selectFrom("audiobook_representations")
          .selectAll()
          .where("edition_identity_id", "=", edition)
          .orderBy("id")
          .execute(),
        assets: await db.selectFrom("file_assets").selectAll().orderBy("id").execute(),
        fulfillments: await db
          .selectFrom("audiobook_import_fulfillments")
          .selectAll()
          .where("edition_identity_id", "=", edition)
          .orderBy("plan_id")
          .execute(),
      });
      const retained = await material();
      const probeCount = probe.mock.calls.length;
      const endpoint = `/api/v1/audiobooks/${edition}/desired-reconfiguration`;
      const get = (suffix = "") => app.inject({ url: endpoint + suffix, headers: { cookie } });
      const put = (payload: object) =>
        app.inject({ method: "PUT", url: endpoint, headers: { cookie }, payload });
      expect((await app.inject({ url: endpoint })).statusCode).toBe(401);
      const first = await get(
        `?rootFolderId=${rootId}&audioTarget=${encodeURIComponent(JSON.stringify({ version: 1, tier: "lossy", codec: "aac" }))}`
      );
      expect(first.statusCode, first.body).toBe(200);
      const review = AudiobookDesiredReconfigurationReviewSchema.parse(first.json());
      expect(review).toMatchObject({
        purpose: "populated-desired-settings",
        canSave: true,
        readiness: { populated: true, editable: true },
        settings: { editable: false, libraryRoot: selected },
      });
      const pristine = await app.inject({
        url: `/api/v1/audiobooks/${edition}/desired-assignment`,
        headers: { cookie },
      });
      const old = pristine.json();
      expect(old.editable).toBe(false);
      expect(
        (
          await app.inject({
            method: "PUT",
            url: `/api/v1/audiobooks/${edition}/desired-assignment`,
            headers: { cookie },
            payload: {
              assignment: old.assignment,
              expectedRevision: old.revision,
              expectedPolicyRevision: old.policyRevision,
              expectedRootRevision: old.rootRevision,
            },
          })
        ).statusCode
      ).toBe(409);
      const input = { assignment: review.settings.assignment, expectedRevision: review.revision };
      const userId = setup.json().user.id as string;
      await db.updateTable("users").set({ role: "user" }).where("id", "=", userId).execute();
      expect((await get()).statusCode).toBe(403);
      expect((await put(input)).statusCode).toBe(403);
      await db.updateTable("users").set({ role: "admin" }).where("id", "=", userId).execute();
      expect((await put({ ...input, recycleSources: true })).statusCode).toBe(400);
      expect(
        (
          await app.inject({
            method: "PUT",
            url: endpoint,
            headers: { cookie, origin: "https://foreign.invalid" },
            payload: input,
          })
        ).statusCode
      ).toBe(403);
      const originalAuthorize = runtime.authorizeDatabaseMutation.bind(runtime);
      vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, operation) => {
        const grant = await originalAuthorize(trx, operation);
        if (operation === "audiobooks.desired-reconfiguration.edit")
          await trx.updateTable("users").set({ role: "user" }).where("id", "=", userId).execute();
        return grant;
      });
      expect((await put(input)).statusCode).toBe(403);
      expect(
        (
          await db
            .selectFrom("users")
            .select("role")
            .where("id", "=", userId)
            .executeTakeFirstOrThrow()
        ).role
      ).toBe("admin");
      expect(await material()).toEqual(retained);
      expect(await db.selectFrom("audiobook_desired_assignments").selectAll().execute()).toEqual(
        []
      );
      vi.restoreAllMocks();
      vi.spyOn(runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, operation) => {
        const grant = await originalAuthorize(trx, operation);
        if (operation === "audiobooks.desired-reconfiguration.edit")
          await trx
            .updateTable("root_folders")
            .set({ path: library })
            .where("id", "=", rootId)
            .execute();
        return grant;
      });
      expect((await put(input)).statusCode).toBe(409);
      expect(
        (
          await db
            .selectFrom("root_folders")
            .select("path")
            .where("id", "=", rootId)
            .executeTakeFirstOrThrow()
        ).path
      ).toBe(selected);
      vi.restoreAllMocks();
      const saved = await put(input);
      expect(saved.statusCode, saved.body).toBe(200);
      const accepted = AudiobookDesiredReconfigurationReviewSchema.parse(saved.json());
      expect(accepted.settings.snapshot).toMatchObject({
        source: "desired",
        sequence: 1,
        assignment: review.settings.assignment,
      });
      expect((await put(input)).statusCode).toBe(409);
      const persisted = AudiobookDesiredReconfigurationReviewSchema.parse((await get()).json());
      expect(persisted).toEqual(accepted);
      const noOp = await put({
        assignment: persisted.settings.assignment,
        expectedRevision: persisted.revision,
      });
      expect(noOp.statusCode, noOp.body).toBe(200);
      expect(noOp.json()).toEqual(persisted);
      expect(
        await db
          .selectFrom("events")
          .select("id")
          .where("type", "=", "audiobook.desired-reconfiguration.saved")
          .execute()
      ).toHaveLength(1);
      const generation = await app.inject({
        url: `/api/v1/audiobooks/${edition}/representations/${imported.representationId}/m4b-review`,
        headers: { cookie },
      });
      expect(generation.statusCode, generation.body).toBe(200);
      expect(generation.json()).toMatchObject({
        mode: "desired",
        libraryRoot: selected,
        canGenerate: true,
      });
      expect(await material()).toEqual(retained);
      expect(await readFile(imported.files[0]!)).toEqual(originalBytes);
      expect(probe.mock.calls).toHaveLength(probeCount);
      expect(await db.selectFrom("jobs").select("id").execute()).toEqual([]);
      await runtime.engine.enqueue(
        "audiobooks.m4b",
        { editionId: edition, representationId: imported.representationId },
        { resourceRef: `audiobook-edition:${edition}` }
      );
      const blocked = AudiobookDesiredReconfigurationReviewSchema.parse((await get()).json());
      expect(blocked.canSave).toBe(false);
      expect(blocked.readiness.blockers).toContain("job_active");
      expect(
        (await put({ assignment: blocked.settings.assignment, expectedRevision: blocked.revision }))
          .statusCode
      ).toBe(409);
      expect(await material()).toEqual(retained);
    } finally {
      vi.restoreAllMocks();
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (
        path.dirname(directory) !== parent ||
        !path.basename(directory).startsWith("mediarr-populated-wishes-api-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(directory, { recursive: true, force: true });
    }
  }, 60_000);
}

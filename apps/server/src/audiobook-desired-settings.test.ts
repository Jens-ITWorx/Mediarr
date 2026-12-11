import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it as test, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookRepository, readAudiobookDesiredAssignment } from "@mediarr/audiobooks";
import { nowIso, sql } from "@mediarr/database";
import { createSqliteTestDb, createPostgresTestDb } from "@mediarr/database/testing";
import { ensureDefaultPolicies } from "./services/policy.js";
import { mintTestCapability } from "@mediarr/effects/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

async function fixture(postgres = false) {
  const ctx = postgres ? await createPostgresTestDb() : await createSqliteTestDb();
  if (!ctx) throw new Error("PostgreSQL fixture was not available");
  const db = ctx.handle.db;
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(parent, "mediarr-audiobook-desired-settings-"));
  const runtime = createRuntime(db, { dataDir: dir });
  await mkdir(runtime.audiobookImports.libraryRoot, { recursive: true });
  await ensureDefaultPolicies(db);
  await db
    .updateTable("quality_profiles")
    .set({
      audio_policy: JSON.stringify({
        version: 1,
        target: { version: 1, tier: "lossless", codec: "flac" },
      }),
    })
    .execute();
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "synthetic-desired-settings" },
  });
  expect(setup.statusCode).toBe(200);
  const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  const repo = new AudiobookRepository(db);
  const author = await repo.findOrCreateAuthor({ name: "Desired Settings Author" });
  const work = await repo.findOrCreateWork(author, { title: "Desired Settings Work" });
  const edition = await repo.createEdition({ workIdentityId: work, publicationDate: "2001" });
  const endpoint = `/api/v1/audiobooks/${edition}/desired-assignment`;
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
    .onConflict((c) => c.column("key").doUpdateSet({ value: "0" }))
    .execute();
  const get = (query = "") => app.inject({ url: `${endpoint}${query}`, headers: { cookie } });
  const put = (body: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: endpoint, headers: { cookie }, payload: body });
  return {
    db,
    runtime,
    app,
    repo,
    edition,
    endpoint,
    dir,
    cookie,
    get,
    put,
    async close() {
      vi.restoreAllMocks();
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (
        path.dirname(dir) !== parent ||
        !path.basename(dir).startsWith("mediarr-audiobook-desired-settings-")
      )
        throw new Error("Unsafe fixture cleanup");
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test.skipIf(!process.env["TEST_POSTGRES_URL"]).each(["import", "assignment"] as const)(
  "PostgreSQL serializes import against complete desired settings, first=%s",
  async (first) => {
    const f = await fixture(true);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: Promise<unknown>[] = [];
    try {
      const goal = encodeURIComponent(JSON.stringify({ version: 1, tier: "lossy", codec: "aac" }));
      const reviewed = (await f.get(`?audioTarget=${goal}`)).json();
      const originalEdition = await f.db
        .selectFrom("audiobook_editions")
        .selectAll()
        .where("identity_id", "=", f.edition)
        .executeTakeFirstOrThrow();
      const importRequest = () =>
        f.app.inject({
          method: "POST",
          url: `/api/v1/audiobooks/${f.edition}/import`,
          headers: { cookie: f.cookie },
          payload: { sourceFiles: [path.join(f.dir, "synthetic-queued-only.mp3")] },
        });
      const assignRequest = () =>
        f.put({
          assignment: reviewed.assignment,
          expectedRevision: reviewed.revision,
          expectedPolicyRevision: reviewed.policyRevision,
          expectedRootRevision: reviewed.rootRevision,
        });
      const original = f.runtime.authorizeDatabaseMutation.bind(f.runtime);
      let reached = () => {};
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let paused = false;
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(
        async (trx, operation) => {
          const grant = await original(trx, operation);
          if (
            !paused &&
            operation ===
              (first === "import"
                ? "audiobooks.import.enqueue"
                : "audiobooks.edition.desired-assignment.edit")
          ) {
            paused = true;
            reached();
            await gate;
          }
          return grant;
        }
      );
      const leading = Promise.resolve(first === "import" ? importRequest() : assignRequest());
      requests.push(leading);
      await Promise.race([
        entered,
        leading.then((response) => {
          throw new Error(
            `Leading request ended before its authority barrier: ${response.statusCode} ${response.body}`
          );
        }),
      ]);
      const following = Promise.resolve(first === "import" ? assignRequest() : importRequest());
      requests.push(following);
      await expect
        .poll(
          async () => {
            const result = await sql<{
              blocked: boolean;
            }>`select exists (select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and query like '%book_isbn_write_guard%') as blocked`.execute(
              f.db
            );
            return result.rows[0]?.blocked;
          },
          { timeout: 5000 }
        )
        .toBe(true);
      release();
      const [a, b] = await Promise.all([leading, following]);
      expect(a.statusCode, a.body).toBe(first === "import" ? 202 : 200);
      expect(b.statusCode, b.body).toBe(409);
      if (first === "assignment") expect((await importRequest()).statusCode).toBe(202);
      expect(
        await f.db.selectFrom("jobs").select("id").where("type", "=", "audiobooks.import").execute()
      ).toHaveLength(1);
      expect(
        await f.db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", f.edition)
          .executeTakeFirstOrThrow()
      ).toEqual(originalEdition);
    } finally {
      release();
      await Promise.allSettled(requests);
      await f.close();
    }
  }
);

for (const postgres of [false, true]) {
  const it = test.skipIf(postgres && !process.env["TEST_POSTGRES_URL"]);
  it(`reviews inherited wishes, applies one-field candidate overrides, and saves a complete assignment [${postgres ? "postgres" : "sqlite"}]`, async () => {
    const f = await fixture(postgres);
    try {
      const initialResponse = await f.get();
      expect(initialResponse.statusCode, initialResponse.body).toBe(200);
      const initial = initialResponse.json();
      const originalEdition = await f.db
        .selectFrom("audiobook_editions")
        .selectAll()
        .where("identity_id", "=", f.edition)
        .executeTakeFirstOrThrow();
      expect(initial.snapshot.source).toBe("legacy");
      expect(initial.assignment).toMatchObject({ rootFolderId: null, audioTarget: null });

      const target = encodeURIComponent(
        JSON.stringify({ version: 1, tier: "lossy", codec: "aac" })
      );
      const preview = await f.get(`?audioTarget=${target}`);
      expect(preview.statusCode, preview.body).toBe(200);
      expect(preview.json().assignment).toEqual({
        ...initial.assignment,
        audioTarget: { version: 1, tier: "lossy", codec: "aac" },
      });
      expect((await f.get()).json().assignment).toEqual(initial.assignment);

      const write = await f.put({
        assignment: preview.json().assignment,
        expectedRevision: preview.json().revision,
        expectedPolicyRevision: preview.json().policyRevision,
        expectedRootRevision: preview.json().rootRevision,
      });
      expect(write.statusCode, write.body).toBe(200);
      expect(write.json()).toMatchObject({
        editionId: f.edition,
        snapshot: { source: "desired", sequence: 1 },
        assignment: preview.json().assignment,
      });
      const same = await f.put({
        assignment: write.json().assignment,
        expectedRevision: (await f.get()).json().revision,
        expectedPolicyRevision: (await f.get()).json().policyRevision,
        expectedRootRevision: (await f.get()).json().rootRevision,
      });
      expect(same.statusCode, same.body).toBe(200);
      expect(same.json().snapshot.sequence).toBe(1);
      expect(same.json().snapshot.updatedAt).toBe(write.json().snapshot.updatedAt);
      expect(
        await f.db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", f.edition)
          .executeTakeFirstOrThrow()
      ).toEqual(originalEdition);
    } finally {
      await f.close();
    }
  });

  it("saves a registered read-only metadata root with stable candidate proof and explicit defaults", async () => {
    const f = await fixture(postgres);
    try {
      const id = randomUUID();
      const selectedPath = path.join(f.runtime.audiobookImports.libraryRoot, "Selected");
      await mkdir(selectedPath);
      await f.db
        .insertInto("root_folders")
        .values({
          id,
          domain: "audiobook",
          path: selectedPath,
          label: "Selected",
          created_at: nowIso(),
        })
        .execute();
      const roots = f.runtime.workbench.roots();
      vi.spyOn(f.runtime.workbench, "roots").mockReturnValue(
        roots.map((root) => ({ ...root, writable: false }))
      );
      const reviewed = (await f.get(`?rootFolderId=${id}`)).json();
      const write = await f.put({
        assignment: reviewed.assignment,
        expectedRevision: reviewed.revision,
        expectedPolicyRevision: reviewed.policyRevision,
        expectedRootRevision: reviewed.rootRevision,
      });
      expect(write.statusCode, write.body).toBe(200);
      expect(write.json().rootRevision).toBe(reviewed.rootRevision);
      expect(write.json().snapshot.assignment.rootFolderId).toBe(id);
      const defaults = await f.get(
        "?rootFolderId=default&audioTarget=default&qualityProfileId=default"
      );
      expect(defaults.statusCode, defaults.body).toBe(200);
      expect(defaults.json().assignment).toEqual({
        rootFolderId: null,
        audioTarget: null,
        qualityProfileId: null,
      });
      expect(defaults.json().audioPolicy.target).toEqual({
        version: 1,
        tier: "lossless",
        codec: "flac",
      });
      expect((await f.get()).json()).toEqual(write.json());
    } finally {
      await f.close();
    }
  });

  it.each([1, 2])(
    "rolls back root, policy and parent drift at authorization phase %s",
    async (phase) => {
      for (const drift of ["root", "policy", "parent"] as const) {
        const f = await fixture(postgres);
        try {
          const id = randomUUID();
          const selectedPath = path.join(f.runtime.audiobookImports.libraryRoot, "Selected");
          await mkdir(selectedPath);
          await f.db
            .insertInto("root_folders")
            .values({
              id,
              domain: "audiobook",
              path: selectedPath,
              label: "Selected",
              created_at: nowIso(),
            })
            .execute();
          const reviewed = (await f.get(`?rootFolderId=${id}`)).json();
          const original = f.runtime.authorizeDatabaseMutation.bind(f.runtime);
          let grants = 0;
          vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(
            async (trx, operation) => {
              const grant = await original(trx, operation);
              if (++grants === phase) {
                if (drift === "root")
                  await trx
                    .updateTable("root_folders")
                    .set({ label: "Changed" })
                    .where("id", "=", id)
                    .execute();
                if (drift === "policy")
                  await trx
                    .updateTable("quality_profiles")
                    .set({
                      audio_policy: JSON.stringify({
                        version: 1,
                        target: { version: 1, tier: "lossy", codec: "aac" },
                      }),
                    })
                    .execute();
                if (drift === "parent")
                  await trx.updateTable("works").set({ title: "Changed" }).execute();
              }
              return grant;
            }
          );
          const result = await f.put({
            assignment: reviewed.assignment,
            expectedRevision: reviewed.revision,
            expectedPolicyRevision: reviewed.policyRevision,
            expectedRootRevision: reviewed.rootRevision,
          });
          expect(result.statusCode, `${drift}: ${result.body}`).toBe(409);
          expect(grants).toBe(phase);
          expect((await readAudiobookDesiredAssignment(f.db, f.edition)).source).toBe("legacy");
          expect((await f.get(`?rootFolderId=${id}`)).json()).toEqual(reviewed);
        } finally {
          await f.close();
        }
      }
    }
  );

  it("preserves desired fields and rejects each stale CAS revision and malformed candidate", async () => {
    const f = await fixture(postgres);
    try {
      const target = encodeURIComponent(
        JSON.stringify({ version: 1, tier: "lossy", codec: "aac" })
      );
      const initial = (await f.get(`?audioTarget=${target}`)).json();
      const base = {
        assignment: initial.assignment,
        expectedRevision: initial.revision,
        expectedPolicyRevision: initial.policyRevision,
        expectedRootRevision: initial.rootRevision,
      };
      for (const body of [
        { ...base, expectedRevision: "b".repeat(64) },
        { ...base, expectedPolicyRevision: "b".repeat(64) },
        { ...base, expectedRootRevision: "b".repeat(64) },
        { ...base, assignment: { ...base.assignment, extra: true } },
        { ...base, extra: true },
      ]) {
        const rejected = await f.put(body);
        expect([400, 409]).toContain(rejected.statusCode);
      }
      expect(await readAudiobookDesiredAssignment(f.db, f.edition)).toMatchObject({
        source: "legacy",
      });
    } finally {
      await f.close();
    }
  });

  it("validates registered root domain, physical containment and symlink containment", async () => {
    const f = await fixture(postgres);
    try {
      const start = (await f.get()).json();
      const outside = path.join(f.dir, "outside");
      await mkdir(outside);
      const makeRoot = async (rootPath: string, domain = "audiobook") => {
        const id = randomUUID();
        await f.db
          .insertInto("root_folders")
          .values({ id, domain, path: rootPath, label: "Selected root", created_at: nowIso() })
          .execute();
        return id;
      };
      const inside = path.join(f.runtime.audiobookImports.libraryRoot, "Preferred");
      await mkdir(inside, { recursive: true });
      const id = await makeRoot(inside);
      const candidate = await f.get(`?rootFolderId=${id}`);
      expect(candidate.statusCode, candidate.body).toBe(200);
      expect(candidate.json().libraryRoot).toBe(inside);
      for (const badId of [
        await makeRoot(path.join(f.runtime.audiobookImports.libraryRoot, "Wrong"), "movie"),
        await makeRoot(outside),
      ]) {
        const response = await f.get(`?rootFolderId=${badId}`);
        expect(response.statusCode).toBe(409);
      }
      const link = path.join(f.runtime.audiobookImports.libraryRoot, "Escape");
      await symlink(outside, link, "junction");
      const linkId = await makeRoot(link);
      expect((await f.get(`?rootFolderId=${linkId}`)).statusCode).toBe(409);
      expect((await f.get("?audioTarget=%7B%22version%22%3A2%7D")).statusCode).toBe(400);
      expect(start.snapshot.source).toBe("legacy");
    } finally {
      await f.close();
    }
  });

  it("bounds root options before hydration and retains an explicitly selected later root", async () => {
    const f = await fixture(postgres);
    try {
      const ids: string[] = [];
      for (let index = 1; index <= 66; index++) {
        const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
        const rootPath = path.join(f.runtime.audiobookImports.libraryRoot, String(index));
        await mkdir(rootPath);
        await f.db
          .insertInto("root_folders")
          .values({
            id,
            domain: "audiobook",
            path: rootPath,
            label: `Root ${index}`,
            created_at: nowIso(),
          })
          .execute();
        ids.push(id);
      }
      await f.db
        .insertInto("root_folders")
        .values({
          id: "00000000-0000-4000-8000-000000000000",
          domain: "audiobook",
          path: "x".repeat(65536),
          label: "x".repeat(65536),
          created_at: nowIso(),
        })
        .execute();
      const initial = await f.get();
      expect(initial.statusCode, initial.body).toBe(200);
      expect(initial.json().rootOptionsTruncated).toBe(true);
      expect(initial.json().rootOptions).toHaveLength(63);
      const selected = await f.get(`?rootFolderId=${ids.at(-1)}`);
      expect(selected.statusCode, selected.body).toBe(200);
      expect(selected.json().rootOptionsTruncated).toBe(true);
      expect(selected.json().rootOptions).toHaveLength(64);
      expect(selected.json().rootOptions.some((row: { id: string }) => row.id === ids.at(-1))).toBe(
        true
      );
      expect((await f.get("?rootFolderId=00000000-0000-4000-8000-000000000000")).statusCode).toBe(
        409
      );
    } finally {
      await f.close();
    }
  });

  it("refuses populated no-op writes, missing Editions and revoked administrator access", async () => {
    const f = await fixture(postgres);
    try {
      const initial = (await f.get()).json();
      const writeInput = (value: typeof initial) => ({
        assignment: value.assignment,
        expectedRevision: value.revision,
        expectedPolicyRevision: value.policyRevision,
        expectedRootRevision: value.rootRevision,
      });
      const first = await f.put(writeInput(initial));
      expect(first.statusCode, first.body).toBe(200);
      await f.repo.createRepresentation({
        editionIdentityId: f.edition,
        kind: "single-file",
        source: "acquired",
      });
      const populated = (await f.get()).json();
      expect(populated.editable).toBe(false);
      expect((await f.put(writeInput(populated))).statusCode).toBe(409);
      expect((await readAudiobookDesiredAssignment(f.db, f.edition)).sequence).toBe(1);
      expect(
        (
          await f.app.inject({
            url: `/api/v1/audiobooks/${randomUUID()}/desired-assignment`,
            headers: { cookie: f.cookie },
          })
        ).statusCode
      ).toBe(404);
      await f.db.updateTable("users").set({ role: "user" }).execute();
      expect((await f.get()).statusCode).toBe(403);
      expect((await f.put(writeInput(populated))).statusCode).toBe(403);
    } finally {
      await f.close();
    }
  });

  it("rolls back if current authorization changes during the guarded write and refuses Observe", async () => {
    const f = await fixture(postgres);
    try {
      const target = encodeURIComponent(
        JSON.stringify({ version: 1, tier: "lossy", codec: "aac" })
      );
      const initial = (await f.get(`?audioTarget=${target}`)).json();
      const input = {
        assignment: {
          ...initial.assignment,
          audioTarget: { version: 1, tier: "lossy", codec: "aac" },
        },
        expectedRevision: initial.revision,
        expectedPolicyRevision: initial.policyRevision,
        expectedRootRevision: initial.rootRevision,
      };
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx) => {
        await trx
          .updateTable("app_settings")
          .set({ value: "1" })
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
        return mintTestCapability("DB_MUTATE", "audiobooks.edition.desired-assignment.edit");
      });
      const denied = await f.put(input);
      expect(denied.statusCode).toBe(403);
      expect(
        (
          await f.db
            .selectFrom("app_settings")
            .select("value")
            .where("key", "=", "runtime.denyAllSideEffects")
            .executeTakeFirst()
        )?.value
      ).toBe("0");
      expect((await f.get()).json().snapshot.source).toBe("legacy");

      vi.restoreAllMocks();
      await f.runtime.mode.setObserve(true);
      const observe = await f.put(input);
      expect(observe.statusCode).toBe(503);
      expect((await f.get()).json().snapshot.source).toBe("legacy");
    } finally {
      await f.close();
    }
  });
}

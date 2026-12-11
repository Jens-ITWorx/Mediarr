import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { nowIso, sql } from "@mediarr/database";
import type { IndexerClient, RawRelease } from "@mediarr/indexers";
import { createPostgresTestDb, createSqliteTestDb } from "@mediarr/database/testing";
import * as audioWriteAuthority from "./services/audioWriteAuthority.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { ensureDefaultPolicies, loadPolicyById } from "./services/policy.js";

const audioPolicy = {
  version: 1,
  target: { version: 1, tier: "lossy", codec: "aac" },
  sizeBytes: { max: 1_000_000_000 },
};

for (const postgres of [false, true]) {
  it
    .skipIf(postgres && !process.env["TEST_POSTGRES_URL"])
    .each(["missing", "foreign", "owned"] as const)(
    `admits M4B only with a locked canonical owned representation [${postgres ? "postgres" : "sqlite"}]: %s`,
    async (scope) => {
      const f = await fixture(undefined, postgres);
      try {
        const repo = new AudiobookRepository(f.db);
        const author = await repo.findOrCreateAuthor({ name: "M4B Admission Author" });
        const work = await repo.findOrCreateWork(author, { title: "M4B Admission Work" });
        const edition = await repo.createEdition({ workIdentityId: work });
        const otherWork = await repo.findOrCreateWork(author, { title: "Other M4B Work" });
        const other = await repo.createEdition({ workIdentityId: otherWork });
        const rep =
          scope === "missing"
            ? randomUUID()
            : await repo.createRepresentation({
                editionIdentityId: scope === "foreign" ? other : edition,
                kind: "multi-file",
                source: "acquired",
              });
        const endpoint = `/audiobooks/${edition}/representations/${rep}/m4b`;
        const response = await f.request("POST", endpoint, { recycleSources: false });
        expect(response.statusCode, response.body).toBe(scope === "owned" ? 202 : 404);
        const jobs = await f.db
          .selectFrom("jobs")
          .selectAll()
          .where("type", "=", "audiobooks.m4b")
          .execute();
        expect(jobs).toHaveLength(scope === "owned" ? 1 : 0);
        if (scope === "owned") {
          expect(jobs[0]).toMatchObject({
            resource_ref: `audiobook-edition:${edition}`,
            idempotency_key: `ab-m4b:${rep}`,
          });
          const repeated = await f.request("POST", endpoint, { recycleSources: false });
          expect(repeated.statusCode, repeated.body).toBe(202);
          expect(repeated.json().jobId).toBe(response.json().jobId);
        }
      } finally {
        await f.close();
      }
    }
  );

  it.skipIf(postgres && !process.env["TEST_POSTGRES_URL"]).each([1, 2])(
    `rolls back M4B admission when current actor authority is revoked [${postgres ? "postgres" : "sqlite"}] at grant %s`,
    async (at) => {
      const f = await fixture(undefined, postgres);
      try {
        const repo = new AudiobookRepository(f.db);
        const author = await repo.findOrCreateAuthor({ name: "M4B Actor Author" });
        const work = await repo.findOrCreateWork(author, { title: "M4B Actor Work" });
        const edition = await repo.createEdition({ workIdentityId: work });
        const rep = await repo.createRepresentation({
          editionIdentityId: edition,
          kind: "multi-file",
          source: "acquired",
        });
        const authorize = f.runtime.authorizeDatabaseMutation.bind(f.runtime);
        let grants = 0;
        vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(
          async (trx, operation) => {
            const grant = await authorize(trx, operation);
            if (operation === "audiobooks.m4b.enqueue" && ++grants === at)
              await trx.updateTable("users").set({ role: "user" }).execute();
            return grant;
          }
        );
        const response = await f.request(
          "POST",
          `/audiobooks/${edition}/representations/${rep}/m4b`,
          { recycleSources: false }
        );
        expect(response.statusCode, response.body).toBe(403);
        expect(grants).toBe(at);
        expect(
          await f.db.selectFrom("jobs").select("id").where("type", "=", "audiobooks.m4b").execute()
        ).toHaveLength(0);
      } finally {
        await f.close();
      }
    }
  );
}

it.each([false, true])(
  "holds profile assignment after queued import, legacy=%s",
  async (legacy) => {
    const f = await fixture();
    try {
      expect(
        (await f.put({ expectedUpdatedAt: (await f.get()).updatedAt, audioPolicy })).statusCode
      ).toBe(200);
      const repo = new AudiobookRepository(f.db);
      const author = await repo.findOrCreateAuthor({ name: "Queued Import Author" });
      const work = await repo.findOrCreateWork(author, { title: "Queued Import Work" });
      const edition = await repo.createEdition({ workIdentityId: work });
      const endpoint = `/audiobooks/${edition}/quality-policy`;
      const review = (await f.request("GET", `${endpoint}?profileId=${f.id}`)).json();
      const payload = { sourceFiles: [path.join(tmpdir(), "synthetic-queued-only.mp3")] };
      const queued = await f.request("POST", `/audiobooks/${edition}/import`, payload);
      expect(queued.statusCode, queued.body).toBe(202);
      const jobId = queued.json().jobId as string;
      if (legacy)
        await f.db
          .updateTable("jobs")
          .set({ resource_ref: null })
          .where("id", "=", jobId)
          .execute();
      const job = await f.db
        .selectFrom("jobs")
        .selectAll()
        .where("id", "=", jobId)
        .executeTakeFirstOrThrow();
      expect(job.resource_ref).toBe(legacy ? null : `audiobook-edition:${edition}`);
      if (!legacy) {
        const retried = await f.request("POST", `/audiobooks/${edition}/import`, payload);
        expect(retried.statusCode, retried.body).toBe(202);
        expect(retried.json().jobId).toBe(jobId);
        expect(
          await f.db
            .selectFrom("jobs")
            .select("id")
            .where("type", "=", "audiobooks.import")
            .execute()
        ).toHaveLength(1);
      }
      const before = await f.db
        .selectFrom("audiobook_editions")
        .selectAll()
        .where("identity_id", "=", edition)
        .executeTakeFirstOrThrow();
      const saved = await f.request("PUT", endpoint, {
        qualityProfileId: f.id,
        expectedRevision: review.revision,
        expectedPolicyRevision: review.policyRevision,
      });
      expect(saved.statusCode, saved.body).toBe(409);
      expect(
        await f.db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", edition)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
      expect((await f.request("GET", `${endpoint}?profileId=${f.id}`)).json()).toMatchObject({
        editable: false,
      });
    } finally {
      await f.close();
    }
  }
);

it.each([1, 2])(
  "rolls back import admission after administrator loss at grant %s",
  async (lostAt) => {
    const f = await fixture();
    try {
      const repo = new AudiobookRepository(f.db);
      const author = await repo.findOrCreateAuthor({ name: "Import Authority Author" });
      const work = await repo.findOrCreateWork(author, { title: "Import Authority Work" });
      const edition = await repo.createEdition({ workIdentityId: work });
      const authorize = f.runtime.authorizeDatabaseMutation.bind(f.runtime);
      let grants = 0;
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(
        async (trx, operation) => {
          const grant = await authorize(trx, operation);
          if (operation === "audiobooks.import.enqueue" && ++grants === lostAt)
            await trx.updateTable("users").set({ role: "user" }).execute();
          return grant;
        }
      );
      const queued = await f.request("POST", `/audiobooks/${edition}/import`, {
        sourceFiles: [path.join(tmpdir(), "synthetic-queued-only.mp3")],
      });
      expect(queued.statusCode, queued.body).toBe(403);
      expect(grants).toBe(lostAt);
      expect(
        await f.db.selectFrom("jobs").select("id").where("type", "=", "audiobooks.import").execute()
      ).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
);

it.each(["missing-policy", "observe", "contention"] as const)(
  "refuses import admission without current normal authority: %s",
  async (mode) => {
    const f = await fixture();
    try {
      const repo = new AudiobookRepository(f.db);
      const author = await repo.findOrCreateAuthor({ name: "Denied Import Author" });
      const work = await repo.findOrCreateWork(author, { title: "Denied Import Work" });
      const edition = await repo.createEdition({ workIdentityId: work });
      if (mode === "missing-policy")
        await f.db
          .deleteFrom("app_settings")
          .where("key", "=", "runtime.denyAllSideEffects")
          .execute();
      if (mode === "observe")
        expect((await f.request("PUT", "/operations/observe", { enabled: true })).statusCode).toBe(
          200
        );
      if (mode === "contention")
        vi.spyOn(f.runtime.engine, "enqueueInTransaction").mockRejectedValue(
          Object.assign(new Error("synthetic serialization conflict"), { code: "40001" })
        );
      const response = await f.request("POST", `/audiobooks/${edition}/import`, {
        sourceFiles: [path.join(tmpdir(), "synthetic-queued-only.mp3")],
      });
      expect(response.statusCode, response.body).toBe(
        mode === "contention" ? 409 : mode === "observe" ? 503 : 403
      );
      expect(
        await f.db.selectFrom("jobs").select("id").where("type", "=", "audiobooks.import").execute()
      ).toHaveLength(0);
    } finally {
      await f.close();
    }
  }
);

it("reviews and assigns an audio profile only to an untouched Edition with current profile and Edition revisions", async () => {
  const f = await fixture();
  try {
    expect(
      (await f.put({ expectedUpdatedAt: (await f.get()).updatedAt, audioPolicy })).statusCode
    ).toBe(200);
    const repo = new AudiobookRepository(f.db);
    const author = await repo.findOrCreateAuthor({ name: "Audio Policy Author" });
    const work = await repo.findOrCreateWork(author, { title: "Audio Policy Work" });
    const edition = await repo.createEdition({ workIdentityId: work });
    const futureRevision = new Date(Date.now() + 60_000).toISOString();
    await f.db
      .updateTable("audiobook_editions")
      .set({ updated_at: futureRevision })
      .where("identity_id", "=", edition)
      .execute();
    const originalEdition = await f.db
      .selectFrom("audiobook_editions")
      .selectAll()
      .where("identity_id", "=", edition)
      .executeTakeFirstOrThrow();
    const endpoint = `/audiobooks/${edition}/quality-policy`;
    const first = await f.request("GET", `${endpoint}?profileId=${f.id}`);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({
      qualityProfileId: f.id,
      currentQualityProfileId: null,
      editable: true,
      audioPolicy,
    });
    const payload = {
      qualityProfileId: f.id,
      expectedRevision: first.json().revision,
      expectedPolicyRevision: first.json().policyRevision,
    };
    const saved = await f.request("PUT", endpoint, payload);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(
      await f.db
        .selectFrom("audiobook_editions")
        .selectAll()
        .where("identity_id", "=", edition)
        .executeTakeFirstOrThrow()
    ).toEqual(originalEdition);
    expect(
      await f.db
        .selectFrom("audiobook_desired_assignments")
        .select(["quality_profile_id", "root_folder_id", "audio_target", "revision"])
        .where("edition_identity_id", "=", edition)
        .executeTakeFirstOrThrow()
    ).toEqual({
      quality_profile_id: f.id,
      root_folder_id: null,
      audio_target: null,
      revision: 1,
    });
    expect((await f.request("PUT", endpoint, payload)).statusCode).toBe(409);
    const review = await f.request("GET", `${endpoint}?profileId=${f.id}`);
    await f.db
      .updateTable("quality_profiles")
      .set({ min_format_score: 1 })
      .where("id", "=", f.id)
      .execute();
    expect(
      (
        await f.request("PUT", endpoint, {
          ...payload,
          expectedRevision: review.json().revision,
          expectedPolicyRevision: review.json().policyRevision,
        })
      ).statusCode
    ).toBe(409);
    await repo.createRepresentation({
      editionIdentityId: edition,
      kind: "single-file",
      source: "acquired",
    });
    const held = await f.request("PUT", endpoint, {
      ...payload,
      expectedRevision: review.json().revision,
      expectedPolicyRevision: review.json().policyRevision,
    });
    expect(held.statusCode, held.body).toBe(409);
    expect((await f.request("GET", `${endpoint}?profileId=${f.id}`)).json()).toMatchObject({
      editable: false,
    });
  } finally {
    await f.close();
  }
});

it.each([1, 2])(
  "rolls back profile assignment after current administrator authority is lost at grant %s",
  async (lostAt) => {
    const f = await fixture();
    try {
      expect(
        (await f.put({ expectedUpdatedAt: (await f.get()).updatedAt, audioPolicy })).statusCode
      ).toBe(200);
      const repo = new AudiobookRepository(f.db);
      const author = await repo.findOrCreateAuthor({ name: "Authority Author" });
      const work = await repo.findOrCreateWork(author, { title: "Authority Work" });
      const edition = await repo.createEdition({ workIdentityId: work });
      const endpoint = `/audiobooks/${edition}/quality-policy`;
      const review = (await f.request("GET", `${endpoint}?profileId=${f.id}`)).json();
      const before = await f.db
        .selectFrom("audiobook_editions")
        .selectAll()
        .where("identity_id", "=", edition)
        .executeTakeFirstOrThrow();
      const authorize = f.runtime.authorizeDatabaseMutation.bind(f.runtime);
      let grants = 0;
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(
        async (trx, operation) => {
          const result = await authorize(trx, operation);
          if (operation === "audiobooks.edition.quality-policy.edit" && ++grants === lostAt)
            await trx.updateTable("users").set({ role: "user" }).execute();
          return result;
        }
      );
      const saved = await f.request("PUT", endpoint, {
        qualityProfileId: f.id,
        expectedRevision: review.revision,
        expectedPolicyRevision: review.policyRevision,
      });
      expect(saved.statusCode, saved.body).toBe(403);
      expect(
        await f.db
          .selectFrom("audiobook_editions")
          .selectAll()
          .where("identity_id", "=", edition)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
    } finally {
      await f.close();
    }
  }
);

it.skipIf(!process.env["TEST_POSTGRES_URL"]).each([
  ["role", false],
  ["role", true],
  ["session", false],
  ["session", true],
  ["observe", false],
  ["observe", true],
] as const)("PostgreSQL post-snapshot %s revocation, fenced=%s", async (change, fenced) => {
  const f = await fixture(undefined, true);
  try {
    const repo = new AudiobookRepository(f.db);
    const author = await repo.findOrCreateAuthor({ name: "PG Authority Author" });
    const work = await repo.findOrCreateWork(author, { title: "PG Authority Work" });
    const edition = await repo.createEdition({ workIdentityId: work });
    const lock = audioWriteAuthority.lockAudioWriteAuthority;
    let revoked = false;
    vi.spyOn(audioWriteAuthority, "lockAudioWriteAuthority").mockImplementation(
      async (trx, actorId, token) => {
        if (!revoked) {
          revoked = true;
          // The route already owns its ISBN/Edition locks: this is a genuinely separate commit
          // after its repeatable-read snapshot, not an in-transaction test mutation.
          if (change === "role")
            await f.db
              .updateTable("users")
              .set({ role: "user" })
              .where("id", "=", actorId)
              .execute();
          else if (change === "session")
            await f.db.deleteFrom("sessions").where("user_id", "=", actorId).execute();
          else
            await f.db
              .updateTable("app_settings")
              .set({ value: "1" })
              .where("key", "=", "runtime.denyAllSideEffects")
              .execute();
        }
        if (fenced) await lock(trx, actorId, token);
      }
    );
    const response = await f.request("POST", `/audiobooks/${edition}/import`, {
      sourceFiles: [path.join(tmpdir(), "synthetic-pg-queued-only.mp3")],
    });
    expect(revoked).toBe(true);
    expect(response.statusCode, response.body).toBe(fenced ? 409 : 202);
    expect(
      await f.db.selectFrom("jobs").select("id").where("type", "=", "audiobooks.import").execute()
    ).toHaveLength(fenced ? 0 : 1);
  } finally {
    await f.close();
  }
});

it.skipIf(!process.env["TEST_POSTGRES_URL"]).each(["import", "assignment"] as const)(
  "PostgreSQL serializes competing import and profile admission, first=%s",
  async (first) => {
    const f = await fixture(undefined, true);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const requests: Promise<unknown>[] = [];
    try {
      expect(
        (await f.put({ expectedUpdatedAt: (await f.get()).updatedAt, audioPolicy })).statusCode
      ).toBe(200);
      const repo = new AudiobookRepository(f.db);
      const author = await repo.findOrCreateAuthor({ name: "PG Serialized Author" });
      const work = await repo.findOrCreateWork(author, { title: "PG Serialized Work" });
      const edition = await repo.createEdition({ workIdentityId: work });
      const originalEdition = await f.db
        .selectFrom("audiobook_editions")
        .selectAll()
        .where("identity_id", "=", edition)
        .executeTakeFirstOrThrow();
      const endpoint = `/audiobooks/${edition}/quality-policy`;
      const review = (await f.request("GET", `${endpoint}?profileId=${f.id}`)).json();
      const importRequest = () =>
        f.request("POST", `/audiobooks/${edition}/import`, {
          sourceFiles: [path.join(tmpdir(), "synthetic-pg-serialized.mp3")],
        });
      const assignRequest = () =>
        f.request("PUT", endpoint, {
          qualityProfileId: f.id,
          expectedRevision: review.revision,
          expectedPolicyRevision: review.policyRevision,
        });
      const authorize = f.runtime.authorizeDatabaseMutation.bind(f.runtime);
      let reached = () => {};
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      let paused = false;
      const operation =
        first === "import" ? "audiobooks.import.enqueue" : "audiobooks.edition.quality-policy.edit";
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, name) => {
        const result = await authorize(trx, name);
        if (name === operation && !paused) {
          paused = true;
          reached();
          await gate;
        }
        return result;
      });
      const leading = Promise.resolve(first === "import" ? importRequest() : assignRequest());
      requests.push(leading);
      await Promise.race([
        entered,
        leading.then((response) => {
          throw new Error(
            `Leading request ended before its authority barrier: ${response.statusCode}`
          );
        }),
      ]);
      const following = Promise.resolve(first === "import" ? assignRequest() : importRequest());
      requests.push(following);
      await expect
        .poll(
          async () => {
            const result = await sql<{ blocked: boolean }>`select exists (
          select 1 from pg_stat_activity where datname = current_database()
          and wait_event_type = 'Lock' and query like '%book_isbn_write_guard%'
        ) as blocked`.execute(f.db);
            return result.rows[0]?.blocked;
          },
          { timeout: 5000 }
        )
        .toBe(true);
      release();
      const [a, b] = await Promise.all([leading, following]);
      expect(a.statusCode, a.body).toBe(first === "import" ? 202 : 200);
      expect(b.statusCode, b.body).toBe(409);
      if (first === "assignment") {
        const retried = await importRequest();
        expect(retried.statusCode, retried.body).toBe(202);
        expect(
          await f.db
            .selectFrom("audiobook_editions")
            .selectAll()
            .where("identity_id", "=", edition)
            .executeTakeFirstOrThrow()
        ).toEqual(originalEdition);
        expect(
          (
            await f.db
              .selectFrom("audiobook_desired_assignments")
              .select("quality_profile_id")
              .where("edition_identity_id", "=", edition)
              .executeTakeFirstOrThrow()
          ).quality_profile_id
        ).toBe(f.id);
      }
      expect(
        await f.db.selectFrom("jobs").select("id").where("type", "=", "audiobooks.import").execute()
      ).toHaveLength(1);
    } finally {
      release();
      await Promise.allSettled(requests);
      await f.close();
    }
  }
);

async function fixture(testIndexerClient?: IndexerClient, postgres = false) {
  const ctx = postgres ? await createPostgresTestDb() : await createSqliteTestDb();
  if (!ctx) throw new Error("PostgreSQL test context is unavailable");
  const db = ctx.handle.db;
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(parent, "mediarr-audio-profile-policy-"));
  const runtime = createRuntime(db, {
    dataDir: dir,
    ...(testIndexerClient ? { testIndexerClient } : {}),
  });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "fatal" }),
    dbHandle: ctx.handle,
    runtime,
    webDistDir: path.join(dir, "none"),
  });
  await app.ready();
  await ensureDefaultPolicies(db);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "synthetic-audio-profile-policy" },
  });
  expect(setup.statusCode, setup.body).toBe(200);
  const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  const request = (method: "GET" | "POST" | "PUT", url: string, payload?: object) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { cookie },
      ...(payload ? { payload } : {}),
    });
  const normal = await request("PUT", "/operations/observe", { enabled: false });
  expect(normal.statusCode, normal.body).toBe(200);
  const source = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
  const clone = await request("POST", "/policy/profiles", {
    name: "Audiobook original",
    cloneFrom: source.id,
    expectedUpdatedAt: source.updated_at,
  });
  expect(clone.statusCode, clone.body).toBe(201);
  const id = clone.json().id as string;
  const get = async () => {
    const response = await request("GET", "/policy/profiles");
    expect(response.statusCode, response.body).toBe(200);
    return response.json().profiles.find((profile: { id: string }) => profile.id === id);
  };
  const put = (payload: object) => request("PUT", `/policy/profiles/${id}`, payload);
  const snapshot = async () => ({
    profiles: await db.selectFrom("quality_profiles").selectAll().orderBy("id").execute(),
    events: await db.selectFrom("events").selectAll().orderBy("id").execute(),
  });
  return {
    db,
    runtime,
    source,
    id,
    request,
    get,
    put,
    snapshot,
    async close() {
      vi.restoreAllMocks();
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (
        path.dirname(dir) !== parent ||
        !path.basename(dir).startsWith("mediarr-audio-profile-policy-")
      )
        throw new Error("Unsafe audio profile cleanup");
      await rm(dir, { recursive: true, force: true });
    },
  };
}

it.each([
  "current",
  "corrupt-default",
  "policy-changed",
  "identity-changed",
  "session-revoked",
] as const)(
  "uses the assigned Audio policy in real manual search and refuses stale authority: %s",
  async (mode) => {
    let change: () => Promise<void> = async () => {};
    let searches = 0;
    const scripted: IndexerClient = {
      async fetchCapabilities() {
        return {
          search: { available: true, params: ["q"] },
          movieSearch: { available: false, params: [] },
          tvSearch: { available: false, params: [] },
          musicSearch: { available: false, params: [] },
          bookSearch: { available: false, params: [] },
          categories: [],
        };
      },
      async search() {
        searches++;
        await change();
        return ["AAC", "MP3"].map((codec, index): RawRelease => ({
          indexerId: "audio-policy-indexer",
          indexerName: "Audio Policy Indexer",
          title: `Search Author - Search Work ${codec}`,
          guid: String(index),
          downloadUrl: null,
          magnetUrl: null,
          infohash: null,
          sizeBytes: 123456,
          publishDate: nowIso(),
          seeders: 20,
          leechers: 0,
          categories: [],
          flags: [],
          protocol: "torrent",
        }));
      },
    };
    const f = await fixture(scripted);
    try {
      expect(
        (await f.put({ expectedUpdatedAt: (await f.get()).updatedAt, audioPolicy })).statusCode
      ).toBe(200);
      const repo = new AudiobookRepository(f.db);
      const author = await repo.findOrCreateAuthor({ name: "Search Author" });
      const work = await repo.findOrCreateWork(author, { title: "Search Work" });
      const edition = await repo.createEdition({ workIdentityId: work, qualityProfileId: f.id });
      const ref = `audiobook-edition:${edition}`;
      await f.db
        .insertInto("indexers")
        .values({
          id: "audio-policy-indexer",
          name: "Audio Policy Indexer",
          protocol: "torznab",
          enabled: 1,
          priority: 0,
          url: "https://audio-policy.invalid",
          api_key: null,
          categories: "[]",
          definition_id: null,
          settings: "{}",
          request_delay_ms: null,
          rate_limit_per_hour: null,
          query_limit_per_day: null,
          grab_limit_per_day: null,
          minimum_seeders: null,
          seed_ratio: null,
          seed_time_minutes: null,
          pack_seed_time_minutes: null,
          proxy: null,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .execute();
      change = async () => {
        if (mode === "policy-changed")
          await f.db
            .updateTable("quality_profiles")
            .set({ min_format_score: 3 })
            .where("id", "=", f.id)
            .execute();
        if (mode === "identity-changed")
          await f.db
            .updateTable("works")
            .set({ title: "Changed Work" })
            .where("identity_id", "=", work)
            .execute();
        if (mode === "session-revoked") await f.db.deleteFrom("sessions").execute();
      };
      if (mode === "corrupt-default")
        await f.db
          .updateTable("quality_profiles")
          .set({ items: "broken-default-json" })
          .where("id", "=", f.source.id)
          .execute();
      const response = await f.request(
        "GET",
        `/search/interactive/stream?resourceRef=${encodeURIComponent(ref)}&fresh=true`
      );
      expect(response.statusCode, response.body).toBe(200);
      expect(searches).toBe(1);
      const snapshots = await f.db
        .selectFrom("decision_snapshots")
        .selectAll()
        .where("resource_ref", "=", ref)
        .execute();
      if (mode === "current" || mode === "corrupt-default") {
        expect(response.body).toContain("event: evaluated");
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]!.profile_id).toBe(f.id);
        const candidates = JSON.parse(snapshots[0]!.candidates);
        expect(candidates.find((c: { title: string }) => c.title.endsWith("AAC"))).toMatchObject({
          accepted: true,
        });
        expect(candidates.find((c: { title: string }) => c.title.endsWith("MP3"))).toMatchObject({
          accepted: false,
        });
        const grab = await f.request("POST", "/search/acquire-candidate", {
          resourceRef: ref,
          groupKey: candidates[0].groupKey,
          attemptId: snapshots[0]!.search_attempt_id,
        });
        expect(grab.statusCode, grab.body).toBe(409);
        expect(await f.db.selectFrom("grabs").selectAll().execute()).toEqual([]);
      } else {
        expect(response.body).toContain("event: failed");
        expect(snapshots).toEqual([]);
      }
    } finally {
      await f.close();
    }
  }
);

it("edits and clones audio policy while preserving the donor profile and legacy video policy shape", async () => {
  const f = await fixture();
  try {
    const initial = await f.get();
    expect(initial.audioPolicy).toBeNull();
    const videoBefore = await loadPolicyById(f.db, f.id);
    expect(Object.hasOwn(videoBefore, "audioPolicy")).toBe(false);
    const saved = await f.put({ expectedUpdatedAt: initial.updatedAt, audioPolicy });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await f.get()).audioPolicy).toEqual(audioPolicy);
    expect(saved.json().impact).toMatchObject({
      before: { audioPolicy: null },
      proposed: { audioPolicy },
    });
    expect(await loadPolicyById(f.db, f.id)).toEqual(videoBefore);
    expect(
      await f.db
        .selectFrom("quality_profiles")
        .selectAll()
        .where("id", "=", f.source.id)
        .executeTakeFirstOrThrow()
    ).toEqual(f.source);
    const copied = await f.request("POST", "/policy/profiles", {
      name: "Audiobook copy",
      cloneFrom: f.id,
      expectedUpdatedAt: saved.json().updatedAt,
    });
    expect(copied.statusCode, copied.body).toBe(201);
    expect(
      JSON.parse(
        (
          await f.db
            .selectFrom("quality_profiles")
            .select("audio_policy")
            .where("id", "=", copied.json().id)
            .executeTakeFirstOrThrow()
        ).audio_policy!
      )
    ).toEqual(audioPolicy);
  } finally {
    await f.close();
  }
});

it("preserves omitted audio policy, requires current CAS for edits and explicit clear, and distinguishes invalid stored data", async () => {
  const f = await fixture();
  try {
    const initial = await f.get();
    const missing = await f.put({ audioPolicy });
    expect(missing.statusCode, missing.body).toBe(400);
    const saved = await f.put({ expectedUpdatedAt: initial.updatedAt, audioPolicy });
    expect(saved.statusCode, saved.body).toBe(200);
    const before = await f.snapshot();
    const stale = await f.put({ expectedUpdatedAt: initial.updatedAt, audioPolicy: null });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(await f.snapshot()).toEqual(before);
    const renamed = await f.put({
      expectedUpdatedAt: saved.json().updatedAt,
      name: "Renamed audio profile",
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((await f.get()).audioPolicy).toEqual(audioPolicy);
    const cleared = await f.put({ expectedUpdatedAt: renamed.json().updatedAt, audioPolicy: null });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect((await f.get()).audioPolicy).toBeNull();
    await f.db
      .updateTable("quality_profiles")
      .set({ audio_policy: '{"version":999}' })
      .where("id", "=", f.id)
      .execute();
    const invalid = await f.get();
    expect(invalid).toMatchObject({ audioPolicy: null, audioPolicyInvalid: true });
    const snapshot = await f.snapshot();
    const clone = await f.request("POST", "/policy/profiles", {
      name: "Invalid source copy",
      cloneFrom: f.id,
      expectedUpdatedAt: invalid.updatedAt,
    });
    expect(clone.statusCode, clone.body).toBe(409);
    expect(await f.snapshot()).toEqual(snapshot);
  } finally {
    await f.close();
  }
});

it("rejects invalid and ambiguous audio policies before changing profile or audit rows", async () => {
  const f = await fixture();
  try {
    const initial = await f.get();
    const before = await f.snapshot();
    for (const invalid of [
      false,
      [],
      {},
      { version: 2, target: audioPolicy.target },
      { version: 1, target: { version: 1, tier: "lossless", codec: "aac" } },
      { version: 1, target: { version: 1, tier: "lossy", codec: "m4b" } },
      { ...audioPolicy, sizeBytes: {} },
      { ...audioPolicy, sizeBytes: { min: 10, max: 5 } },
      { ...audioPolicy, extra: "not a policy field" },
      { ...audioPolicy, target: { ...audioPolicy.target, extra: "unknown" } },
    ]) {
      const response = await f.put({ expectedUpdatedAt: initial.updatedAt, audioPolicy: invalid });
      expect(response.statusCode, response.body).toBe(400);
      expect(await f.snapshot()).toEqual(before);
    }
  } finally {
    await f.close();
  }
});

it("plans and persists an explicitly Audiobook-scoped custom format through the existing Studio", async () => {
  const f = await fixture();
  try {
    const current = await f.request("GET", "/policy/formats");
    expect(current.statusCode, current.body).toBe(200);
    const formats = [
      {
        name: "Audiobook preference",
        spec: { conditions: [{ type: "title", patterns: ["Preferred"] }] },
        mediaDomains: ["audiobook"],
      },
    ];
    const plan = await f.request("POST", "/policy/formats/plan", { formats });
    expect(plan.statusCode, plan.body).toBe(200);
    const applied = await f.request("POST", "/policy/formats/apply", {
      formats,
      expectedVersion: current.json().version,
    });
    expect(applied.statusCode, applied.body).toBe(200);
    const stored = await f.request("GET", "/policy/formats");
    expect(stored.json().formats).toEqual([
      expect.objectContaining({ name: "Audiobook preference", mediaDomains: ["audiobook"] }),
    ]);
  } finally {
    await f.close();
  }
});

for (const grant of [1, 2])
  it(`rechecks an existing audio profile when audioPolicy is omitted at grant ${grant}`, async () => {
    const f = await fixture();
    try {
      const initial = await f.get();
      const saved = await f.put({ expectedUpdatedAt: initial.updatedAt, audioPolicy });
      expect(saved.statusCode, saved.body).toBe(200);
      const before = await f.snapshot();
      const authorize = f.runtime.authorizeDatabaseMutation;
      let calls = 0;
      vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, effect) => {
        const capability = await authorize(trx, effect);
        if (++calls === grant) await trx.updateTable("users").set({ role: "user" }).execute();
        return capability;
      });
      const response = await f.put({
        expectedUpdatedAt: saved.json().updatedAt,
        minFormatScore: 10,
      });
      expect(response.statusCode, response.body).toBe(403);
      expect(calls).toBe(grant);
      expect(await f.snapshot()).toEqual(before);
    } finally {
      await f.close();
    }
  });

for (const operation of ["create", "update"] as const)
  for (const grant of [1, 2])
    it(`rolls back ${operation} audio policy after administrator loss at grant ${grant}`, async () => {
      const f = await fixture();
      try {
        const initial = await f.get();
        const before = await f.snapshot();
        const authorize = f.runtime.authorizeDatabaseMutation;
        let calls = 0;
        vi.spyOn(f.runtime, "authorizeDatabaseMutation").mockImplementation(async (trx, effect) => {
          const capability = await authorize(trx, effect);
          if (++calls === grant) await trx.updateTable("users").set({ role: "user" }).execute();
          return capability;
        });
        const response =
          operation === "create"
            ? await f.request("POST", "/policy/profiles", { name: "Must not survive", audioPolicy })
            : await f.put({ expectedUpdatedAt: initial.updatedAt, audioPolicy });
        expect(response.statusCode, response.body).toBe(403);
        expect(calls).toBe(grant);
        expect(await f.snapshot()).toEqual(before);
      } finally {
        await f.close();
      }
    });

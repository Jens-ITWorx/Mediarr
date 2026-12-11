import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { type DelugeAdapter, domainCategoryKey } from "@mediarr/download-clients";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { isExempt } from "./plugins/effectGuard.js";

const dialects = await testDialects();

type RetirementPreview = {
  clientId: string;
  name: string;
  kind: string;
  enabled: boolean;
  revision: string;
  canDisable: boolean;
  blockReason: string | null;
};

describe.each(dialects)("unused download-client retirement [$name]", ({ create, name }) => {
  async function fixture() {
    const ctx = await create();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-download-client-retirement-"));
    const db = ctx.handle.db;
    const runtime = createRuntime(db, { dataDir: dir, masterKey: "dedicated-deluge-test-master-key-only" });
    const app = await buildApp({
      config: loadConfig({
        MEDIARR_ENV: "test",
        MEDIARR_DATA_DIR: dir,
        MEDIARR_LOG_LEVEL: "error",
        MEDIARR_DOWNLOAD_ROOTS_JSON: JSON.stringify([dir]),
        MEDIARR_ALLOW_PRIVATE_HOSTS: "isolated-deluge.invalid",
      }),
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-dist"),
    });
    try {
      await app.ready();
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      expect(setup.statusCode, setup.body).toBe(200);
      const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
      const id = randomUUID();
      const now = nowIso();
      const client = {
        id,
        name: "Synthetic retireable Deluge",
        kind: "deluge",
        enabled: 1,
        priority: 3,
        host: "retirement-fixture.invalid",
        port: 8112,
        use_ssl: 1,
        url_base: "/rpc",
        username: "retirement-user-secret",
        password: "retirement-password-secret",
        api_key: "retirement-api-key-secret",
        category: "synthetic",
        settings: JSON.stringify({ pathMappings: [{ from: "/remote", to: "/local" }] }),
        created_at: now,
        updated_at: now,
      };
      await db.insertInto("download_clients").values(client).execute();
      await runtime.mode.setObserve(true);
      const url = `/api/v1/download-clients/${id}/disable-unused`;
      const get = (auth = cookie) => app.inject({ method: "GET", url, headers: { cookie: auth } });
      const post = (payload: object, auth = cookie) =>
        app.inject({ method: "POST", url, headers: { cookie: auth }, payload });
      return { app, cookie, ctx, db, dir, id, client, runtime, get, post, name, url };
    } catch (error) {
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  async function preview(f: Awaited<ReturnType<typeof fixture>>) {
    const response = await f.get();
    expect(response.statusCode, response.body).toBe(200);
    return response.json<RetirementPreview>();
  }

  async function setTakeover(f: Awaited<ReturnType<typeof fixture>>, mode: string) {
    const now = nowIso();
    await f.db
      .insertInto("app_settings")
      .values({
        key: "migration.takeover.state",
        value: JSON.stringify({ mode, version: 1, updatedAt: now, reportId: null }),
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.column("key").doUpdateSet({
          value: JSON.stringify({ mode, version: 1, updatedAt: now, reportId: null }),
          updated_at: now,
        })
      )
      .execute();
  }

  async function clearTakeover(f: Awaited<ReturnType<typeof fixture>>) {
    await f.db.deleteFrom("app_settings").where("key", "=", "migration.takeover.state").execute();
  }

  async function setDenyAll(f: Awaited<ReturnType<typeof fixture>>, enabled: boolean) {
    await f.db
      .updateTable("app_settings")
      .set({ value: enabled ? "1" : "0" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
  }

  async function readClient(f: Awaited<ReturnType<typeof fixture>>) {
    return f.db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", f.id)
      .executeTakeFirstOrThrow();
  }

  it("registers the verified empty Deluge in Observe and retains the legacy registration", async () => {
    const f = await fixture();
    const directory = path.join(f.dir, "dedicated");
    mkdirSync(directory);
    const adapter = f.runtime.clientRegistry.get("deluge") as DelugeAdapter;
    const verify = vi.spyOn(adapter, "readReplacementReadiness").mockResolvedValue({
      directory,
      labels: ["movies", "tv-shows", "music"],
      jobCount: 1,
    });
    try {
      const retirement = await preview(f);
      const url = `/api/v1/download-clients/${f.id}/prepare-deluge-replacement`;
      const payload = {
        expectedRevision: retirement.revision, host: "isolated-deluge.invalid", port: 8112,
        password: " fixture-password-kept-private ", directory,
      };
      const post = (body = payload) => f.app.inject({ method: "POST", url, headers: { cookie: f.cookie }, payload: body });
      expect((await post({ ...payload, host: f.client.host })).statusCode).toBe(409);
      expect((await post({ ...payload, host: "unapproved-deluge.invalid" })).statusCode).toBe(409);
      expect((await post({ ...payload, directory: f.dir })).statusCode).toBe(409);
      expect(verify).not.toHaveBeenCalled();
      expect((await post()).statusCode).toBe(409);
      verify.mockResolvedValueOnce({ directory, labels: ["movies", "tv-shows"], jobCount: 0 });
      expect((await post()).statusCode).toBe(409);
      verify.mockResolvedValueOnce({ directory, labels: ["movies", "tv-shows", "Music"], jobCount: 0 });
      expect((await post()).statusCode).toBe(409);
      verify.mockResolvedValueOnce({ directory, labels: ["movies", "tv-shows", "music"], jobCount: 0 });
      const response = await post();
      expect(response.statusCode, response.body).toBe(201);
      expect(response.body).not.toContain(payload.password);
      const { id } = response.json<{ id: string }>();
      const replacement = await f.db.selectFrom("download_clients").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      expect(replacement).toMatchObject({ host: payload.host, enabled: 1, priority: f.client.priority });
      expect(replacement.password).not.toEqual(payload.password);
      expect(f.runtime.secretBox?.decrypt(replacement.password!)).toBe(payload.password);
      expect(JSON.parse(replacement.settings).pathMappings).toEqual([{ remotePrefix: directory, localPrefix: directory }]);
      const categories = await f.db.selectFrom("app_settings").select("value").where("key", "=", domainCategoryKey(id)).executeTakeFirstOrThrow();
      expect(JSON.parse(categories.value)).toEqual({ movie: "movies", series: "tv-shows", music: "music" });
      expect((await readClient(f)).enabled).toBe(1);
      expect((await post()).statusCode).toBe(409);
    } finally {
      verify.mockRestore();
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("prepares only verified Deluge identity paths in Observe", async () => {
    const f = await fixture();
    const adapter = f.runtime.clientRegistry.get("deluge");
    const read = vi.spyOn(adapter, "getJobs").mockResolvedValue([{
      externalId: "fixture", name: "Fixture", state: "completed", progress: 1,
      sizeBytes: 1, uploadedBytes: 0, ratio: 0, seedingTimeSeconds: 0, etaSeconds: 0,
      category: null, savePath: f.dir, contentPath: null, seeding: true, errorMessage: null,
    }]);
    try {
      const url = `/api/v1/download-clients/${f.id}/prepare-path-mappings`;
      const post = () => f.app.inject({ method: "POST", url, headers: { cookie: f.cookie } });
      expect((await post()).statusCode).toBe(409);
      expect(read).not.toHaveBeenCalled();
      await f.db.updateTable("download_clients").set({ settings: '{"label":"retain"}' })
        .where("id", "=", f.id).execute();
      const apply = await post();
      expect(apply.statusCode, apply.body).toBe(200);
      expect(apply.json()).toMatchObject({ changed: true, jobsInspected: 1 });
      expect(read.mock.calls[0]?.[0].category).toBeNull();
      const saved = await readClient(f);
      expect(JSON.parse(saved.settings)).toEqual({
        label: "retain",
        pathMappings: [{ remotePrefix: f.dir, localPrefix: f.dir }],
      });
      expect(saved.password).toBe(f.client.password);
      expect((await post()).json()).toMatchObject({ changed: false });
      await setTakeover(f, "partial");
      expect((await post()).statusCode).toBe(503);
    } finally {
      read.mockRestore();
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("stages only fixed labels for enabled Deluge clients in Observe", async () => {
    const f = await fixture();
    try {
      const put = (categories: Record<string, string | null>, cookie = f.cookie, clientId = f.id) =>
        f.app.inject({
          method: "PUT", url: `/api/v1/download-clients/${clientId}/domain-categories`,
          headers: { cookie }, payload: { categories },
        });
      const video = { movie: "movies", series: "tv-shows" };
      const approved = { ...video, music: "music" };
      const qbit = randomUUID();
      const disabled = randomUUID();
      await f.db.insertInto("download_clients").values([
        { ...f.client, id: qbit, kind: "qbittorrent", name: "Synthetic qBittorrent" },
        { ...f.client, id: disabled, enabled: 0, name: "Disabled synthetic Deluge" },
      ]).execute();
      expect((await put(approved, "")).statusCode).toBe(401);
      expect((await put({ ...approved, book: "books" })).statusCode).toBe(503);
      expect((await put({ movie: "radarr" })).statusCode).toBe(503);
      for (const music of ["Music", "music-library", "tv-shows", "", null]) {
        expect((await put({ music })).statusCode).toBe(503);
      }
      expect((await put({ music: "music" }, f.cookie, qbit)).statusCode).toBe(503);
      expect((await put({ music: "music" }, f.cookie, disabled)).statusCode).toBe(503);
      const old = await put(video);
      expect(old.statusCode, old.body).toBe(200);
      expect(old.json()).toEqual({ categories: video });

      const saved = await put({ music: "music" });
      expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json()).toEqual({ categories: approved });
      const matrix = await f.app.inject({
        method: "GET", url: "/api/v1/download-clients/domain-categories", headers: { cookie: f.cookie },
      });
      expect(matrix.statusCode, matrix.body).toBe(200);
      expect(matrix.json().clients).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: f.id, categories: approved }),
        expect.objectContaining({ id: qbit, categories: {} }),
        expect.objectContaining({ id: disabled, categories: {} }),
      ]));
      const events = await f.db.selectFrom("events").select("payload")
        .where("type", "=", "download_client.video_labels.prepared").execute();
      expect(events.map(({ payload }) => JSON.parse(payload))).toEqual(expect.arrayContaining([
        { clientId: f.id, categories: video },
        { clientId: f.id, categories: { music: "music" } },
      ]));
      expect(events).toHaveLength(2);
      expect(await readClient(f)).toEqual(f.client);
      await setTakeover(f, "partial");
      expect((await put({ music: "music" })).statusCode).toBe(503);
      expect((await f.db.selectFrom("app_settings").select("value")
        .where("key", "=", domainCategoryKey(f.id)).executeTakeFirst())?.value)
        .toBe(JSON.stringify(approved));
    } finally {
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
    }
  });

  async function addGrab(
    f: Awaited<ReturnType<typeof fixture>>,
    status: "failed" | "abandoned" | "imported" | "completed"
  ) {
    const id = randomUUID();
    const now = nowIso();
    await f.db
      .insertInto("grabs")
      .values({
        id,
        release_title: "Synthetic retirement grab history",
        resource_ref: null,
        indexer_id: null,
        download_client_id: f.id,
        external_client_job_id: null,
        status,
        grabbed_at: now,
        completed_at: null,
        import_plan_id: null,
        correlation_id: randomUUID(),
        stall_strikes: null,
        last_progress: null,
        last_progress_at: null,
        failure_reason: null,
        output_path: null,
        representation_slot: null,
        representation_slot_id: null,
        representation_slot_key: null,
        idempotency_key: null,
      })
      .execute();
    return id;
  }

  async function addPhysicalFile(f: Awaited<ReturnType<typeof fixture>>) {
    const id = randomUUID();
    const now = nowIso();
    await f.db
      .insertInto("physical_files")
      .values({
        id,
        device_id: `fixture-${id}`,
        inode: `fixture-${id}`,
        size_bytes: 1,
        link_count: 1,
        sample_hash: null,
        first_seen_at: now,
        last_seen_at: now,
      })
      .execute();
    return id;
  }

  async function expectBlocked(f: Awaited<ReturnType<typeof fixture>>, reason: string) {
    const body = await preview(f);
    expect(body.canDisable).toBe(false);
    expect(body.blockReason).toBe(reason);
  }

  it("returns an exact credential-free retirement eligibility snapshot to an admin", async () => {
    const f = await fixture();
    try {
      const response = await f.app.inject({
        method: "GET",
        url: `/api/v1/download-clients/${f.id}/disable-unused`,
        headers: { cookie: f.cookie },
      });
      expect(response.statusCode, response.body).toBe(200);
      const body = response.json();
      expect(Object.keys(body).sort()).toEqual(
        ["clientId", "name", "kind", "enabled", "revision", "canDisable", "blockReason"].sort()
      );
      expect(body).toEqual({
        clientId: f.id,
        name: f.client.name,
        kind: "deluge",
        enabled: true,
        revision: expect.stringMatching(/^[0-9a-f]{64}$/),
        canDisable: true,
        blockReason: null,
      });
      for (const secret of [
        f.client.username,
        f.client.password,
        f.client.api_key,
        f.client.host,
        f.client.settings,
      ])
        expect(response.body).not.toContain(secret);
    } finally {
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("binds stale writes to every persisted client field without exposing credentials", async () => {
    const f = await fixture();
    try {
      const mutations: Array<{
        field: string;
        apply: () => Promise<void>;
        restore: () => Promise<void>;
      }> = [
        {
          field: "name",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ name: "Renamed fixture" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ name: f.client.name })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "kind",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ kind: "transmission" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ kind: f.client.kind })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "enabled",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ enabled: 0 })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ enabled: f.client.enabled })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "priority",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ priority: f.client.priority + 1 })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ priority: f.client.priority })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "host",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ host: "changed.fixture.invalid" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ host: f.client.host })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "port",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ port: f.client.port + 1 })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ port: f.client.port })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "use_ssl",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ use_ssl: 0 })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ use_ssl: f.client.use_ssl })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "url_base",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ url_base: "/changed" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ url_base: f.client.url_base })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "username",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ username: "changed-user-secret" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ username: f.client.username })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "password",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ password: "changed-password-secret" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ password: f.client.password })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "api_key",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ api_key: "changed-api-key-secret" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ api_key: f.client.api_key })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "category",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ category: "changed-category" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ category: f.client.category })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "settings",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ settings: '{"different":true}' })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ settings: f.client.settings })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "created_at",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ created_at: "2020-01-01T00:00:00.000Z" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ created_at: f.client.created_at })
              .where("id", "=", f.id)
              .execute();
          },
        },
        {
          field: "updated_at",
          apply: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ updated_at: "2020-01-01T00:00:00.000Z" })
              .where("id", "=", f.id)
              .execute();
          },
          restore: async () => {
            await f.db
              .updateTable("download_clients")
              .set({ updated_at: f.client.updated_at })
              .where("id", "=", f.id)
              .execute();
          },
        },
      ];

      for (const mutation of mutations) {
        const before = await preview(f);
        await mutation.apply();
        const changed = await preview(f);
        expect(changed.revision, `${mutation.field} participates in the opaque revision`).not.toBe(
          before.revision
        );
        const rowBeforeStalePost = await readClient(f);
        expect(
          (await f.post({ expectedRevision: before.revision })).statusCode,
          `stale ${mutation.field} snapshot is rejected`
        ).toBe(409);
        expect(await readClient(f)).toEqual(rowBeforeStalePost);
        await mutation.restore();
      }
    } finally {
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("blocks live references and running work but ignores terminal grab history", async () => {
    const f = await fixture();
    try {
      for (const status of ["failed", "abandoned", "imported"] as const) await addGrab(f, status);
      expect((await preview(f)).canDisable).toBe(true);

      const jobId = randomUUID();
      const now = nowIso();
      await f.db
        .insertInto("jobs")
        .values({
          id: jobId,
          type: "synthetic.retirement.running",
          status: "running",
          priority: 0,
          resource_ref: null,
          payload: JSON.stringify({ clientId: f.id }),
          idempotency_key: null,
          attempt: 1,
          max_attempts: 1,
          backoff_base_ms: 5_000,
          run_at: now,
          timeout_ms: null,
          queued_at: now,
          started_at: now,
          finished_at: null,
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
          heartbeat_at: now,
          worker_id: "retirement-fixture-worker",
          cancel_requested: 0,
          parent_job_id: null,
          progress_current: null,
          progress_total: null,
          progress_unit: null,
          phase: null,
          result: null,
          error: null,
          correlation_id: randomUUID(),
          workload: "fixture",
          waiting_reason: null,
          execution_generation: 1,
        })
        .execute();
      await expectBlocked(f, "running_jobs");
      const runningRevision = (await preview(f)).revision;
      expect((await f.post({ expectedRevision: runningRevision })).statusCode).toBe(409);
      await f.db.deleteFrom("jobs").where("id", "=", jobId).execute();

      const completedGrab = await addGrab(f, "completed");
      await expectBlocked(f, "active_grabs");
      expect((await f.post({ expectedRevision: (await preview(f)).revision })).statusCode).toBe(
        409
      );
      await f.db
        .updateTable("grabs")
        .set({ status: "failed" })
        .where("id", "=", completedGrab)
        .execute();
      expect((await preview(f)).canDisable).toBe(true);

      await f.db
        .insertInto("owned_torrents")
        .values({
          id: `${f.id}:missing-history`,
          client_id: f.id,
          hash: "synthetic-missing-torrent",
          name: "Synthetic missing torrent history",
          save_path: null,
          category: null,
          tags: null,
          state: "failed",
          progress: 0,
          tracker: null,
          ratio: null,
          seed_time_seconds: null,
          seed_contract: null,
          mediarr_ref: null,
          missing: 1,
          last_seen_at: nowIso(),
        })
        .execute();
      await expectBlocked(f, "owned_torrents");
      await f.db.deleteFrom("owned_torrents").where("client_id", "=", f.id).execute();

      const physicalFileId = await addPhysicalFile(f);
      const unrelatedClaimId = randomUUID();
      await f.db
        .insertInto("ownership_claims")
        .values({
          id: unrelatedClaimId,
          physical_file_id: physicalFileId,
          owner_kind: "torrent",
          owner_ref: `${f.id}-suffix:lookalike`,
          path: "/synthetic/claim-do-not-expose",
          active: 1,
          created_at: nowIso(),
          removed_at: null,
        })
        .execute();
      expect((await preview(f)).canDisable).toBe(true);

      const matchingClaimId = randomUUID();
      await f.db
        .insertInto("ownership_claims")
        .values({
          id: matchingClaimId,
          physical_file_id: physicalFileId,
          owner_kind: "torrent",
          owner_ref: `${f.id}:active-hash`,
          path: "/synthetic/active-claim-do-not-expose",
          active: 1,
          created_at: nowIso(),
          removed_at: null,
        })
        .execute();
      await expectBlocked(f, "active_claims");
      await f.db
        .updateTable("ownership_claims")
        .set({ active: 0, removed_at: nowIso() })
        .where("id", "=", matchingClaimId)
        .execute();
      expect((await preview(f)).canDisable).toBe(true);
    } finally {
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("requires persisted Observe plus deny-all and enforces the exact admin HTTP boundary", async () => {
    const f = await fixture();
    try {
      const safeRevision = (await preview(f)).revision;
      for (const mode of ["partial", "full", "shadow"]) {
        await setTakeover(f, mode);
        await expectBlocked(f, "observe_required");
        const blockedRevision = (await preview(f)).revision;
        expect((await f.post({ expectedRevision: blockedRevision })).statusCode).toBe(409);
        expect((await readClient(f)).enabled).toBe(1);
      }
      await clearTakeover(f);
      await setDenyAll(f, false);
      await expectBlocked(f, "observe_required");
      const denyAllOffRevision = (await preview(f)).revision;
      expect((await f.post({ expectedRevision: denyAllOffRevision })).statusCode).toBe(409);
      expect((await readClient(f)).enabled).toBe(1);
      await setDenyAll(f, true);
      await setTakeover(f, "observe");
      expect((await preview(f)).canDisable).toBe(true);

      await createUser(f.db, {
        username: "retirement-viewer",
        password: "correct-horse-viewer",
        role: "user",
      });
      const login = await f.app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username: "retirement-viewer", password: "correct-horse-viewer" },
      });
      const viewerCookie = `mediarr_session=${login.cookies.find((item) => item.name === "mediarr_session")!.value}`;
      expect((await f.get(viewerCookie)).statusCode).toBe(403);
      expect((await f.post({ expectedRevision: safeRevision }, viewerCookie)).statusCode).toBe(403);

      expect(
        (
          await f.app.inject({
            method: "GET",
            url: `/api/v1/download-clients/not-a-uuid/disable-unused`,
            headers: { cookie: f.cookie },
          })
        ).statusCode
      ).toBe(400);
      for (const body of [
        {},
        { expectedRevision: "not-a-sha256" },
        { expectedRevision: "a".repeat(64), enabled: false },
      ])
        expect((await f.post(body)).statusCode).toBe(400);

      const missingId = randomUUID();
      expect(
        (
          await f.app.inject({
            method: "GET",
            url: `/api/v1/download-clients/${missingId}/disable-unused`,
            headers: { cookie: f.cookie },
          })
        ).statusCode
      ).toBe(404);
      const postMissing = await f.app.inject({
        method: "POST",
        url: `/api/v1/download-clients/${missingId}/disable-unused`,
        headers: { cookie: f.cookie },
        payload: { expectedRevision: "a".repeat(64) },
      });
      expect(postMissing.statusCode, postMissing.body).toBe(404);
      const rowBeforeSuffixRequest = await readClient(f);
      const suffixRequest = await f.app.inject({
        method: "POST",
        url: `${f.url}/extra`,
        headers: { cookie: f.cookie },
        payload: { expectedRevision: safeRevision },
      });
      expect(suffixRequest.statusCode, suffixRequest.body).toBe(503);
      expect(await readClient(f)).toEqual(rowBeforeSuffixRequest);

      expect(isExempt(f.url)).toBe(true);
      expect(isExempt(`/api/v1/download-clients/not-a-uuid/disable-unused`)).toBe(false);
      expect(isExempt(`${f.url}/extra`)).toBe(false);
      expect(isExempt(`/api/v1/download-clients/${f.id}`)).toBe(false);
      expect(isExempt(`/api/v1/download-clients/${f.id}/test`)).toBe(false);
      expect(isExempt("/api/v1/download-clients")).toBe(false);
    } finally {
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("disables only the selected unused row and retains 291 unknown observations and its audit", async () => {
    const f = await fixture();
    try {
      const keeperId = randomUUID();
      const keeper = {
        ...f.client,
        id: keeperId,
        name: "Synthetic keeper remains enabled",
        host: "keeper.fixture.invalid",
      };
      await f.db.insertInto("download_clients").values(keeper).execute();
      const history = Array.from({ length: 291 }, (_, index) => {
        const stamp = nowIso();
        const ordinal = String(index + 1).padStart(3, "0");
        return {
          id: `${f.id}:unknown-${ordinal}`,
          client_id: f.id,
          external_id: `synthetic-unknown-${ordinal}`,
          name: `Unknown observed item ${ordinal}`,
          state: "paused" as const,
          progress: index / 291,
          size_bytes: 10_000 + index,
          downloaded_bytes: index,
          uploaded_bytes: 0,
          ratio: 0,
          seeding: 0,
          category: "unknown-fixture",
          tags: JSON.stringify(["preserve", ordinal]),
          save_path: `/synthetic/history/${ordinal}`,
          content_path: `/synthetic/history/${ordinal}/item.bin`,
          error_message: null,
          ownership: "unknown" as const,
          grab_id: null,
          first_seen_at: stamp,
          last_seen_at: stamp,
          gone_at: index % 2 === 0 ? null : stamp,
        };
      });
      await f.db.insertInto("download_client_observed_jobs").values(history).execute();

      const rowBefore = await readClient(f);
      const keeperBefore = await f.db
        .selectFrom("download_clients")
        .selectAll()
        .where("id", "=", keeperId)
        .executeTakeFirstOrThrow();
      const observationsBefore = await f.db
        .selectFrom("download_client_observed_jobs")
        .selectAll()
        .where("client_id", "=", f.id)
        .execute();
      expect(observationsBefore).toHaveLength(291);
      const eventsBefore = await f.db.selectFrom("events").selectAll().execute();
      const outboxBefore = await f.db.selectFrom("outbox").selectAll().execute();
      const jobsBefore = await f.db.selectFrom("jobs").selectAll().execute();
      const enqueue = vi.spyOn(f.runtime.engine, "enqueue");
      const outboxEnqueue = vi.spyOn(f.runtime.outbox, "enqueue");
      const adapter = f.runtime.clientRegistry.get("deluge");
      const testConnection = vi.spyOn(adapter, "testConnection");
      const getJobs = vi.spyOn(adapter, "getJobs");
      const add = vi.spyOn(adapter, "add");

      const initial = await preview(f);
      const repeated = await preview(f);
      expect(repeated.revision).toBe(initial.revision);
      expect(initial.canDisable).toBe(true);
      const result = await f.post({ expectedRevision: initial.revision });
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toEqual({ disabled: true, clientId: f.id });
      const rowAfter = await readClient(f);
      const {
        enabled: _oldEnabled,
        updated_at: _oldUpdatedAt,
        ...stableOriginalFields
      } = rowBefore;
      expect(rowAfter).toMatchObject({ ...stableOriginalFields, enabled: 0 });
      expect(rowAfter.password).toBe(rowBefore.password);
      expect(rowAfter.api_key).toBe(rowBefore.api_key);
      expect(
        await f.db
          .selectFrom("download_clients")
          .selectAll()
          .where("id", "=", keeperId)
          .executeTakeFirstOrThrow()
      ).toEqual(keeperBefore);
      expect(
        await f.db
          .selectFrom("download_client_observed_jobs")
          .selectAll()
          .where("client_id", "=", f.id)
          .execute()
      ).toEqual(observationsBefore);
      expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual(jobsBefore);
      const eventsAfter = await f.db.selectFrom("events").selectAll().execute();
      expect(eventsAfter).toHaveLength(eventsBefore.length + 1);
      const audit = await f.runtime.events.list({ type: "download_client.unused.disabled" });
      expect(audit).toHaveLength(1);
      const admin = await f.db
        .selectFrom("users")
        .select("id")
        .where("username", "=", "admin")
        .executeTakeFirstOrThrow();
      expect(audit[0]?.payload).toMatchObject({ clientId: f.id, actorUserId: admin.id });
      expect(JSON.stringify(audit)).not.toContain("retirement-password-secret");
      expect(JSON.stringify(audit)).not.toContain("retirement-api-key-secret");
      expect(JSON.stringify(audit)).not.toContain("retirement-user-secret");
      expect(await f.db.selectFrom("outbox").selectAll().execute()).toEqual(outboxBefore);
      expect(enqueue).not.toHaveBeenCalled();
      expect(outboxEnqueue).not.toHaveBeenCalled();
      expect(testConnection).not.toHaveBeenCalled();
      expect(getJobs).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();

      const disabled = await preview(f);
      expect(disabled.enabled).toBe(false);
      const rowBeforeNoOp = await readClient(f);
      const eventsBeforeNoOp = await f.db.selectFrom("events").selectAll().execute();
      const repeatedDisable = await f.post({ expectedRevision: disabled.revision });
      expect(repeatedDisable.statusCode, repeatedDisable.body).toBe(200);
      expect(repeatedDisable.json()).toEqual({ disabled: true, clientId: f.id });
      expect(await readClient(f)).toEqual(rowBeforeNoOp);
      expect(await f.db.selectFrom("events").selectAll().execute()).toEqual(eventsBeforeNoOp);
      expect(enqueue).not.toHaveBeenCalled();
      expect(outboxEnqueue).not.toHaveBeenCalled();
      expect(testConnection).not.toHaveBeenCalled();
      expect(getJobs).not.toHaveBeenCalled();
      expect(add).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("rolls back the enabled flag when the transactional audit append fails", async () => {
    const f = await fixture();
    try {
      const before = await readClient(f);
      const snapshot = await preview(f);
      const eventsBefore = await f.db.selectFrom("events").selectAll().execute();
      const outboxBefore = await f.db.selectFrom("outbox").selectAll().execute();
      const jobsBefore = await f.db.selectFrom("jobs").selectAll().execute();
      if (name === "sqlite") {
        await sql
          .raw(
            "create trigger fail_download_client_retirement_audit before insert on events " +
              "begin select raise(abort, 'forced retirement audit failure'); end"
          )
          .execute(f.db);
      } else {
        await sql
          .raw(
            "create function fail_download_client_retirement_audit() returns trigger " +
              "language plpgsql as $$ begin raise exception 'forced retirement audit failure'; end $$"
          )
          .execute(f.db);
        await sql
          .raw(
            "create trigger fail_download_client_retirement_audit before insert on events " +
              "for each row execute function fail_download_client_retirement_audit()"
          )
          .execute(f.db);
      }
      const liveEvent = vi.fn();
      f.runtime.events.live.on("event", liveEvent);
      const response = await f.post({ expectedRevision: snapshot.revision });
      f.runtime.events.live.off("event", liveEvent);
      expect(response.statusCode).not.toBe(200);
      expect(await readClient(f)).toEqual(before);
      expect(await f.db.selectFrom("events").selectAll().execute()).toEqual(eventsBefore);
      expect(await f.db.selectFrom("outbox").selectAll().execute()).toEqual(outboxBefore);
      expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual(jobsBefore);
      expect(liveEvent).not.toHaveBeenCalled();
    } finally {
      await f.runtime.stop();
      await f.app.close();
      await f.ctx.cleanup();
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});

import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import { isExempt } from "./plugins/effectGuard.js";

it("disables only an unused equivalent Deluge under Observe, retaining history and hiding its duplicate queue", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-duplicates-"));
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const runtime = createRuntime(db, { dataDir: dir });
  const app = await buildApp({
    config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" }),
    dbHandle: ctx.handle,
    runtime,
  });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const id = randomUUID(),
      keepId = randomUUID(),
      now = nowIso();
    const row = {
      kind: "deluge",
      enabled: 1,
      priority: 0,
      host: "fixture.invalid",
      port: 8112,
      use_ssl: 0,
      url_base: null,
      username: null,
      password: null,
      api_key: null,
      settings: "{}",
      created_at: now,
      updated_at: now,
    };
    await db
      .insertInto("download_clients")
      .values([
        { ...row, id, name: "Series", category: "tv-sonarr", password: "old-fixture" },
        { ...row, id: keepId, name: "Movies", category: "radarr", password: "new-fixture" },
      ])
      .execute();
    for (const clientId of [id, keepId])
      await db
        .insertInto("download_client_observed_jobs")
        .values({
          id: `${clientId}:hash`,
          client_id: clientId,
          external_id: "hash",
          name: "Donor job",
          state: "downloading",
          progress: 0.1,
          seeding: 0,
          ownership: "donor",
          first_seen_at: now,
          last_seen_at: now,
        })
        .execute();
    await runtime.mode.setObserve(true);
    const enqueue = vi.spyOn(runtime.engine, "enqueue");
    const adapter = runtime.clientRegistry.get("deluge");
    const connection = vi.spyOn(adapter, "testConnection"),
      jobs = vi.spyOn(adapter, "getJobs"),
      add = vi.spyOn(adapter, "add");
    const url = `/api/v1/download-clients/${id}/disable-duplicate`;
    const post = (payload: object = { keepId }, auth = cookie) =>
      app.inject({ method: "POST", url, headers: { cookie: auth }, payload });
    for (const mode of ["partial", "full", "shadow"]) {
      await db
        .insertInto("app_settings")
        .values({
          key: "migration.takeover.state",
          value: JSON.stringify({ mode, version: 1, updatedAt: now, reportId: null }),
          updated_at: now,
        })
        .onConflict((oc) =>
          oc
            .column("key")
            .doUpdateSet({
              value: JSON.stringify({ mode, version: 1, updatedAt: now, reportId: null }),
            })
        )
        .execute();
      // Partial/Shadow (and an inconsistent Full state) retain the global deny flag.
      expect((await post()).statusCode).toBe(409);
      expect(
        (
          await db
            .selectFrom("download_clients")
            .select("enabled")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).enabled
      ).toBe(1);
    }
    await db.deleteFrom("app_settings").where("key", "=", "migration.takeover.state").execute();
    await db
      .updateTable("app_settings")
      .set({ value: "0" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    expect((await post()).statusCode).toBe(409); // unmanaged normal mode
    await db
      .insertInto("app_settings")
      .values({
        key: "migration.takeover.state",
        value: JSON.stringify({ mode: "observe", version: 1, updatedAt: now, reportId: null }),
        updated_at: now,
      })
      .execute();
    expect((await post()).statusCode).toBe(409); // recorded Observe with global effects re-enabled
    await db.deleteFrom("app_settings").where("key", "=", "migration.takeover.state").execute();
    await db
      .updateTable("app_settings")
      .set({ value: "1" })
      .where("key", "=", "runtime.denyAllSideEffects")
      .execute();
    for (const payload of [{}, { keepId: "bad" }, { keepId, enabled: true }])
      expect((await post(payload)).statusCode).toBe(400);
    expect((await post({ keepId: id })).statusCode).toBe(409);
    expect((await post({ keepId: randomUUID() })).statusCode).toBe(404);
    for (const mismatch of [
      { host: "elsewhere.invalid" },
      { port: 8113 },
      { use_ssl: 1 },
      { url_base: "/other" },
      { settings: '{"pathMappings":[]}' },
      { settings: "invalid" },
      { kind: "qbittorrent" },
      { enabled: 0 },
    ]) {
      await db.updateTable("download_clients").set(mismatch).where("id", "=", keepId).execute();
      expect((await post()).statusCode).toBe(409);
      await db.updateTable("download_clients").set(row).where("id", "=", keepId).execute();
    }
    const grabId = randomUUID();
    await db
      .insertInto("grabs")
      .values({
        id: grabId,
        release_title: "Active",
        download_client_id: id,
        status: "sent",
        grabbed_at: now,
        correlation_id: randomUUID(),
      })
      .execute();
    expect((await post()).statusCode).toBe(409);
    await db.updateTable("grabs").set({ status: "failed" }).where("id", "=", grabId).execute();
    await db
      .insertInto("owned_torrents")
      .values({
        id: `${id}:owned`,
        client_id: id,
        hash: "owned",
        name: "Owned",
        missing: 0,
        last_seen_at: now,
      })
      .execute();
    expect((await post()).statusCode).toBe(409);
    await db.deleteFrom("owned_torrents").where("client_id", "=", id).execute();
    await db
      .insertInto("physical_files")
      .values({
        id: "physical",
        device_id: "1",
        inode: "2",
        size_bytes: 1,
        link_count: 1,
        first_seen_at: now,
        last_seen_at: now,
      })
      .execute();
    await db
      .insertInto("ownership_claims")
      .values({
        id: "claim",
        physical_file_id: "physical",
        owner_kind: "torrent",
        owner_ref: `${id}:claim`,
        path: "/fixture",
        active: 1,
        created_at: now,
      })
      .execute();
    expect((await post()).statusCode).toBe(409);
    await db
      .updateTable("ownership_claims")
      .set({ active: 0, removed_at: now })
      .where("id", "=", "claim")
      .execute();
    await createUser(db, { username: "viewer", password: "correct-horse-viewer", role: "user" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "correct-horse-viewer" },
    });
    expect(
      (
        await post(
          { keepId },
          `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`
        )
      ).statusCode
    ).toBe(403);
    const keeperBefore = await db
      .selectFrom("download_clients")
      .selectAll()
      .where("id", "=", keepId)
      .executeTakeFirstOrThrow();
    expect((await post()).json()).toEqual({ disabled: true, keepId });
    expect((await post()).statusCode).toBe(200);
    expect(
      await db
        .selectFrom("download_clients")
        .selectAll()
        .where("id", "=", keepId)
        .executeTakeFirstOrThrow()
    ).toEqual(keeperBefore);
    expect(
      (
        await db
          .selectFrom("download_clients")
          .select("enabled")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).enabled
    ).toBe(0);
    expect(await db.selectFrom("download_client_observed_jobs").selectAll().execute()).toHaveLength(
      2
    );
    expect(await db.selectFrom("grabs").selectAll().execute()).toHaveLength(1);
    const current = (
      await app.inject({
        method: "GET",
        url: "/api/v1/download-clients/observed",
        headers: { cookie },
      })
    ).json();
    expect(current.total).toBe(1);
    expect(current.jobs[0].clientId).toBe(keepId);
    expect(current.counts.byClient[id]).toBeUndefined();
    const history = (
      await app.inject({
        method: "GET",
        url: `/api/v1/download-clients/observed?clientId=${id}&includeGone=true`,
        headers: { cookie },
      })
    ).json();
    expect(history.total).toBe(1);
    expect(
      (
        await db
          .selectFrom("app_settings")
          .select("value")
          .where("key", "=", "runtime.denyAllSideEffects")
          .executeTakeFirstOrThrow()
      ).value
    ).toBe("1");
    expect(enqueue).not.toHaveBeenCalled();
    expect(connection).not.toHaveBeenCalled();
    expect(jobs).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    const events = await runtime.events.list({ type: "download_client.duplicate.disabled" });
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("fixture");
    expect(isExempt("/api/v1/download-clients/bad/disable-duplicate")).toBe(false);
    expect(isExempt(`${url}/extra`)).toBe(false);
  } finally {
    vi.restoreAllMocks();
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    const target = await realpath(dir);
    expect(path.dirname(target).toLowerCase()).toBe((await realpath(tmpdir())).toLowerCase());
    expect(path.basename(target)).toMatch(/^mediarr-duplicates-/);
    await rm(target, { recursive: true, force: true });
  }
});

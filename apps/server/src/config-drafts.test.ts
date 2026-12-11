import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("config drafts during Observe (ST004)", () => {
  it("saves, replaces and discards drafts under Observe, refuses credentials, and applies nothing", async () => {
    const ctx = await createSqliteTestDb();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-drafts-"));
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: config.dataDir });
    const app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-web") });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      rmSync(dir, { recursive: true, force: true });
    });
    expect((await app.inject({ method: "GET", url: "/api/v1/config-drafts" })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    expect(
      (await app.inject({ method: "PUT", url: "/api/v1/operations/observe", headers: { cookie }, payload: { enabled: true } }))
        .statusCode
    ).toBe(200);
    const profilesBefore = await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute();

    const draft = { kind: "quality-profile", targetId: "hd", label: "HD", payload: { name: "HD", cutoff: "Bluray-1080p" }, baseRevision: "2026-11-01T00:00:00.000Z" };
    const saved = await app.inject({ method: "POST", url: "/api/v1/config-drafts", headers: { cookie }, payload: draft });
    expect(saved.statusCode, saved.body).toBe(200);
    const again = await app.inject({
      method: "POST",
      url: "/api/v1/config-drafts",
      headers: { cookie },
      payload: { ...draft, payload: { name: "HD", cutoff: "WEBDL-1080p" } },
    });
    expect(again.json()).toMatchObject({ id: saved.json().id, replaced: true });

    const list = await app.inject({ method: "GET", url: "/api/v1/config-drafts", headers: { cookie } });
    const drafts = (list.json() as { drafts: { id: string; payload: Record<string, unknown>; actor: { username: string } }[] }).drafts;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ payload: { cutoff: "WEBDL-1080p" }, actor: { username: "admin" } });

    const secret = await app.inject({
      method: "POST",
      url: "/api/v1/config-drafts",
      headers: { cookie },
      payload: { ...draft, targetId: "x", payload: { nested: { apiKey: "abc" } } },
    });
    expect(secret.statusCode).toBe(400);

    // Recording an apply is a normal mutation: Observe refuses it.
    expect(
      (await app.inject({ method: "POST", url: `/api/v1/config-drafts/${drafts[0]!.id}/applied`, headers: { cookie } })).statusCode
    ).toBe(503);
    const discarded = await app.inject({ method: "DELETE", url: `/api/v1/config-drafts/${drafts[0]!.id}`, headers: { cookie } });
    expect(discarded.statusCode, discarded.body).toBe(200);
    expect(((await app.inject({ method: "GET", url: "/api/v1/config-drafts", headers: { cookie } })).json() as { drafts: unknown[] }).drafts).toEqual([]);
    expect(await ctx.handle.db.selectFrom("quality_profiles").selectAll().execute()).toEqual(profilesBefore);
  }, 60_000);
});

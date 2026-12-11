import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { RootFolderRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

it("stages only the reviewed daily-use configuration in Observe", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-daily-services-"));
  const ctx: TestDbContext = await createSqliteTestDb();
  const db = ctx.handle.db;
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
  const runtime: Runtime = createRuntime(db, { dataDir: dir, masterKey: "fixture-secret-with-adequate-entropy" });
  const app = await buildApp({ config, dbHandle: ctx.handle, runtime });
  const url = "/api/v1/migration/daily-services";
  const fixtures = new RootFolderRepository(db);
  const plex = {
    kind: "plex",
    url: "https://plex.example",
    token: "fixture-plex-token",
    pathMappings: [{ mediarrPath: "/Films", serverPath: "/Media/Films" }],
  };
  const subtitles = { kind: "subtitles", languages: ["nl", "en"], movieProvider: { kind: "podnapisi", enabled: false } };
  const ntfy = { kind: "ntfy", url: "https://ntfy.example", topic: "mediarr", token: "fixture-ntfy-token" };
  try {
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    const cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
    const submit = (payload: object) => app.inject({ method: "POST", url, headers: { cookie }, payload });
    await fixtures.create({ domain: "movie", path: "/Films", label: "Films" });
    expect((await submit(plex)).statusCode).toBe(503);
    await runtime.mode.setObserve(true);
    expect((await app.inject({ method: "POST", url, payload: subtitles })).statusCode).toBe(401);
    expect((await submit({ ...plex, pathMappings: [{ mediarrPath: "/unknown", serverPath: "/Media" }] })).statusCode).toBe(409);
    expect((await submit({ ...ntfy, url: "http://ntfy.example" })).statusCode).toBe(400);
    expect((await submit({ ...ntfy, tlsCertificate: "invalid certificate" })).statusCode).toBe(400);
    for (const payload of [plex, subtitles, ntfy]) {
      const applied = await submit(payload);
      expect(applied.statusCode, applied.body).toBe(201);
      expect(applied.json()).toMatchObject({ kind: payload.kind, backup: expect.any(String) });
      expect(applied.body).not.toContain("fixture-");
      expect((await submit(payload)).statusCode).toBe(409);
    }
    const integration = await db.selectFrom("integrations").selectAll().executeTakeFirstOrThrow();
    expect(integration.kind).toBe("plex");
    expect(integration.settings).not.toContain(plex.token);
    expect(runtime.secretBox?.decryptFields(JSON.parse(integration.settings))).toMatchObject({ token: plex.token, pathMappings: plex.pathMappings });
    expect(await db.selectFrom("subtitle_providers").select(["kind", "enabled"]).orderBy("kind").execute())
      .toEqual([{ kind: "gestdown", enabled: 1 }, { kind: "podnapisi", enabled: 0 }]);
    const language = await db.selectFrom("language_profiles").select(["id", "requirements"]).executeTakeFirstOrThrow();
    expect(JSON.parse(language.requirements).map((entry: { language: string }) => entry.language)).toEqual(subtitles.languages);
    const defaults = await db.selectFrom("app_settings").select("value").where("key", "in", ["subtitles.defaultProfile.movie", "subtitles.defaultProfile.series"]).execute();
    expect(defaults).toEqual([{ value: language.id }, { value: language.id }]);
    const target = await db.selectFrom("notification_targets").selectAll().executeTakeFirstOrThrow();
    expect(target.settings).not.toContain(ntfy.token);
    expect((await app.inject({ method: "POST", url: `/api/v1/notifications/targets/${target.id}/test`, headers: { cookie } })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: "/api/v1/subtitles/providers/gestdown/test", headers: { cookie } })).statusCode).toBe(503);
    expect((await runtime.mode.observeStatus()).observe).toBe(true);
    expect(await db.selectFrom("jobs").select("id").execute()).toEqual([]);
  } finally {
    await runtime.stop();
    await app.close();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

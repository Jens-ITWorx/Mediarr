import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./services/runtime.js";
import { buildApp } from "./app.js";
import * as OwnershipSummary from "./services/fileOwnershipSummary.js";

it.each(["movie", "series"] as const)("withholds %s recorded file/order facts after the current actor is revoked during detail projection", async kind => {
  const context = await createSqliteTestDb(), db = context.handle.db, directory = await mkdtemp(path.join(tmpdir(), "mediarr-detail-scope-"));
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: directory });
  const runtime = createRuntime(db, { dataDir: directory, appConfig: config }), app = await buildApp({ config, dbHandle: context.handle, runtime });
  try {
    await app.ready(); const id = kind === "movie" ? await new MovieRepository(db).create({ title: "Disposable Movie" }) : await new SeriesRepository(db).create({ title: "Disposable Series" });
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "disposable-detail-scope-password" } });
    const cookie = `mediarr_session=${setup.cookies.find(row => row.name === "mediarr_session")!.value}`, url = `/api/v1/${kind === "movie" ? "movies" : "series"}/${id}`;
    const ordinary = await app.inject({ method: "GET", url, headers: { cookie } }); expect(ordinary.statusCode, ordinary.body).toBe(200);
    const original = OwnershipSummary.fileOwnershipSummaries;
    const revoke = vi.spyOn(OwnershipSummary, "fileOwnershipSummaries").mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      await args[0].updateTable("users").set({ disabled_at: new Date().toISOString() }).where("id", "=", setup.json().user.id).execute();
      return result;
    });
    try {
      const denied = await app.inject({ method: "GET", url, headers: { cookie } });
      expect(denied.statusCode, denied.body).toBe(403); expect(denied.json().editions).toBeUndefined(); expect(denied.json().seasons).toBeUndefined();
    } finally { revoke.mockRestore(); }
  } finally { await app.close(); await context.cleanup(); await rm(directory, { recursive: true, force: true }); }
}, 60_000);

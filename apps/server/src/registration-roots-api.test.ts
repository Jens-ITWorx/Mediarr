import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import * as backups from "./services/backup.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

it("registers only explicitly configured, reviewed media roots under Observe with a verified backup", async () => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), "mediarr-registration-roots-"));
  const roots = { music: path.join(dir, "music"), book: path.join(dir, "books"), audiobook: path.join(dir, "audiobooks") };
  const dataDir = path.join(dir, "config");
  await Promise.all([...Object.values(roots), dataDir].map(folder => mkdir(folder)));
  const protectedFile = path.join(roots.music, "fixture.txt");
  await writeFile(protectedFile, "original bytes");
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const config = loadConfig({
    MEDIARR_ENV: "test", MEDIARR_LOG_LEVEL: "error", MEDIARR_DATA_DIR: dataDir,
    MEDIARR_MUSIC_ROOT: roots.music, MEDIARR_BOOK_ROOT: roots.book, MEDIARR_AUDIOBOOK_ROOT: roots.audiobook,
    MEDIARR_MEDIA_ROOTS_READ_ONLY: "1",
  });
  const runtime = createRuntime(db, { dataDir, masterKey: config.secretKey.reveal(), appConfig: config });
  const app = await buildApp({ config, runtime, dbHandle: ctx.handle, webDistDir: path.join(dir, "none") });
  try {
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "registration-fixture-admin" } });
    const headers = { cookie: `mediarr_session=${setup.cookies.find(cookie => cookie.name === "mediarr_session")!.value}` };
    const url = "/api/v1/migration/registration-roots";
    const preview = (domain: string) => app.inject({ method: "GET", url: `${url}?domain=${domain}`, headers });
    const apply = (payload: object) => app.inject({ method: "POST", url, headers, payload });
    await runtime.mode.setObserve(true);
    expect((await app.inject({ url: `${url}?domain=music` })).statusCode).toBe(401);
    expect((await preview("movie")).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/v1/root-folders", headers, payload: { domain: "music", path: roots.music, label: "Music" } })).statusCode).toBe(503);
    await createUser(db, { username: "viewer", password: "registration-fixture-viewer", role: "user" });
    const viewer = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "viewer", password: "registration-fixture-viewer" } });
    const viewerHeaders = { cookie: `mediarr_session=${viewer.cookies.find(cookie => cookie.name === "mediarr_session")!.value}` };
    expect((await app.inject({ url: `${url}?domain=music`, headers: viewerHeaders })).statusCode).toBe(403);
    expect((await app.inject({ method: "POST", url, headers: viewerHeaders, payload: { domain: "music", revision: "0".repeat(64) } })).statusCode).toBe(403);

    const before = await db.selectFrom("root_folders").selectAll().orderBy("id").execute();
    const jobs = () => db.selectFrom("jobs").selectAll().orderBy("id").execute();
    const profiles = () => db.selectFrom("representation_profiles").selectAll().orderBy("id").execute();
    const [existingJobs, existingProfiles] = await Promise.all([jobs(), profiles()]);
    delete config.mediaRoots!.book;
    expect((await preview("book")).statusCode).toBe(409);
    config.mediaRoots!.book = roots.audiobook;
    expect((await preview("book")).statusCode).toBe(409);
    config.mediaRoots!.book = roots.book;
    const bookPreview = await preview("book");
    expect(bookPreview.statusCode, bookPreview.body).toBe(200);
    const book = { domain: "book", revision: bookPreview.json().revision };
    await rename(roots.book, `${roots.book}-before`);
    await mkdir(roots.book);
    expect((await apply(book)).statusCode).toBe(409);
    expect(await db.selectFrom("root_folders").selectAll().orderBy("id").execute()).toEqual(before);

    const nextBook = { domain: "book", revision: (await preview("book")).json().revision };
    const verifiedBackup = backups.verifyBackup;
    const backupCheck = vi.spyOn(backups, "verifyBackup")
      .mockResolvedValueOnce({ ok: false, checks: [{ name: "integrity", ok: false }] })
      .mockImplementationOnce(async (...args) => {
        const verified = await verifiedBackup(...args);
        await rename(roots.book, `${roots.book}-during-backup`);
        await mkdir(roots.book);
        return verified;
      });
    try {
      const badBackup = await apply(nextBook);
      expect(badBackup.statusCode, badBackup.body).toBe(409);
      expect(badBackup.json().displayMessage.key).toBe("apiMessage.registrationRootBackupUnverified");
      const changedAfterBackup = await apply(nextBook);
      expect(changedAfterBackup.statusCode, changedAfterBackup.body).toBe(409);
      expect(changedAfterBackup.json().displayMessage.key).toBe("apiMessage.registrationRootChanged");
      expect(await db.selectFrom("root_folders").selectAll().orderBy("id").execute()).toEqual(before);
    } finally {
      backupCheck.mockRestore();
    }

    for (const [domain, root] of Object.entries(roots)) {
      const reviewed = await preview(domain);
      expect(reviewed.statusCode, reviewed.body).toBe(200);
      expect(reviewed.json()).toMatchObject({ domain, path: root, registeredId: null, revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
      const input = { domain, revision: reviewed.json().revision };
      expect((await apply({ ...input, path: dir })).statusCode).toBe(400);
      await runtime.mode.setObserve(false);
      expect((await apply(input)).statusCode).toBe(503);
      await runtime.mode.setObserve(true);
      const applied = await apply(input);
      expect(applied.statusCode, applied.body).toBe(200);
      expect(applied.json()).toMatchObject({ domain, path: root, created: true, backup: expect.stringMatching(/^backup-/) });
      expect((await backups.verifyBackup(config, applied.json().backup)).ok).toBe(true);
      const retry = await apply(input);
      expect(retry.statusCode, retry.body).toBe(200);
      expect(retry.json()).toMatchObject({ created: false, registeredId: applied.json().registeredId, backup: null });
    }
    const after = await db.selectFrom("root_folders").selectAll().orderBy("id").execute();
    expect(after.filter(row => before.some(old => old.id === row.id))).toEqual(before);
    expect(after).toHaveLength(before.length + 3);
    const audit = await db.selectFrom("events").select("payload").where("type", "=", "migration.library_root.prepared").execute();
    expect(audit).toHaveLength(3);
    for (const [domain, root] of Object.entries(roots)) {
      expect(audit.map(row => JSON.parse(row.payload))).toContainEqual(expect.objectContaining({
        domain, rootId: after.find(row => row.path === root)?.id, backup: expect.stringMatching(/^backup-/),
      }));
    }
    expect(await jobs()).toEqual(existingJobs);
    expect(await profiles()).toEqual(existingProfiles);
    expect(await readFile(protectedFile, "utf8")).toBe("original bytes");
  } finally {
    await app.close();
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  }
});

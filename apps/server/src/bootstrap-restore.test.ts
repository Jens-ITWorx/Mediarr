import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
  linkSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import SqliteDatabase from "better-sqlite3";
import { createSqliteDb, migrateToLatest, type DbHandle } from "@mediarr/database";
import { loadConfig, SecretBox } from "@mediarr/config";
import { createBackup } from "./services/backup.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";
import {
  activateBootstrapRestore,
  assertBootstrapEmpty,
  assertBootstrapRestoreTrust,
  hasPendingBootstrapRestore,
  listBootstrapBackups,
  previewBootstrapRestore,
  stageBootstrapRestore,
} from "./services/bootstrapRestore.js";

let directory: string | undefined;
let handle: DbHandle | undefined;
afterEach(async () => {
  await handle?.destroy();
  handle = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});
async function fixture() {
  directory = mkdtempSync(path.join(tmpdir(), "mediarr-bootstrap-restore-"));
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_DATA_DIR: directory,
    MEDIARR_SECRET_KEY: "disposable-bootstrap-fixture-key",
  });
  if (config.database.driver !== "sqlite") throw new Error("Fixture must use SQLite");
  handle = createSqliteDb(config.database.sqlitePath);
  await migrateToLatest(handle.db);
  const db = handle.db;
  const now = new Date().toISOString();
  await db
    .insertInto("app_settings")
    .values({
      key: "secrets.keyFingerprint",
      value: SecretBox.fingerprintOf(config.secretKey.reveal()),
      updated_at: now,
    })
    .onConflict((oc) =>
      oc.column("key").doUpdateSet({ value: SecretBox.fingerprintOf(config.secretKey.reveal()) })
    )
    .execute();
  await createUser(db, {
    username: "old-admin",
    password: "disposable-old-account-password",
    role: "admin",
  });
  const backup = await createBackup(db, config);
  await db.deleteFrom("users").execute();
  return { config, db, backup };
}

it("stages exact local bytes and activates only at startup, retaining empty DB and restoring Observe/accounts", async () => {
  const { config, db, backup } = await fixture();
  expect((await listBootstrapBackups(config)).backups[0]?.name).toBe(backup.name);
  const preview = await previewBootstrapRestore(config, backup.name);
  expect(preview).toMatchObject({
    accounts: 1,
    keyFingerprintCompatible: true,
    mediaFilesRestored: false,
  });
  expect(
    await stageBootstrapRestore(db, config, backup.name, preview.confirmationToken)
  ).toMatchObject({ restartRequired: true, mode: "observe" });
  expect(await db.selectFrom("users").select("id").execute()).toEqual([]);
  await expect(assertBootstrapEmpty(db, config)).rejects.toThrow(/already staged/);
  await handle!.destroy();
  handle = undefined;
  const outcome = await activateBootstrapRestore(config);
  expect(outcome.restored).toBe(true);
  expect(existsSync(outcome.setAside!)).toBe(true);
  const old = new SqliteDatabase(outcome.setAside!, { readonly: true });
  expect(old.prepare("select count(*) as n from users").get()).toEqual({ n: 0 });
  old.close();
  if (config.database.driver !== "sqlite") throw new Error("SQLite required");
  const restored = new SqliteDatabase(config.database.sqlitePath, { readonly: true });
  try {
    expect(restored.prepare("select username from users").all()).toEqual([
      { username: "old-admin" },
    ]);
    expect(
      restored
        .prepare("select value from app_settings where key='runtime.denyAllSideEffects'")
        .get()
    ).toEqual({ value: "1" });
  } finally {
    restored.close();
  }
  expect(existsSync(path.join(config.dataDir, "backups", `${backup.name}.db`))).toBe(true);
  expect(await hasPendingBootstrapRestore(config)).toBe(false);
  expect(await activateBootstrapRestore(config)).toEqual({ restored: false });
  handle = createSqliteDb(config.database.sqlitePath);
  const runtime = createRuntime(handle.db, {
    dataDir: config.dataDir,
    masterKey: config.secretKey.reveal(),
  });
  const app = await buildApp({ config, dbHandle: handle, runtime });
  try {
    await app.ready();
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "old-admin", password: "disposable-old-account-password" },
    });
    expect(login.statusCode, login.body).toBe(200);
    expect(login.json().user.username).toBe("old-admin");
    expect(await handle.db.selectFrom("users").select("username").execute()).toEqual([
      { username: "old-admin" },
    ]);
    expect((await runtime.mode.observeStatus()).observe).toBe(true);
  } finally {
    await app.close();
  }
});

it("refuses changed bytes, wrong keys and forged paths without staging", async () => {
  const { config, db, backup } = await fixture();
  await expect(previewBootstrapRestore(config, "../outside")).rejects.toThrow();
  const badKey = {
    ...config,
    secretKey: loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: directory!,
      MEDIARR_SECRET_KEY: "different-disposable-fixture-key-long-enough",
    }).secretKey,
  };
  await expect(previewBootstrapRestore(badKey, backup.name)).rejects.toThrow(
    /original encryption key/
  );
  const preview = await previewBootstrapRestore(config, backup.name);
  const file = path.join(config.dataDir, "backups", backup.dbFile);
  writeFileSync(`${file}-wal`, "unreviewed SQLite sidecar");
  await expect(
    stageBootstrapRestore(db, config, backup.name, preview.confirmationToken)
  ).rejects.toThrow(/sidecar/);
  unlinkSync(`${file}-wal`);
  const before = readFileSync(file);
  writeFileSync(file, Buffer.concat([before, Buffer.from("corruption")]));
  await expect(
    stageBootstrapRestore(db, config, backup.name, preview.confirmationToken)
  ).rejects.toThrow(/size changed|verification/);
  expect(await hasPendingBootstrapRestore(config)).toBe(false);
});

it("serializes competing stage attempts and refuses accounts created before startup activation", async () => {
  const { config, db, backup } = await fixture();
  const preview = await previewBootstrapRestore(config, backup.name);
  const attempts = await Promise.allSettled([
    stageBootstrapRestore(db, config, backup.name, preview.confirmationToken),
    stageBootstrapRestore(db, config, backup.name, preview.confirmationToken),
  ]);
  expect(attempts.map((attempt) => attempt.status)).toEqual(["fulfilled", "rejected"]);
  const now = new Date().toISOString();
  await db
    .insertInto("users")
    .values({
      id: "new-admin",
      username: "new-admin",
      password_hash: "fixture",
      role: "admin",
      created_at: now,
      updated_at: now,
      disabled_at: null,
    })
    .execute();
  // Keep the writer open: the newly created account may exist only in WAL, never bypass it.
  if (config.database.driver !== "sqlite") throw new Error("SQLite required");
  expect(existsSync(`${config.database.sqlitePath}-wal`)).toBe(true);
  await expect(activateBootstrapRestore(config)).rejects.toThrow(/accounts now exist/);
  expect(await hasPendingBootstrapRestore(config)).toBe(true);
  expect(readdirSync(config.dataDir).some((entry) => entry.includes("before-bootstrap"))).toBe(
    false
  );
});

it("refuses staged corruption at startup and leaves live bytes available", async () => {
  const { config, db, backup } = await fixture();
  const preview = await previewBootstrapRestore(config, backup.name);
  await stageBootstrapRestore(db, config, backup.name, preview.confirmationToken);
  await handle!.destroy();
  handle = undefined;
  const attempt = readdirSync(config.dataDir).find(
    (entry) => entry.startsWith(".bootstrap-restore-") && !entry.endsWith(".json")
  )!;
  writeFileSync(path.join(config.dataDir, attempt, "snapshot.db"), "corrupt staged copy");
  await expect(activateBootstrapRestore(config)).rejects.toThrow(/checksum changed/);
  if (config.database.driver !== "sqlite") throw new Error("SQLite required");
  const current = new SqliteDatabase(config.database.sqlitePath, { readonly: true });
  expect(current.prepare("select count(*) as n from users").get()).toEqual({ n: 0 });
  current.close();
});

it("uses direct loopback or configured token, not arbitrary remote bootstrap requests", () => {
  expect(() =>
    assertBootstrapRestoreTrust({
      expectedToken: null,
      requireToken: false,
      remoteAddress: "127.0.0.1",
    })
  ).not.toThrow();
  expect(() =>
    assertBootstrapRestoreTrust({
      expectedToken: null,
      requireToken: false,
      remoteAddress: "192.0.2.1",
    })
  ).toThrow(/bootstrap token/);
  expect(() =>
    assertBootstrapRestoreTrust({
      expectedToken: null,
      requireToken: true,
      remoteAddress: "127.0.0.1",
    })
  ).toThrow();
  expect(() =>
    assertBootstrapRestoreTrust({
      expectedToken: "fixture-token",
      token: "wrong",
      requireToken: true,
      remoteAddress: "127.0.0.1",
    })
  ).toThrow(/Invalid/);
  expect(() =>
    assertBootstrapRestoreTrust({
      expectedToken: "fixture-token",
      token: "fixture-token",
      requireToken: true,
      remoteAddress: "192.0.2.1",
    })
  ).not.toThrow();
});

it("ignores unpublished attempts and recovers publication after a crash without replaying restored accounts", async () => {
  const { config, db, backup } = await fixture();
  mkdirSync(path.join(config.dataDir, ".bootstrap-restore-unpublished-attempt"), { mode: 0o700 });
  expect(await hasPendingBootstrapRestore(config)).toBe(false);
  await assertBootstrapEmpty(db, config);
  const preview = await previewBootstrapRestore(config, backup.name);
  await stageBootstrapRestore(db, config, backup.name, preview.confirmationToken);
  await handle!.destroy();
  handle = undefined;
  const first = await activateBootstrapRestore(config);
  const attempt = readdirSync(config.dataDir).find(
    (entry) =>
      entry.startsWith(".bootstrap-restore-") &&
      existsSync(path.join(config.dataDir, entry, "completed.json"))
  )!;
  // Simulate power loss after DB publication but before writing completion/removing pending marker.
  unlinkSync(path.join(config.dataDir, attempt, "completed.json"));
  linkSync(
    path.join(config.dataDir, attempt, "pending.json"),
    path.join(config.dataDir, ".bootstrap-restore.pending.json")
  );
  const before = readFileSync(first.setAside!);
  const recovered = await activateBootstrapRestore(config);
  expect(recovered).toEqual(first);
  expect(readFileSync(first.setAside!)).toEqual(before);
  expect(await hasPendingBootstrapRestore(config)).toBe(false);
  // Crash after completion but before pending unlink must reprove the actual published DB too.
  linkSync(
    path.join(config.dataDir, attempt, "pending.json"),
    path.join(config.dataDir, ".bootstrap-restore.pending.json")
  );
  if (config.database.driver !== "sqlite") throw new Error("SQLite required");
  const live = config.database.sqlitePath;
  writeFileSync(live, Buffer.concat([readFileSync(live), Buffer.from("external drift")]));
  await expect(activateBootstrapRestore(config)).rejects.toThrow(
    /completed restore database changed/
  );
  expect(await hasPendingBootstrapRestore(config)).toBe(true);
  expect(readFileSync(first.setAside!)).toEqual(before);
});

it("binds the real pre-account API, rejects remote/token/path misuse and blocks account setup after staging", async () => {
  const { config, db, backup } = await fixture();
  const runtime = createRuntime(db, {
    dataDir: config.dataDir,
    masterKey: config.secretKey.reveal(),
  });
  const app = await buildApp({ config, dbHandle: handle!, runtime });
  try {
    await app.ready();
    const list = "/api/v1/auth/restore/list";
    expect(
      (await app.inject({ method: "POST", url: list, remoteAddress: "192.0.2.25", payload: {} }))
        .statusCode
    ).toBe(403);
    const response = await app.inject({ method: "POST", url: list, payload: {} });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().backups[0].name).toBe(backup.name);
    const bad = await app.inject({
      method: "POST",
      url: "/api/v1/auth/restore/preview",
      payload: { name: "../outside" },
    });
    expect(bad.statusCode).toBe(400);
    const preview = await app.inject({
      method: "POST",
      url: "/api/v1/auth/restore/preview",
      payload: { name: backup.name },
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const staged = await app.inject({
      method: "POST",
      url: "/api/v1/auth/restore/stage",
      payload: { name: backup.name, confirmationToken: preview.json().confirmationToken },
    });
    expect(staged.statusCode, staged.body).toBe(202);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "new-admin", password: "fixture-password-long-enough" },
    });
    expect(setup.statusCode, setup.body).toBe(409);
    expect(await db.selectFrom("users").select("id").execute()).toEqual([]);
    expect((await app.inject({ method: "POST", url: list, payload: {} })).statusCode).toBe(409);
  } finally {
    await app.close();
  }
});

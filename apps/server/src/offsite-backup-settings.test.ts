import { afterEach, beforeEach, expect, it } from "vitest";
import { SecretBox } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  readOffsiteBackupSettings,
  resolveOffsiteBackupSettings,
  saveOffsiteBackupSettings,
  OFFSITE_SETTINGS_KEY,
} from "./services/offsiteBackupSettings.js";
import { SecretsKeyService } from "./services/secretsKey.js";

let ctx: TestDbContext;
const keyA = "synthetic-backup-master-A-at-least-32-chars";
const keyB = "synthetic-backup-master-B-at-least-32-chars";
const config = { offsiteBackup: null };
const input = {
  enabled: true,
  endpoint: "https://s3.example.com",
  bucket: "fixture-backups",
  region: "us-east-1",
  prefix: "mediarr/",
  addressing: "path" as const,
  allowHttp: false,
  accessKeyId: "fixture-access-id",
  secretAccessKey: "fixture-secret-access",
  passphrase: "fixture-passphrase-kept-externally",
};
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

it("persists sealed credentials, retains omitted secrets, survives rotation and resolves the saved runtime target", async () => {
  const box = new SecretBox(keyA);
  await new SecretsKeyService(ctx.handle.db, box).validate();
  const view = await saveOffsiteBackupSettings(ctx.handle.db, config, box, input);
  expect(view).toMatchObject({
    source: "interface",
    editable: true,
    credentialsPresent: true,
    settings: { enabled: true },
  });
  const row = await ctx.handle.db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", OFFSITE_SETTINGS_KEY)
    .executeTakeFirstOrThrow();
  for (const secret of [input.accessKeyId, input.secretAccessKey, input.passphrase]) {
    expect(row.value).not.toContain(secret);
    expect(JSON.stringify(view)).not.toContain(secret);
  }
  const { accessKeyId: _id, secretAccessKey: _secret, passphrase: _pass, ...changed } = input;
  await saveOffsiteBackupSettings(ctx.handle.db, config, box, { ...changed, prefix: "new/" });
  const resolved = await resolveOffsiteBackupSettings(ctx.handle.db, config, box);
  expect(resolved?.prefix).toBe("new/");
  expect(resolved?.passphrase.reveal()).toBe(input.passphrase);
  expect((await new SecretsKeyService(ctx.handle.db, new SecretBox(keyB)).validate()).state).toBe(
    "key_mismatch"
  );
  await new SecretsKeyService(ctx.handle.db, new SecretBox(keyB, [keyA])).rotate();
  expect(
    (
      await resolveOffsiteBackupSettings(ctx.handle.db, config, new SecretBox(keyB))
    )?.secretAccessKey.reveal()
  ).toBe(input.secretAccessKey);
  await expect(resolveOffsiteBackupSettings(ctx.handle.db, config, box)).rejects.toThrow(
    "credentials are unavailable"
  );
});

it("keeps deployment-owned targets immutable and refuses plaintext persistence or implicit HTTP", async () => {
  const box = new SecretBox(keyA);
  await expect(saveOffsiteBackupSettings(ctx.handle.db, config, undefined, input)).rejects.toThrow(
    "credentials are unavailable"
  );
  await expect(
    saveOffsiteBackupSettings(ctx.handle.db, config, box, {
      ...input,
      endpoint: "http://s3.example.com",
    })
  ).rejects.toThrow("Invalid offsite target");
  await saveOffsiteBackupSettings(ctx.handle.db, config, box, input);
  const target = (await resolveOffsiteBackupSettings(ctx.handle.db, config, box))!;
  const env = { offsiteBackup: { ...target, bucket: "deployment-owned" } };
  expect(await readOffsiteBackupSettings(ctx.handle.db, env, box)).toMatchObject({
    source: "environment",
    editable: false,
  });
  await expect(saveOffsiteBackupSettings(ctx.handle.db, env, box, input)).rejects.toThrow(
    "managed by the deployment"
  );
  expect((await resolveOffsiteBackupSettings(ctx.handle.db, env, undefined))?.bucket).toBe(
    "deployment-owned"
  );
});

it("disables future uploads while retaining the encrypted target and rejects malformed stored state", async () => {
  const box = new SecretBox(keyA);
  await saveOffsiteBackupSettings(ctx.handle.db, config, box, input);
  await saveOffsiteBackupSettings(ctx.handle.db, config, box, { ...input, enabled: false });
  expect(await resolveOffsiteBackupSettings(ctx.handle.db, config, box)).toBeNull();
  expect(await readOffsiteBackupSettings(ctx.handle.db, config, box)).toMatchObject({
    credentialsPresent: true,
    settings: { enabled: false },
  });
  const replacementBox = new SecretBox(keyB);
  await saveOffsiteBackupSettings(ctx.handle.db, config, replacementBox, {
    ...input,
    enabled: false,
  });
  expect(await resolveOffsiteBackupSettings(ctx.handle.db, config, replacementBox)).toBeNull();
  await saveOffsiteBackupSettings(ctx.handle.db, config, replacementBox, input);
  expect(
    (await resolveOffsiteBackupSettings(ctx.handle.db, config, replacementBox))?.passphrase.reveal()
  ).toBe(input.passphrase);
  await ctx.handle.db
    .updateTable("app_settings")
    .set({ value: "{}" })
    .where("key", "=", OFFSITE_SETTINGS_KEY)
    .execute();
  await expect(resolveOffsiteBackupSettings(ctx.handle.db, config, box)).rejects.toThrow(
    "credentials are unavailable"
  );
});

it("exposes only admin-safe settings and denies writes in Observe before changing the target", async () => {
  const [{ mkdtemp, rm }, { tmpdir }, path, { loadConfig }, { createRuntime }, { buildApp }] =
    await Promise.all([
      import("node:fs/promises"),
      import("node:os"),
      import("node:path"),
      import("@mediarr/config"),
      import("./services/runtime.js"),
      import("./app.js"),
    ]);
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-offsite-settings-"));
  const appConfig = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: dir,
    MEDIARR_LOG_LEVEL: "error",
  });
  const runtime = createRuntime(ctx.handle.db, { dataDir: dir, masterKey: keyA });
  const app = await buildApp({ config: appConfig, dbHandle: ctx.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    const url = "/api/v1/system/backups/offsite/settings";
    expect((await app.inject({ url })).statusCode).toBe(401);
    await runtime.mode.setObserve(false);
    const saved = await app.inject({ method: "PUT", url, headers: { cookie }, payload: input });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ editable: true, credentialsPresent: true });
    expect(saved.body).not.toContain(input.passphrase);
    expect(
      (await app.inject({ url: "/api/v1/system/backups", headers: { cookie } })).json().offsite
    ).toMatchObject({ configured: true, target: { bucket: input.bucket } });
    await runtime.mode.setObserve(true);
    const refused = await app.inject({
      method: "PUT",
      url,
      headers: { cookie },
      payload: { ...input, bucket: "changed-bucket" },
    });
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    expect((await app.inject({ url, headers: { cookie } })).json().settings.bucket).toBe(
      input.bucket
    );
    await runtime.mode.setObserve(false);
    await ctx.handle.db
      .updateTable("app_settings")
      .set({ value: "{}" })
      .where("key", "=", OFFSITE_SETTINGS_KEY)
      .execute();
    const local = await app.inject({ url: "/api/v1/system/backups", headers: { cookie } });
    expect(local.statusCode).toBe(200);
    expect(local.json().offsite).toMatchObject({ configured: false, unavailable: true });
    expect((await app.inject({ url, headers: { cookie } })).json()).toMatchObject({
      editable: true,
      unavailable: true,
    });
    expect(
      (await app.inject({ method: "PUT", url, headers: { cookie }, payload: input })).statusCode
    ).toBe(200);
    await ctx.handle.db
      .updateTable("users")
      .set({ role: "user" })
      .where("username", "=", "admin")
      .execute();
    expect((await app.inject({ url, headers: { cookie } })).statusCode).toBe(403);
  } finally {
    await runtime.stop();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, SecretBox } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { ProviderCredentialStore } from "@mediarr/metadata";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { SecretsKeyService } from "./services/secretsKey.js";

const KEY_A = "master-key-A-at-least-32-characters!!";
const KEY_B = "master-key-B-totally-different-32ch!!";

describe("SecretBox key identity + rotation (H-secret)", () => {
  it("fingerprint is stable per key, differs across keys, and never reveals the key", () => {
    expect(SecretBox.fingerprintOf(KEY_A)).toBe(new SecretBox(KEY_A).fingerprint);
    expect(SecretBox.fingerprintOf(KEY_A)).not.toBe(SecretBox.fingerprintOf(KEY_B));
    expect(new SecretBox(KEY_A).fingerprint).not.toContain(KEY_A);
  });

  it("decrypts data from a PREVIOUS key and re-encrypts under the current key", () => {
    const oldBox = new SecretBox(KEY_A);
    const blob = oldBox.encrypt("s3cr3t");
    const rotating = new SecretBox(KEY_B, [KEY_A]); // current=B, previous=A
    expect(rotating.decrypt(blob)).toBe("s3cr3t"); // old data still readable
    const reblob = rotating.reencrypt(blob);
    expect(new SecretBox(KEY_B).decrypt(reblob)).toBe("s3cr3t"); // now readable under B alone
    expect(rotating.canDecrypt(blob)).toBe(true);
    expect(new SecretBox(KEY_B).canDecrypt(blob)).toBe(false); // B alone cannot read A's blob
  });
});

describe("SecretsKeyService (H-secret)", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  async function seedSecretUnder(key: string): Promise<void> {
    const store = new ProviderCredentialStore(ctx.handle.db, () => undefined, new SecretBox(key));
    await store.set("tmdb", { TMDB_API_KEY: "super-secret" });
  }

  it("a fresh DB records the current key fingerprint", async () => {
    const svc = new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A));
    const status = await svc.validate();
    expect(status.state).toBe("fresh");
    const fp = await ctx.handle.db.selectFrom("app_settings").select("value").where("key", "=", "secrets.keyFingerprint").executeTakeFirst();
    expect(fp?.value).toBe(SecretBox.fingerprintOf(KEY_A));
  });

  it("the CORRECT key validates against stored encrypted secrets", async () => {
    await seedSecretUnder(KEY_A);
    const svc = new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A));
    expect((await svc.validate()).state).toBe("ok");
  });

  it("the WRONG key is a KEY_MISMATCH (never silently healthy)", async () => {
    // encrypt under A and record A's fingerprint
    await seedSecretUnder(KEY_A);
    await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A)).validate();
    // now a runtime shows up with key B
    const status = await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B)).validate();
    expect(status.state).toBe("key_mismatch");
    expect((status as { actual: string }).actual).toBe(SecretBox.fingerprintOf(KEY_B));
  });

  it("detects a mismatch even if the fingerprint row is absent (undecryptable sample)", async () => {
    await seedSecretUnder(KEY_A);
    await ctx.handle.db.deleteFrom("app_settings").where("key", "=", "secrets.keyFingerprint").execute();
    const status = await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B)).validate();
    expect(status.state).toBe("key_mismatch");
  });

  it("rotate() re-encrypts every stored secret under the new key", async () => {
    await seedSecretUnder(KEY_A);
    // rotate to B, providing A as previous so old data decrypts
    const rotating = new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B, [KEY_A]));
    const res = await rotating.rotate();
    expect(res.values).toBeGreaterThanOrEqual(1);
    // after rotation, B ALONE can read + the fingerprint is B's
    const bOnly = new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B));
    expect((await bOnly.validate()).state).toBe("ok");
    const store = new ProviderCredentialStore(ctx.handle.db, () => undefined, new SecretBox(KEY_B));
    expect(await store.resolve("tmdb", "TMDB_API_KEY")).toBe("super-secret");
  });

  it("subtitle provider secrets (API key, proxy credentials, cookie) are validated and re-sealed by rotation", async () => {
    const boxA = new SecretBox(KEY_A);
    const sealed = {
      apiKey: boxA.encrypt("os-api-key"),
      proxyUrl: "socks5://proxy.example.net:1080",
      proxySecret: boxA.encrypt(JSON.stringify({ username: "u", password: "proxy-pw" })),
      cookie: boxA.encrypt("cf_clearance=abc"),
      cookieUpdatedAt: boxA.encrypt("2026-10-28T10:00:00.000Z"),
    };
    await ctx.handle.db
      .insertInto("subtitle_providers")
      .values({ id: "sp-1", name: "OpenSubtitles", kind: "opensubtitles", settings: JSON.stringify(sealed), enabled: 1, priority: 0, created_at: nowIso() })
      .execute();
    expect(await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A)).hasEncryptedSecrets()).toBe(true);
    // the only secrets live in subtitle_providers: a wrong key must fail closed
    expect((await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B)).validate()).state).toBe("key_mismatch");

    const res = await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B, [KEY_A])).rotate();
    expect(res.values).toBe(4);
    expect((await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B)).validate()).state).toBe("ok");
    const row = await ctx.handle.db.selectFrom("subtitle_providers").select("settings").where("id", "=", "sp-1").executeTakeFirstOrThrow();
    const after = JSON.parse(row.settings) as Record<string, string>;
    const boxB = new SecretBox(KEY_B);
    expect(after.proxyUrl).toBe(sealed.proxyUrl);
    expect(boxB.decrypt(after.apiKey!)).toBe("os-api-key");
    expect(boxB.decrypt(after.cookie!)).toBe("cf_clearance=abc");
    expect(boxB.decrypt(after.cookieUpdatedAt!)).toBe("2026-10-28T10:00:00.000Z");
    expect(JSON.parse(boxB.decrypt(after.proxySecret!))).toEqual({ username: "u", password: "proxy-pw" });
  });

  const fingerprint = async (): Promise<string | null> =>
    (await ctx.handle.db.selectFrom("app_settings").select("value").where("key", "=", "secrets.keyFingerprint").executeTakeFirst())?.value ?? null;

  it("V4-S1: validate() proves EVERY stored secret decrypts — a single undecryptable row is a mismatch (not one sample)", async () => {
    await seedSecretUnder(KEY_A); // tmdb provider cred under A (the FIRST store — a one-sample probe would stop here)
    // a SECOND credential row encrypted under a DIFFERENT key B, in the same store
    await ctx.handle.db.insertInto("metadata_provider_credentials").values({ provider: "rogue", secrets: new SecretBox(KEY_B).encrypt(JSON.stringify({ K: "v" })), created_at: nowIso(), updated_at: nowIso() }).execute();
    // the runtime key is A: the tmdb row decrypts, but the rogue B row does NOT → full-scan mismatch
    const status = await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A)).validate();
    expect(status.state).toBe("key_mismatch");
  });

  it("V4-S1: a rotation crashed mid-flight is RESUMED on restart; the fingerprint flips only after every store verifies", async () => {
    await seedSecretUnder(KEY_A);
    await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A)).validate(); // records fingerprint A
    // simulate a crash mid-rotation toward B: a durable record exists, NO stores done yet, rows still
    // under A, and the fingerprint is STILL A (never flipped before verification).
    const rotId = randomUUID();
    await ctx.handle.db.insertInto("secret_rotations").values({ id: rotId, from_fingerprint: SecretBox.fingerprintOf(KEY_A), to_fingerprint: SecretBox.fingerprintOf(KEY_B), state: "reencrypting", progress: JSON.stringify({ doneStores: [] }), reason: null, started_at: nowIso(), updated_at: nowIso(), completed_at: null }).execute();
    expect(await fingerprint()).toBe(SecretBox.fingerprintOf(KEY_A)); // not flipped

    // RESTART: new key current, old key previous → resume completes the rotation
    const svc = new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B, [KEY_A]));
    const resumed = await svc.resumeRotationIfPending();
    expect(resumed.resumed).toBe(true);

    // NOW the fingerprint is B, the record is complete, and B ALONE validates every row
    expect(await fingerprint()).toBe(SecretBox.fingerprintOf(KEY_B));
    expect((await ctx.handle.db.selectFrom("secret_rotations").select("state").where("id", "=", rotId).executeTakeFirstOrThrow()).state).toBe("complete");
    expect((await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B)).validate()).state).toBe("ok");
  });

  it("V4-S1: a rotation that cannot decrypt old data (previous key absent) does NOT flip the fingerprint (fail closed)", async () => {
    await seedSecretUnder(KEY_A);
    await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A)).validate(); // fingerprint A
    // attempt to rotate to B WITHOUT providing A as previous → the A-encrypted rows cannot be decrypted
    const svc = new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_B));
    await expect(svc.rotate()).rejects.toThrow();
    // the deployment is NOT committed to B — the fingerprint is still A, and A still validates
    expect(await fingerprint()).toBe(SecretBox.fingerprintOf(KEY_A));
    expect((await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A)).validate()).state).toBe("ok");
    // the rotation record is left non-terminal (resumable once the previous key is supplied)
    const rot = await ctx.handle.db.selectFrom("secret_rotations").select("state").orderBy("started_at", "desc").executeTakeFirstOrThrow();
    expect(["reencrypting", "verifying", "failed"]).toContain(rot.state);
  });
});

describe("startup key validation → health (H-secret)", () => {
  let tmp: string;
  let ctx: TestDbContext;
  let app: FastifyInstance;
  beforeEach(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-key-"));
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await app?.close();
    await ctx.cleanup();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("a runtime started with the WRONG key reports /system/health unhealthy (SECRETS_LOCKED)", async () => {
    // seed encrypted secrets under KEY_A + record its fingerprint
    await new ProviderCredentialStore(ctx.handle.db, () => undefined, new SecretBox(KEY_A)).set("tmdb", { TMDB_API_KEY: "x" });
    await new SecretsKeyService(ctx.handle.db, new SecretBox(KEY_A)).validate();

    // boot a runtime with the WRONG key
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(ctx.handle.db, { pollMs: 25, dataDir: tmp, masterKey: KEY_B });
    app = await buildApp({ config, dbHandle: ctx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
    await app.ready();
    await runtime.start(); // validation runs here
    expect(runtime.secretsKeyStatus()?.state).toBe("key_mismatch");

    await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
    const health = await app.inject({ method: "GET", url: "/api/v1/system/health" });
    const body = health.json() as { status: string; checks: { name: string; status: string; message?: string }[] };
    expect(body.status).toBe("unhealthy"); // NOT healthy with the wrong key
    const keyCheck = body.checks.find((c) => c.name === "secrets-key");
    expect(keyCheck?.status).toBe("unhealthy");
    expect(keyCheck?.message).toContain("SECRETS_LOCKED");
    await runtime.stop();
  });
});

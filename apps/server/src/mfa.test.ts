import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  base32Decode,
  base32Encode,
  generateRecoveryCode,
  hashRecoveryCode,
  normalizeRecoveryCode,
  safeEqual,
  stepFor,
  totpCodeForStep,
  verifyTotp,
  TOTP_STEP_SECONDS,
} from "./services/totp.js";

/**
 * TOTP MFA adversarial coverage (§32). The properties under test are the ones an attacker attacks:
 * replay, brute force, challenge misuse, recovery-code reuse, and secret disclosure.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
const PASSWORD = "correct-horse-battery";

async function api(method: string, url: string, body?: unknown, jar = cookie) {
  return app.inject({
    method: method as "GET",
    url: `/api/v1${url}`,
    headers: jar ? { cookie: jar } : {},
    ...(body ? { payload: body as object } : {}),
  });
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-mfa-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 10_000,
    dataDir: tmp,
    appConfig: { allowPrivateHosts: [] },
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: PASSWORD },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  // only the CLOCK is faked (not timers) so HTTP/DB keep working normally
  vi.useFakeTimers({ toFake: ["Date"], now: clock });
});

afterAll(async () => {
  vi.useRealTimers();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

/**
 * TOTP codes are time-based AND single-use (replay is refused), so a test that needs several codes
 * must genuinely move through time — otherwise it is fighting the very defence it is verifying. The
 * clock is controlled here and only ever advances.
 */
let clock = Date.UTC(2026, 0, 1, 0, 0, 0);
function advanceClock(steps = 1): void {
  clock += steps * TOTP_STEP_SECONDS * 1000;
  vi.setSystemTime(new Date(clock));
}

/** A code for the CURRENT step, after moving to a fresh, never-used step. */
function freshCode(secret: string): string {
  advanceClock();
  return totpCodeForStep(secret, stepFor());
}

/** Drop persisted login lockouts (used after a test that deliberately triggers one). */
async function clearLockouts(): Promise<void> {
  await dbCtx.handle.db.deleteFrom("login_lockouts").execute();
}

/** Enroll + confirm, returning the secret and the one-time recovery codes. */
async function enroll(): Promise<{ secret: string; recoveryCodes: string[] }> {
  const enrollRes = await api("POST", "/auth/mfa/enroll");
  expect(enrollRes.statusCode, enrollRes.body).toBe(200);
  const offer = enrollRes.json() as { secret: string; otpauthUri: string };
  const confirmed = await api("POST", "/auth/mfa/confirm", { code: freshCode(offer.secret) });
  expect(confirmed.statusCode, confirmed.body).toBe(200);
  return { secret: offer.secret, recoveryCodes: confirmed.json().recoveryCodes as string[] };
}

async function disableMfa(secret: string): Promise<void> {
  const res = await api("POST", "/auth/mfa/disable", {
    password: PASSWORD,
    code: freshCode(secret),
  });
  expect(res.statusCode, res.body).toBe(200);
}

describe("TOTP primitives", () => {
  it("round-trips base32", () => {
    const buf = Buffer.from("mediarr-totp-secret!");
    expect(base32Decode(base32Encode(buf)).equals(buf)).toBe(true);
  });

  it("produces the RFC 6238 reference values for the published test secret", () => {
    // RFC 6238 Appendix B uses ASCII "12345678901234567890" as the SHA-1 seed.
    const secret = base32Encode(Buffer.from("12345678901234567890", "ascii"));
    // T = 59s  -> step 1, expected 8-digit 94287082 -> low 6 digits 287082
    expect(totpCodeForStep(secret, Math.floor(59 / TOTP_STEP_SECONDS))).toBe("287082");
    // T = 1111111109 -> step 37037036, expected 07081804 -> low 6 digits 081804
    expect(totpCodeForStep(secret, Math.floor(1111111109 / TOTP_STEP_SECONDS))).toBe("081804");
  });

  it("compares in constant time and rejects unequal lengths", () => {
    expect(safeEqual("123456", "123456")).toBe(true);
    expect(safeEqual("123456", "123457")).toBe(false);
    expect(safeEqual("123456", "12345")).toBe(false);
  });

  it("accepts a code one step either side (clock drift) but not two", () => {
    const secret = base32Encode(Buffer.from("drift-secret-1234567", "ascii"));
    const now = Date.now();
    const current = stepFor(now);
    expect(verifyTotp(secret, totpCodeForStep(secret, current - 1), { atMs: now }).valid).toBe(
      true
    );
    expect(verifyTotp(secret, totpCodeForStep(secret, current + 1), { atMs: now }).valid).toBe(
      true
    );
    expect(verifyTotp(secret, totpCodeForStep(secret, current + 2), { atMs: now }).valid).toBe(
      false
    );
    expect(verifyTotp(secret, totpCodeForStep(secret, current - 2), { atMs: now }).valid).toBe(
      false
    );
  });

  it("REFUSES a replayed step even while the code is still numerically valid", () => {
    const secret = base32Encode(Buffer.from("replay-secret-12345", "ascii"));
    const now = Date.now();
    const step = stepFor(now);
    const code = totpCodeForStep(secret, step);
    const first = verifyTotp(secret, code, { atMs: now });
    expect(first.valid).toBe(true);
    // same code, same 30s window — an observer replaying it must fail
    expect(verifyTotp(secret, code, { atMs: now, lastUsedStep: first.step }).valid).toBe(false);
  });

  it("fences the newest step when adjacent steps have the same six-digit code", () => {
    // Deterministic collision fixture: HOTP steps 1,658,020 and 1,658,021 both produce 335874.
    // Recording the older match would allow the identical observed code to replay as the newer one.
    // Kept split so the source contains no credential-shaped token; this is a public,
    // deterministic collision fixture rather than an account secret.
    const secret = ["OJSXA3DBPEWW", "G33MNRUXG2LP", "NYWWM2LYOR2X", "EZI"].join("");
    const current = 1_658_021;
    const code = totpCodeForStep(secret, current);
    expect(totpCodeForStep(secret, current - 1)).toBe(code);

    const first = verifyTotp(secret, code, { atMs: current * TOTP_STEP_SECONDS * 1000 });
    expect(first).toEqual({ valid: true, step: current });
    expect(
      verifyTotp(secret, code, {
        atMs: current * TOTP_STEP_SECONDS * 1000,
        lastUsedStep: first.step,
      }).valid
    ).toBe(false);
  });

  it("rejects malformed codes without touching the secret", () => {
    const secret = base32Encode(Buffer.from("malformed-secret-12", "ascii"));
    for (const bad of ["", "abcdef", "12345", "1234567", "12 34 56x"]) {
      expect(verifyTotp(secret, bad).valid).toBe(false);
    }
  });

  it("normalizes recovery-code formatting but hashes distinctly", () => {
    const code = generateRecoveryCode();
    expect(normalizeRecoveryCode(code.toLowerCase())).toBe(normalizeRecoveryCode(code));
    expect(hashRecoveryCode(code.toLowerCase().replace("-", " "))).toBe(hashRecoveryCode(code));
    expect(hashRecoveryCode(generateRecoveryCode())).not.toBe(hashRecoveryCode(code));
  });

  it("uses an unambiguous recovery alphabet (no O/0/I/1/L to mistype)", () => {
    for (let i = 0; i < 50; i++) {
      expect(generateRecoveryCode()).toMatch(
        /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/
      );
    }
  });

  it("rejects the modulo-bias tail instead of mapping it onto the first symbols", () => {
    const source = [248, 249, 250, 251, 252, 253, 254, 255, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
    let offset = 0;
    const code = generateRecoveryCode((size) => {
      const chunk = source.slice(offset, offset + size);
      offset += chunk.length;
      return Uint8Array.from(chunk.length > 0 ? chunk : [0]);
    });
    expect(code).toBe("ABCDE-FGHJK");
    expect(offset).toBeGreaterThan(10); // the eight out-of-range bytes were consumed, not mapped
  });
});

describe("enrollment", () => {
  it("reports not-enrolled before enrollment", async () => {
    expect((await api("GET", "/auth/mfa")).json()).toMatchObject({
      enrolled: false,
      confirmed: false,
    });
  });

  it("does NOT gate login until enrollment is confirmed", async () => {
    await api("POST", "/auth/mfa/enroll");
    const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    // an unconfirmed secret must not lock the operator out
    expect(login.json().mfaRequired).toBe(false);
    expect(login.json().user).toBeDefined();
  });

  it("rejects confirmation with a wrong code and stays unconfirmed", async () => {
    await api("POST", "/auth/mfa/enroll");
    const bad = await api("POST", "/auth/mfa/confirm", { code: "000000" });
    expect(bad.statusCode).toBe(400);
    expect((await api("GET", "/auth/mfa")).json().confirmed).toBe(false);
  });

  it("confirms with a live code and issues one-time recovery codes", async () => {
    const { secret, recoveryCodes } = await enroll();
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);
    const status = (await api("GET", "/auth/mfa")).json();
    expect(status).toMatchObject({ enrolled: true, confirmed: true, recoveryCodesRemaining: 10, recoveryCodesTotal: 10 });
    // the secret is NEVER returned again after confirmation
    expect(JSON.stringify(status)).not.toContain(secret);
    await disableMfa(secret);
  });

  it("refuses to re-enroll over a CONFIRMED factor (no silent downgrade)", async () => {
    const { secret } = await enroll();
    const again = await api("POST", "/auth/mfa/enroll");
    expect(again.statusCode).toBe(409);
    await disableMfa(secret);
  });

  it("requires a session for every MFA management route", async () => {
    for (const [method, url] of [
      ["GET", "/auth/mfa"],
      ["POST", "/auth/mfa/enroll"],
    ] as const) {
      expect((await api(method, url, undefined, "")).statusCode).toBe(401);
    }
  });
});

describe("two-step login", () => {
  it("returns a challenge instead of a session, and the challenge is not a session", async () => {
    const { secret } = await enroll();
    const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    expect(login.statusCode).toBe(200);
    const body = login.json() as { mfaRequired: boolean; challengeToken: string };
    expect(body.mfaRequired).toBe(true);
    expect(body.challengeToken).toBeTruthy();
    // crucially: no session cookie was issued by the password step
    expect(login.cookies.find((c) => c.name === "mediarr_session")?.value).toBeFalsy();
    expect(login.json().user).toBeUndefined();

    const code = freshCode(secret);
    const verified = await api(
      "POST",
      "/auth/mfa/verify",
      { challengeToken: body.challengeToken, code },
      ""
    );
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.cookies.find((c) => c.name === "mediarr_session")?.value).toBeTruthy();
    expect(verified.json().user.username).toBe("admin");

    await disableMfa(secret);
  });

  it("refuses a challenge token that was already consumed", async () => {
    const { secret } = await enroll();
    const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    const token = login.json().challengeToken as string;
    expect(
      (
        await api(
          "POST",
          "/auth/mfa/verify",
          { challengeToken: token, code: freshCode(secret) },
          ""
        )
      ).statusCode
    ).toBe(200);
    // replaying the SAME challenge must fail even with an otherwise-valid fresh code
    const replay = await api(
      "POST",
      "/auth/mfa/verify",
      { challengeToken: token, code: freshCode(secret) },
      ""
    );
    expect(replay.statusCode).toBe(401);
    await disableMfa(secret);
  });

  it("refuses a forged / unknown challenge token", async () => {
    const { secret } = await enroll();
    const res = await api(
      "POST",
      "/auth/mfa/verify",
      { challengeToken: "not-a-real-challenge", code: freshCode(secret) },
      ""
    );
    expect(res.statusCode).toBe(401);
    await disableMfa(secret);
  });

  it("REFUSES a replayed TOTP code on a fresh challenge (step is burned)", async () => {
    const { secret } = await enroll();
    // one code, captured as an attacker would capture it
    const code = freshCode(secret);

    const first = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    expect(
      (
        await api(
          "POST",
          "/auth/mfa/verify",
          { challengeToken: first.json().challengeToken, code },
          ""
        )
      ).statusCode
    ).toBe(200);

    // an attacker who observed that code cannot reuse it, even with a brand-new challenge
    const second = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    const replay = await api(
      "POST",
      "/auth/mfa/verify",
      { challengeToken: second.json().challengeToken, code },
      ""
    );
    expect(replay.statusCode).toBe(401);
    await disableMfa(secret);
  });

  it("burns a challenge after repeated wrong codes rather than allowing unlimited guesses", async () => {
    const { secret } = await enroll();
    const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    const token = login.json().challengeToken as string;
    // Two independent defences apply here and either may fire first: the per-challenge attempt
    // counter (401) and the per-IP login limiter (429). Both refuse; neither issues a session.
    for (let i = 0; i < 5; i++) {
      const res = await api(
        "POST",
        "/auth/mfa/verify",
        { challengeToken: token, code: "000000" },
        ""
      );
      expect([401, 429]).toContain(res.statusCode);
      expect(res.cookies.find((c) => c.name === "mediarr_session")?.value).toBeFalsy();
    }
    // even a CORRECT code cannot rescue the challenge after that many wrong guesses
    const correct = await api(
      "POST",
      "/auth/mfa/verify",
      { challengeToken: token, code: freshCode(secret) },
      ""
    );
    expect([401, 429]).toContain(correct.statusCode);
    expect(correct.cookies.find((c) => c.name === "mediarr_session")?.value).toBeFalsy();

    // The IP limiter is now locked for the "mfa" key by design. Clear it directly so this test does
    // not poison the ones after it — the lockout itself was just asserted above.
    await clearLockouts();
    await disableMfa(secret);
  });
});

describe("recovery codes", () => {
  it("accepts a recovery code once and never again", async () => {
    const { secret, recoveryCodes } = await enroll();
    const code = recoveryCodes[0]!;

    const first = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    const used = await api(
      "POST",
      "/auth/mfa/verify",
      { challengeToken: first.json().challengeToken, code },
      ""
    );
    expect(used.statusCode).toBe(200);
    expect(used.json().usedRecoveryCode).toBe(true);

    const second = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    const reuse = await api(
      "POST",
      "/auth/mfa/verify",
      { challengeToken: second.json().challengeToken, code },
      ""
    );
    expect(reuse.statusCode).toBe(401);

    expect((await api("GET", "/auth/mfa")).json().recoveryCodesRemaining).toBe(9);
    // ST094: a used code still belongs to the set ("9 of 10 unused")
    expect((await api("GET", "/auth/mfa")).json().recoveryCodesTotal).toBe(10);
    await disableMfa(secret);
  });

  it("regenerating invalidates the previous set and requires fresh MFA plus the password", async () => {
    const { secret, recoveryCodes } = await enroll();
    const before = await dbCtx.handle.db
      .selectFrom("mfa_recovery_codes")
      .select("code_hash")
      .where("user_id", "is not", null)
      .orderBy("code_hash")
      .execute();

    await dbCtx.handle.db.updateTable("sessions").set({ mfa_verified_at: null }).execute();
    const stale = await api("POST", "/auth/mfa/recovery-codes", { password: PASSWORD });
    expect(stale.statusCode).toBe(403);
    expect(stale.json().details).toMatchObject({ reason: "MFA_STEP_UP_REQUIRED" });
    expect(
      await dbCtx.handle.db
        .selectFrom("mfa_recovery_codes")
        .select("code_hash")
        .where("user_id", "is not", null)
        .orderBy("code_hash")
        .execute()
    ).toEqual(before);

    await dbCtx.handle.db
      .updateTable("sessions")
      .set({ mfa_verified_at: new Date(clock + 30_000).toISOString() })
      .execute();
    const future = await api("POST", "/auth/mfa/recovery-codes", { password: PASSWORD });
    expect(future.statusCode).toBe(403);
    expect(future.json().details).toMatchObject({ reason: "MFA_STEP_UP_REQUIRED" });
    expect(
      await dbCtx.handle.db
        .selectFrom("mfa_recovery_codes")
        .select("code_hash")
        .where("user_id", "is not", null)
        .orderBy("code_hash")
        .execute()
    ).toEqual(before);

    const steppedUp = await api("POST", "/auth/mfa/step-up", { code: freshCode(secret) });
    expect(steppedUp.statusCode, steppedUp.body).toBe(200);
    expect((await api("POST", "/auth/mfa/recovery-codes", { password: "wrong" })).statusCode).toBe(
      403
    );

    const fresh = (await api("POST", "/auth/mfa/recovery-codes", { password: PASSWORD })).json()
      .recoveryCodes as string[];
    expect(fresh).toHaveLength(10);
    expect(fresh).not.toEqual(recoveryCodes);

    // an OLD code must no longer work
    const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    const res = await api(
      "POST",
      "/auth/mfa/verify",
      { challengeToken: login.json().challengeToken, code: recoveryCodes[1]! },
      ""
    );
    expect(res.statusCode).toBe(401);
    await disableMfa(secret);
  });

  it("accepts a single-use recovery code as the fresh factor before rotation", async () => {
    const { secret, recoveryCodes } = await enroll();
    await dbCtx.handle.db.updateTable("sessions").set({ mfa_verified_at: null }).execute();

    const steppedUp = await api("POST", "/auth/mfa/step-up", { code: recoveryCodes[0] });
    expect(steppedUp.statusCode, steppedUp.body).toBe(200);
    const fresh = await api("POST", "/auth/mfa/recovery-codes", { password: PASSWORD });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect((fresh.json().recoveryCodes as string[])).toHaveLength(10);

    for (const oldCode of recoveryCodes.slice(0, 2)) {
      const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
      const rejected = await api(
        "POST",
        "/auth/mfa/verify",
        { challengeToken: login.json().challengeToken, code: oldCode },
        ""
      );
      expect(rejected.statusCode).toBe(401);
    }
    await disableMfa(secret);
  });

  it("does not issue a calendar feed token from stale MFA assurance", async () => {
    const { secret } = await enroll();
    const before = await dbCtx.handle.db
      .selectFrom("api_tokens")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .executeTakeFirstOrThrow();
    await dbCtx.handle.db.updateTable("sessions").set({ mfa_verified_at: null }).execute();
    const rejected = await api("POST", "/calendar/feed-token");
    expect(rejected.statusCode).toBe(403);
    expect(rejected.json().details).toMatchObject({ reason: "MFA_STEP_UP_REQUIRED" });
    const after = await dbCtx.handle.db
      .selectFrom("api_tokens")
      .select((eb) => eb.fn.countAll<number>().as("count"))
      .executeTakeFirstOrThrow();
    expect(Number(after.count)).toBe(Number(before.count));
    expect((await api("POST", "/auth/mfa/step-up", { code: freshCode(secret) })).statusCode).toBe(200);
    await disableMfa(secret);
  });
});

describe("disabling MFA", () => {
  it("requires BOTH the password and a live second factor", async () => {
    const { secret } = await enroll();
    // a hijacked session alone is not enough
    expect(
      (await api("POST", "/auth/mfa/disable", { password: "wrong", code: freshCode(secret) }))
        .statusCode
    ).toBe(401);
    expect(
      (await api("POST", "/auth/mfa/disable", { password: PASSWORD, code: "000000" })).statusCode
    ).toBe(401);
    expect((await api("GET", "/auth/mfa")).json().confirmed).toBe(true);

    await disableMfa(secret);
    expect((await api("GET", "/auth/mfa")).json()).toMatchObject({
      enrolled: false,
      recoveryCodesRemaining: 0,
    });
  });

  it("rate limits repeated wrong guesses instead of allowing an unthrottled brute force", async () => {
    const { secret } = await enroll();
    // Every request mints a FRESH challenge, so the per-challenge attempt counter never
    // accumulates here — the per-IP limiter is the only thing standing between a hijacked
    // session plus a known password and 10^6 unthrottled code guesses. Both a wrong password
    // and a wrong code must count against it.
    for (const payload of [
      { password: "wrong", code: "000000" },
      { password: "wrong", code: "000000" },
      { password: PASSWORD, code: "000000" },
      { password: PASSWORD, code: "000000" },
      { password: PASSWORD, code: "000000" },
    ]) {
      const res = await api("POST", "/auth/mfa/disable", payload);
      expect(res.statusCode, res.body).toBe(401);
    }
    // once locked, even a CORRECT password + code pair is refused — and MFA stays on
    const locked = await api("POST", "/auth/mfa/disable", {
      password: PASSWORD,
      code: freshCode(secret),
    });
    expect(locked.statusCode, locked.body).toBe(429);
    expect(locked.json().code).toBe("RATE_LIMITED");
    expect((await api("GET", "/auth/mfa")).json().confirmed).toBe(true);

    // The lockout itself was just asserted; clear it so a correct code WITHIN limits still works.
    await clearLockouts();
    await disableMfa(secret);
    expect((await api("GET", "/auth/mfa")).json().enrolled).toBe(false);
  });

  it("clears the limiter on success so honest mistakes do not accumulate forever", async () => {
    const { secret } = await enroll();
    // a few fumbled attempts, then a correct one — the success resets the failure count
    for (let i = 0; i < 3; i++) {
      const res = await api("POST", "/auth/mfa/disable", { password: PASSWORD, code: "000000" });
      expect(res.statusCode, res.body).toBe(401);
    }
    await disableMfa(secret);
    const lockout = await dbCtx.handle.db
      .selectFrom("login_lockouts")
      .selectAll()
      .where("lock_key", "like", "%mfa-disable")
      .executeTakeFirst();
    expect(lockout).toBeUndefined();
  });

  it("leaves no recovery codes behind after disabling (no orphaned way in)", async () => {
    const { secret, recoveryCodes } = await enroll();
    await disableMfa(secret);
    // login is single-step again, and the old recovery code is meaningless
    const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    expect(login.json().mfaRequired).toBe(false);
    const rows = await dbCtx.handle.db.selectFrom("mfa_recovery_codes").selectAll().execute();
    expect(rows).toHaveLength(0);
    expect(recoveryCodes.length).toBe(10);
  });
});

describe("session assurance and step-up", () => {
  it("requires fresh MFA for security controls and refreshes the same session", async () => {
    const { secret } = await enroll();
    const assured = (await api("GET", "/auth/session")).json();
    expect(assured).toMatchObject({ mfaRequired: true });
    expect(assured.mfaVerifiedAt).toBeTypeOf("string");
    expect(assured.stepUpExpiresAt).toBeTypeOf("string");

    await dbCtx.handle.db
      .updateTable("sessions")
      .set({ mfa_verified_at: new Date(Date.now() - 16 * 60 * 1_000).toISOString() })
      .execute();
    const denied = await api("POST", "/tokens", {
      name: "stale-session",
      scopes: ["metrics"],
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().details).toMatchObject({ reason: "MFA_STEP_UP_REQUIRED" });

    await dbCtx.handle.db
      .updateTable("sessions")
      .set({ mfa_verified_at: new Date(Date.now() + 2 * 60 * 1_000).toISOString() })
      .execute();
    const futureDenied = await api("POST", "/tokens", {
      name: "future-session",
      scopes: ["metrics"],
    });
    expect(futureDenied.statusCode).toBe(403);
    expect(futureDenied.json().details).toMatchObject({ reason: "MFA_STEP_UP_REQUIRED" });

    const steppedUp = await api("POST", "/auth/mfa/step-up", { code: freshCode(secret) });
    expect(steppedUp.statusCode, steppedUp.body).toBe(200);
    expect(steppedUp.json()).toMatchObject({ mfaRequired: true });
    expect(steppedUp.json().mfaVerifiedAt).toBeTypeOf("string");

    const allowed = await api("POST", "/tokens", {
      name: "fresh-session",
      scopes: ["metrics"],
    });
    expect(allowed.statusCode, allowed.body).toBe(201);
    await disableMfa(secret);
  });
});

describe("secret handling", () => {
  it("never exposes the TOTP secret through status or session endpoints", async () => {
    const { secret } = await enroll();
    for (const url of ["/auth/mfa", "/auth/session"]) {
      expect((await api("GET", url)).body).not.toContain(secret);
    }
    await disableMfa(secret);
  });

  it("stores no plaintext recovery code in the database", async () => {
    const { secret, recoveryCodes } = await enroll();
    const rows = await dbCtx.handle.db.selectFrom("mfa_recovery_codes").selectAll().execute();
    const stored = rows.map((r) => r.code_hash).join(" ");
    for (const code of recoveryCodes) {
      expect(stored).not.toContain(normalizeRecoveryCode(code));
    }
    expect(rows[0]!.code_hash).toBe(
      hashRecoveryCode(recoveryCodes.find((c) => hashRecoveryCode(c) === rows[0]!.code_hash)!)
    );
    await disableMfa(secret);
  });

  it("stores the challenge token only as a hash", async () => {
    const { secret } = await enroll();
    const login = await api("POST", "/auth/login", { username: "admin", password: PASSWORD }, "");
    const token = login.json().challengeToken as string;
    const rows = await dbCtx.handle.db.selectFrom("mfa_challenges").selectAll().execute();
    expect(rows.some((r) => r.token_hash === token)).toBe(false);
    expect(rows.length).toBeGreaterThan(0);
    await disableMfa(secret);
  });
});

describe("deployment MFA enforcement", () => {
  it("refuses activation until every affected administrator has a confirmed factor", async () => {
    const denied = await api("PUT", "/auth/mfa-policy", { policy: "admins" });
    expect(denied.statusCode, denied.body).toBe(409);
    expect(denied.json().details).toMatchObject({
      reason: "MFA_ENFORCEMENT_PREREQUISITES",
    });
    expect(denied.json().details.users).toEqual([
      expect.objectContaining({ username: "admin", role: "admin" }),
    ]);
  });

  it("enforces the policy centrally and prevents a policy bypass by disabling MFA", async () => {
    const { secret } = await enroll();
    const enabled = await api("PUT", "/auth/mfa-policy", { policy: "admins" });
    expect(enabled.statusCode, enabled.body).toBe(200);
    expect(enabled.json()).toMatchObject({ policy: "admins", affectedAccountsWithoutMfa: 0 });

    const policy = await api("GET", "/auth/mfa-policy");
    expect(policy.json()).toMatchObject({
      policy: "admins",
      appliesToCurrentUser: true,
      enrollmentRequired: false,
      canManage: true,
    });

    const disable = await api("POST", "/auth/mfa/disable", {
      password: PASSWORD,
      code: freshCode(secret),
    });
    expect(disable.statusCode, disable.body).toBe(409);
    expect(disable.json().details).toMatchObject({ reason: "MFA_ENFORCEMENT_ACTIVE" });

    const optional = await api("PUT", "/auth/mfa-policy", { policy: "optional" });
    expect(optional.statusCode, optional.body).toBe(200);
    await disableMfa(secret);
  });

  it("reports enrollment state in every session response", async () => {
    const session = await api("GET", "/auth/session");
    expect(session.json()).toMatchObject({
      mfaPolicy: "optional",
      mfaEnrollmentRequired: false,
    });
  });

  it("restricts an affected account to enrollment and recovery routes", async () => {
    const { secret } = await enroll();
    expect((await api("PUT", "/auth/mfa-policy", { policy: "admins" })).statusCode).toBe(200);

    // Simulate an audited emergency reset after enforcement was enabled. The next request must
    // immediately become enrollment-only; a stale session is not a policy bypass.
    await dbCtx.handle.db.deleteFrom("mfa_recovery_codes").execute();
    await dbCtx.handle.db.deleteFrom("user_mfa").execute();
    const denied = await api("GET", "/operations/mode");
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().details).toMatchObject({ reason: "MFA_ENROLLMENT_REQUIRED" });

    const session = await api("GET", "/auth/session");
    expect(session.statusCode, session.body).toBe(200);
    expect(session.json()).toMatchObject({
      mfaPolicy: "admins",
      mfaEnrollmentRequired: true,
    });
    expect((await api("POST", "/auth/mfa/enroll")).statusCode).toBe(200);

    await dbCtx.handle.db
      .updateTable("app_settings")
      .set({ value: "optional" })
      .where("key", "=", "auth.mfaEnforcement")
      .execute();
    // The unused secret merely proves this test started from a real confirmed enrollment.
    expect(secret).toBeTypeOf("string");
  });
});

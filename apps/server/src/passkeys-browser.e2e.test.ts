import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { stepFor, totpCodeForStep } from "./services/totp.js";

/**
 * Real browser WebAuthn acceptance lane. Chrome's CDP virtual authenticator performs the actual
 * CTAP2 key generation, attestation and signed assertions; no WebAuthn response is mocked.
 *
 * Run after building the web app:
 *   MEDIARR_WEBAUTHN_BROWSER_E2E=1 pnpm exec vitest run apps/server/src/passkeys-browser.e2e.test.ts
 */
const enabled = process.env.MEDIARR_WEBAUTHN_BROWSER_E2E === "1";
const chromePath =
  process.env.MEDIARR_CHROME_PATH ?? "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

describe.skipIf(!enabled || !existsSync(chromePath))("WebAuthn browser ceremony", () => {
  let app: FastifyInstance;
  let dbCtx: TestDbContext;
  let runtime: Runtime;
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let tmp: string;
  let baseUrl: string;

  beforeAll(async () => {
    tmp = mkdtempSync(path.join(tmpdir(), "mediarr-webauthn-browser-"));
    dbCtx = await createSqliteTestDb();
    const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: tmp,
      MEDIARR_LOG_LEVEL: "error",
    });
    runtime = createRuntime(dbCtx.handle.db, { pollMs: 10_000, dataDir: tmp });
    app = await buildApp({
      config,
      dbHandle: dbCtx.handle,
      runtime,
      webDistDir: path.resolve("apps/web/dist"),
    });
    const listenAddress = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
    baseUrl = `http://localhost:${listenAddress.port}`;
    browser = await chromium.launch({ executablePath: chromePath, headless: true });
    context = await browser.newContext();
    page = await context.newPage();
    page.setDefaultTimeout(5_000);
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    await app?.close();
    await dbCtx?.cleanup();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }, 60_000);

  it("registers, step-ups and signs in with a real CTAP2 assertion", async () => {
    const setup = await context.request.post(`${baseUrl}/api/v1/auth/setup`, {
      data: { username: "admin", password: "correct-horse-battery" },
    });
    expect(setup.ok(), await setup.text()).toBe(true);
    const enrollment = await context.request.post(`${baseUrl}/api/v1/auth/mfa/enroll`);
    expect(enrollment.ok(), await enrollment.text()).toBe(true);
    const { secret } = (await enrollment.json()) as { secret: string };
    const confirm = await context.request.post(`${baseUrl}/api/v1/auth/mfa/confirm`, {
      data: { code: totpCodeForStep(secret, stepFor()) },
    });
    expect(confirm.ok(), await confirm.text()).toBe(true);

    await page.goto(`${baseUrl}/security`);
    await page.getByRole("heading", { name: "Security" }).waitFor();
    await page.getByLabel("Passkey name").fill("Virtual Windows Hello");
    await page.getByLabel("Authenticator").selectOption("localDevice");
    await page.getByRole("button", { name: "Add passkey" }).click();
    await page.getByText("Virtual Windows Hello is ready for second-factor sign-in.").waitFor();

    const stored = await dbCtx.handle.db
      .selectFrom("webauthn_credentials")
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(stored.public_key.length).toBeGreaterThan(20);
    expect(stored.device_type).toMatch(/Device$/);

    // Expire assurance without ending the session, then prove passkey step-up through the real UI.
    await dbCtx.handle.db.updateTable("sessions").set({ mfa_verified_at: null }).execute();
    await page.reload();
    await page.getByRole("button", { name: "Use a passkey" }).click();
    await page
      .getByText(
        "Identity re-verified with your passkey. Sensitive controls are unlocked for 15 minutes."
      )
      .waitFor();

    const regenerated = await context.request.post(
      `${baseUrl}/api/v1/auth/mfa/recovery-codes`,
      { data: { password: "correct-horse-battery" } }
    );
    expect(regenerated.ok(), await regenerated.text()).toBe(true);
    expect(((await regenerated.json()) as { recoveryCodes: string[] }).recoveryCodes).toHaveLength(
      10
    );

    await context.request.post(`${baseUrl}/api/v1/auth/logout`);
    await page.goto(baseUrl);
    await page.getByLabel("Username").fill("admin");
    await page.getByLabel("Password").fill("correct-horse-battery");
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("button", { name: "Sign in with passkey" }).click();
    await page.getByRole("link", { name: "Home", exact: true }).waitFor();
    const session = await context.request.get(`${baseUrl}/api/v1/auth/session`);
    expect(session.ok(), await session.text()).toBe(true);

    const used = await dbCtx.handle.db
      .selectFrom("webauthn_credentials")
      .select(["last_used_at", "counter"])
      .executeTakeFirstOrThrow();
    expect(used.last_used_at).not.toBeNull();
    expect(used.counter).toBeGreaterThanOrEqual(0);
    expect(await page.evaluate("window.isSecureContext")).toBe(true);
  }, 60_000);
});

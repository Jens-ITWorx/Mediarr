import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The ordinary login shell must boot on an HTTP LAN origin. WebAuthn itself still requires HTTPS
 * (except localhost), but eagerly evaluating its browser bundle made the entire React entry fail
 * before it could explain that requirement. Keep the implementation behind the user ceremony.
 */
describe("WebAuthn browser loading boundary", () => {
  it.each([
    ["authentication", new URL("./auth.ts", import.meta.url), "startAuthentication"],
    [
      "registration",
      new URL("./components/PasskeysPanel.tsx", import.meta.url),
      "startRegistration",
    ],
  ])("loads %s code only when a ceremony starts", (_name, file, exportName) => {
    const source = readFileSync(file, "utf8");

    expect(source).not.toMatch(
      new RegExp(
        `^import\\s*\\{[^}]*${exportName}[^}]*\\}\\s*from\\s*["']@simplewebauthn/browser`,
        "m"
      )
    );
    expect(source).toContain('await import("@simplewebauthn/browser")');
  });
});

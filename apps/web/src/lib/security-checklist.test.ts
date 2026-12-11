import { describe, expect, it } from "vitest";
import { passkeyIcon, securityChecklist } from "./security-checklist.js";

describe("ST090 security checklist", () => {
  it("lists the open steps with the panel that fixes each", () => {
    const checks = securityChecklist({
      mfaConfirmed: true,
      passkeys: 0,
      recoveryCodesRemaining: 1,
      tokens: [
        { expiresAt: null, revokedAt: null, expired: false },
        { expiresAt: null, revokedAt: "2026-01-01T00:00:00.000Z", expired: false },
        { expiresAt: "2027-01-01T00:00:00.000Z", revokedAt: null, expired: false },
      ],
    });
    expect(checks.map((c) => [c.key, c.done, c.anchor])).toEqual([
      ["mfa", true, "security-mfa"],
      ["passkey", false, "security-passkeys"],
      ["recoveryCodes", false, "security-mfa"],
      ["tokenExpiry", false, "security-tokens"],
    ]);
    expect(checks.every((c) => (c.done ? c.todo === null : Boolean(c.todo)))).toBe(true);
  });

  it("leaves out what it cannot know instead of guessing", () => {
    const checks = securityChecklist({ mfaConfirmed: false, passkeys: undefined, recoveryCodesRemaining: 5 });
    expect(checks.map((c) => c.key)).toEqual(["mfa"]);
  });
});

describe("passkey icons (VI077)", () => {
  it("reads the device from the name, then from how the key is stored", () => {
    expect(passkeyIcon("iPhone van Jens", "multiDevice", true)).toBe("smartphone");
    expect(passkeyIcon("YubiKey 5C", "singleDevice", false)).toBe("key");
    expect(passkeyIcon("Werklaptop", "singleDevice", false)).toBe("laptop");
    expect(passkeyIcon("Mijn sleutel", "multiDevice", true)).toBe("key");
    expect(passkeyIcon("Passkey 1", "multiDevice", true)).toBe("cloud_sync");
    expect(passkeyIcon("Passkey 2", "singleDevice", false)).toBe("key");
  });
});

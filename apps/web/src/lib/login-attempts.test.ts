import { describe, expect, it } from "vitest";
import { loginAttemptLabel, type LoginAttempt } from "./login-attempts.js";

const row = (patch: Partial<LoginAttempt>): LoginAttempt => ({
  scope: "pair",
  ip: "10.0.0.9",
  username: "admin",
  failures: 3,
  lockedUntil: null,
  lastAttemptAt: "2026-11-10T08:00:00Z",
  ...patch,
});

describe("ST093 login attempt labels", () => {
  it("names the address, the account or both", () => {
    expect(loginAttemptLabel(row({ scope: "address", username: null }))).toContain("10.0.0.9");
    expect(loginAttemptLabel(row({ scope: "account", ip: null }))).toContain("admin");
    const pair = loginAttemptLabel(row({}));
    expect(pair).toContain("10.0.0.9");
    expect(pair).toContain("admin");
  });
  it("never presents the second-factor pseudo-name as an account", () => {
    expect(loginAttemptLabel(row({ username: "mfa" }))).not.toContain("mfa");
  });
});

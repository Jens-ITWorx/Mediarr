import { describe, expect, it } from "vitest";
import { cookieRiskWarning, redactAuthProfile, resolveExtractorAuth, wrapCookieMaterial, type AuthProfile } from "./auth.js";

const cookies: AuthProfile = { id: "p1", name: "Members", mode: "cookies", cookiesFile: "/secrets/cookies.txt", cookieRiskAcknowledged: true };
const poToken: AuthProfile = { id: "p2", name: "mweb", mode: "po-token", poTokenProviderUrl: "http://po-provider:8080" };

describe("auth profiles — conservative, explicit, fail-closed", () => {
  it("defaults to anonymous and only escalates when configured + acknowledged", () => {
    expect(resolveExtractorAuth(null).applied).toBe("anonymous");
    expect(resolveExtractorAuth({ id: "x", name: "n", mode: "anonymous" }).applied).toBe("anonymous");
    expect(resolveExtractorAuth(cookies).applied).toBe("cookies");
    expect(resolveExtractorAuth(cookies).auth?.cookiesFile).toBe("/secrets/cookies.txt");
    expect(resolveExtractorAuth(poToken).applied).toBe("po-token");
    expect(resolveExtractorAuth(poToken).auth?.poTokenProvider).toBe("http://po-provider:8080");
  });

  it("fails CLOSED: cookies without an acknowledged risk fall back to anonymous", () => {
    const notAcked: AuthProfile = { ...cookies, cookieRiskAcknowledged: false };
    const r = resolveExtractorAuth(notAcked);
    expect(r.applied).toBe("anonymous");
    expect(r.reason).toMatch(/not acknowledged/);
  });

  it("attaches the account-restriction risk warning to cookies profiles", () => {
    expect(cookieRiskWarning(cookies)).toMatch(/account restrictions|rate-limiting/);
    expect(cookieRiskWarning(poToken)).toBeNull();
    expect(redactAuthProfile(cookies).warnings.length).toBeGreaterThan(0);
  });
});

describe("SECURITY — auth secrets never leak", () => {
  it("the public/redacted profile exposes only booleans, never secret material", () => {
    const pub = redactAuthProfile(cookies);
    const json = JSON.stringify(pub);
    expect(pub.cookiesConfigured).toBe(true);
    expect(json).not.toContain("/secrets/cookies.txt"); // path is a secret reference, not surfaced
    expect(json).not.toContain("cookiesFile");
  });

  it("cookie material wrapped as Secret redacts through every serialization path", () => {
    const s = wrapCookieMaterial("Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tSECRET_VALUE");
    expect(`${s}`).toBe("[REDACTED]");
    expect(JSON.stringify({ cookie: s })).not.toContain("SECRET_VALUE");
    expect(s.reveal()).toContain("SECRET_VALUE"); // only reveal() exposes it
  });
});

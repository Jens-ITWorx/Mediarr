import { describe, expect, it } from "vitest";
import { redactUrlSecrets } from "./app.js";

describe("OIDC request URL redaction", () => {
  it("redacts ceremony query values from application logs", () => {
    const rendered = redactUrlSecrets(
      "/api/v1/auth/oidc/callback?code=authorization-code&state=csrf-state&session_state=provider-session&error_description=safe-diagnostic"
    );
    expect(rendered).toBe(
      "/api/v1/auth/oidc/callback?code=[REDACTED]&state=[REDACTED]&session_state=[REDACTED]&error_description=safe-diagnostic"
    );
    expect(rendered).not.toContain("authorization-code");
    expect(rendered).not.toContain("csrf-state");
    expect(rendered).not.toContain("provider-session");
  });

  it("retains existing generic secret-query protections", () => {
    expect(redactUrlSecrets("/x?token=t&apikey=a&api_key=b&password=p&secret=s&ok=1")).toBe(
      "/x?token=[REDACTED]&apikey=[REDACTED]&api_key=[REDACTED]&password=[REDACTED]&secret=[REDACTED]&ok=1"
    );
  });
});

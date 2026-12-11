import { describe, expect, it } from "vitest";
import { redactUrlSecrets } from "./app.js";

describe("redactUrlSecrets (R6 — no query-string secrets in logs)", () => {
  it("redacts calendar/webhook token query params", () => {
    expect(redactUrlSecrets("/api/v1/library/calendar.ics?token=abc123&days=30")).toBe(
      "/api/v1/library/calendar.ics?token=[REDACTED]&days=30"
    );
  });
  it("redacts compat apikey and api_key", () => {
    expect(redactUrlSecrets("/api/v3/movie?apikey=SECRET")).toBe("/api/v3/movie?apikey=[REDACTED]");
    expect(redactUrlSecrets("/x?api_key=SECRET&y=1")).toBe("/x?api_key=[REDACTED]&y=1");
  });
  it("leaves non-secret query params intact", () => {
    expect(redactUrlSecrets("/api/v1/search?title=Dune&year=2021")).toBe("/api/v1/search?title=Dune&year=2021");
  });
});

import { describe, expect, it } from "vitest";
import { explainFeedError } from "./feed-error.js";

describe("explainFeedError (OM076)", () => {
  it("turns a status into a reason and a next step", () => {
    expect(explainFeedError("Feed request failed: HTTP 404")).toEqual({ kind: "moved", status: 404, nextStep: "updateUrl" });
    expect(explainFeedError("HTTP 401 Unauthorized")).toEqual({ kind: "auth", status: 401, nextStep: "updateAuth" });
    expect(explainFeedError("status 503")).toEqual({ kind: "server", status: 503, nextStep: "retry" });
  });

  it("recognises transport and parse failures without a status", () => {
    expect(explainFeedError("The feed host timed out")?.kind).toBe("unreachable");
    expect(explainFeedError("Could not parse the RSS document")).toMatchObject({ kind: "invalid", nextStep: "updateUrl" });
    expect(explainFeedError("something odd")).toEqual({ kind: "other", status: null, nextStep: "retry" });
    expect(explainFeedError(null)).toBeNull();
  });
});

import { describe, expect, it } from "vitest";
import { classifyIndexerFailure } from "./indexer-test-failure.js";

describe("indexer test failure types (ST048)", () => {
  it("names the type of failure", () => {
    expect(classifyIndexerFailure("authentication rejected (HTTP 401)").kind).toBe("auth");
    expect(classifyIndexerFailure("Cloudflare challenge not solved").kind).toBe("challenge");
    expect(classifyIndexerFailure("connect ETIMEDOUT 1.2.3.4:443").kind).toBe("timeout");
    expect(classifyIndexerFailure("getaddrinfo ENOTFOUND tracker.example").kind).toBe("dns");
    expect(classifyIndexerFailure("connect ECONNREFUSED 127.0.0.1:9117").kind).toBe("refused");
    expect(classifyIndexerFailure("indexer rate limit (HTTP 429)").kind).toBe("rateLimit");
    expect(classifyIndexerFailure("unparsable XML response").kind).toBe("other");
    expect(classifyIndexerFailure(undefined).kind).toBe("other");
  });

  it("offers a fix only where one exists", () => {
    expect(classifyIndexerFailure("HTTP 403").fix).toBe("Check the API key");
    expect(classifyIndexerFailure("challenge").fix).toBe("Set up FlareSolverr");
    expect(classifyIndexerFailure("indexer rate limit (HTTP 429)").fix).toBeNull();
    expect(classifyIndexerFailure("something else").fix).toBeNull();
  });
});

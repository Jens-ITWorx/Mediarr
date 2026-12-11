import { describe, expect, it } from "vitest";
import { BlockedTargetError, CircuitOpenError, HttpRequestError } from "@mediarr/networking";
import { classifyFeedFetchError, feedFetchFailureMessage } from "./feedFetchError.js";

describe("feed fetch failure classification (D6)", () => {
  const secretUrl = "http://user:pw@10.0.0.5:8080/private/feed.xml?token=abc";

  it.each([
    [new HttpRequestError(`HTTP 404 from ${secretUrl}`, secretUrl, 404), "feed returned HTTP 404"],
    [new HttpRequestError(`HTTP 401 from ${secretUrl}`, secretUrl, 401), "authentication failed"],
    [new HttpRequestError(`HTTP 403 from ${secretUrl}`, secretUrl, 403), "authentication failed"],
    [new BlockedTargetError("10.0.0.5", "private address"), "host not allowed"],
    [new CircuitOpenError("http://10.0.0.5:8080"), "host temporarily unavailable after repeated failures"],
    [Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" }), "timed out"],
    [new HttpRequestError(`failed ${secretUrl}`, secretUrl, undefined, { cause: Object.assign(new Error("x"), { code: "UND_ERR_HEADERS_TIMEOUT" }) }), "timed out"],
    [Object.assign(new Error(`getaddrinfo ENOTFOUND feeds.lan`), { code: "ENOTFOUND" }), "host could not be resolved"],
    [Object.assign(new Error(`connect ECONNREFUSED ${secretUrl}`), { code: "ECONNREFUSED" }), "connection failed"],
    [new Error(`something odd at ${secretUrl}`), "network error"],
  ])("classifies %s", (error, expected) => {
    expect(classifyFeedFetchError(error)).toBe(expected);
    const message = feedFetchFailureMessage(error);
    expect(message).toBe(`could not fetch feed: ${expected}`);
    for (const leak of ["10.0.0.5", "token", "pw", "private", "feeds.lan"]) {
      expect(message).not.toContain(leak);
    }
  });
});

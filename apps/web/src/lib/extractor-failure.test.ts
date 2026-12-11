import { describe, expect, it } from "vitest";
import { extractorFailureKind } from "./extractor-failure.js";

describe("OM115 extractor failure in plain language", () => {
  it.each([
    ["spawn yt-dlp ENOENT", "missing"],
    ["ERROR: [youtube] abc: Sign in to confirm you're not a bot", "blocked"],
    ["HTTP Error 403: Forbidden", "blocked"],
    ["HTTP Error 429: Too Many Requests", "rateLimited"],
    ["ERROR: [youtube] xyz: Private video. Sign in if you've been granted access", "unavailable"],
    ["getaddrinfo ENOTFOUND www.youtube.com", "network"],
    ["ERROR: Unsupported URL: https://example.test/x", "outdated"],
    ["nsig extraction failed: Some formats may be missing", "outdated"],
    ["something odd happened", "unknown"],
  ])("%s → %s", (error, kind) => {
    expect(extractorFailureKind(error)).toBe(kind);
  });
  it("has no failure without an error", () => {
    expect(extractorFailureKind(null)).toBeNull();
    expect(extractorFailureKind("  ")).toBeNull();
  });
});

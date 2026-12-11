import { describe, expect, it } from "vitest";
import { tokenCurlExample } from "./token-usage.js";

describe("token curl example (ST101)", () => {
  it("uses a bearer header for metrics", () => {
    expect(tokenCurlExample(["metrics"], "https://mediarr.lan/", "abc")).toBe(
      "curl -H 'Authorization: Bearer abc' 'https://mediarr.lan/metrics'"
    );
  });

  it("uses X-Api-Key and the status path for compat scopes", () => {
    expect(tokenCurlExample(["compat:sonarr"], "http://h:8080", "t0k")).toBe(
      "curl -H 'X-Api-Key: t0k' 'http://h:8080/compat/sonarr/api/v3/system/status'"
    );
    expect(tokenCurlExample(["compat:lidarr"], "http://h", "x")).toContain("/compat/lidarr/api/v1/system/status");
  });

  it("quotes safely and shows nothing for scopes without one obvious check", () => {
    expect(tokenCurlExample(["metrics"], "http://h", "a'b")).toContain("'Authorization: Bearer a'\\''b'");
    expect(tokenCurlExample(["webhook-ingest"], "http://h", "x")).toBeNull();
  });
});

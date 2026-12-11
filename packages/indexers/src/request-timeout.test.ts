import { describe, expect, it } from "vitest";
import type { HttpRequester, SafeRequestOptions } from "@mediarr/networking";
import { configuredIndexerRequestTimeout, withIndexerRequestTimeout } from "./request-timeout.js";

describe("bounded per-indexer transport budget", () => {
  it.each(["1000", "90000", "120000"])("accepts the supported stored budget %s", (value) => {
    expect(configuredIndexerRequestTimeout(JSON.stringify({ mediarrRequestTimeoutMs: value })))
      .toBe(Number(value));
  });

  it.each(["Infinity", "90000junk", "999", "120001", "-1000", "1000.5", 90000])(
    "does not expand the default budget for invalid legacy %s", (value) => {
      expect(configuredIndexerRequestTimeout(JSON.stringify({ mediarrRequestTimeoutMs: value })))
        .toBeNull();
    }
  );

  it("preserves unconfigured transport behavior", () => {
    const http: HttpRequester = { request: async () => { throw new Error("unused"); } };
    expect(withIndexerRequestTimeout(http, "{}")).toBe(http);
    expect(withIndexerRequestTimeout(http, "invalid-json")).toBe(http);
  });

  it("carries the configured budget, caller signal and stricter request limit to the transport", async () => {
    const requests: SafeRequestOptions[] = [];
    const http: HttpRequester = { request: async (_url, options) => {
      requests.push(options!);
      throw new Error("recorded request");
    } };
    const transport = withIndexerRequestTimeout(http, '{"mediarrRequestTimeoutMs":"90000"}');
    const signal = new AbortController().signal;
    await expect(transport.request("https://indexer.example/api", { signal, maxResponseBytes: 4096 }))
      .rejects.toThrow("recorded request");
    expect(requests[0]).toMatchObject({ timeoutMs: 90_000, signal, maxResponseBytes: 4096 });
    await expect(transport.request("https://indexer.example/api", { timeoutMs: 1000 }))
      .rejects.toThrow("recorded request");
    expect(requests[1]?.timeoutMs).toBe(1000);
  });
});

import { describe, expect, it } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { SlskdClient } from "./client.js";

function fixture(version: unknown) {
  const methods: string[] = [];
  const http: HttpRequester = {
    async request(url, options) {
      methods.push(options?.method ?? "GET");
      expect(new URL(url).pathname).toBe("/api/v0/application");
      const body = Buffer.from(JSON.stringify({ version }));
      return {
        statusCode: 200,
        headers: {},
        body,
        url: String(url),
        text: () => body.toString(),
        json: () => JSON.parse(body.toString()),
      };
    },
  };
  return {
    client: new SlskdClient(http, {
      baseUrl: "http://fixture.invalid",
      getApiKey: async () => "disposable-unit-key",
    }),
    methods,
  };
}

describe("slskd application version contract", () => {
  it.each([
    {
      wire: {
        full: "0.26.2.0 (0.26.2.0+e472ecd7)",
        current: "0.26.2.0",
        isCanary: false,
        isDevelopment: false,
      },
      version: "0.26.2.0",
      batches: true,
    },
    { wire: "0.26.0", version: "0.26.0", batches: true },
    { wire: "0.25.1", version: "0.25.1", batches: false },
    {
      wire: { current: "0.25.1", full: "0.26.2.0 (untrusted banner)" },
      version: "0.25.1",
      batches: false,
    },
    { wire: "1.0.0", version: "1.0.0", batches: true },
  ])(
    "normalizes $version and gates batches from the machine version",
    async ({ wire, version, batches }) => {
      expect(await fixture(wire).client.capabilities()).toEqual({
        reachable: true,
        version,
        supportsSearch: true,
        supportsDownloads: batches,
        supportsTransferProgress: batches,
        supportsCancel: batches,
      });
    }
  );

  it.each([
    undefined,
    null,
    false,
    26,
    [],
    {},
    "",
    "unknown",
    "v0.26.0",
    "0.26",
    "0.26.0junk",
    "0.26.0 trailing",
    { full: "0.26.2.0 (0.26.2.0+e472ecd7)" },
    { current: null, full: "0.26.2.0" },
    { current: 26 },
    { current: {} },
  ])("holds version-gated capabilities for malformed or unavailable version %#", async (wire) => {
    const { client, methods } = fixture(wire);
    expect(await client.capabilities()).toEqual({
      reachable: true,
      version: null,
      supportsSearch: true,
      supportsDownloads: false,
      supportsTransferProgress: false,
      supportsCancel: false,
    });
    await expect(
      client.enqueue("fixture-peer", [{ filename: "fixture.flac", size: 1 }])
    ).rejects.toMatchObject({ kind: "protocol" });
    expect(methods).toEqual(["GET", "GET"]);
  });

  it("never returns the raw version object or unrelated upstream fields", async () => {
    const caps = await fixture({
      current: "0.26.2.0",
      full: "upstream-sensitive-value",
      extra: { private: "not a diagnostic" },
    }).client.capabilities();
    expect(caps.version).toBe("0.26.2.0");
    expect(JSON.stringify(caps)).not.toContain("upstream-sensitive-value");
    expect(JSON.stringify(caps)).not.toContain("not a diagnostic");
  });
});

import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { QBittorrentAdapter } from "./qbittorrent.js";
import type { ClientConfig } from "./types.js";

const config: ClientConfig = {
  id: "qbit",
  name: "Fixture",
  kind: "qbittorrent",
  host: "fixture",
  port: 8080,
  useSsl: false,
  urlBase: null,
  username: "admin",
  password: "test",
  apiKey: null,
  category: null,
  settings: {},
};

function fixture() {
  const calls: { path: string; body: string }[] = [];
  const http = {
    request: async (url: string, init?: { body?: string | Buffer }) => {
      calls.push({ path: new URL(url).pathname, body: init?.body?.toString() ?? "" });
      return {
        statusCode: 200,
        headers: { "set-cookie": "SID=test; Path=/" },
        body: Buffer.from("Ok."),
        url,
        text: () => "Ok.",
        json: () => null,
      } satisfies SafeResponse;
    },
  } as unknown as SafeHttpClient;
  return { adapter: new QBittorrentAdapter(http), calls };
}

describe("qBittorrent transfer limits", () => {
  it("sets global limits in bytes per second and lifts them with 0", async () => {
    const { adapter, calls } = fixture();
    const cap = await mintTestCapability("EXTERNAL_MUTATION", "test");
    await adapter.setTransferLimits(cap, config, {
      downloadBytesPerSecond: 512 * 1024,
      uploadBytesPerSecond: null,
    });
    const limits = calls.filter((call) => call.path.includes("/transfer/"));
    expect(limits).toEqual([
      { path: "/api/v2/transfer/setDownloadLimit", body: "limit=524288" },
      { path: "/api/v2/transfer/setUploadLimit", body: "limit=0" },
    ]);
  });

  it("refuses a non-positive limit and a capability of the wrong class", async () => {
    const { adapter } = fixture();
    await expect(
      adapter.setTransferLimits(await mintTestCapability("EXTERNAL_MUTATION", "test"), config, {
        downloadBytesPerSecond: 0,
        uploadBytesPerSecond: null,
      })
    ).rejects.toThrow(/positive/);
    await expect(
      adapter.setTransferLimits(await mintTestCapability("ACQUISITION", "test"), config, {
        downloadBytesPerSecond: null,
        uploadBytesPerSecond: null,
      })
    ).rejects.toThrow();
  });
});

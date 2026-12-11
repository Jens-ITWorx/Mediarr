import { expect, it, vi } from "vitest";
import type { SafeHttpClient } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { QBittorrentAdapter, type ClientConfig } from "./index.js";

const config: ClientConfig = { id: "fixture", kind: "qbittorrent", name: "Fixture", host: "fixture.invalid", port: 8080, useSsl: false, urlBase: null, username: "fixture", password: null, apiKey: null, category: null, settings: {} };
it("reads native zero/unreported limits and uses only an explicitly authorized idempotent mode set", async () => {
  let mode = "0";
  const writes: string[] = [];
  const request = vi.fn(async (raw: string, options: { method: string; body?: string }) => {
    const pathname = new URL(raw).pathname, login = pathname.endsWith("/login");
    if (options.method === "POST" && !login) { writes.push(`${pathname}?${options.body}`); mode = new URLSearchParams(options.body).get("mode")!; }
    const preferences = { alt_dl_limit: 0, alt_up_limit: 12345 };
    const text = login ? "Ok." : pathname.endsWith("/preferences") ? JSON.stringify(preferences) : mode;
    return { statusCode: 200, headers: login ? { "set-cookie": "SID=fixture" } : {}, url: raw, body: Buffer.from(text), text: () => text, json: () => JSON.parse(text) };
  });
  const adapter = new QBittorrentAdapter({ request } as unknown as SafeHttpClient);
  expect(await adapter.getAlternativeSpeedLimits(config)).toEqual({ enabled: false, downloadBytesPerSecond: 0, uploadBytesPerSecond: 12345 });
  // @ts-expect-error — a forged/missing capability must not reach the native API.
  await expect(adapter.setAlternativeSpeedLimits(null, config, true)).rejects.toThrow();
  expect(writes).toEqual([]);
  const grant = await mintTestCapability("EXTERNAL_MUTATION", "download.setAlternativeSpeedLimits");
  await adapter.setAlternativeSpeedLimits(grant, config, true); await adapter.setAlternativeSpeedLimits(grant, config, true);
  expect(writes).toEqual(["/api/v2/transfer/setSpeedLimitsMode?mode=1", "/api/v2/transfer/setSpeedLimitsMode?mode=1"]);
  expect(await adapter.getAlternativeSpeedLimits(config)).toMatchObject({ enabled: true });
});
it("does not turn a missing or malformed native mode into an off state", async () => {
  const request = async (url: string) => {
    const login = url.endsWith("/login"), text = login ? "Ok." : "unreported";
    return { statusCode: 200, headers: login ? { "set-cookie": "SID=fixture" } : {}, url, body: Buffer.from(text), text: () => text, json: () => ({}) };
  };
  await expect(new QBittorrentAdapter({ request } as unknown as SafeHttpClient).getAlternativeSpeedLimits(config)).rejects.toThrow(/known speed limit mode/);
});

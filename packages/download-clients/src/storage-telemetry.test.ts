import { expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { QBittorrentAdapter, SabnzbdAdapter, NzbgetAdapter, type ClientConfig } from "./index.js";
import { storageHiLo } from "./storage.js";

const config: ClientConfig = { id: "storage", name: "Fixture", kind: "qbittorrent", host: "fixture", port: 8080, useSsl: false,
  urlBase: null, username: "admin", password: "fixture", apiKey: "fixture", category: null, settings: {} };
function response(value: unknown, text = JSON.stringify(value), headers = {}): SafeResponse {
  return { statusCode: 200, headers, body: Buffer.from(text), url: "http://fixture/", json: () => value, text: () => text };
}
it("qBittorrent measures only its reported save/temp paths, drops other preferences, and refuses in-flight path drift", async () => {
  let preferenceReads = 0, drift = false; const paths: string[] = [];
  const adapter = new QBittorrentAdapter({ request: async (raw: string | URL, options: { maxResponseBytes?: number }) => {
    const url = new URL(String(raw));
    if (url.pathname.endsWith("/login")) return response(null, "Ok.", { "set-cookie": "SID=fixture" });
    expect(options.maxResponseBytes).toBe(64 * 1024);
    if (url.pathname.endsWith("/preferences")) {
      preferenceReads++;
      return response({ save_path: drift && preferenceReads % 2 === 0 ? "/changed" : "/complete", temp_path_enabled: true, temp_path: "/incomplete", mail_notification_password: "never-retained" });
    }
    paths.push(url.searchParams.get("path")!); return response(null, url.searchParams.get("path") === "/complete" ? "4294967297" : "0");
  } } as unknown as SafeHttpClient);
  expect(await adapter.getStorage(config)).toEqual([{ role: "default-save", freeBytes: 4294967297, totalBytes: null, approximate: false },
    { role: "incomplete", freeBytes: 0, totalBytes: null, approximate: false }]);
  expect(paths).toEqual(["/complete", "/incomplete"]);
  drift = true; await expect(adapter.getStorage(config)).rejects.toThrow("changed during observation");
  const old = new QBittorrentAdapter({ request: async (raw: string | URL) => {
    if (String(raw).includes("/login")) return response(null, "Ok.", { "set-cookie": "SID=fixture" });
    if (String(raw).includes("/preferences")) return response({ save_path: "/save", temp_path_enabled: false });
    throw new Error("404 unsupported endpoint");
  } } as unknown as SafeHttpClient);
  await expect(old.getStorage(config)).rejects.toThrow("unsupported");
});

it("SAB reports rounded binary GiB separately for download and complete folders, never coercing absent/invalid values", async () => {
  let invalid = false;
  const adapter = new SabnzbdAdapter({ request: async (raw: string | URL) => {
    expect(new URL(String(raw)).searchParams.get("limit")).toBe("1");
    return response({ queue: invalid ? { diskspace1: null, diskspacetotal1: false, diskspace2: "-1" } :
      { diskspace1: "1.25", diskspacetotal1: "100.00", diskspace2: "0.00", diskspacetotal2: "20.00" } });
  } } as unknown as SafeHttpClient);
  expect(await adapter.getStorage(config)).toEqual([{ role: "incomplete", freeBytes: 1.25 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, approximate: true },
    { role: "complete", freeBytes: 0, totalBytes: 20 * 1024 ** 3, approximate: true }]);
  invalid = true; expect((await adapter.getStorage(config)).every(folder => folder.freeBytes === null && folder.totalBytes === null)).toBe(true);
});

it("NZBGet composes exact 64-bit byte fields, leaves legacy InterDir unknown, and rejects overflow", async () => {
  let modern = false;
  const adapter = new NzbgetAdapter({ request: async (_raw: string | URL, options: { body: string }) => {
    expect(JSON.parse(options.body).method).toBe("status");
    return response({ result: { FreeDiskSpaceHi: 1, FreeDiskSpaceLo: 7, ...(modern ? { TotalDiskSpaceHi: 10, TotalDiskSpaceLo: 0,
      FreeInterDiskSpaceHi: 0, FreeInterDiskSpaceLo: 0, TotalInterDiskSpaceHi: 2, TotalInterDiskSpaceLo: 0 } : {}) } });
  } } as unknown as SafeHttpClient);
  expect(await adapter.getStorage(config)).toEqual([{ role: "complete", freeBytes: 2 ** 32 + 7, totalBytes: null, approximate: false },
    { role: "incomplete", freeBytes: null, totalBytes: null, approximate: false }]);
  modern = true; expect((await adapter.getStorage(config))[1]).toMatchObject({ freeBytes: 0, totalBytes: 2 * 2 ** 32 });
  expect(storageHiLo(0x200000, 0)).toBeNull(); expect(storageHiLo(null, 0)).toBeNull(); expect(storageHiLo(0, -1)).toBeNull();
});

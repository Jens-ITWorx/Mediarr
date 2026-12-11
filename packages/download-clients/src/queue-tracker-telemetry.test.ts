import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { QBittorrentAdapter, TransmissionAdapter, SabnzbdAdapter, NzbgetAdapter, type ClientConfig } from "./index.js";
import { mintTestCapability } from "@mediarr/effects/testing";

/** OP038 / OP125: the queue position and tracker text a client reports, never inferred. */

function jsonResponse(value: unknown, headers: SafeResponse["headers"] = {}): SafeResponse {
  const text = JSON.stringify(value);
  return { statusCode: 200, headers, body: Buffer.from(text), url: "http://client/", text: () => text, json: () => value };
}

const config: ClientConfig = {
  id: "c",
  name: "Client",
  kind: "qbittorrent",
  host: "client",
  port: 8080,
  useSsl: false,
  urlBase: null,
  username: "admin",
  password: "pw",
  apiKey: null,
  category: null,
  settings: {},
};

describe("queue and tracker telemetry", () => {
  it("keeps only actual native category fields, including cleared categories, separate from missing/category-label evidence", async () => {
    const qbit = new QBittorrentAdapter({ request: async (raw: string | URL) => String(raw).includes("/auth/login")
      ? { ...jsonResponse(null, { "set-cookie": "SID=fixture" }), text: () => "Ok." }
      : jsonResponse([{ hash: "a", name: "a", state: "downloading", progress: 0, category: "" }, { hash: "b", name: "b", state: "downloading", progress: 0 }]) } as unknown as SafeHttpClient);
    expect((await qbit.getJobs(config)).map(job => job.nativeCategory)).toEqual(["", undefined]);
    const sab = new SabnzbdAdapter({ request: async (raw: string | URL) => jsonResponse(String(raw).includes("mode=queue")
      ? { queue: { slots: [{ nzo_id: "a", filename: "a", status: "Downloading", cat: "" }, { nzo_id: "b", filename: "b", status: "Downloading" }] } }
      : { history: { slots: [{ nzo_id: "c", name: "c", status: "Completed", category: "native" }] } }) } as unknown as SafeHttpClient);
    expect((await sab.getJobs(config)).map(job => job.nativeCategory)).toEqual(["", undefined, "native"]);
    const nzb = new NzbgetAdapter({ request: async (_raw: string | URL, options: { body: string }) => jsonResponse({ result: JSON.parse(options.body).method === "listgroups"
      ? [{ NZBID: 1, NZBName: "a", Status: "DOWNLOADING", Category: "", FileSizeMB: 10, RemainingSizeMB: 5 }, { NZBID: 2, NZBName: "b", Status: "DOWNLOADING", FileSizeMB: 10, RemainingSizeMB: 5 }]
      : [{ NZBID: 3, Kind: "NZB", Name: "c", Category: "native", Status: "SUCCESS/ALL", FileSizeHi: 0, FileSizeLo: 10 }] }) } as unknown as SafeHttpClient);
    expect((await nzb.getJobs(config)).map(job => job.nativeCategory)).toEqual(["", undefined, "native"]);
  });
  it("Transmission writes its correlation label and reads only explicit labels as adoption tags", async () => {
    const calls: { method: string; arguments: Record<string, unknown> }[] = [];
    const adapter = new TransmissionAdapter({ request: async (_url: string, init: { body: string }) => {
      const call = JSON.parse(init.body); calls.push(call);
      return jsonResponse({ result: "success", arguments: call.method === "torrent-add"
        ? { "torrent-added": { hashString: "a".repeat(40) } }
        : { torrents: [{ hashString: "a".repeat(40), name: "a", status: 4, percentDone: 0.5, labels: ["grab-id", 2] }] } });
    } } as unknown as SafeHttpClient);
    await adapter.add(await mintTestCapability("ACQUISITION", "test"), config, { url: "https://example.invalid/release.torrent", correlationId: "grab-id" });
    expect(calls[0]?.arguments).toMatchObject({ labels: ["grab-id"] });
    expect((await adapter.getJobs(config))[0]?.tags).toEqual(["grab-id"]);
    expect(calls[1]?.arguments.fields).toContain("labels");
  });
  it("qBittorrent: priority is the queue position only while queueing is on", async () => {
    const torrent = (hash: string, priority: number, state = "queuedDL") => ({ hash, name: hash, state, progress: 0.1, priority, dlspeed: 5 });
    const http = {
      request: async (url: string) => {
        if (new URL(String(url)).pathname === "/api/v2/auth/login")
          return { ...jsonResponse(null, { "set-cookie": "SID=abc; Path=/" }), text: () => "Ok." } as SafeResponse;
        return jsonResponse([torrent("aaa", 3), torrent("bbb", 0, "downloading"), torrent("ccc", -1)]);
      },
    } as unknown as SafeHttpClient;
    const jobs = new Map((await new QBittorrentAdapter(http).getJobs(config)).map((j) => [j.externalId, j]));
    expect(jobs.get("aaa")?.queuePosition).toBe(3);
    expect(jobs.get("bbb")?.queuePosition).toBeNull();
    expect(jobs.get("ccc")?.queuePosition).toBeNull();
    expect(jobs.get("aaa")?.downloadSpeedBytesPerSecond).toBe(5);
  });

  it("Transmission: queue order, speed and only tracker warnings/errors as tracker state", async () => {
    let requested: string[] = [];
    const http = {
      request: async (_url: string, init: { body?: string }) => {
        const body = JSON.parse(String(init.body)) as { arguments: { fields: string[] } };
        requested = body.arguments.fields;
        return jsonResponse({
          result: "success",
          arguments: {
            torrents: [
              { hashString: "AAA", name: "a", status: 3, percentDone: 0, queuePosition: 2, rateDownload: 0, error: 2, errorString: "Unregistered torrent" },
              { hashString: "BBB", name: "b", status: 4, percentDone: 0.5, queuePosition: 0, rateDownload: 1024, error: 3, errorString: "No data found" },
              { hashString: "CCC", name: "c", status: 4, percentDone: 0.5 },
            ],
          },
        });
      },
    } as unknown as SafeHttpClient;
    const jobs = new Map((await new TransmissionAdapter(http).getJobs({ ...config, kind: "transmission", username: null })).map((j) => [j.externalId, j]));
    expect(requested).toEqual(expect.arrayContaining(["queuePosition", "rateDownload"]));
    expect(jobs.get("aaa")).toMatchObject({ queuePosition: 2, downloadSpeedBytesPerSecond: 0, trackerState: "Unregistered torrent", state: "queued" });
    // a local error (3) is not a tracker state
    expect(jobs.get("bbb")?.trackerState).toBeUndefined();
    expect(jobs.get("bbb")?.queuePosition).toBe(0);
    expect(jobs.get("ccc")?.queuePosition).toBeUndefined();
    expect(jobs.get("ccc")?.downloadSpeedBytesPerSecond).toBeUndefined();
  });
});

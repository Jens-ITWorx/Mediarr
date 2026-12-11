import { describe, expect, it } from "vitest";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { FloodAdapter } from "./flood.js";
import { infohashFromTorrentFile } from "./infohash.js";
import type { ClientConfig } from "./types.js";
const bytes = Buffer.from(
  "d4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:12345678901234567890ee"
);
const hash = infohashFromTorrentFile(bytes)!;
const config: ClientConfig = {
  id: "flood",
  name: "Flood",
  kind: "flood",
  host: "fixture",
  port: 3000,
  useSsl: false,
  urlBase: "/proxy",
  username: "user",
  password: "secret",
  apiKey: null,
  category: "mediarr",
  settings: { downloadDir: "/downloads" },
};
function response(value: unknown): SafeResponse {
  return {
    statusCode: 200,
    headers: {},
    body: Buffer.from(JSON.stringify(value)),
    url: "http://fixture",
    text: () => JSON.stringify(value),
    json: () => value,
  };
}
function fixture(resolve: (url: string, body: unknown) => unknown = () => []) {
  const calls: { url: string; body: unknown; cookie: unknown }[] = [];
  const http: HttpRequester = {
    request: async (url, options) => {
      const address = String(url);
      const body = options?.body ? JSON.parse(String(options.body)) : undefined;
      calls.push({ url: address, body, cookie: options?.headers?.cookie });
      if (address.endsWith("/authenticate"))
        return {
          ...response({ success: true }),
          headers: { "set-cookie": "jwt=session; HttpOnly" },
        };
      if (address === "https://public.example/a.torrent") return { ...response(null), body: bytes };
      return response(resolve(address, body));
    },
  };
  return { adapter: new FloodAdapter(http), calls };
}
describe("Flood adapter", () => {
  it("retains tracker warnings on active/complete jobs but fails a stopped incomplete errored job", async () => {
    for (const [status, percentComplete, expected] of [
      [["downloading", "error"], 50, "downloading"],
      [["complete", "seeding", "error"], 100, "completed"],
      [["complete", "stopped", "error"], 100, "completed"],
      [["stopped", "error"], 50, "failed"],
    ] as const) {
      const row = { hash, name: "Show", directory: "/downloads", status, tags: [], percentComplete };
      const { adapter } = fixture(() => ({ torrents: { [hash]: row } }));
      const [job] = await adapter.getJobs(config);
      expect(job?.state).toBe(expected);
      expect(job?.errorMessage).toMatch(/inspect the client/);
      if (!status.includes("stopped" as never)) expect(job?.trackerState).toMatch(/tracker warning/);
    }
  });
  it("uploads guarded metadata with exact tags, paused state and stable asynchronous identity", async () => {
    const { adapter, calls } = fixture();
    const cap = await mintTestCapability("ACQUISITION", "fixture");
    expect(
      await adapter.add(cap, config, {
        url: "https://public.example/a.torrent",
        paused: true,
        correlationId: "job-id",
      })
    ).toEqual({ externalId: hash });
    expect(calls[0]?.url).toBe("https://public.example/a.torrent");
    expect(calls.at(-1)).toMatchObject({
      url: "http://fixture:3000/proxy/api/torrents/add-files",
      cookie: "jwt=session",
      body: {
        files: [bytes.toString("base64")],
        tags: ["mediarr", "job-id"],
        destination: "/downloads",
        start: false,
        isCompleted: false,
      },
    });
    await expect(adapter.add(cap, config, { url: "file:///etc/passwd" })).rejects.toThrow(
      "Unsupported"
    );
    await expect(adapter.add(cap, config, { fileContent: Buffer.from("html") })).rejects.toThrow(
      "valid torrent"
    );
    expect(calls).toHaveLength(3);
  });
  it("gates completion during checking and filters exact classification tags", async () => {
    const row = {
      hash,
      name: "Show",
      directory: "/downloads",
      status: ["complete", "checking"],
      tags: ["mediarr", "job-id"],
      percentComplete: 100,
      sizeBytes: 100,
      bytesDone: 100,
      downRate: 5,
      upRate: 8,
    };
    const { adapter } = fixture(() => ({ torrents: { [hash]: row } }));
    expect((await adapter.getJobs(config, { category: "mediarr" }))[0]).toMatchObject({
      state: "downloading",
      seeding: false,
      contentPath: "/downloads/Show",
      tags: row.tags,
      uploadSpeedBytesPerSecond: 8,
    });
    expect(await adapter.getJobs(config, { category: "media" })).toEqual([]);
    row.status = ["complete", "seeding"];
    expect((await adapter.getJobs(config))[0]).toMatchObject({ state: "completed", seeding: true });
  });
  it("uses bounded session refresh and invalidates credentials on edits", async () => {
    let attempts = 0;
    const { adapter, calls } = fixture(() => {
      if (++attempts === 1) throw Object.assign(new Error("expired"), { statusCode: 401 });
      return { torrents: {} };
    });
    expect(await adapter.testConnection(config)).toMatchObject({ ok: true });
    expect(calls.filter((x) => x.url.endsWith("authenticate"))).toHaveLength(2);
    await adapter.getJobs({ ...config, password: "replacement" });
    expect(calls.filter((x) => x.url.endsWith("authenticate"))).toHaveLength(3);
    const failed = fixture(() => {
      throw Object.assign(new Error("expired"), { statusCode: 401 });
    });
    expect(await failed.adapter.testConnection(config)).toMatchObject({ ok: false });
    expect(failed.calls).toHaveLength(4);
  });
  it("reads file priorities and only removes the job without its data", async () => {
    const { adapter, calls } = fixture((url) =>
      url.endsWith("contents")
        ? [{ index: 0, path: "Show/episode.mkv", sizeBytes: 10, percentComplete: 50, priority: 0 }]
        : []
    );
    expect(await adapter.getFiles(config, hash)).toEqual([
      { index: 0, path: "Show/episode.mkv", sizeBytes: 10, progress: 0.5, priority: "skip" },
    ]);
    const cap = await mintTestCapability("EXTERNAL_MUTATION", "fixture");
    await expect(adapter.remove(cap, config, hash, { deleteData: true })).rejects.toThrow(
      "disabled"
    );
    expect(calls).toHaveLength(2);
    await adapter.pause(cap, config, hash);
    await adapter.resume(cap, config, hash);
    await adapter.reannounce(cap, config, hash);
    await adapter.remove(cap, config, hash, { deleteData: false });
    expect(calls.at(-1)?.body).toEqual({ hashes: [hash], deleteData: false });
    expect(adapter.capabilities.supportsRemoveWithData).toBe(false);
  });
});

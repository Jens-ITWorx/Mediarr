import { describe, expect, it } from "vitest";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import { SafeHttpClient } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { Aria2Adapter } from "./aria2.js";
import { DownloadDispatchRejected } from "./errors.js";
import type { ClientConfig } from "./types.js";

const ROOT = "aaaaaaaaaaaaaaaa";
const CHILD = "bbbbbbbbbbbbbbbb";
const DIRECT = "cccccccccccccccc";
const torrentBytes = Buffer.from(
  "d4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:12345678901234567890ee"
);
const config: ClientConfig = {
  id: "aria",
  name: "aria2 fixture",
  kind: "aria2",
  host: "fixture",
  port: 6800,
  useSsl: false,
  urlBase: "/proxy",
  username: null,
  password: null,
  apiKey: "private-rpc-secret",
  category: null,
  settings: { downloadDir: "/downloads" },
};
const cap = () => mintTestCapability("EXTERNAL_MUTATION", "aria2.fixture");
const file = (filename: string) => ({
  index: "1",
  path: filename,
  length: "100",
  completedLength: "100",
  selected: "true",
});
const torrent = {
  gid: CHILD,
  status: "active",
  totalLength: "100",
  completedLength: "100",
  uploadLength: "250",
  downloadSpeed: "0",
  uploadSpeed: "50",
  dir: "/downloads",
  bittorrent: { info: { name: "Show" } },
  files: [file("/downloads/Show/episode.mkv")],
};
const direct = {
  gid: DIRECT,
  status: "complete",
  totalLength: "100",
  completedLength: "100",
  downloadSpeed: "0",
  dir: "/downloads",
  files: [file("/downloads/episode.mp3")],
};
type Call = { method: string; params: unknown[]; url: string };
function fixture(resolve: (call: Call) => unknown) {
  const calls: Call[] = [];
  const http: HttpRequester = {
    request: async (url, init) => {
      if (init?.method === "GET") {
        calls.push({ method: "GET", params: [], url: String(url) });
        return { ...response(null), body: torrentBytes };
      }
      const body = JSON.parse(String(init?.body)) as {
        id: string;
        method: string;
        params: unknown[];
      };
      expect(body.params[0]).toBe("token:private-rpc-secret");
      const call = {
        method: body.method.replace("aria2.", ""),
        params: body.params.slice(1),
        url: String(url),
      };
      calls.push(call);
      const result = resolve(call);
      const value = { id: body.id, jsonrpc: "2.0", result };
      return response(value, String(url));
    },
  };
  return { http, calls, adapter: new Aria2Adapter(http) };
}
function response(value: unknown, url = "http://fixture"): SafeResponse {
  const text = JSON.stringify(value);
  return {
    statusCode: 200,
    headers: {},
    body: Buffer.from(text),
    url,
    text: () => text,
    json: () => value,
  };
}

describe("aria2 adapter", () => {
  it("rejects local/credentialed URLs and private metadata targets before any daemon dispatch", async () => {
    const acquisition = await mintTestCapability("ACQUISITION", "fixture");
    const { adapter, calls } = fixture(() => ROOT);
    for (const url of [
      "file:///etc/passwd",
      "ftp://server/file",
      "https://user:password@public.example/file.torrent",
    ]) {
      await expect(adapter.add(acquisition, config, { url })).rejects.toThrow("Unsupported");
    }
    expect(calls).toHaveLength(0);
    const guarded = new Aria2Adapter(new SafeHttpClient({ allowPrivateHosts: [] }));
    await expect(
      guarded.add(acquisition, config, { url: "http://127.0.0.1/private.torrent" })
    ).rejects.toThrow("blocked");
    const html: HttpRequester = {
      request: async () => ({ ...response(null), body: Buffer.from("<html>login page</html>") }),
    };
    await expect(
      new Aria2Adapter(html).add(acquisition, config, {
        url: "https://public.example/file.torrent",
      })
    ).rejects.toThrow("valid torrent");
  });

  it("tests the build feature and fetches torrent metadata through the guarded transport before RPC upload", async () => {
    const { adapter, http, calls } = fixture(({ method }) =>
      method === "getVersion" ? { version: "1.37.0", enabledFeatures: ["BitTorrent"] } : ROOT
    );
    expect(await adapter.testConnection(config)).toEqual({ ok: true, version: "1.37.0" });
    const acquisition = await mintTestCapability("ACQUISITION", "fixture");
    expect(
      await adapter.add(acquisition, config, {
        fileContent: torrentBytes,
        paused: true,
        category: "ignored",
      })
    ).toEqual({ externalId: ROOT });
    expect(calls[1]).toMatchObject({
      method: "addTorrent",
      url: "http://fixture:6800/proxy/jsonrpc",
      params: [
        torrentBytes.toString("base64"),
        [],
        {
          pause: "true",
          dir: "/downloads",
          "allow-overwrite": "false",
          "auto-file-renaming": "false",
        },
      ],
    });
    await new Aria2Adapter(http).add(
      acquisition,
      { ...config, urlBase: "/jsonrpc" },
      { url: "https://public.example/file.torrent" }
    );
    expect(calls[2]).toMatchObject({ method: "GET", url: "https://public.example/file.torrent" });
    expect(calls[3]).toMatchObject({
      method: "addTorrent",
      url: "http://fixture:6800/jsonrpc",
      params: [
        torrentBytes.toString("base64"),
        [],
        { "follow-torrent": "false", "follow-metalink": "false" },
      ],
    });
  });

  it("keeps the parent GID stable across metadata handoff and adapter restart; separates direct jobs", async () => {
    const { http } = fixture(({ method }) =>
      method === "tellActive"
        ? [torrent]
        : method === "tellStopped"
          ? [{ gid: ROOT, status: "complete", followedBy: [CHILD] }, direct]
          : []
    );
    const result = await new Aria2Adapter(http).getJobs(config);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      externalId: ROOT,
      state: "completed",
      contentPath: "/downloads/Show/episode.mkv",
      downloadedBytes: 100,
      seeding: true,
      ratio: 2.5,
      uploadSpeedBytesPerSecond: 50,
    });
    expect((await new Aria2Adapter(http).getJobs(config))[0]?.externalId).toBe(ROOT);
  });

  it("targets child payloads for controls, reads files, and refuses data deletion before making any call", async () => {
    const { adapter, calls } = fixture(({ method, params }) =>
      method === "tellStatus"
        ? params[0] === ROOT
          ? { gid: ROOT, status: "complete", followedBy: [CHILD] }
          : torrent
        : "OK"
    );
    const mutation = await cap();
    await adapter.pause(mutation, config, ROOT);
    await adapter.resume(mutation, config, ROOT);
    await adapter.setPriority(mutation, config, ROOT, "top");
    expect(
      calls.filter((call) => ["pause", "unpause", "changePosition"].includes(call.method))
    ).toEqual([
      expect.objectContaining({ method: "pause", params: [CHILD] }),
      expect.objectContaining({ method: "unpause", params: [CHILD] }),
      expect.objectContaining({ method: "changePosition", params: [CHILD, 0, "POS_SET"] }),
    ]);
    expect(await adapter.getFiles(config, ROOT)).toEqual([
      {
        index: 1,
        path: "/downloads/Show/episode.mkv",
        sizeBytes: 100,
        progress: 1,
        priority: "normal",
      },
    ]);
    const before = calls.length;
    await expect(adapter.remove(mutation, config, ROOT, { deleteData: true })).rejects.toThrow(
      "cannot delete"
    );
    await expect(
      adapter.pause(await mintTestCapability("EXTERNAL_READ", "fixture"), config, ROOT)
    ).rejects.toThrow();
    expect(calls).toHaveLength(before);
    await adapter.remove(mutation, config, ROOT, { deleteData: false });
    expect(calls.at(-1)).toMatchObject({ method: "remove", params: [CHILD] });
  });

  it("does not import while verifying or invent a shared-directory payload path", async () => {
    const job = {
      ...torrent,
      verifiedLength: "40",
      files: [file("/downloads/a.mkv"), { ...file("/downloads/b.mkv"), index: "2" }],
    };
    const { adapter } = fixture(({ method }) => (method === "tellActive" ? [job] : []));
    expect((await adapter.getJobs(config))[0]).toMatchObject({
      state: "downloading",
      contentPath: null,
    });
  });

  it("pages full history and fails closed on ambiguous metadata chains", async () => {
    const firstPage = Array.from({ length: 1000 }, (_, index) => ({
      ...torrent,
      gid: index.toString(16).padStart(16, "0"),
    }));
    const { http, calls } = fixture(({ method, params }) =>
      method === "tellStopped" ? (params[0] === 0 ? firstPage : [torrent]) : []
    );
    expect(await new Aria2Adapter(http).getJobs(config)).toHaveLength(1001);
    expect(calls.some((call) => call.method === "tellStopped" && call.params[0] === 1000)).toBe(
      true
    );
    const ambiguous = fixture(({ method }) =>
      method === "tellActive" ? [{ gid: ROOT, status: "active", followedBy: [CHILD, DIRECT] }] : []
    );
    await expect(ambiguous.adapter.getJobs(config)).rejects.toThrow("multiple payloads");
  });

  it("distinguishes a proven RPC rejection from a lost response without echoing secrets", async () => {
    const denied: HttpRequester = {
      request: async (_url, init) => {
        const { id } = JSON.parse(String(init?.body)) as { id: string };
        return response({
          id,
          error: { code: 1, message: "private-rpc-secret https://secret.example/token" },
        });
      },
    };
    const acquisition = await mintTestCapability("ACQUISITION", "fixture");
    const error = await new Aria2Adapter(denied)
      .add(acquisition, config, {
        url: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DownloadDispatchRejected);
    expect((error as Error).message).not.toMatch(/secret/);
    const lost: HttpRequester = {
      request: async () => {
        throw new Error("connection reset");
      },
    };
    await expect(
      new Aria2Adapter(lost).add(acquisition, config, { url: "https://fixture/file.torrent" })
    ).rejects.not.toBeInstanceOf(DownloadDispatchRejected);
  });
});

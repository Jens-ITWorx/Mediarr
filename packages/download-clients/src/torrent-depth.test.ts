import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { QBittorrentAdapter, TransmissionAdapter, type ClientConfig } from "./index.js";

/**
 * §14/§15 — qBittorrent and Transmission contract depth, asserted at the WIRE level.
 *
 * The endpoints and argument names here are the ones the two projects actually define
 * (qBittorrent WebUI API v2: torrents/files, filePrio, setCategory, setLocation, setShareLimits,
 * trackers, reannounce; Transmission RPC: files/fileStats, files-wanted/files-unwanted,
 * priority-high|normal|low, seedRatioLimit + seedRatioMode, torrent-set-location,
 * torrent-reannounce). Getting a name wrong is silent — the client accepts the request and does
 * nothing — so the names are what these tests pin down, together with the judgement around them:
 * "skip" must actually stop a file downloading, clearing a ratio must restore the global limit
 * rather than seed forever, and a destructive removal must never be implied.
 */

function jsonResponse(value: unknown, headers: SafeResponse["headers"] = {}): SafeResponse {
  const text = JSON.stringify(value);
  return {
    statusCode: 200,
    headers,
    body: Buffer.from(text),
    url: "http://client/",
    text: () => text,
    json: () => value,
  };
}

const externalMutation = () => mintTestCapability("EXTERNAL_MUTATION", "test.torrent");
const wrongCapability = () => mintTestCapability("ACQUISITION", "test.torrent");

// ---------------------------------------------------------------- qBittorrent

interface QbtCall {
  path: string;
  form: Record<string, string> | null;
}

const qbtConfig: ClientConfig = {
  id: "qbt",
  name: "qBit",
  kind: "qbittorrent",
  host: "qbit",
  port: 8080,
  useSsl: false,
  urlBase: null,
  username: "admin",
  password: "adminadmin",
  apiKey: null,
  category: "mediarr",
  settings: {},
};

function fakeQbt(routes: Record<string, unknown>): { http: SafeHttpClient; calls: QbtCall[] } {
  const calls: QbtCall[] = [];
  const http = {
    request: async (url: string, init?: { body?: string }) => {
      const path = new URL(url).pathname;
      if (path === "/api/v2/auth/login") {
        return {
          ...jsonResponse(null, { "set-cookie": "SID=abc; Path=/" }),
          text: () => "Ok.",
        } as SafeResponse;
      }
      const form = init?.body ? Object.fromEntries(new URLSearchParams(init.body)) : null;
      calls.push({ path, form });
      return jsonResponse(routes[path] ?? null);
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
}

const QBT_FILES = [
  { index: 0, name: "Show/S01E01.mkv", size: 1000, progress: 1, priority: 1 },
  { index: 1, name: "Show/S01E02.mkv", size: 2000, progress: 0.5, priority: 6 },
  { index: 2, name: "Show/sample.mkv", size: 50, progress: 0, priority: 0 },
];

describe("qBittorrent depth", () => {
  it("OP041 reports immediate relocation and full torrent bytes instead of selected-file size", async () => {
    const hash = "a".repeat(40),
      routes = {
        "/api/v2/torrents/info": [{ hash, save_path: "/downloads", size: 100, total_size: 1000 }],
      },
      fixture = fakeQbt(routes),
      adapter = new QBittorrentAdapter(fixture.http);
    expect(await adapter.getMoveCompleted(qbtConfig, hash)).toEqual({
      mode: "relocate-now",
      enabled: true,
      path: "/downloads",
      canDisable: false,
      totalSizeBytes: 1000,
    });
    routes["/api/v2/torrents/info"] = [
      { hash: "b".repeat(40), save_path: "/downloads", size: 100, total_size: 1000 },
    ];
    await expect(adapter.getMoveCompleted(qbtConfig, hash)).rejects.toThrow("location");
    expect(fixture.calls.every((call) => call.path === "/api/v2/torrents/info")).toBe(true);
  });
  it("declares only priorities it can round-trip and explains legacy Low intent", () => {
    const { http } = fakeQbt({});
    const descriptor = new QBittorrentAdapter(http).capabilities;
    expect(descriptor.supportedFilePriorities).toEqual(["skip", "normal", "high"]);
    expect(descriptor.filePriorityNormalization.low).toMatchObject({
      normalizedTo: "normal",
    });
    expect(descriptor.filePriorityNormalization.low?.warning).toMatch(/cannot preserve Low/i);
  });

  it("reads the file list with Mediarr priorities", async () => {
    const { http } = fakeQbt({ "/api/v2/torrents/files": QBT_FILES });
    const files = await new QBittorrentAdapter(http).getFiles(qbtConfig, "hash");
    expect(files).toHaveLength(3);
    expect(files[1]).toMatchObject({ index: 1, path: "Show/S01E02.mkv", priority: "high" });
    // 0 is qBittorrent's "do not download" — it must read back as skip, not as "low"
    expect(files[2]!.priority).toBe("skip");
  });

  it("groups a mixed selection into one call per priority value", async () => {
    const { http, calls } = fakeQbt({ "/api/v2/torrents/files": QBT_FILES });
    await new QBittorrentAdapter(http).setFilePriorities(
      await externalMutation(),
      qbtConfig,
      "hash",
      [
        { index: 2, priority: "skip" },
        { index: 0, priority: "high" },
        { index: 1, priority: "high" },
      ]
    );
    const prio = calls.filter((c) => c.path === "/api/v2/torrents/filePrio");
    expect(prio).toHaveLength(2);
    const skip = prio.find((c) => c.form?.priority === "0");
    const high = prio.find((c) => c.form?.priority === "6");
    expect(skip?.form?.id).toBe("2");
    // pipe-delimited ids, per the API
    expect(high?.form?.id).toBe("0|1");
    expect(high?.form?.hash).toBe("hash");
  });

  it("refuses Low instead of silently writing qBittorrent Normal", async () => {
    const { http, calls } = fakeQbt({ "/api/v2/torrents/files": QBT_FILES });
    await expect(
      new QBittorrentAdapter(http).setFilePriorities(await externalMutation(), qbtConfig, "hash", [
        { index: 0, priority: "low" },
      ])
    ).rejects.toThrow(/does not support Low/);
    expect(calls.filter((call) => call.path === "/api/v2/torrents/filePrio")).toHaveLength(0);
  });

  it("refuses a file index that is not in the job instead of silently doing nothing", async () => {
    const { http, calls } = fakeQbt({ "/api/v2/torrents/files": QBT_FILES });
    await expect(
      new QBittorrentAdapter(http).setFilePriorities(await externalMutation(), qbtConfig, "hash", [
        { index: 9, priority: "skip" },
      ])
    ).rejects.toThrow(/outside this job/);
    expect(calls.filter((c) => c.path === "/api/v2/torrents/filePrio")).toHaveLength(0);
  });

  it("clears a seed ratio back to the GLOBAL limit rather than to unlimited", async () => {
    const { http, calls } = fakeQbt({});
    await new QBittorrentAdapter(http).setSeedPolicy(await externalMutation(), qbtConfig, "hash", {
      stopRatio: null,
    });
    const call = calls.find((c) => c.path === "/api/v2/torrents/setShareLimits");
    expect(call?.form?.ratioLimit).toBe("-2"); // -2 = use global, NOT -1 (no limit)
    // and nothing was said about the destructive action
    expect(call?.form?.shareLimitAction).toBeUndefined();
  });

  it("only asks for removal at the ratio when the caller explicitly said so", async () => {
    const { http, calls } = fakeQbt({});
    const adapter = new QBittorrentAdapter(http);
    await adapter.setSeedPolicy(await externalMutation(), qbtConfig, "hash", { stopRatio: 2 });
    expect(
      calls.find((c) => c.path === "/api/v2/torrents/setShareLimits")?.form?.shareLimitAction
    ).toBeUndefined();

    calls.length = 0;
    await adapter.setSeedPolicy(await externalMutation(), qbtConfig, "hash", {
      stopRatio: 2,
      removeAtRatio: true,
    });
    expect(
      calls.find((c) => c.path === "/api/v2/torrents/setShareLimits")?.form?.shareLimitAction
    ).toBe("Remove");
  });

  it("rejects a non-positive ratio rather than sending nonsense to the client", async () => {
    const { http } = fakeQbt({});
    await expect(
      new QBittorrentAdapter(http).setSeedPolicy(await externalMutation(), qbtConfig, "hash", {
        stopRatio: 0,
      })
    ).rejects.toThrow(/greater than 0/);
  });

  it("drops the DHT/PeX/LSD pseudo-trackers from tracker detail", async () => {
    const { http } = fakeQbt({
      "/api/v2/torrents/trackers": [
        { url: "** [DHT] **", status: 2, tier: -1 },
        { url: "** [PeX] **", status: 2, tier: -1 },
        {
          url: "https://tracker.example/announce",
          status: 4,
          tier: 0,
          msg: "unregistered torrent",
        },
      ],
    });
    const trackers = await new QBittorrentAdapter(http).getTrackers(qbtConfig, "hash");
    expect(trackers).toHaveLength(1);
    expect(trackers[0]).toMatchObject({
      url: "https://tracker.example/announce",
      status: "unregistered torrent",
      tier: 0,
    });
  });

  it("refuses to pretend it can un-set a completed path", async () => {
    const { http } = fakeQbt({});
    await expect(
      new QBittorrentAdapter(http).setMoveCompleted(await externalMutation(), qbtConfig, "hash", {
        enabled: false,
      })
    ).rejects.toThrow(/cannot be un-set/);
  });

  it("fails closed without an EXTERNAL_MUTATION capability", async () => {
    const { http, calls } = fakeQbt({ "/api/v2/torrents/files": QBT_FILES });
    const adapter = new QBittorrentAdapter(http);
    const wrong = await wrongCapability();
    await expect(
      adapter.setFilePriorities(wrong, qbtConfig, "hash", [{ index: 0, priority: "skip" }])
    ).rejects.toThrow();
    await expect(adapter.reannounce(wrong, qbtConfig, "hash")).rejects.toThrow();
    await expect(adapter.setCategory(wrong, qbtConfig, "hash", "x")).rejects.toThrow();
    await expect(
      adapter.setSeedPolicy(wrong, qbtConfig, "hash", { stopRatio: 2 })
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

// --------------------------------------------------------------- Transmission

interface TrCall {
  method: string;
  args: Record<string, unknown>;
}

const trConfig: ClientConfig = {
  id: "tr",
  name: "Transmission",
  kind: "transmission",
  host: "transmission",
  port: 9091,
  useSsl: false,
  urlBase: null,
  username: null,
  password: null,
  apiKey: null,
  category: null,
  settings: {},
};

function fakeTransmission(results: Record<string, unknown>): {
  http: SafeHttpClient;
  calls: TrCall[];
} {
  const calls: TrCall[] = [];
  const http = {
    request: async (_url: string, init?: { body?: string }) => {
      const payload = JSON.parse(init?.body ?? "{}") as { method: string; arguments?: object };
      calls.push({
        method: payload.method,
        args: (payload.arguments ?? {}) as Record<string, unknown>,
      });
      return jsonResponse({ result: "success", arguments: results[payload.method] ?? {} });
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
}

const TR_FILES = {
  torrents: [
    {
      files: [
        { name: "Show/S01E01.mkv", length: 1000, bytesCompleted: 1000 },
        { name: "Show/S01E02.mkv", length: 2000, bytesCompleted: 1000 },
        { name: "Show/sample.mkv", length: 50, bytesCompleted: 0 },
      ],
      fileStats: [
        { bytesCompleted: 1000, wanted: true, priority: 0 },
        { bytesCompleted: 1000, wanted: true, priority: 1 },
        { bytesCompleted: 0, wanted: false, priority: 0 },
      ],
    },
  ],
};

describe("Transmission state mapping", () => {
  it("treats a tracker warning/error as non-fatal but a local error as failed", async () => {
    const { http } = fakeTransmission({
      "torrent-get": {
        torrents: [
          // error=1 tracker warning while actively downloading — must NOT be failed
          {
            hashString: "AAA1",
            name: "warn",
            status: 4,
            percentDone: 0.4,
            error: 1,
            errorString: "Tracker gave warning",
          },
          // error=2 tracker error, still downloading — must NOT be failed
          {
            hashString: "BBB2",
            name: "trkerr",
            status: 4,
            percentDone: 0.6,
            error: 2,
            errorString: "Tracker gave HTTP 404",
          },
          // error=3 local error — the only definitive failure
          {
            hashString: "CCC3",
            name: "local",
            status: 4,
            percentDone: 0.5,
            error: 3,
            errorString: "No data found!",
          },
        ],
      },
    });
    const jobs = await new TransmissionAdapter(http).getJobs(trConfig);
    const byId = new Map(jobs.map((j) => [j.externalId, j]));
    expect(byId.get("aaa1")!.state, "tracker warning is transient").toBe("downloading");
    expect(byId.get("aaa1")!.errorMessage).toBe("Tracker gave warning"); // still surfaced
    expect(byId.get("bbb2")!.state, "tracker error is transient").toBe("downloading");
    expect(byId.get("ccc3")!.state, "local error is a real failure").toBe("failed");
  });
});

describe("Transmission depth", () => {
  it("OP041 reads exact immediate-location evidence without accepting another torrent", async () => {
    const hash = "a".repeat(40),
      results = {
        "torrent-get": {
          torrents: [{ hashString: hash, downloadDir: "/downloads", totalSize: 1234 }],
        },
      },
      fixture = fakeTransmission(results),
      adapter = new TransmissionAdapter(fixture.http);
    expect(await adapter.getMoveCompleted(trConfig, hash)).toEqual({
      mode: "relocate-now",
      enabled: true,
      path: "/downloads",
      canDisable: false,
      totalSizeBytes: 1234,
    });
    expect(fixture.calls.at(-1)).toMatchObject({
      method: "torrent-get",
      args: { ids: [hash], fields: ["hashString", "downloadDir", "totalSize"] },
    });
    results["torrent-get"].torrents[0]!.hashString = "b".repeat(40);
    await expect(adapter.getMoveCompleted(trConfig, hash)).rejects.toThrow("identity");
  });
  it("reports an unwanted file as skipped, not merely low priority", async () => {
    const { http } = fakeTransmission({ "torrent-get": TR_FILES });
    const files = await new TransmissionAdapter(http).getFiles(trConfig, "hash");
    expect(files[1]).toMatchObject({ path: "Show/S01E02.mkv", priority: "high" });
    // wanted:false is the only thing that actually stops a download
    expect(files[2]!.priority).toBe("skip");
    expect(files[0]!.progress).toBe(1);
  });

  it("expresses skip as files-unwanted and re-selection as files-wanted", async () => {
    const { http, calls } = fakeTransmission({ "torrent-get": TR_FILES });
    await new TransmissionAdapter(http).setFilePriorities(
      await externalMutation(),
      trConfig,
      "hash",
      [
        { index: 2, priority: "skip" },
        { index: 1, priority: "high" },
        { index: 0, priority: "low" },
      ]
    );
    const set = calls.find((c) => c.method === "torrent-set")!;
    expect(set.args["files-unwanted"]).toEqual([2]);
    // both re-selected files must be marked wanted, or a previously skipped file stays skipped
    expect(set.args["files-wanted"]).toEqual([1, 0]);
    expect(set.args["priority-high"]).toEqual([1]);
    expect(set.args["priority-low"]).toEqual([0]);
    expect(set.args["priority-normal"]).toBeUndefined();
  });

  it("clearing the ratio restores the GLOBAL limit rather than unlimited seeding", async () => {
    const { http, calls } = fakeTransmission({});
    await new TransmissionAdapter(http).setSeedPolicy(await externalMutation(), trConfig, "hash", {
      stopRatio: null,
    });
    const set = calls.find((c) => c.method === "torrent-set")!;
    expect(set.args.seedRatioMode).toBe(0); // 0 = follow global
    expect(set.args.seedRatioLimit).toBeUndefined();
  });

  it("sets a per-torrent ratio with the mode that makes it take effect", async () => {
    const { http, calls } = fakeTransmission({});
    await new TransmissionAdapter(http).setSeedPolicy(await externalMutation(), trConfig, "hash", {
      stopRatio: 1.5,
    });
    const set = calls.find((c) => c.method === "torrent-set")!;
    expect(set.args.seedRatioLimit).toBe(1.5);
    // mode 1 = honour this torrent's own limit; without it the limit is stored and ignored
    expect(set.args.seedRatioMode).toBe(1);
  });

  it("refuses remove-at-ratio rather than silently downgrading it to stop", async () => {
    const { http, calls } = fakeTransmission({});
    await expect(
      new TransmissionAdapter(http).setSeedPolicy(await externalMutation(), trConfig, "hash", {
        stopRatio: 2,
        removeAtRatio: true,
      })
    ).rejects.toThrow(/never removes/);
    expect(calls).toHaveLength(0);
  });

  it("moves the payload rather than only looking for it elsewhere", async () => {
    const { http, calls } = fakeTransmission({});
    await new TransmissionAdapter(http).setMoveCompleted(
      await externalMutation(),
      trConfig,
      "hash",
      { enabled: true, path: "/data/complete" }
    );
    const call = calls.find((c) => c.method === "torrent-set-location")!;
    expect(call.args.location).toBe("/data/complete");
    expect(call.args.move).toBe(true);
  });

  it("reads tracker detail from trackerStats", async () => {
    const { http } = fakeTransmission({
      "torrent-get": {
        torrents: [
          {
            trackerStats: [
              {
                announce: "https://tracker.example/announce",
                tier: 0,
                announceState: 1,
                lastAnnounceResult: "Success",
                lastAnnouncePeerCount: 12,
              },
            ],
          },
        ],
      },
    });
    const trackers = await new TransmissionAdapter(http).getTrackers(trConfig, "hash");
    expect(trackers[0]).toMatchObject({
      url: "https://tracker.example/announce",
      status: "Success",
      tier: 0,
      peers: 12,
    });
  });

  it("fails closed without an EXTERNAL_MUTATION capability", async () => {
    const { http, calls } = fakeTransmission({ "torrent-get": TR_FILES });
    const adapter = new TransmissionAdapter(http);
    const wrong = await wrongCapability();
    await expect(
      adapter.setFilePriorities(wrong, trConfig, "hash", [{ index: 0, priority: "skip" }])
    ).rejects.toThrow();
    await expect(adapter.reannounce(wrong, trConfig, "hash")).rejects.toThrow();
    await expect(
      adapter.setMoveCompleted(wrong, trConfig, "hash", { enabled: true, path: "/x" })
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { DelugeAdapter, type ClientConfig } from "./index.js";
import { DownloadDispatchRejected } from "./errors.js";

/**
 * Deluge contract-level depth (§34). Method names and option keys are the documented Deluge ones
 * (`core.set_torrent_options` with `file_priorities` / `move_completed` / `move_completed_path` /
 * `stop_ratio` / `stop_at_ratio` / `remove_at_ratio`, plus `core.force_reannounce`).
 *
 * The interesting assertions are not "it called an RPC" but the judgement around it: a partial file
 * selection must not reset the files it did not mention, a destructive remove-at-ratio must never be
 * implied, and every mutation must fail closed without a capability.
 */

function response(value: unknown, headers: SafeResponse["headers"] = {}): SafeResponse {
  const text = JSON.stringify(value);
  return {
    statusCode: 200,
    headers,
    body: Buffer.from(text),
    url: "http://deluge/json",
    text: () => text,
    json: () => value,
  };
}

const config: ClientConfig = {
  id: "deluge",
  name: "Deluge",
  kind: "deluge",
  host: "deluge",
  port: 8112,
  useSsl: false,
  urlBase: null,
  username: null,
  password: "password",
  apiKey: null,
  category: "mediarr",
  settings: {},
};

it("keeps the Deluge credential POST at the configured RPC endpoint", async () => {
  const http = {
    request: async (url: string, options: { redirect?: string }) => {
      expect(url).toBe("http://deluge:8112/json");
      expect(options.redirect).toBe("manual");
      return {
        ...response({ result: true }, { "set-cookie": "fake=redirect", location: "https://redirect.invalid/" }),
        statusCode: 307,
      };
    },
  } as unknown as SafeHttpClient;
  const adapter = new DelugeAdapter(http);
  await expect(adapter.readReplacementReadiness(config)).rejects.toThrow("Deluge login endpoint redirected");
});

interface Call {
  method: string;
  params: unknown[];
}

/** A fake Deluge that logs every RPC and answers from a supplied result map. */
function fakeDeluge(results: Record<string, unknown>): {
  http: SafeHttpClient;
  calls: Call[];
} {
  const calls: Call[] = [];
  const http = {
    request: async (_url: string, init?: { body?: string }) => {
      const payload = JSON.parse(init?.body ?? "{}") as Call;
      calls.push({ method: payload.method, params: payload.params });
      if (payload.method === "auth.login") {
        return response({ result: true }, { "set-cookie": "_session_id=abc; Path=/" });
      }
      return response({ result: results[payload.method] ?? null, error: null });
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
}

it("tracks and labels the torrent identity Deluge returns from a URL add", async () => {
  const hash = "0123456789abcdef0123456789abcdef01234567";
  const { http, calls } = fakeDeluge({ "core.add_torrent_url": hash });
  const adapter = new DelugeAdapter(http);
  await expect(adapter.add(await mintTestCapability("ACQUISITION", "download.add"), config, {
    url: "https://provider.invalid/release.torrent",
  })).resolves.toEqual({ externalId: hash });
  expect(calls.at(-1)).toEqual({ method: "label.set_torrent", params: [hash, "mediarr"] });
});

it.each([
  {
    message: "Failure: [Failure instance: Traceback (failure with no frames): WrappedException: 429\n" +
      "  File \"/deluge/core/core.py\", line 532, in add_torrent_url\n" +
      "    filename = await download_file(\n" +
      "twisted.web.error.Error: 429\n\n]",
    rejected: true,
  },
  {
    message: "WrappedException: Invalid URI b''\n" +
      "  File \"/deluge/core/core.py\", line 532, in add_torrent_url\n" +
      "    filename = await download_file(\n" +
      "  File \"/twisted/web/client.py\", line 1656, in _handleRedirect\n" +
      "ValueError: Invalid URI b''\n\n]",
    rejected: true,
  },
  { message: "ValueError: Invalid URI b''", rejected: false },
  { message: "Deluge RPC transport returned 429", rejected: false },
])("distinguishes a proven URL fetch rejection from an ambiguous failure ($rejected)", async ({ message, rejected }) => {
  const http = {
    request: async (_url: string, init?: { body?: string }) => {
      const { method } = JSON.parse(init?.body ?? "{}") as Call;
      return method === "auth.login"
        ? response({ result: true }, { "set-cookie": "_session_id=abc; Path=/" })
        : response({ error: { message } });
    },
  } as unknown as SafeHttpClient;
  const request = new DelugeAdapter(http).add(
    await mintTestCapability("ACQUISITION", "download.add"), config,
    { url: "https://provider.invalid/release.torrent" },
  );
  if (rejected) await expect(request).rejects.toBeInstanceOf(DownloadDispatchRejected);
  else await expect(request).rejects.not.toBeInstanceOf(DownloadDispatchRejected);
});

it("refuses a planned replacement when a label can override the dedicated directory", async () => {
  const results = {
    "core.get_config_values": { download_location: "/dedicated", move_completed: false },
    "core.get_session_state": [],
    "label.get_labels": ["movies"],
    "label.get_options": { auto_add: false, apply_move_completed: true, apply_queue: false, apply_max: false },
  };
  await expect(new DelugeAdapter(fakeDeluge(results).http).readReplacementReadiness(config))
    .rejects.toThrow("A Deluge label has an automatic");
  results["label.get_options"].apply_move_completed = false;
  await expect(new DelugeAdapter(fakeDeluge(results).http).readReplacementReadiness(config))
    .resolves.toEqual({ directory: "/dedicated", labels: ["movies"], jobCount: 0 });
});

const externalMutation = () => mintTestCapability("EXTERNAL_MUTATION", "test.deluge");
const wrongCapability = () => mintTestCapability("ACQUISITION", "test.deluge");

const FILES = {
  files: [
    { index: 0, path: "Show/S01E01.mkv", size: 1000 },
    { index: 1, path: "Show/S01E02.mkv", size: 2000 },
    { index: 2, path: "Show/sample.mkv", size: 50 },
  ],
  file_progress: [1, 0.5, 0],
  file_priorities: [4, 4, 4],
};

describe("file selection", () => {
  it("lists files with Mediarr-level priorities and progress", async () => {
    const { http } = fakeDeluge({ "core.get_torrent_status": FILES });
    const files = await new DelugeAdapter(http).getFiles(config, "hash");
    expect(files).toHaveLength(3);
    expect(files[2]).toMatchObject({
      index: 2,
      path: "Show/sample.mkv",
      sizeBytes: 50,
      priority: "normal",
    });
    expect(files[0]!.progress).toBe(1);
  });

  it("MERGES a partial selection onto current priorities instead of resetting the rest", async () => {
    const { http, calls } = fakeDeluge({
      "core.get_torrent_status": { ...FILES, file_priorities: [7, 4, 4] },
    });
    await new DelugeAdapter(http).setFilePriorities(await externalMutation(), config, "hash", [
      { index: 2, priority: "skip" },
    ]);
    const set = calls.find((c) => c.method === "core.set_torrent_options")!;
    // index 0 keeps its HIGH (7) and index 1 keeps NORMAL (4) — only index 2 becomes SKIP (0).
    // Sending just the changed entry would have silently deselected the real episodes.
    expect((set.params[1] as { file_priorities: number[] }).file_priorities).toEqual([7, 4, 0]);
  });

  it("maps every Mediarr priority onto the meaningful Deluge values", async () => {
    const { http, calls } = fakeDeluge({ "core.get_torrent_status": FILES });
    await new DelugeAdapter(http).setFilePriorities(await externalMutation(), config, "hash", [
      { index: 0, priority: "skip" },
      { index: 1, priority: "low" },
      { index: 2, priority: "high" },
    ]);
    const set = calls.find((c) => c.method === "core.set_torrent_options")!;
    expect((set.params[1] as { file_priorities: number[] }).file_priorities).toEqual([0, 1, 7]);
  });

  it("round-trips Deluge priorities back into Mediarr terms", async () => {
    const { http } = fakeDeluge({
      "core.get_torrent_status": { ...FILES, file_priorities: [0, 1, 7] },
    });
    const files = await new DelugeAdapter(http).getFiles(config, "hash");
    expect(files.map((f) => f.priority)).toEqual(["skip", "low", "high"]);
  });

  it("refuses an out-of-range file index rather than corrupting the array", async () => {
    const { http, calls } = fakeDeluge({ "core.get_torrent_status": FILES });
    await expect(
      new DelugeAdapter(http).setFilePriorities(await externalMutation(), config, "hash", [
        { index: 9, priority: "skip" },
      ])
    ).rejects.toThrow(/outside this job/);
    expect(calls.some((c) => c.method === "core.set_torrent_options")).toBe(false);
  });

  it("refuses to prioritize a job with no files", async () => {
    const { http } = fakeDeluge({ "core.get_torrent_status": { files: [] } });
    await expect(
      new DelugeAdapter(http).setFilePriorities(await externalMutation(), config, "hash", [
        { index: 0, priority: "skip" },
      ])
    ).rejects.toThrow(/no files/);
  });
});

describe("labels, move-completed and seed policy", () => {
  it("OP041 reads the real native future-completion flag and refuses missing policy evidence", async () => {
    const hash = "a".repeat(40),
      results: Record<string, unknown> = {
        "core.get_torrent_status": {
          move_completed: true,
          move_completed_path: "/complete",
          total_size: 1234,
        },
      },
      fixture = fakeDeluge(results),
      adapter = new DelugeAdapter(fixture.http);
    expect(await adapter.getMoveCompleted(config, hash)).toEqual({
      mode: "after-completion",
      enabled: true,
      path: "/complete",
      canDisable: true,
      totalSizeBytes: 1234,
    });
    expect(fixture.calls.at(-1)).toEqual({
      method: "core.get_torrent_status",
      params: [hash, ["move_completed", "move_completed_path", "total_size"]],
    });
    results["core.get_torrent_status"] = { move_completed_path: "/complete" };
    await expect(adapter.getMoveCompleted(config, hash)).rejects.toThrow("policy");
  });
  it("applies a label to an existing job", async () => {
    const { http, calls } = fakeDeluge({});
    await new DelugeAdapter(http).setCategory(await externalMutation(), config, "hash", "tv");
    expect(calls.find((c) => c.method === "label.set_torrent")!.params).toEqual(["hash", "tv"]);
  });

  it("clears a label with an empty string", async () => {
    const { http, calls } = fakeDeluge({});
    await new DelugeAdapter(http).setCategory(await externalMutation(), config, "hash", null);
    expect(calls.find((c) => c.method === "label.set_torrent")!.params).toEqual(["hash", ""]);
  });

  it("surfaces a missing Label plugin on an EXPLICIT category change", async () => {
    // `add` deliberately tolerates a missing plugin; an explicit change must not fail silently.
    const http = {
      request: async (_url: string, init?: { body?: string }) => {
        const payload = JSON.parse(init?.body ?? "{}") as Call;
        if (payload.method === "auth.login") {
          return response({ result: true }, { "set-cookie": "_session_id=abc" });
        }
        return response({ error: { message: "Unknown method label.set_torrent" } });
      },
    } as unknown as SafeHttpClient;
    await expect(
      new DelugeAdapter(http).setCategory(await externalMutation(), config, "hash", "tv")
    ).rejects.toThrow(/label\.set_torrent/);
  });

  it("sets move-completed with its destination", async () => {
    const { http, calls } = fakeDeluge({});
    await new DelugeAdapter(http).setMoveCompleted(await externalMutation(), config, "hash", {
      enabled: true,
      path: "/data/complete",
    });
    expect(calls.find((c) => c.method === "core.set_torrent_options")!.params[1]).toEqual({
      move_completed: true,
      move_completed_path: "/data/complete",
    });
  });

  it("refuses to enable move-completed without a destination", async () => {
    const { http, calls } = fakeDeluge({});
    await expect(
      new DelugeAdapter(http).setMoveCompleted(await externalMutation(), config, "hash", {
        enabled: true,
      })
    ).rejects.toThrow(/destination path/);
    expect(calls.some((c) => c.method === "core.set_torrent_options")).toBe(false);
  });

  it("disables move-completed without sending a stale path", async () => {
    const { http, calls } = fakeDeluge({});
    await new DelugeAdapter(http).setMoveCompleted(await externalMutation(), config, "hash", {
      enabled: false,
    });
    expect(calls.find((c) => c.method === "core.set_torrent_options")!.params[1]).toEqual({
      move_completed: false,
    });
  });

  it("pushes a seed ratio into the client so it is enforced even when Mediarr is down", async () => {
    const { http, calls } = fakeDeluge({});
    await new DelugeAdapter(http).setSeedPolicy(await externalMutation(), config, "hash", {
      stopRatio: 2,
    });
    const opts = calls.find((c) => c.method === "core.set_torrent_options")!.params[1] as Record<
      string,
      unknown
    >;
    expect(opts).toMatchObject({ stop_at_ratio: true, stop_ratio: 2 });
    // DESTRUCTIVE remove-at-ratio is never implied by merely setting a ratio
    expect(opts).not.toHaveProperty("remove_at_ratio");
  });

  it("only sends remove_at_ratio when the caller explicitly asked", async () => {
    const { http, calls } = fakeDeluge({});
    await new DelugeAdapter(http).setSeedPolicy(await externalMutation(), config, "hash", {
      stopRatio: 2,
      removeAtRatio: true,
    });
    expect(calls.find((c) => c.method === "core.set_torrent_options")!.params[1]).toMatchObject({
      remove_at_ratio: true,
    });
  });

  it("clears a per-torrent ratio override with a null ratio", async () => {
    const { http, calls } = fakeDeluge({});
    await new DelugeAdapter(http).setSeedPolicy(await externalMutation(), config, "hash", {
      stopRatio: null,
    });
    expect(calls.find((c) => c.method === "core.set_torrent_options")!.params[1]).toEqual({
      stop_at_ratio: false,
    });
  });

  it("rejects a non-positive ratio rather than seeding forever or stopping instantly", async () => {
    const { http } = fakeDeluge({});
    await expect(
      new DelugeAdapter(http).setSeedPolicy(await externalMutation(), config, "hash", {
        stopRatio: 0,
      })
    ).rejects.toThrow(/greater than 0/);
  });
});

describe("tracker state and reannounce", () => {
  it("reports per-tracker detail for diagnosing a stalled download", async () => {
    const { http } = fakeDeluge({
      "core.get_torrent_status": {
        trackers: [
          { url: "https://tracker.example/announce", tier: 0, message: "Announce OK" },
          { url: "https://backup.example/announce", tier: 1 },
        ],
        tracker_status: "Announce OK",
      },
    });
    const trackers = await new DelugeAdapter(http).getTrackers(config, "hash");
    expect(trackers).toHaveLength(2);
    expect(trackers[0]).toMatchObject({ url: "https://tracker.example/announce", tier: 0 });
    // falls back to the overall status when a tracker has no message of its own
    expect(trackers[1]!.status).toBe("Announce OK");
  });

  it("surfaces an unregistered-torrent tracker message verbatim", async () => {
    const { http } = fakeDeluge({
      "core.get_torrent_status": {
        trackers: [{ url: "https://t.example/announce", tier: 0, message: "Unregistered torrent" }],
      },
    });
    expect((await new DelugeAdapter(http).getTrackers(config, "hash"))[0]!.status).toBe(
      "Unregistered torrent"
    );
  });

  it("forces a reannounce", async () => {
    const { http, calls } = fakeDeluge({});
    await new DelugeAdapter(http).reannounce(await externalMutation(), config, "hash");
    expect(calls.find((c) => c.method === "core.force_reannounce")!.params).toEqual([["hash"]]);
  });

  it("tolerates a torrent with no trackers", async () => {
    const { http } = fakeDeluge({ "core.get_torrent_status": {} });
    expect(await new DelugeAdapter(http).getTrackers(config, "hash")).toEqual([]);
  });
});

describe("every depth mutation fails closed without a capability", () => {
  it("refuses a wrong or absent capability on each mutating method", async () => {
    const { http, calls } = fakeDeluge({ "core.get_torrent_status": FILES });
    const a = new DelugeAdapter(http);
    const bad = await wrongCapability();

    await expect(
      a.setFilePriorities(bad, config, "h", [{ index: 0, priority: "skip" }])
    ).rejects.toThrow();
    await expect(a.setCategory(bad, config, "h", "tv")).rejects.toThrow();
    await expect(a.setMoveCompleted(bad, config, "h", { enabled: false })).rejects.toThrow();
    await expect(a.setSeedPolicy(bad, config, "h", { stopRatio: 2 })).rejects.toThrow();
    await expect(a.reannounce(bad, config, "h")).rejects.toThrow();

    // not one of them reached the client
    expect(
      calls.some((c) => c.method.startsWith("core.set") || c.method === "core.force_reannounce")
    ).toBe(false);
    expect(calls.some((c) => c.method === "label.set_torrent")).toBe(false);
  });

  it("declares its depth capabilities honestly", () => {
    const { http } = fakeDeluge({});
    const caps = new DelugeAdapter(http).capabilities;
    expect(caps.supportsFilePriorities).toBe(true);
    expect(caps.supportsMoveCompleted).toBe(true);
    expect(caps.supportsSeedPolicy).toBe(true);
    expect(caps.supportsReannounce).toBe(true);
    expect(caps.reportsTrackers).toBe(true);
    // still honest about what the web API cannot do
    expect(caps.supportsSetPriority).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import type { HttpRequester, SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import {
  Aria2Adapter,
  DelugeAdapter,
  FloodAdapter,
  QBittorrentAdapter,
  RtorrentAdapter,
  SEED_HANDOFF_SUPPORT,
  TransmissionAdapter,
  seedGoalFromContract,
  type ClientConfig,
  type SeedGoal,
} from "./index.js";

/**
 * Prowlarr row "Seedgedrag bij de ingestelde clients": a grab's seed goal (indexer ratio and/or
 * seed time) is handed to EVERY supported torrent client, at the wire level. The judgement pinned
 * here: a client stops exactly at a goal it can express, lifts its own limits (never "use global")
 * when it cannot, and never removes a torrent.
 */

function json(value: unknown, headers: SafeResponse["headers"] = {}): SafeResponse {
  const text = JSON.stringify(value);
  return { statusCode: 200, headers, body: Buffer.from(text), url: "http://client/", text: () => text, json: () => value };
}
const config = (kind: string): ClientConfig => ({
  id: kind, name: kind, kind, host: kind, port: 1, useSsl: false, urlBase: null,
  username: "u", password: "p", apiKey: null, category: "mediarr", settings: {},
});
const mutation = () => mintTestCapability("EXTERNAL_MUTATION", "download.setSeedPolicy");
const RATIO: SeedGoal = { minRatio: 2, minSeedTimeSeconds: null };
const TIME: SeedGoal = { minRatio: null, minSeedTimeSeconds: 36 * 3600 + 1 };
const BOTH: SeedGoal = { minRatio: 1.5, minSeedTimeSeconds: 72 * 3600 };

function qbt() {
  const forms: Record<string, string>[] = [];
  const http = {
    request: async (url: string, init?: { body?: string }) => {
      if (new URL(url).pathname === "/api/v2/auth/login")
        return { ...json(null, { "set-cookie": "SID=abc; Path=/" }), text: () => "Ok." } as SafeResponse;
      if (new URL(url).pathname === "/api/v2/torrents/setShareLimits")
        forms.push(Object.fromEntries(new URLSearchParams(init?.body ?? "")));
      return json(null);
    },
  } as unknown as SafeHttpClient;
  return { adapter: new QBittorrentAdapter(http), forms };
}

function transmission() {
  const sets: Record<string, unknown>[] = [];
  const http = {
    request: async (_url: string, init?: { body?: string }) => {
      const payload = JSON.parse(init?.body ?? "{}") as { method: string; arguments?: Record<string, unknown> };
      if (payload.method === "torrent-set") sets.push(payload.arguments ?? {});
      return json({ result: "success", arguments: {} });
    },
  } as unknown as SafeHttpClient;
  return { adapter: new TransmissionAdapter(http), sets };
}

function deluge() {
  const options: Record<string, unknown>[] = [];
  const http = {
    request: async (_url: string, init?: { body?: string }) => {
      const payload = JSON.parse(init?.body ?? "{}") as { method: string; params: unknown[] };
      if (payload.method === "auth.login") return json({ result: true }, { "set-cookie": "_session_id=abc; Path=/" });
      if (payload.method === "core.set_torrent_options") options.push(payload.params[1] as Record<string, unknown>);
      return json({ result: null, error: null });
    },
  } as unknown as SafeHttpClient;
  return { adapter: new DelugeAdapter(http), options };
}

describe("seed goal from a contract", () => {
  it("takes the stricter seed time and hands nothing over when no goal is set", () => {
    expect(seedGoalFromContract({ min_ratio: 1, min_seed_time_seconds: 3600, pack_min_seed_time_seconds: 7200 }))
      .toEqual({ minRatio: 1, minSeedTimeSeconds: 7200 });
    expect(seedGoalFromContract({ min_ratio: null, min_seed_time_seconds: 7200, pack_min_seed_time_seconds: 3600 }))
      .toEqual({ minRatio: null, minSeedTimeSeconds: 7200 });
    expect(seedGoalFromContract({ min_ratio: null, min_seed_time_seconds: null, pack_min_seed_time_seconds: null })).toBeNull();
    expect(seedGoalFromContract({ min_ratio: 0, min_seed_time_seconds: null, pack_min_seed_time_seconds: null })).toBeNull();
  });
});

describe("qBittorrent seed handoff", () => {
  it("stops exactly at a ratio-only or time-only goal, lifting every other limit", async () => {
    const { adapter, forms } = qbt();
    await expect(adapter.applySeedGoal(await mutation(), config("qbittorrent"), "hash", RATIO))
      .resolves.toMatchObject({ enforcement: "stops-at-goal" });
    await adapter.applySeedGoal(await mutation(), config("qbittorrent"), "hash", TIME);
    expect(forms).toEqual([
      { hashes: "hash", ratioLimit: "2", seedingTimeLimit: "-1", inactiveSeedingTimeLimit: "-1", shareLimitAction: "Stop" },
      // minutes, rounded UP: stopping a few seconds early would break a tracker rule
      { hashes: "hash", ratioLimit: "-1", seedingTimeLimit: String(36 * 60 + 1), inactiveSeedingTimeLimit: "-1", shareLimitAction: "Stop" },
    ]);
  });

  it("keeps seeding when ratio AND time are required, because it stops at the first limit", async () => {
    const { adapter, forms } = qbt();
    await expect(adapter.applySeedGoal(await mutation(), config("qbittorrent"), "hash", BOTH))
      .resolves.toMatchObject({ enforcement: "keeps-seeding" });
    expect(forms[0]).toMatchObject({ ratioLimit: "-1", seedingTimeLimit: "-1", shareLimitAction: "Stop" });
    expect(Object.values(forms[0]!)).not.toContain("Remove");
  });

  it("requires the external-mutation capability", async () => {
    const { adapter, forms } = qbt();
    await expect(adapter.applySeedGoal(await mintTestCapability("ACQUISITION", "x"), config("qbittorrent"), "hash", RATIO))
      .rejects.toThrow();
    expect(forms).toEqual([]);
  });
});

describe("Transmission seed handoff", () => {
  it("honours a per-torrent ratio and lifts the idle stop", async () => {
    const { adapter, sets } = transmission();
    await expect(adapter.applySeedGoal(await mutation(), config("transmission"), "hash", RATIO))
      .resolves.toMatchObject({ enforcement: "stops-at-goal" });
    expect(sets[0]).toEqual({ ids: ["hash"], seedRatioLimit: 2, seedRatioMode: 1, seedIdleMode: 2 });
  });

  it("seeds without a ratio stop when a seed time is required (Transmission has no time limit)", async () => {
    for (const goal of [TIME, BOTH]) {
      const { adapter, sets } = transmission();
      await expect(adapter.applySeedGoal(await mutation(), config("transmission"), "hash", goal))
        .resolves.toMatchObject({ enforcement: "keeps-seeding" });
      expect(sets[0]).toEqual({ ids: ["hash"], seedRatioMode: 2, seedIdleMode: 2 });
    }
  });
});

describe("Deluge seed handoff", () => {
  it("stops at a ratio-only goal and never removes at the ratio", async () => {
    const { adapter, options } = deluge();
    await expect(adapter.applySeedGoal(await mutation(), config("deluge"), "hash", RATIO))
      .resolves.toMatchObject({ enforcement: "stops-at-goal" });
    expect(options[0]).toEqual({ stop_at_ratio: true, stop_ratio: 2, remove_at_ratio: false });
  });

  it("turns the per-torrent stop off when a seed time is required", async () => {
    for (const goal of [TIME, BOTH]) {
      const { adapter, options } = deluge();
      await expect(adapter.applySeedGoal(await mutation(), config("deluge"), "hash", goal))
        .resolves.toMatchObject({ enforcement: "keeps-seeding" });
      expect(options[0]).toEqual({ stop_at_ratio: false, remove_at_ratio: false });
    }
  });
});

describe("aria2 seed handoff (add time only)", () => {
  const torrentBytes = Buffer.from("d4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:12345678901234567890ee");
  async function addWith(seedGoal?: SeedGoal) {
    let options: Record<string, string> | undefined;
    const http: HttpRequester = {
      request: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { id: string; method: string; params: unknown[] };
        if (body.method === "aria2.addTorrent") options = body.params[2] as Record<string, string>;
        return json({ id: body.id, jsonrpc: "2.0", result: "aaaaaaaaaaaaaaaa" });
      },
    };
    await new Aria2Adapter(http).add(await mintTestCapability("ACQUISITION", "x"), config("aria2"), {
      fileContent: torrentBytes,
      ...(seedGoal ? { seedGoal } : {}),
    });
    return options!;
  }

  it("maps ratio-only and time-only goals onto aria2's seed options", async () => {
    expect(await addWith(RATIO)).toMatchObject({ "seed-ratio": "2" });
    expect(await addWith(RATIO)).not.toHaveProperty("seed-time");
    // 0.0 = do not stop on ratio (aria2's default 1.0 would cut a time goal short)
    expect(await addWith(TIME)).toMatchObject({ "seed-ratio": "0.0", "seed-time": String(36 * 60 + 1) });
  });

  it("seeds without any stop for ratio AND time (aria2 stops at the first one) and leaves defaults alone without a goal", async () => {
    const both = await addWith(BOTH);
    expect(both["seed-ratio"]).toBe("0.0");
    expect(both).not.toHaveProperty("seed-time");
    const none = await addWith();
    expect(none).not.toHaveProperty("seed-ratio");
    expect(none).not.toHaveProperty("seed-time");
  });
});

describe("support matrix", () => {
  it("matches what each torrent adapter can actually do", () => {
    const http = { request: async () => json(null) } as unknown as SafeHttpClient;
    for (const adapter of [new QBittorrentAdapter(http), new TransmissionAdapter(http), new DelugeAdapter(http)]) {
      expect(SEED_HANDOFF_SUPPORT[adapter.kind]?.mode, adapter.kind).toBe("per-torrent");
      expect(adapter.capabilities.supportsSeedPolicy).toBe(true);
      expect(typeof adapter.applySeedGoal).toBe("function");
    }
    expect(SEED_HANDOFF_SUPPORT.aria2?.mode).toBe("at-add");
    for (const adapter of [new RtorrentAdapter(http), new FloodAdapter(http), new Aria2Adapter(http)]) {
      expect(adapter.capabilities.supportsSeedPolicy, adapter.kind).toBe(false);
      expect((adapter as { applySeedGoal?: unknown }).applySeedGoal, adapter.kind).toBeUndefined();
    }
    for (const kind of ["rtorrent", "flood", "realdebrid", "blackhole"])
      expect(SEED_HANDOFF_SUPPORT[kind]?.mode, kind).toBe("none");
  });
});

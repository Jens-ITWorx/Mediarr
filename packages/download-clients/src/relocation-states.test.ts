import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { DelugeAdapter, QBittorrentAdapter, TransmissionAdapter, type ClientConfig } from "./index.js";

/**
 * A torrent client relocating a finished payload ("moving" in qBittorrent, "Moving" in Deluge)
 * reports progress 1.0 while the bytes are mid-transfer between disks. Normalizing that to
 * "completed" let the orchestrator import against a path whose content is still being moved.
 * Relocation must stay in-flight; genuine completion (seeding included) must stay "completed".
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
  category: null,
  settings: {},
};

const delugeConfig: ClientConfig = {
  ...qbtConfig,
  id: "deluge",
  name: "Deluge",
  kind: "deluge",
  host: "deluge",
  port: 8112,
  username: null,
  password: "password",
};

describe("relocation is not completion", () => {
  it("qBittorrent: moving stays in-flight at progress 1; seeding stays completed", async () => {
    const torrent = (hash: string, state: string) => ({
      hash,
      name: hash,
      state,
      progress: 1,
      save_path: "/downloads",
      content_path: `/downloads/${hash}`,
    });
    const http = {
      request: async (url: string) => {
        const path = new URL(String(url)).pathname;
        if (path === "/api/v2/auth/login") {
          return {
            ...jsonResponse(null, { "set-cookie": "SID=abc; Path=/" }),
            text: () => "Ok.",
          } as SafeResponse;
        }
        return jsonResponse([
          torrent("aaa1", "moving"),
          torrent("bbb2", "uploading"),
          torrent("ccc3", "stalledUP"),
          torrent("ddd4", "checkingUP"),
          torrent("eee5", "checkingDL"),
        ]);
      },
    } as unknown as SafeHttpClient;

    const jobs = await new QBittorrentAdapter(http).getJobs(qbtConfig);
    const byId = new Map(jobs.map((j) => [j.externalId, j]));
    expect(byId.get("aaa1")!.state, "moving must not trigger import").toBe("downloading");
    expect(byId.get("aaa1")!.busy).toBe(true);
    expect(byId.get("ddd4")).toMatchObject({ state: "downloading", busy: true });
    expect(byId.get("eee5")).toMatchObject({ state: "downloading", busy: true });
    expect(byId.get("bbb2")!.state).toBe("completed");
    expect(byId.get("ccc3")!.state).toBe("completed");
  });

  it("Transmission: queued and active verification are busy even at full progress", async () => {
    const http = { request: async () => jsonResponse({ result: "success", arguments: { torrents: [
      { hashString: "AAA", name: "a", status: 1, percentDone: 1 },
      { hashString: "BBB", name: "b", status: 2, percentDone: 1 },
      { hashString: "CCC", name: "c", status: 6, percentDone: 1 },
    ] } }) } as unknown as SafeHttpClient;
    const jobs = await new TransmissionAdapter(http).getJobs({ ...qbtConfig, kind: "transmission", username: null });
    expect(jobs[0]).toMatchObject({ state: "downloading", busy: true });
    expect(jobs[1]).toMatchObject({ state: "downloading", busy: true });
    expect(jobs[2]).toMatchObject({ state: "completed" });
    expect(jobs[2]?.busy).not.toBe(true);
  });

  it("Deluge: Moving stays in-flight at progress 100; Seeding stays completed", async () => {
    const http = {
      request: async (_url: string | URL, options?: { body?: string | Buffer }) => {
        const rpc = JSON.parse(String(options?.body)) as { method: string };
        if (rpc.method === "auth.login")
          return jsonResponse({ result: true }, { "set-cookie": "_session_id=t; HttpOnly" });
        return jsonResponse({
          result: {
            MOVINGONE: { name: "Moving", state: "Moving", progress: 100, save_path: "/dl" },
            CHECKINGONE: { name: "Checking", state: "Checking", progress: 100, save_path: "/dl" },
            SEEDINGONE: { name: "Seeding", state: "Seeding", progress: 100, save_path: "/dl" },
          },
        });
      },
    } as unknown as SafeHttpClient;

    const jobs = await new DelugeAdapter(http).getJobs(delugeConfig);
    const byId = new Map(jobs.map((j) => [j.externalId, j]));
    expect(byId.get("movingone")!.state, "Moving must not trigger import").toBe("downloading");
    expect(byId.get("movingone")!.busy).toBe(true);
    expect(byId.get("checkingone")).toMatchObject({ state: "downloading", busy: true });
    expect(byId.get("seedingone")!.state).toBe("completed");
  });
});

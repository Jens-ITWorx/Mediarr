import { describe, expect, it } from "vitest";
import { HttpRequestError, type SafeHttpClient } from "@mediarr/networking";
import { QBittorrentAdapter } from "./qbittorrent.js";
import { TransmissionAdapter } from "./transmission.js";
import { DelugeAdapter } from "./deluge.js";
import { RtorrentAdapter } from "./rtorrent.js";
import type { ClientConfig } from "./types.js";
const config: ClientConfig = {
  id: "inventory",
  name: "Fixture",
  kind: "fixture",
  host: "client.invalid",
  port: 80,
  useSsl: false,
  urlBase: null,
  username: "user",
  password: "password",
  apiKey: null,
  category: "mediarr.only",
  settings: {},
};
const hash = (index: number) => index.toString(16).padStart(40, "0");
const xml = (value: unknown): string =>
  `<value>${Array.isArray(value) ? `<array><data>${value.map(xml).join("")}</data></array>` : typeof value === "number" ? `<i8>${value}</i8>` : `<string>${String(value)}</string>`}</value>`;
function fixture(kind: "qbittorrent" | "transmission" | "deluge" | "rtorrent") {
  const calls: { url: string; body: string }[] = [];
  const state: { denied: boolean; invalid: boolean } = { denied: false, invalid: false };
  const http = {
    request: async (url: string, options?: { body?: unknown }) => {
      calls.push({ url, body: String(options?.body ?? "") });
      if (state.denied) throw new HttpRequestError("authentication rejected", url, 401);
      const raw = Array.from({ length: 601 }, (_, index) =>
        kind === "qbittorrent"
          ? {
              hash: hash(index),
              name: `Torrent ${index}`,
              state: "uploading",
              progress: 1,
              size: 1,
            }
          : kind === "transmission"
            ? { hashString: hash(index), name: `Torrent ${index}`, status: 6, percentDone: 1 }
            : kind === "deluge"
              ? [hash(index), { name: `Torrent ${index}`, state: "Seeding", progress: 100 }]
              : [
                  hash(index),
                  `Torrent ${index}`,
                  1,
                  1,
                  0,
                  0,
                  "foreign",
                  "/payload",
                  "/payload/file",
                  1,
                  1,
                  1,
                  "",
                  0,
                  0,
                  0,
                ]
      );
      let body: unknown = raw;
      const rpc =
        kind === "transmission" || kind === "deluge" ? JSON.parse(String(options?.body)) : null;
      if (kind === "transmission")
        body = { result: "success", arguments: state.invalid ? {} : { torrents: raw } };
      if (kind === "deluge")
        body = {
          result:
            rpc.method === "auth.login"
              ? true
              : state.invalid
                ? { bad: null }
                : Object.fromEntries(raw as [string, unknown][]),
          error: null,
        };
      if (kind === "qbittorrent" && state.invalid) body = [...raw, null];
      const text =
        kind === "rtorrent"
          ? `<methodResponse><params><param>${xml(state.invalid ? [...raw, []] : raw)}</param></params></methodResponse>`
          : url.endsWith("/auth/login")
            ? "Ok."
            : JSON.stringify(body);
      return {
        statusCode: 200,
        headers: { "set-cookie": "SID=accepted; Path=/" },
        url,
        body: Buffer.from(text),
        text: () => text,
        json: () => body,
      };
    },
  } as unknown as SafeHttpClient;
  const adapter =
    kind === "qbittorrent"
      ? new QBittorrentAdapter(http)
      : kind === "transmission"
        ? new TransmissionAdapter(http)
        : kind === "deluge"
          ? new DelugeAdapter(http)
          : new RtorrentAdapter(http);
  return { adapter, state, calls };
}
describe("authenticated complete torrent inventories", () => {
  it.each(["qbittorrent", "transmission", "deluge", "rtorrent"] as const)(
    "%s proves its full protocol response beyond 500 and rejects missing rows/auth failure",
    async (kind) => {
      const f = fixture(kind);
      const snapshot = await f.adapter.getJobsSnapshot(config);
      expect(snapshot).toMatchObject({ complete: true, authenticated: true });
      expect(snapshot.jobs).toHaveLength(601);
      expect(snapshot.jobs.at(-1)?.externalId).toBe(hash(600));
      expect(Number.isFinite(Date.parse(snapshot.observedAt))).toBe(true);
      if (kind === "qbittorrent") expect(f.calls.at(-1)?.url).toMatch(/\/torrents\/info$/);
      if (kind === "transmission")
        expect(JSON.parse(f.calls.at(-1)!.body).arguments.ids).toBeUndefined();
      if (kind === "deluge") expect(JSON.parse(f.calls.at(-1)!.body).params[0]).toEqual({});
      if (kind === "rtorrent") expect(f.calls.at(-1)?.body).toContain("<string>main</string>");
      f.state.invalid = true;
      await expect(f.adapter.getJobsSnapshot(config)).rejects.toThrow();
      f.state.invalid = false;
      f.state.denied = true;
      await expect(f.adapter.getJobsSnapshot(config)).rejects.toThrow();
    }
  );
});

import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { QBittorrentAdapter, qBittorrentTags } from "./qbittorrent.js";
import type { ClientConfig } from "./types.js";
import { infohashFromTorrentFile } from "./infohash.js";

const config: ClientConfig = {
  id: "qbit",
  name: "Fixture",
  kind: "qbittorrent",
  host: "fixture",
  port: 8080,
  useSsl: false,
  urlBase: null,
  username: "admin",
  password: "test",
  apiKey: null,
  category: "mediarr.movies.hd",
  settings: {},
};
const torrent = Buffer.from(
  "d4:infod6:lengthi1e4:name1:x12:piece lengthi16384e6:pieces20:12345678901234567890ee"
);

function fixture(
  options: { existing?: boolean; failCreate?: boolean; concurrentCreate?: boolean } = {}
) {
  const calls: { path: string; body: string }[] = [];
  let exists = options.existing ?? false;
  const http = {
    request: async (url: string, init?: { body?: string | Buffer }) => {
      const path = new URL(url).pathname;
      const body = init?.body?.toString() ?? "";
      calls.push({ path, body });
      let response: unknown = null;
      let text = "Ok.";
      if (path.endsWith("/categories"))
        response = exists
          ? { "mediarr.movies.hd": { name: "mediarr.movies.hd", savePath: "/existing/path" } }
          : {};
      if (path.endsWith("/createCategory")) {
        exists = !options.failCreate || options.concurrentCreate === true;
        if (options.failCreate) throw new Error("409 creation refused");
      }
      if (path.endsWith("/info"))
        response = [
          {
            hash: "ABC",
            name: "Fixture",
            state: "downloading",
            progress: 0.5,
            category: "mediarr.movies.hd",
            tags: "automation, grab-123",
            downloaded: 40,
            dlspeed: 1024,
            upspeed: 10,
          },
        ];
      if (response != null) text = JSON.stringify(response);
      return {
        statusCode: 200,
        headers: { "set-cookie": "SID=test; Path=/" },
        body: Buffer.from(text),
        url,
        text: () => text,
        json: () => response,
      } satisfies SafeResponse;
    },
  } as unknown as SafeHttpClient;
  return { adapter: new QBittorrentAdapter(http), calls };
}

describe("qBittorrent classification and correlation", () => {
  const duplicateFixture = (records: unknown) => {
    const calls: URL[] = [];
    const http = {
      request: async (raw: string) => {
        const url = new URL(raw);
        calls.push(url);
        if (url.pathname.endsWith("/info") && records instanceof Error) throw records;
        const text = url.pathname.endsWith("/auth/login") ? "Ok." : "Fails.";
        return { statusCode: 200, headers: { "set-cookie": "SID=duplicate; Path=/" },
          body: Buffer.from(text), url: raw, text: () => text, json: () => records } satisfies SafeResponse;
      },
    } as unknown as SafeHttpClient;
    return { adapter: new QBittorrentAdapter(http), calls };
  };
  const duplicateHash = infohashFromTorrentFile(torrent)!;
  const existingTorrent = { hash: duplicateHash.toUpperCase(), name: "Existing payload", state: "stalledUP", progress: 1, category: "existing-category", save_path: "/existing" };

  it.each(["magnet", "file"])("accepts a duplicate %s only after confirming its exact real job", async (kind) => {
    const { adapter, calls } = duplicateFixture([existingTorrent]);
    const input = kind === "magnet" ? { url: `magnet:?xt=urn:btih:${duplicateHash}` } : { fileContent: torrent };
    expect(await adapter.add(await mintTestCapability("ACQUISITION", "test"), config, input)).toEqual({ externalId: duplicateHash });
    expect(calls.map((url) => url.pathname)).toEqual(["/api/v2/auth/login", "/api/v2/torrents/add", "/api/v2/torrents/info"]);
    expect(calls.at(-1)?.searchParams.get("hashes")).toBe(duplicateHash);
  });

  it.each([
    [],
    [{ ...existingTorrent, hash: "0".repeat(40) }],
    [{ hash: duplicateHash }],
    [existingTorrent, existingTorrent],
    { torrents: [existingTorrent] },
  ].map((records) => ({ records })))("does not adopt absent or malformed duplicate evidence ($records)", async ({ records }) => {
    const { adapter } = duplicateFixture(records);
    await expect(adapter.add(await mintTestCapability("ACQUISITION", "test"), config, { fileContent: torrent })).rejects.toMatchObject({ rejected: true });
  });

  it("keeps probe transport failures unknown and refuses an unidentifiable URL without guessing", async () => {
    const failure = new Error("connection lost during duplicate probe");
    const { adapter } = duplicateFixture(failure);
    await expect(adapter.add(await mintTestCapability("ACQUISITION", "test"), config, { fileContent: torrent })).rejects.toBe(failure);
    const unknown = duplicateFixture([existingTorrent]);
    await expect(unknown.adapter.add(await mintTestCapability("ACQUISITION", "test"), config, { url: "https://fixture/release.torrent" })).rejects.toMatchObject({ rejected: true });
    expect(unknown.calls.some((url) => url.pathname.endsWith("/info"))).toBe(false);
  });

  it("accepts 5.2 empty 204 login with its port-suffixed cookie and retries expired uploads once", async () => {
    let logins = 0;
    let uploads = 0;
    const http = {
      request: async (url: string, init: { headers: Record<string, string> }) => {
        expect(init.headers.origin).toBe("http://fixture:8080");
        expect(init.headers.referer).toBe("http://fixture:8080/");
        if (url.endsWith("/auth/login")) {
          logins++;
          return {
            statusCode: 204,
            headers: { "set-cookie": `SID_8080=session${logins}; Path=/` },
            body: Buffer.alloc(0),
            url,
            json: () => null,
            text: () => "",
          } satisfies SafeResponse;
        }
        uploads++;
        expect(init.headers.cookie).toBe(`SID_8080=session${logins}`);
        if (uploads === 1) throw Object.assign(new Error("Unauthorized"), { statusCode: 401 });
        return {
          statusCode: 200,
          headers: {},
          body: Buffer.from("Ok."),
          url,
          json: () => null,
          text: () => "Ok.",
        } satisfies SafeResponse;
      },
    } as unknown as SafeHttpClient;
    await new QBittorrentAdapter(http).add(
      await mintTestCapability("ACQUISITION", "test"),
      config,
      { fileContent: torrent }
    );
    expect(logins).toBe(2);
    expect(uploads).toBe(2);
  });

  it("does not accept an empty legacy login or a login without a cookie", async () => {
    for (const missingCookie of [false, true]) {
      const http = {
        request: async () => ({
          statusCode: missingCookie ? 204 : 200,
          headers: missingCookie ? {} : { "set-cookie": "SID=untrusted" },
          text: () => "",
        }),
      } as unknown as SafeHttpClient;
      expect(await new QBittorrentAdapter(http).testConnection(config)).toMatchObject({
        ok: false,
      });
    }
  });

  it("round-trips configured and correlation tags plus advertised telemetry", async () => {
    const { adapter, calls } = fixture();
    await adapter.add(
      await mintTestCapability("ACQUISITION", "test"),
      { ...config, settings: { tags: "automation, automation" } },
      { url: "https://fixture/release.torrent", correlationId: "grab-123" }
    );
    const form = new URLSearchParams(calls.find((call) => call.path.endsWith("/add"))!.body);
    expect(form.get("tags")).toBe("automation,grab-123");
    expect(form.get("category")).toBe("mediarr.movies.hd");
    expect(calls.some((call) => call.path.endsWith("/createCategory"))).toBe(false);
    expect((await adapter.getJobs(config))[0]).toMatchObject({
      tags: ["automation", "grab-123"],
      downloadedBytes: 40,
      downloadSpeedBytesPerSecond: 1024,
      uploadSpeedBytesPerSecond: 10,
    });
  });

  it("reports qBittorrent completed bytes instead of wire-downloaded bytes", async () => {
    const http = {
      request: async (url: string) => {
        const path = new URL(url).pathname;
        const text = path.endsWith("/auth/login")
          ? "Ok."
          : JSON.stringify([
              {
                hash: "COMPLETED",
                name: "Already checked",
                state: "seeding",
                progress: 1,
                size: 2_097_152,
                completed: 2_097_152,
                downloaded: 0,
              },
            ]);
        return {
          statusCode: 200,
          headers: path.endsWith("/auth/login") ? { "set-cookie": "SID=test; Path=/" } : {},
          body: Buffer.from(text),
          url,
          text: () => text,
          json: () => JSON.parse(text),
        } satisfies SafeResponse;
      },
    } as unknown as SafeHttpClient;

    await expect(new QBittorrentAdapter(http).getJobs(config)).resolves.toMatchObject([
      {
        externalId: "completed",
        state: "completed",
        progress: 1,
        sizeBytes: 2_097_152,
        downloadedBytes: 2_097_152,
      },
    ]);
  });

  it("attaches correlation to torrent uploads and creates only opted-in missing categories", async () => {
    const { adapter, calls } = fixture();
    await adapter.add(
      await mintTestCapability("ACQUISITION", "test"),
      { ...config, settings: { createMissingCategories: true } },
      { fileContent: torrent, correlationId: "grab-upload", paused: true }
    );
    const create = calls.find((call) => call.path.endsWith("/createCategory"))!;
    expect(Object.fromEntries(new URLSearchParams(create.body))).toEqual({
      category: "mediarr.movies.hd",
      savePath: "",
    });
    const add = calls.find((call) => call.path.endsWith("/add"))!;
    expect(add.body).toContain('name="tags"\r\n\r\ngrab-upload');
    expect(add.body).toContain('name="paused"\r\n\r\ntrue');
    expect(calls.indexOf(create)).toBeLessThan(calls.indexOf(add));
  });

  it("preserves existing category settings and refuses dispatch when creation fails", async () => {
    const existing = fixture({ existing: true });
    const cap = await mintTestCapability("ACQUISITION", "test");
    const enabled = { ...config, settings: { createMissingCategories: true } };
    await existing.adapter.add(cap, enabled, { fileContent: torrent });
    expect(
      existing.calls.some(
        (call) => call.path.endsWith("/createCategory") || call.path.endsWith("/editCategory")
      )
    ).toBe(false);
    const failed = fixture({ failCreate: true });
    await expect(failed.adapter.add(cap, enabled, { fileContent: torrent })).rejects.toThrow(
      "creation refused"
    );
    expect(failed.calls.some((call) => call.path.endsWith("/add"))).toBe(false);
    const raced = fixture({ failCreate: true, concurrentCreate: true });
    await expect(raced.adapter.add(cap, enabled, { fileContent: torrent })).resolves.toHaveProperty(
      "externalId"
    );
  });

  it("rejects ambiguous correlation tags and unauthorized calls before client writes", async () => {
    expect(() => qBittorrentTags("automation", "grab,other")).toThrow("correlation");
    expect(() => qBittorrentTags("bad\nvalue")).toThrow("control");
    const { adapter, calls } = fixture();
    await expect(
      adapter.add(
        await mintTestCapability("EXTERNAL_READ", "test"),
        { ...config, settings: { createMissingCategories: true } },
        { fileContent: torrent }
      )
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

import { describe, expect, it } from "vitest";
import type { SafeHttpClient } from "@mediarr/networking";
import { mintTestCapability } from "@mediarr/effects/testing";
import { RtorrentAdapter, type ClientConfig } from "./index.js";
import { XmlRpcFault, decodeMethodResponse, encodeMethodCall, XmlRpcBase64 } from "./xmlrpc.js";

/** Master TODO 92 — rTorrent over XML-RPC. */
const value = (inner: string) => `<value>${inner}</value>`;
const ok = (inner: string) =>
  `<?xml version="1.0"?><methodResponse><params><param>${inner}</param></params></methodResponse>`;
const array = (items: string[]) => value(`<array><data>${items.join("")}</data></array>`);
const str = (text: string) => value(`<string>${text}</string>`);
const i8 = (n: number) => value(`<i8>${n}</i8>`);

describe("XML-RPC codec", () => {
  it("encodes calls with escaping and base64", () => {
    const xml = encodeMethodCall("load.raw_start", [
      "",
      new XmlRpcBase64(new Uint8Array([1, 2, 3])),
      'd.custom1.set="a&b"',
    ]);
    expect(xml).toContain("<methodName>load.raw_start</methodName>");
    expect(xml).toContain("<base64>AQID</base64>");
    expect(xml).toContain("d.custom1.set=&quot;a&amp;b&quot;");
    expect(() => encodeMethodCall("bad name<", [])).toThrow();
  });

  it("decodes nested arrays, structs, untyped strings and faults; refuses entities", () => {
    expect(
      decodeMethodResponse(
        ok(array([str("x"), i8(5), value("plain"), value("<boolean>1</boolean>")]))
      )
    ).toEqual(["x", 5, "plain", true]);
    expect(
      decodeMethodResponse(
        ok(value("<struct><member><name>k</name>" + str("v &amp; w") + "</member></struct>"))
      )
    ).toEqual({ k: "v & w" });
    expect(() =>
      decodeMethodResponse(
        `<methodResponse><fault>${value("<struct><member><name>faultCode</name>" + i8(-501) + "</member><member><name>faultString</name>" + str("Unsupported target type") + "</member></struct>")}</fault></methodResponse>`
      )
    ).toThrow(XmlRpcFault);
    expect(() => decodeMethodResponse('<!DOCTYPE x [<!ENTITY a "b">]><methodResponse/>')).toThrow(
      /DOCTYPE/
    );
  });
});

const HASH = "0123456789ABCDEF0123456789ABCDEF01234567";
const config: ClientConfig = {
  id: "rt",
  name: "rTorrent",
  kind: "rtorrent",
  host: "rt",
  port: 80,
  useSsl: false,
  urlBase: null,
  username: "user",
  password: "pass",
  apiKey: null,
  category: "mediarr",
  settings: { downloadDir: "/data/torrents" },
};

function fake(answers: Record<string, string>) {
  const calls: { method: string; body: string; auth: string | undefined }[] = [];
  const http = {
    request: async (url: string, init: { body?: string; headers?: Record<string, string> }) => {
      const method = /<methodName>([^<]+)<\/methodName>/.exec(init.body ?? "")![1]!;
      calls.push({ method, body: init.body ?? "", auth: init.headers?.authorization });
      const text = answers[method] ?? ok(value("<i8>0</i8>"));
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.from(text),
        url,
        text: () => text,
        json: () => null,
      };
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
}

describe("RtorrentAdapter", () => {
  it("adds a magnet with label, directory and basic auth; returns the local infohash", async () => {
    const { http, calls } = fake({});
    const result = await new RtorrentAdapter(http).add(
      await mintTestCapability("ACQUISITION", "t"),
      config,
      {
        url: `magnet:?xt=urn:btih:${HASH.toLowerCase()}`,
        correlationId: "corr-1",
      }
    );
    expect(result.externalId).toBe(HASH.toLowerCase());
    expect(calls[0]!.method).toBe("load.start");
    expect(calls[0]!.body).toContain("d.custom1.set=&quot;mediarr&quot;");
    expect(calls[0]!.body).toContain("d.directory.set=&quot;/data/torrents&quot;");
    expect(calls[0]!.auth).toBe(`Basic ${Buffer.from("user:pass").toString("base64")}`);
  });

  it("maps the multicall listing into jobs and files", async () => {
    const row = array([
      str(HASH),
      str("Film"),
      i8(1000),
      i8(1000),
      i8(500),
      i8(1500),
      str("mediarr"),
      str("/data/torrents/Film"),
      str("/data/torrents/Film"),
      i8(1),
      i8(1),
      i8(1),
      str(""),
      i8(0),
      i8(20),
      i8(0),
    ]);
    const { http } = fake({
      "d.multicall2": ok(array([row])),
      "f.multicall": ok(array([array([str("Film.mkv"), i8(1000), i8(10), i8(10), i8(1)])])),
    });
    const adapter = new RtorrentAdapter(http);
    const [job] = await adapter.getJobs(config, { category: "mediarr" });
    expect(job).toMatchObject({
      externalId: HASH.toLowerCase(),
      state: "completed",
      progress: 1,
      ratio: 1.5,
      category: "mediarr",
      contentPath: "/data/torrents/Film",
      seeding: true,
    });
    expect(await adapter.getJobs(config, { category: "other" })).toEqual([]);

    // a transient tracker message on a running torrent is a warning, not a failure
    const running = (message: string, state: number) =>
      array([
        str(HASH),
        str("Film"),
        i8(1000),
        i8(400),
        i8(0),
        i8(0),
        str("mediarr"),
        str("/data/torrents/Film"),
        str("/data/torrents/Film"),
        i8(state),
        i8(state),
        i8(0),
        str(message),
        i8(100),
        i8(0),
        i8(0),
      ]);
    const tracker = fake({ "d.multicall2": ok(array([running("Tracker: [Timeout was reached]", 1)])) });
    const [warned] = await new RtorrentAdapter(tracker.http).getJobs(config);
    expect(warned).toMatchObject({ state: "downloading", errorMessage: "Tracker: [Timeout was reached]" });
    const storage = fake({ "d.multicall2": ok(array([running("Storage error: disk full", 0)])) });
    const [broken] = await new RtorrentAdapter(storage.http).getJobs(config);
    expect(broken?.state).toBe("failed");
    expect(await adapter.getFiles(config, HASH)).toEqual([
      { index: 0, path: "Film.mkv", sizeBytes: 1000, progress: 1, priority: "normal" },
    ]);
  });

  it("removes without data and refuses data deletion and invalid input", async () => {
    const { http, calls } = fake({});
    const adapter = new RtorrentAdapter(http);
    const mutate = await mintTestCapability("EXTERNAL_MUTATION", "t");
    await adapter.remove(mutate, config, HASH, { deleteData: false });
    expect(calls.at(-1)!.method).toBe("d.erase");
    await expect(adapter.remove(mutate, config, HASH, { deleteData: true })).rejects.toThrow(
      /disabled/
    );
    await expect(
      adapter.add(await mintTestCapability("ACQUISITION", "t"), config, {
        url: "https://example.org/a.torrent",
      })
    ).rejects.toThrow(/torrent files or magnet/);
    await expect(adapter.pause(mutate, config, "not-a-hash")).rejects.toThrow(/hash/);
  });
});

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { deflateRawSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import {
  PodnapisiAdapter,
  PodnapisiArchiveError,
  PodnapisiUnavailableError,
  singleZipEntry,
} from "./podnapisi.js";
import { providersForKind } from "./descriptors.js";

/** Podnapisi adapter (master TODO 181): documented JSON search fields, bounded single-file ZIP. */

let server: Server;
let base: string;
let handler: (url: URL) => { status: number; body: Buffer | string; type?: string };
const seen: URL[] = [];

const adapter = () =>
  new PodnapisiAdapter(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 }), {
    baseUrl: base,
  });

/** A minimal one-entry ZIP (deflated), as the provider's download serves. */
function zipOf(name: string, content: Buffer, entries = 1): Buffer {
  const data = deflateRawSync(content);
  const fileName = Buffer.from(name);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(content.length, 22);
  local.writeUInt16LE(fileName.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(content.length, 24);
  central.writeUInt16LE(fileName.length, 28);
  central.writeUInt32LE(0, 42);
  const centralStart = local.length + fileName.length + data.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries, 8);
  eocd.writeUInt16LE(entries, 10);
  eocd.writeUInt32LE(central.length + fileName.length, 12);
  eocd.writeUInt32LE(centralStart, 16);
  return Buffer.concat([local, fileName, data, central, fileName, eocd]);
}

beforeEach(async () => {
  seen.length = 0;
  handler = () => ({ status: 404, body: "{}" });
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    seen.push(url);
    const route = handler(url);
    res
      .writeHead(route.status, { "content-type": route.type ?? "application/json" })
      .end(route.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

describe("podnapisi search", () => {
  it("does not manufacture a regional language from the search filter", async () => {
    handler = () => ({
      status: 200,
      body: JSON.stringify({
        page: 1,
        all_pages: 1,
        data: [
          { id: "missing" },
          { id: "invalid", language: "../../nl-be" },
          { id: "nonstring", language: {} },
          { id: "base", language: "nl" },
          { id: "regional", language: "NL-BE" },
        ],
      }),
    });
    expect(
      (await adapter().search({ mediaTitle: "Film", languages: ["nl-be"] })).map((row) => [
        row.downloadRef,
        row.language,
      ])
    ).toEqual([
      ["base", "nl"],
      ["regional", "nl-be"],
    ]);
  });
  it("asks for the episode and keeps only results whose episode_info matches", async () => {
    handler = () => ({
      status: 200,
      body: JSON.stringify({
        page: 1,
        all_pages: 1,
        data: [
          {
            id: "ok",
            language: "en",
            flags: ["hearing_impaired"],
            releases: ["Show.S01E02.1080p.WEB-GRP"],
            custom_releases: [],
            movie: { title: "Show", episode_info: { season: 1, episode: 2 } },
          },
          {
            id: "other-episode",
            language: "en",
            flags: [],
            releases: ["Show.S01E03"],
            movie: { title: "Show", episode_info: { season: 1, episode: 3 } },
          },
        ],
      }),
    });
    const results = await adapter().search({
      mediaTitle: "Show",
      season: 1,
      episode: 2,
      languages: ["en"],
    });
    expect(results).toEqual([
      {
        language: "en",
        forced: false,
        hearingImpaired: true,
        releaseName: "Show.S01E02.1080p.WEB-GRP",
        format: "srt",
        hashMatch: false,
        downloadRef: "ok",
      },
    ]);
    const query = seen[0]!.searchParams;
    expect(seen[0]!.pathname).toBe("/subtitles/search/advanced");
    expect(query.get("keywords")).toBe("Show");
    expect(query.get("seasons")).toBe("1");
    expect(query.get("episodes")).toBe("2");
    expect(query.getAll("movie_type")).toEqual(["tv-series", "mini-series"]);
  });

  it("searches movies, follows pagination with a hard cap and drops duplicate ids", async () => {
    handler = (url) => {
      const page = Number(url.searchParams.get("page") ?? "1");
      return {
        status: 200,
        body: JSON.stringify({
          page,
          all_pages: 10,
          data: [
            { id: page === 2 ? "dup" : `p${page}`, releases: [], language: "en" },
            { id: "dup", language: "en" },
          ],
        }),
      };
    };
    const results = await adapter().search({ mediaTitle: "Film", languages: ["nl"] });
    expect(seen.map((url) => url.searchParams.get("movie_type"))).toEqual([
      "movie",
      "movie",
      "movie",
    ]);
    expect(results.map((r) => r.downloadRef)).toEqual(["p1", "dup", "p3"]);
    // no release name evidence falls back to the title, never to a guess
    expect(results[0]!.releaseName).toBe("Film");
  });

  it("backs off on 429 and treats 404 as no results", async () => {
    handler = () => ({ status: 429, body: "{}" });
    await expect(
      adapter().search({ mediaTitle: "Film", languages: ["en"] })
    ).rejects.toBeInstanceOf(PodnapisiUnavailableError);
    handler = () => ({ status: 404, body: "{}" });
    expect(await adapter().search({ mediaTitle: "Film", languages: ["en"] })).toEqual([]);
  });

  it("is described for movies and episodes", () => {
    expect(providersForKind("movie").map((d) => d.key)).toContain("podnapisi");
    expect(providersForKind("episode").map((d) => d.key)).toContain("podnapisi");
  });
});

describe("podnapisi download", () => {
  it("extracts the single subtitle from the ZIP", async () => {
    const srt = Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    handler = (url) =>
      url.pathname === "/subtitles/abc/download" && url.searchParams.get("container") === "zip"
        ? { status: 200, body: zipOf("a.srt", srt), type: "application/zip" }
        : { status: 404, body: "{}" };
    expect(Buffer.from(await adapter().download("abc")).toString()).toBe(srt.toString());
  });

  it("refuses archives with several files, oversized content or no ZIP at all", () => {
    expect(() => singleZipEntry(zipOf("a.srt", Buffer.from("x"), 2))).toThrow(
      PodnapisiArchiveError
    );
    expect(() => singleZipEntry(zipOf("a.srt", Buffer.alloc(2048, 65)), 1024)).toThrow(/too large/);
    expect(() => singleZipEntry(zipOf("a.ass", Buffer.from("[Script Info]")))).toThrow(/SRT/);
    expect(() => singleZipEntry(Buffer.from("not a zip at all, just bytes"))).toThrow(/not a ZIP/);
  });
});

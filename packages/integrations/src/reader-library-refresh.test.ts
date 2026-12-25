import { describe, expect, it, vi } from "vitest";
import { HttpRequestError, type HttpRequester, type SafeRequestOptions, type SafeResponse } from "@mediarr/networking";
import {
  ReaderLibraryRefreshClient,
  libraryForPath,
  parseReaderLibraries,
  type LibraryRefreshKind,
} from "./reader-library-refresh.js";

const KEY = "synthetic-reader-key";
const LISTS: Record<LibraryRefreshKind, unknown> = {
  kavita: [
    { id: 1, name: "Comics", folders: ["/data/comics"] },
    { id: 2, name: "Manga", folders: ["/data/manga", "/data/manga-extra"] },
  ],
  komga: [
    { id: "0A1", name: "Comics", root: "/data/comics" },
    { id: "0B2", name: "Manga", root: "/data/manga" },
  ],
  booklore: [
    { id: 11, name: "Books", paths: [{ id: 1, path: "/data/books" }] },
    { id: 12, name: "Manga", paths: [{ id: 2, path: "/data/manga" }] },
  ],
};

function fakeServer(kind: LibraryRefreshKind, fail?: { path: string; status: number }) {
  const calls: { url: string; options: SafeRequestOptions }[] = [];
  const request = vi.fn<HttpRequester["request"]>(async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (fail && String(url).includes(fail.path))
      throw new HttpRequestError(`HTTP ${fail.status}`, String(url), fail.status);
    const value = (options.method ?? "GET") === "GET" ? LISTS[kind] : {};
    return {
      statusCode: 200, headers: {}, url: String(url), body: Buffer.from(JSON.stringify(value)),
      text: () => JSON.stringify(value), json: () => value,
    } satisfies SafeResponse;
  });
  return { http: { request }, calls };
}

describe("reader library refresh", () => {
  it("chooses the deepest library folder that contains the path, separator-insensitively", () => {
    const libraries = [
      { id: "1", name: "All", folders: ["/data"] },
      { id: "2", name: "Manga", folders: ["/data/manga"] },
      { id: "3", name: "Win", folders: ["D:\\Books"] },
    ];
    expect(libraryForPath(libraries, "/data/manga/One/One 01.cbz")?.library.name).toBe("Manga");
    expect(libraryForPath(libraries, "/data/comics/Issue.cbz")?.library.name).toBe("All");
    expect(libraryForPath(libraries, "d:/books/A/a.epub")?.library.name).toBe("Win");
    expect(libraryForPath(libraries, "/datamanga/x.cbz")).toBeNull();
    expect(libraryForPath(libraries, "/other/x.cbz")).toBeNull();
  });

  it("parses each server's library shape and drops entries without a usable folder", () => {
    expect(parseReaderLibraries("kavita", LISTS.kavita).map((l) => l.folders)).toEqual([["/data/comics"], ["/data/manga", "/data/manga-extra"]]);
    expect(parseReaderLibraries("komga", [...(LISTS.komga as unknown[]), { id: "x", name: "Bad", root: "relative" }])).toHaveLength(2);
    expect(parseReaderLibraries("booklore", LISTS.booklore).map((l) => l.id)).toEqual(["11", "12"]);
    expect(() => parseReaderLibraries("komga", { content: [] })).toThrow(/invalid library list/);
  });

  it("Kavita: scans only the imported folder through scan-folder, with the key in the body and not the URL", async () => {
    const server = fakeServer("kavita");
    const client = new ReaderLibraryRefreshClient("kavita", server.http, { url: "http://kavita:5000/", apiKey: KEY });
    expect(await client.refreshPath("/data/manga/Berserk/Berserk v01.cbz")).toEqual({ libraryId: "2", libraryName: "Manga", target: "Manga" });
    expect(server.calls.map((c) => [c.options.method ?? "GET", c.url])).toEqual([
      ["GET", "http://kavita:5000/api/Library"],
      ["POST", "http://kavita:5000/api/Library/scan-folder"],
    ]);
    expect(JSON.parse(String(server.calls[1]!.options.body))).toEqual({ apiKey: KEY, folderPath: "/data/manga/Berserk" });
    expect(server.calls.every((c) => !c.url.includes(KEY))).toBe(true);
  });

  it("Komga: posts a scan for exactly the library whose root holds the file", async () => {
    const server = fakeServer("komga");
    const client = new ReaderLibraryRefreshClient("komga", server.http, { url: "http://komga:25600", apiKey: KEY });
    expect((await client.refreshPath("/data/comics/Saga/Saga 001.cbz")).libraryId).toBe("0A1");
    expect(server.calls.map((c) => [c.options.method ?? "GET", c.url])).toEqual([
      ["GET", "http://komga:25600/api/v1/libraries"],
      ["POST", "http://komga:25600/api/v1/libraries/0A1/scan"],
    ]);
    expect(server.calls[1]!.options.headers).toMatchObject({ "X-API-Key": KEY });
  });

  it("BookLore: refreshes exactly the matching library with a bearer token", async () => {
    const server = fakeServer("booklore");
    const client = new ReaderLibraryRefreshClient("booklore", server.http, { url: "http://booklore:6060", apiKey: KEY });
    expect((await client.refreshPath("/data/books/Author/Title.epub")).libraryName).toBe("Books");
    expect(server.calls.map((c) => [c.options.method ?? "GET", c.url])).toEqual([
      ["GET", "http://booklore:6060/api/v1/libraries"],
      ["PUT", "http://booklore:6060/api/v1/libraries/11/refresh"],
    ]);
    expect(server.calls[1]!.options.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
  });

  it("asks once per library for a batch, and refuses the whole batch when one path is unmatched", async () => {
    const server = fakeServer("komga");
    const client = new ReaderLibraryRefreshClient("komga", server.http, { url: "http://komga", apiKey: KEY });
    expect((await client.refreshPaths(["/data/manga/A/1.cbz", "/data/manga/A/2.cbz", "/data/comics/B/1.cbz"])).map((r) => r.libraryName))
      .toEqual(["Manga", "Comics"]);
    expect(server.calls.filter((c) => c.options.method === "POST").map((c) => c.url))
      .toEqual(["http://komga/api/v1/libraries/0B2/scan", "http://komga/api/v1/libraries/0A1/scan"]);
    const refused = fakeServer("komga");
    await expect(new ReaderLibraryRefreshClient("komga", refused.http, { url: "http://komga", apiKey: KEY })
      .refreshPaths(["/data/manga/A/1.cbz", "/nowhere/2.cbz"])).rejects.toThrow(/No komga library/);
    expect(refused.calls.filter((c) => c.options.method === "POST")).toEqual([]);
  });

  it("never falls back to a broad scan when no library holds the path", async () => {
    for (const kind of ["kavita", "komga", "booklore"] as const) {
      const server = fakeServer(kind);
      const client = new ReaderLibraryRefreshClient(kind, server.http, { url: "http://reader", apiKey: KEY });
      await expect(client.refreshPath("/elsewhere/book.epub")).rejects.toThrow(/No .* library contains/);
      expect(server.calls.map((c) => c.options.method ?? "GET")).toEqual(["GET"]);
    }
  });

  it("surfaces a rejected scan request and reports a rejected key in the health check", async () => {
    const server = fakeServer("komga", { path: "/scan", status: 500 });
    const client = new ReaderLibraryRefreshClient("komga", server.http, { url: "http://komga", apiKey: KEY });
    await expect(client.refreshPath("/data/manga/x.cbz")).rejects.toThrow(/HTTP 500/);
    expect((await client.test()).ok).toBe(true);
    const denied = fakeServer("booklore", { path: "/libraries", status: 401 });
    const health = await new ReaderLibraryRefreshClient("booklore", denied.http, { url: "http://b", apiKey: KEY }).test();
    expect(health).toMatchObject({ ok: false, detail: "API key rejected" });
  });
});

import { describe, expect, it, vi } from "vitest";
import { HttpRequestError, type HttpRequester, type SafeRequestOptions, type SafeResponse } from "@mediarr/networking";
import {
  CalibreHandoffClient,
  calibreSizeCap,
  isCalibreBook,
  parseCalibreAdd,
  parseCalibreLibraries,
} from "./calibre-handoff.js";

const INFO = { library_map: { Calibre_Library: "Calibre Library", Comics: "Comics" }, default_library: "Calibre_Library" };

function fakeCalibre(answer: (url: string, options: SafeRequestOptions) => unknown = () => ({ book_id: 42, title: "Dune", id: 1 })) {
  const calls: { url: string; options: SafeRequestOptions }[] = [];
  const request = vi.fn<HttpRequester["request"]>(async (url, options = {}) => {
    calls.push({ url: String(url), options });
    const value = (options.method ?? "GET") === "GET" ? INFO : answer(String(url), options);
    return { statusCode: 200, headers: {}, url: String(url), body: Buffer.from(JSON.stringify(value)),
      text: () => JSON.stringify(value), json: () => value } satisfies SafeResponse;
  });
  return { http: { request }, calls };
}

describe("Calibre handoff", () => {
  it("accepts ebook and comic formats only, never audiobooks or sidecars", () => {
    for (const file of ["a.epub", "b.AZW3", "c.mobi", "d.pdf", "e.cbz", "f.cbr", "g.fb2", "h.docx", "i.txt", "j.rtf", "k.lit", "l.djvu"])
      expect(isCalibreBook(`/books/${file}`)).toBe(true);
    for (const file of ["a.m4b", "b.mp3", "c.jpg", "d.opf", "e.nfo", "epub"]) expect(isCalibreBook(`/books/${file}`)).toBe(false);
  });

  it("uses a 512 MiB cap unless a whole number from 1 to 2048 MiB is configured", () => {
    expect(calibreSizeCap(undefined)).toBe(512 * 1_048_576);
    expect(calibreSizeCap(64)).toBe(64 * 1_048_576);
    expect(calibreSizeCap(0)).toBe(512 * 1_048_576);
    expect(calibreSizeCap(5000)).toBe(512 * 1_048_576);
    expect(calibreSizeCap("64")).toBe(512 * 1_048_576);
  });

  it("parses library-info and marks the default library", () => {
    expect(parseCalibreLibraries(INFO)).toEqual([
      { id: "Calibre_Library", name: "Calibre Library", default: true },
      { id: "Comics", name: "Comics", default: false },
    ]);
    expect(() => parseCalibreLibraries([])).toThrow(/invalid library list/);
  });

  it("reads an added book and a duplicate, and refuses an answer without either", () => {
    expect(parseCalibreAdd("a.epub", { book_id: 7, title: "A" })).toEqual({ fileName: "a.epub", status: "added", bookId: 7, title: "A" });
    expect(parseCalibreAdd("a.epub", { title: "A", duplicates: [{ title: "A", authors: ["X"] }] }).status).toBe("duplicate");
    expect(() => parseCalibreAdd("a.epub", { title: "A" })).toThrow(/did not confirm/);
  });

  it("uploads the raw bytes to add-book for the configured library with basic auth, never adding duplicates", async () => {
    const server = fakeCalibre();
    const client = new CalibreHandoffClient(server.http, { url: "http://calibre:8080/", username: "mediarr", password: "synthetic-pass", libraryId: "Comics" });
    const library = await client.library();
    expect(library).toEqual({ id: "Comics", name: "Comics", default: false });
    const bytes = Buffer.from("PK synthetic epub");
    expect(await client.addBook(library, "Frank Herbert - Dune (1965).epub", bytes, 3))
      .toEqual({ fileName: "Frank Herbert - Dune (1965).epub", status: "added", bookId: 42, title: "Dune" });
    expect(server.calls.map((c) => [c.options.method ?? "GET", c.url])).toEqual([
      ["GET", "http://calibre:8080/ajax/library-info"],
      ["POST", "http://calibre:8080/cdb/add-book/3/n/Frank%20Herbert%20-%20Dune%20(1965).epub/Comics"],
    ]);
    const upload = server.calls[1]!.options;
    expect(upload.body).toBe(bytes);
    expect(upload.redirect).toBe("manual");
    expect(upload.headers).toMatchObject({ authorization: `Basic ${Buffer.from("mediarr:synthetic-pass").toString("base64")}` });
    expect(server.calls.every((c) => !c.url.includes("synthetic-pass"))).toBe(true);
  });

  it("falls back to the server's default library, sends no auth without a user, and refuses an unknown library", async () => {
    const server = fakeCalibre(() => ({ title: "Dune", duplicates: [{ title: "Dune", authors: ["Frank Herbert"] }] }));
    const client = new CalibreHandoffClient(server.http, { url: "http://calibre" });
    const library = await client.library();
    expect(library.id).toBe("Calibre_Library");
    expect((await client.addBook(library, "Dune.epub", Buffer.from("x"), 1)).status).toBe("duplicate");
    expect(server.calls[0]!.options.headers).not.toHaveProperty("authorization");
    await expect(new CalibreHandoffClient(server.http, { url: "http://calibre", libraryId: "Gone" }).library())
      .rejects.toThrow(/no library with id "Gone"/);
    await expect(client.addBook(library, "Dune.m4b", Buffer.from("x"), 2)).rejects.toThrow(/only receives ebook/);
    await expect(new CalibreHandoffClient(server.http, { url: "http://c", username: "a:b" }).library()).rejects.toThrow(/colon/);
  });

  it("reports a digest-only server and a rejected login in the health check", async () => {
    const reject = (challenge: string) => ({ request: vi.fn<HttpRequester["request"]>(async (url) => {
      const error = new HttpRequestError("HTTP 401", String(url), 401);
      error.headers = { "www-authenticate": challenge };
      throw error;
    }) });
    expect(await new CalibreHandoffClient(reject('Digest realm="calibre"'), { url: "http://c", username: "u", password: "p" }).test())
      .toMatchObject({ ok: false, detail: expect.stringMatching(/--auth-mode=basic/) });
    expect(await new CalibreHandoffClient(reject('Basic realm="calibre"'), { url: "http://c", username: "u", password: "p" }).test())
      .toMatchObject({ ok: false, detail: "Calibre rejected the user name or password" });
    expect(await new CalibreHandoffClient(fakeCalibre().http, { url: "http://c" }).test())
      .toMatchObject({ ok: true, detail: 'Books go to the Calibre library "Calibre Library"' });
  });
});

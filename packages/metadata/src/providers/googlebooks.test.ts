import { describe, expect, it } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { CredentialMissingError, MetadataNoMatchError } from "../governance.js";
import { GoogleBooksProvider } from "./googlebooks.js";

/** Master TODO 352 — the second book provider. */
const volume = {
  id: "zyTCAlFPjgYC",
  volumeInfo: {
    title: "The Hobbit",
    subtitle: "or There and Back Again",
    authors: ["J. R. R. Tolkien"],
    publisher: "HarperCollins",
    publishedDate: "2012-02-15",
    description: "<p>A <b>hobbit</b> goes on an adventure.</p>",
    industryIdentifiers: [
      { type: "ISBN_10", identifier: "0261102214" },
      { type: "ISBN_13", identifier: "9780261102217" },
    ],
    pageCount: 310,
    categories: ["Fiction"],
    language: "en",
    imageLinks: { thumbnail: "http://books.google.com/books/content?id=zyTCAlFPjgYC&img=1" },
  },
};

function fake(body: unknown) {
  const urls: string[] = [];
  const http = {
    request: async (url: string) => {
      urls.push(url);
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.alloc(0),
        url,
        text: () => "",
        json: () => body,
      };
    },
  } as unknown as HttpRequester;
  return { http, urls };
}

describe("GoogleBooksProvider", () => {
  it("is a clean no-op without the owner's key (titles never reach Google by default)", async () => {
    const { http, urls } = fake({});
    await expect(
      new GoogleBooksProvider(http, { getApiKey: async () => null }).fetch({
        domain: "book",
        title: "The Hobbit",
      })
    ).rejects.toBeInstanceOf(CredentialMissingError);
    expect(urls).toEqual([]);
  });

  it("looks up by ISBN and maps fields, identifiers and an https cover", async () => {
    const { http, urls } = fake({ items: [volume] });
    const result = await new GoogleBooksProvider(http, { getApiKey: async () => "k" }).fetch({
      domain: "book",
      aliasValue: "978-0-261-10221-7",
    });
    expect(urls[0]).toBe(
      "https://www.googleapis.com/books/v1/volumes?q=isbn:9780261102217&maxResults=1&key=k"
    );
    expect(result.fields).toMatchObject({
      title: "The Hobbit: or There and Back Again",
      author: "J. R. R. Tolkien",
      year: 2012,
      publishDate: "2012-02-15",
      overview: "A hobbit goes on an adventure.",
      publisher: "HarperCollins",
      pageCount: 310,
      isbn13: "9780261102217",
      isbn10: "0261102214",
      language: "en",
      cover: "https://books.google.com/books/content?id=zyTCAlFPjgYC&img=1",
    });
    expect(result.aliases).toEqual([
      { namespace: "google-books", value: "zyTCAlFPjgYC" },
      { namespace: "isbn", value: "9780261102217" },
    ]);
    expect(result.confidence).toBe(0.8);
  });

  it("searches by title with lower confidence and reports a miss as no-match", async () => {
    const hit = fake({ items: [volume] });
    const titled = await new GoogleBooksProvider(hit.http, { getApiKey: async () => "k" }).fetch({
      domain: "book",
      title: "The Hobbit",
    });
    expect(hit.urls[0]).toContain("q=intitle%3AThe%20Hobbit");
    expect(titled.confidence).toBe(0.55);
    const miss = fake({ totalItems: 0 });
    await expect(
      new GoogleBooksProvider(miss.http, { getApiKey: async () => "k" }).fetch({
        domain: "book",
        title: "Nothing",
      })
    ).rejects.toBeInstanceOf(MetadataNoMatchError);
  });
});

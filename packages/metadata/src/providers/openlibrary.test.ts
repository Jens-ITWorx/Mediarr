import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { OpenLibraryProvider } from "./openlibrary.js";
import { RateLimitError } from "../governance.js";

/**
 * Open Library adapter tests. The low-volume discipline (wide min-interval, small background
 * budget, long cache TTL) lives in the descriptor + resilient wrapper; here we prove the
 * adapter's own contract: EXACTLY ONE request per lookup (no N+1 fan-out), correct mapping for
 * both title-search and OLID lookup, and 429 -> RateLimitError.
 */
describe("OpenLibraryProvider", () => {
  let server: Server;
  let base: string;
  let requestCount = 0;
  let paths: string[] = [];
  let rateLimit = false;

  beforeEach(async () => {
    requestCount = 0;
    paths = [];
    rateLimit = false;
    server = createServer((req: IncomingMessage, res) => {
      requestCount++;
      paths.push(req.url ?? "");
      if (rateLimit) {
        res.writeHead(429, { "retry-after": "4", "content-type": "application/json" }).end("{}");
        return;
      }
      if ((req.url ?? "").startsWith("/search.json")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            docs: [
              {
                key: "/works/OL45804W",
                title: "Dune",
                author_name: ["Frank Herbert"],
                first_publish_year: 1965,
                cover_i: 8231856,
                subject: ["Science fiction", "Politics", "Desert"],
                isbn: ["9780441013593", "0441172717"],
                publisher: ["Ace Books", "Chilton Books"],
                publish_date: ["1990", "1965", "2005"],
                language: ["eng"],
                number_of_pages_median: 604,
                edition_key: ["OL1234M"],
              },
            ],
          })
        );
        return;
      }
      // /works/{olid}.json
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          key: "/works/OL45804W",
          title: "Dune",
          description: { value: "A desert planet, a spice, an empire." },
          subjects: ["Science fiction", "Politics"],
          covers: [8231856],
          first_publish_date: "1965",
        })
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => server.close());

  it("makes exactly ONE request for a title lookup and maps search fields + aliases", async () => {
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
    const provider = new OpenLibraryProvider(http, base);
    const result = await provider.fetch({ domain: "book", title: "Dune" });
    expect(requestCount).toBe(1); // low-volume: no N+1 author/edition fan-out
    expect(paths[0]).toContain("/search.json?title=Dune");
    expect(result.fields.title).toBe("Dune");
    expect(result.fields.author).toBe("Frank Herbert");
    expect(result.fields.year).toBe(1965);
    expect(result.fields.genres).toEqual(["Science fiction", "Politics", "Desert"]);
    expect(result.fields.cover).toBe("https://covers.openlibrary.org/b/id/8231856-L.jpg");
    expect(result.aliases).toEqual([
      { namespace: "book", value: "OL45804W" },
      { namespace: "isbn", value: "9780441013593" },
    ]);
    // the edition-level evidence Books needs arrives in the SAME single response
    expect(paths[0]).toContain("fields=");
    expect(result.fields.isbn13).toBe("9780441013593");
    expect(result.fields.isbn10).toBe("0441172717");
    expect(result.fields.publisher).toBe("Ace Books");
    expect(result.fields.language).toBe("en"); // MARC "eng" normalized
    expect(result.fields.pageCount).toBe(604);
    // the EARLIEST edition date, not whichever happened to come first
    expect(result.fields.publishDate).toBe("1965");
    expect(result.confidence).toBe(0.7);
  });

  it("looks up an authoritative work by OLID (single request) with description", async () => {
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
    const provider = new OpenLibraryProvider(http, base);
    const result = await provider.fetch({ domain: "book", aliasValue: "OL45804W" });
    expect(requestCount).toBe(1);
    expect(paths[0]).toBe("/works/OL45804W.json");
    expect(result.fields.title).toBe("Dune");
    expect(result.fields.overview).toBe("A desert planet, a spice, an empire.");
    expect(result.fields.year).toBe(1965);
    expect(result.aliases).toEqual([{ namespace: "book", value: "OL45804W" }]);
    expect(result.confidence).toBe(0.9);
  });

  it("raises RateLimitError on HTTP 429", async () => {
    rateLimit = true;
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
    const provider = new OpenLibraryProvider(http, base);
    await expect(provider.fetch({ domain: "book", title: "x" })).rejects.toBeInstanceOf(RateLimitError);
  });
});

describe("ISBN splitting", () => {
  it("separates ISBN-10 from ISBN-13 rather than collapsing them", async () => {
    const { splitIsbns } = await import("./openlibrary.js");
    expect(splitIsbns(["978-0-441-01359-3", "0441172717"])).toEqual({
      isbn13: "9780441013593",
      isbn10: "0441172717",
    });
  });

  it("returns nulls for an absent or unusable list", async () => {
    const { splitIsbns } = await import("./openlibrary.js");
    expect(splitIsbns(undefined)).toEqual({ isbn10: null, isbn13: null });
    expect(splitIsbns(["nonsense"])).toEqual({ isbn10: null, isbn13: null });
  });

  it("keeps the X check digit of an ISBN-10", async () => {
    const { splitIsbns } = await import("./openlibrary.js");
    expect(splitIsbns(["043942089x"]).isbn10).toBe("043942089X");
  });
});

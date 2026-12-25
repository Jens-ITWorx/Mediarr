import { describe, expect, it, vi } from "vitest";
import { providerCacheTtlMs, RateLimitError, type OpenLibraryWorkHit } from "@mediarr/metadata";
import { BlockedTargetError, CircuitOpenError, HttpRequestError } from "@mediarr/networking";
import { createBookCatalogueSearch } from "./bookCatalogueSearch.js";

const hit: OpenLibraryWorkHit = {
  olid: "OL12W", title: "Test", authors: ["Author"], firstPublishYear: null,
  coverUrl: null, isbns: [], subjects: [], languages: [], editionCount: 1,
};
const unavailable = new HttpRequestError("unavailable", "https://example.invalid", 503);

function fixture() {
  let time = 0;
  const search = createBookCatalogueSearch(() => time);
  const provider = { searchWorks: vi.fn(async () => [hit]) };
  const governor = {
    schedule<T>(key: string, priority: string, run: () => Promise<T>) {
      expect([key, priority]).toEqual(["openlibrary", "foreground"]);
      return run();
    },
  };
  return {
    provider,
    expire: () => { time += providerCacheTtlMs("openlibrary"); },
    query: (user: string | undefined, q = "Test", limit = 10, source = provider) =>
      search(source, governor, user, q, limit),
  };
}

describe("Open Library catalogue fallback", () => {
  it.each([
    unavailable, new RateLimitError("openlibrary", 100), new CircuitOpenError("https://example.invalid"),
    new HttpRequestError("offline", "https://example.invalid", undefined, { cause: { code: "ECONNRESET" } }),
  ])("returns the last successful hits on a temporary failure %s", async (error) => {
    const f = fixture();
    expect(await f.query("a")).toEqual({ cached: false, hits: [hit] });
    f.provider.searchWorks.mockRejectedValueOnce(error);
    expect(await f.query("a")).toEqual({ cached: true, hits: [hit] });
    expect(f.provider.searchWorks).toHaveBeenCalledTimes(2);
  });

  it("isolates users, query, limit and provider, and never prolongs expiry on failure", async () => {
    const f = fixture();
    await f.query("a");
    await f.query(undefined);
    f.provider.searchWorks.mockRejectedValue(unavailable);
    await expect(f.query("b")).rejects.toBe(unavailable);
    await expect(f.query(undefined)).rejects.toBe(unavailable);
    await expect(f.query("a", "Other")).rejects.toBe(unavailable);
    await expect(f.query("a", "Test", 4)).rejects.toBe(unavailable);
    await expect(f.query("a", "Test", 10, { ...f.provider })).rejects.toBe(unavailable);
    expect((await f.query("a")).cached).toBe(true);
    f.expire();
    await expect(f.query("a")).rejects.toBe(unavailable);
  });

  it("propagates denied requests, invalid responses and a cold outage", async () => {
    const f = fixture();
    f.provider.searchWorks.mockRejectedValueOnce(unavailable);
    await expect(f.query("a")).rejects.toBe(unavailable);
    await f.query("a");
    for (const error of [
      new HttpRequestError("denied", "https://example.invalid", 403),
      new BlockedTargetError("example.invalid", "blocked"),
      new SyntaxError("invalid JSON"),
    ]) {
      f.provider.searchWorks.mockRejectedValueOnce(error);
      await expect(f.query("a")).rejects.toBe(error);
    }
  });

  it("drops older hits on an empty or oversized refresh and evicts old queries", async () => {
    const f = fixture();
    for (const replacement of [[], [{ ...hit, title: "x".repeat(70_000) }]]) {
      await f.query("a");
      f.provider.searchWorks.mockResolvedValueOnce(replacement).mockRejectedValueOnce(unavailable);
      expect((await f.query("a")).hits).toEqual(replacement);
      await expect(f.query("a")).rejects.toBe(unavailable);
    }
    for (let i = 0; i <= 64; i++) await f.query("a", "query " + i);
    f.provider.searchWorks.mockRejectedValue(unavailable);
    await expect(f.query("a", "query 0")).rejects.toBe(unavailable);
    expect((await f.query("a", "query 64")).cached).toBe(true);
  });
});

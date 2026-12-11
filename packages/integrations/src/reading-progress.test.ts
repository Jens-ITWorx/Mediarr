import { expect, it, vi } from "vitest";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
import { ReadingProgressClient, parseReaderItem } from "./reading-progress.js";
const book = {
  id: "book-1",
  url: "/library/book.epub",
  sizeBytes: 1000,
  fileLastModified: "2026-11-16T10:00:00Z",
  deleted: false,
  media: { pagesCount: 100 },
  readProgress: { page: 25, completed: false, lastModified: "2026-11-16T11:00:00Z" },
};
const chapter = {
  id: 42,
  files: [{ filePath: "/library/issue.cbz", bytes: 1000 }],
  pages: 100,
  pagesRead: 25,
  totalReads: 1,
  lastReadingProgressUtc: "2026-11-16T11:00:00Z",
};
function http(kind: "kavita" | "komga") {
  const request = vi.fn<HttpRequester["request"]>(async (url) => {
    const value =
      String(url).includes("/me") || String(url).endsWith("/Account")
        ? kind === "komga"
          ? { id: "user-1", email: "private@example.invalid" }
          : { id: 7, username: "private-reader" }
        : kind === "komga"
          ? book
          : chapter;
    return {
      statusCode: 200,
      headers: {},
      url: String(url),
      body: Buffer.from(JSON.stringify(value)),
      text: () => JSON.stringify(value),
      json: () => value,
    } satisfies SafeResponse;
  });
  return { request };
}
it("uses exact returned IDs, concrete file paths and current-user progress; historical totals and missing fields do not fabricate completion", () => {
  expect(parseReaderItem("komga", "book-1", book)).toMatchObject({
    state: "reading",
    pagesRead: 25,
    pagesTotal: 100,
    files: [{ path: "/library/book.epub", sizeBytes: 1000 }],
  });
  expect(
    parseReaderItem("komga", "book-1", {
      ...book,
      readProgress: { ...book.readProgress, completed: true },
    })?.state
  ).toBe("read");
  expect(parseReaderItem("komga", "book-1", { ...book, readProgress: null })?.state).toBe(
    "unknown"
  );
  expect(parseReaderItem("komga", "other-id", book)).toBeNull();
  expect(
    parseReaderItem("komga", "book-1", { ...book, url: "https://server.example/download/book" })
  ).toBeNull();
  expect(parseReaderItem("kavita", "42", chapter)).toMatchObject({
    state: "reading",
    pagesRead: 25,
    pagesTotal: 100,
  });
  expect(parseReaderItem("kavita", "42", { ...chapter, pagesRead: 0, totalReads: 10 })?.state).toBe(
    "unread"
  );
  expect(
    parseReaderItem("kavita", "42", { ...chapter, pagesRead: undefined, totalReads: 10 })?.state
  ).toBe("unknown");
  expect(parseReaderItem("kavita", "42", { ...chapter, pagesRead: 101 })?.state).toBe("unknown");
});
it("reads only the configured authenticated account, sends header-only API keys, and uses no login/cache/mark-read APIs", async () => {
  for (const kind of ["kavita", "komga"] as const) {
    const h = http(kind),
      client = new ReadingProgressClient(kind, h, {
        url: "https://reader.example",
        apiKey: "secret",
        userId: kind === "kavita" ? "7" : "user-1",
      });
    expect((await client.read(kind === "kavita" ? "42" : "book-1"))?.item.state).toBe("reading");
    expect(h.request).toHaveBeenCalledTimes(3);
    for (const [url, opts] of h.request.mock.calls) {
      expect(String(url)).not.toContain("secret");
      expect(String(url)).not.toMatch(/chapter-info|login|mark-read|progress\?/);
      expect(opts).toMatchObject({
        headers: { "X-API-Key": "secret" },
        timeoutMs: 15000,
        maxResponseBytes: 524288,
      });
      expect(opts?.method ?? "GET").toBe("GET");
    }
  }
  const h = http("komga"),
    client = new ReadingProgressClient("komga", h, {
      url: "https://reader.example",
      apiKey: "secret",
      userId: "different-user",
    });
  expect(await client.read("book-1")).toBeNull();
  expect(h.request).toHaveBeenCalledTimes(1);
});
it("propagates caller cancellation before any further remote reads", async () => {
  const h = http("kavita"),
    controller = new AbortController();
  h.request.mockImplementationOnce(async (_url, options) => {
    expect(options?.signal).toBe(controller.signal);
    controller.abort();
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from("{}"),
      url: "https://reader.example/api/Account",
      json: () => ({ id: 7 }),
      text: () => "{}",
    };
  });
  await expect(
    new ReadingProgressClient("kavita", h, {
      url: "https://reader.example",
      apiKey: "secret",
      userId: "7",
    }).read("42", controller.signal)
  ).rejects.toThrow();
  expect(h.request).toHaveBeenCalledTimes(1);
});

import { expect, it, vi } from "vitest";
import { AudiobookshelfPublisher, parseAbsAudibleMetadata } from "./audiobookshelf.js";
import type { HttpRequester, SafeResponse } from "@mediarr/networking";
const asin = "B002V0QK4C";
const book = {
  asin,
  title: "Recorded book",
  narrator: "Recorded narrator",
  cover: "https://m.media-amazon.com/images/I/81E153-vqwL.jpg",
};
const chapters = {
  asin,
  isAccurate: true,
  runtimeLengthMs: 120000,
  chapters: [
    { title: "Beginning", startOffsetMs: 0, lengthMs: 60000 },
    { title: "A choice", startOffsetMs: 60000, lengthMs: 60000 },
  ],
};
it("requires independently returned exact ASIN and complete accurate integer-ms timeline", () => {
  expect(parseAbsAudibleMetadata(asin, [book], chapters)).toMatchObject({
    asin,
    narrator: book.narrator,
    runtimeSeconds: 120,
    chapters: [
      { startSeconds: 0, endSeconds: 60 },
      { startSeconds: 60, endSeconds: 120 },
    ],
  });
  for (const books of [[{ ...book, asin: "B000000000" }], [book, book], [{ title: book.title }]])
    expect(parseAbsAudibleMetadata(asin, books, chapters)).toBeNull();
  for (const timeline of [
    { ...chapters, asin: "B000000000" },
    { ...chapters, isAccurate: false },
    { ...chapters, runtimeLengthMs: 120001 },
    { ...chapters, chapters: [chapters.chapters[1]] },
  ])
    expect(parseAbsAudibleMetadata(asin, [book], timeline)?.chapters).toBeNull();
});
it("uses only bounded authenticated documented GET searches and keeps credentials out of URLs", async () => {
  const request = vi.fn<HttpRequester["request"]>(async (url) => {
    const value = String(url).includes("/chapters?") ? chapters : [book];
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
      url: String(url),
      text: () => JSON.stringify(value),
      json: () => value,
    } satisfies SafeResponse;
  });
  expect(
    (
      await new AudiobookshelfPublisher(
        { request },
        { url: "https://abs.example", apiKey: "secret" }
      ).audibleMetadata(asin)
    )?.asin
  ).toBe(asin);
  expect(request.mock.calls.map(([url]) => String(url))).toEqual([
    `https://abs.example/api/search/books?provider=audible&title=${asin}`,
    `https://abs.example/api/search/chapters?asin=${asin}&region=us`,
  ]);
  for (const [url, options] of request.mock.calls) {
    expect(String(url)).not.toContain("secret");
    expect(options).toMatchObject({
      headers: { authorization: "Bearer secret" },
      maxResponseBytes: 524288,
      timeoutMs: 15000,
    });
    expect(options?.method ?? "GET").toBe("GET");
  }
});

it("propagates cancellation and never starts the second provider read after abort", async () => {
  const controller = new AbortController();
  const request = vi.fn<HttpRequester["request"]>(async (url, opts) => {
    expect(opts?.signal).toBe(controller.signal);
    controller.abort();
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from("[]"),
      url: String(url),
      text: () => "[]",
      json: () => [book],
    };
  });
  await expect(
    new AudiobookshelfPublisher(
      { request },
      { url: "https://abs.example", apiKey: "secret" }
    ).audibleMetadata(asin, "us", controller.signal)
  ).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
});

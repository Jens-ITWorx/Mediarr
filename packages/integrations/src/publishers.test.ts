import { describe, expect, it } from "vitest";
import type { SafeHttpClient } from "@mediarr/networking";
import { AudiobookshelfPublisher } from "./audiobookshelf.js";
import { MediaServerClient } from "./mediaservers.js";
import { TdarrClient } from "./tdarr.js";
import { isMediaServerPublisher } from "./types.js";

/** Master TODO 204 — Plex/Jellyfin/Emby and Audiobookshelf share one MediaServerPublisher contract. */
const fake = (answers: Record<string, unknown>) => {
  const calls: { url: string; method: string }[] = [];
  const http = {
    request: async (url: string, options: { method?: string } = {}) => {
      calls.push({ url, method: options.method ?? "GET" });
      const key = Object.keys(answers).find((path) => url.includes(path));
      const json = key ? answers[key] : {};
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.alloc(0),
        url,
        json: () => json,
        text: () => "",
      };
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
};

describe("MediaServerPublisher", () => {
  it("is implemented by media servers and Audiobookshelf, not by Tdarr", () => {
    const { http } = fake({});
    expect(
      isMediaServerPublisher(
        new MediaServerClient(http, "jellyfin", { url: "https://jf", token: "t" })
      )
    ).toBe(true);
    expect(
      isMediaServerPublisher(new AudiobookshelfPublisher(http, { url: "https://abs", apiKey: "k" }))
    ).toBe(true);
    expect(isMediaServerPublisher(new TdarrClient(http, { url: "https://tdarr" } as never))).toBe(
      false
    );
  });

  it("publishes one path with a targeted refresh on Jellyfin", async () => {
    const { http, calls } = fake({});
    const result = await new MediaServerClient(http, "jellyfin", {
      url: "https://jf",
      token: "t",
    }).publishPath("/media/movies/Film (2001)/Film.mkv");
    expect(result).toEqual({ published: true, target: "/media/movies/Film (2001)/Film.mkv" });
    expect(calls).toEqual([{ url: "https://jf/Library/Media/Updated", method: "POST" }]);
  });

  it("reports an unmapped Audiobookshelf path as not published instead of scanning everything", async () => {
    const { http, calls } = fake({ "/api/libraries": { libraries: [] } });
    const result = await new AudiobookshelfPublisher(http, {
      url: "https://abs",
      apiKey: "k",
    }).publishPath("/media/audiobooks/Book");
    expect(result.published).toBe(false);
    expect(result.target).toBeNull();
    expect(calls.every((call) => call.method === "GET")).toBe(true);
  });
});

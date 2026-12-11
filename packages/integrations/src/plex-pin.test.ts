import { describe, expect, it } from "vitest";
import type { SafeHttpClient } from "@mediarr/networking";
import { checkPlexPin, createPlexPin } from "./plex-pin.js";

function fakeHttp(answers: unknown[]) {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const http = {
    async request(url: string, options: { method?: string; headers?: Record<string, string> } = {}) {
      calls.push({ url: String(url), method: options.method ?? "GET", headers: options.headers ?? {} });
      const body = answers.shift();
      return { json: () => body };
    },
  } as unknown as SafeHttpClient;
  return { http, calls };
}

const CLIENT = "0f3c5e2a-1b2c-4d5e-8f90-123456789abc";

describe("ST080 Plex PIN link", () => {
  it("asks plex.tv for a short PIN with the product and client identifier", async () => {
    const { http, calls } = fakeHttp([{ id: 42, code: "AB12", expiresAt: "2026-11-11T12:15:00Z" }]);
    expect(await createPlexPin(http, CLIENT)).toEqual({ id: 42, code: "AB12", expiresAt: "2026-11-11T12:15:00Z" });
    expect(calls[0]).toMatchObject({ url: "https://plex.tv/api/v2/pins?strong=false", method: "POST" });
    expect(calls[0]!.headers["X-Plex-Client-Identifier"]).toBe(CLIENT);
  });

  it("returns the token only once linked and rejects odd answers", async () => {
    const { http } = fakeHttp([{ authToken: null }, { authToken: "demo-pin-a" }, { authToken: "bad token!" }]);
    expect(await checkPlexPin(http, CLIENT, 42)).toBeNull();
    expect(await checkPlexPin(http, CLIENT, 42)).toBe("demo-pin-a");
    expect(await checkPlexPin(http, CLIENT, 42)).toBeNull();
    await expect(checkPlexPin(http, CLIENT, -1)).rejects.toThrow();
    await expect(createPlexPin(fakeHttp([{ id: "x" }]).http, CLIENT)).rejects.toThrow();
  });
});

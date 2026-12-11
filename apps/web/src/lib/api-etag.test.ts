import { afterEach, describe, expect, it, vi } from "vitest";
import { EtagMemory, apiEtags } from "./api-etag.js";
import { api } from "./api.js";

describe("ETag memory (MA032)", () => {
  it("remembers, reuses and evicts by count and size", () => {
    const memory = new EtagMemory(2, 20, 15);
    memory.remember("/a", 'W/"1"', "aaaaa");
    memory.remember("/b", 'W/"2"', "bbbbb");
    expect(memory.tagFor("/a")).toBe('W/"1"');
    expect(memory.reuse("/a", 'W/"1"')).toBe("aaaaa");
    memory.remember("/c", 'W/"3"', "ccccc"); // /b is now the oldest
    expect(memory.tagFor("/b")).toBeNull();
    expect(memory.size).toBe(2);
    memory.remember("/big", 'W/"4"', "x".repeat(16)); // over the per-entry limit
    expect(memory.tagFor("/big")).toBeNull();
    expect(memory.reuse("/a", 'W/"other"')).toBeNull();
    memory.clear();
    expect(memory.size).toBe(0);
  });
});

describe("api() revalidates remembered lists (MA032)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    apiEtags.clear();
  });

  it("sends the tag and reuses the body on 304", async () => {
    const calls: Headers[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push(headers);
      if (headers.get("if-none-match") === 'W/"v1"') return new Response(null, { status: 304, headers: { etag: 'W/"v1"' } });
      return new Response(JSON.stringify({ items: [1, 2, 3] }), {
        status: 200,
        headers: { "content-type": "application/json", etag: 'W/"v1"' },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(await api<{ items: number[] }>("/movies")).toEqual({ items: [1, 2, 3] });
    expect(calls[0]!.has("if-none-match")).toBe(false);
    expect(await api<{ items: number[] }>("/movies")).toEqual({ items: [1, 2, 3] });
    expect(calls[1]!.get("if-none-match")).toBe('W/"v1"');
  });

  it("asks again in full when the remembered body is gone", async () => {
    let first = true;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      if (headers.has("if-none-match")) {
        apiEtags.clear(); // e.g. a sign-out raced the refresh
        return new Response(null, { status: 304 });
      }
      const body = first ? { n: 1 } : { n: 2 };
      first = false;
      return new Response(JSON.stringify(body), { status: 200, headers: { etag: 'W/"x"' } });
    });
    vi.stubGlobal("fetch", fetchMock);
    await api("/list");
    expect(await api("/list")).toEqual({ n: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("leaves an explicit no-store read unconditional", async () => {
    apiEtags.remember("/movies", 'W/"v1"', "{}");
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).has("if-none-match")).toBe(false);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    // a GET with an explicit no-store request is left alone too
    await api("/movies", { cache: "no-store" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

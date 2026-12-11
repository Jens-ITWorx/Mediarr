import { describe, expect, it, vi } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { MusicBrainzProvider } from "./providers/musicbrainz.js";

const artist = "83d91898-7763-47d7-b03b-b92132375c47";
const group = (index: number) => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  title: `Album ${index}`,
  "primary-type": "Album",
  "secondary-types": ["Live", "Unusual future type"],
  "first-release-date": "1973-03-01",
});
function fixture(body: unknown | ((url: URL) => unknown)) {
  const request = vi.fn<HttpRequester["request"]>(async (url, options) => {
    options?.signal?.throwIfAborted();
    const value = typeof body === "function" ? body(new URL(String(url))) : body;
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
      url: String(url),
      text: () => JSON.stringify(value),
      json: () => value,
    };
  });
  return {
    request,
    provider: new MusicBrainzProvider(
      { request },
      { endpoint: "https://musicbrainz.fixture.invalid/ws/2" }
    ),
  };
}

describe("MusicBrainz explicit page contract", () => {
  it("reads 651 groups in seven caller-controlled one-request pages without a 500 cap", async () => {
    const catalog = Array.from({ length: 651 }, (_, i) => group(i));
    const { request, provider } = fixture((url: URL) => {
      expect(url.searchParams.get("limit")).toBe("100");
      const offset = Number(url.searchParams.get("offset"));
      return {
        "release-group-count": catalog.length,
        "release-group-offset": offset,
        "release-groups": catalog.slice(offset, offset + 100),
      };
    });
    const seen: string[] = [];
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const result = await provider.listReleaseGroupsPage(artist, offset);
      pages++;
      expect(request).toHaveBeenCalledTimes(pages);
      expect(result.offset).toBe(offset);
      expect(result.total).toBe(651);
      expect(result.skipped).toBe(0);
      seen.push(...result.releaseGroups.map((item) => item.mbid));
      offset = result.nextOffset;
    }
    expect(pages).toBe(7);
    expect(new Set(seen).size).toBe(651);
  });
  it("advances over raw malformed rows and preserves unknown valid type strings", async () => {
    const unknown = {
      ...group(2),
      "primary-type": "FuturePrimary",
      "secondary-types": ["FutureSecondary"],
    };
    const { provider } = fixture({
      "release-group-count": 5,
      "release-groups": [
        null,
        { ...group(1), id: "bad" },
        unknown,
        { ...group(3), "secondary-types": [123] },
      ],
    });
    const page = await provider.listReleaseGroupsPage(artist);
    expect(page).toMatchObject({ offset: 0, total: 5, nextOffset: 4, skipped: 3 });
    expect(page.releaseGroups).toEqual([
      expect.objectContaining({
        primaryType: "FuturePrimary",
        secondaryTypes: ["FutureSecondary"],
        albumType: "album",
        year: 1973,
      }),
    ]);
  });
  it("retains source order and existing secondary grouping semantics", async () => {
    const { provider } = fixture({
      "release-group-count": 2,
      "release-groups": [
        group(1),
        { ...group(2), "secondary-types": ["Live", "Compilation"], "first-release-date": "2026" },
      ],
    });
    const page = await provider.listReleaseGroupsPage(artist);
    expect(page.releaseGroups.map((item) => item.albumType)).toEqual(["live", "compilation"]);
    expect(page.releaseGroups.map((item) => item.title)).toEqual(["Album 1", "Album 2"]);
    expect(page.nextOffset).toBeNull();
  });
  it.each([
    null,
    [],
    {},
    { "release-group-count": 1, "release-groups": [] },
    { "release-group-count": 0, "release-groups": [group(1)] },
    { "release-group-count": -1, "release-groups": [] },
    { "release-group-count": 1.2, "release-groups": [] },
    { "release-group-count": "1", "release-groups": [group(1)] },
    { "release-group-count": Number.MAX_SAFE_INTEGER + 1, "release-groups": [] },
    { "release-group-count": 1, "release-groups": {} },
    { "release-groups": Array.from({ length: 100 }, (_, i) => group(i)) },
    {
      "release-group-count": 101,
      "release-groups": Array.from({ length: 101 }, (_, i) => group(i)),
    },
    { "release-group-count": 1, "release-group-offset": 1, "release-groups": [group(1)] },
  ])("rejects missing or inconsistent page evidence %#", async (body) => {
    const { provider, request } = fixture(body);
    await expect(provider.listReleaseGroupsPage(artist)).rejects.toThrow(/release-group page/);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("accepts an empty complete catalog and rejects offsets beyond its total", async () => {
    const { provider } = fixture({ "release-group-count": 0, "release-groups": [] });
    expect(await provider.listReleaseGroupsPage(artist)).toEqual({
      releaseGroups: [],
      offset: 0,
      total: 0,
      nextOffset: null,
      skipped: 0,
    });
    await expect(provider.listReleaseGroupsPage(artist, 1)).rejects.toThrow(/offset/);
  });
  it.each([-1, 0.1, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid input offset before making a request (%s)",
    async (offset) => {
      const { provider, request } = fixture({});
      await expect(provider.listReleaseGroupsPage(artist, offset)).rejects.toThrow(/offset/);
      expect(request).not.toHaveBeenCalled();
    }
  );
  it("validates artist identity and forwards the exact abort signal", async () => {
    const { provider, request } = fixture({ "release-group-count": 0, "release-groups": [] });
    await expect(provider.listReleaseGroupsPage("invalid")).rejects.toThrow(/MBID/);
    expect(request).not.toHaveBeenCalled();
    const controller = new AbortController();
    await provider.listReleaseGroupsPage(artist, 0, controller.signal);
    expect(request.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    controller.abort(new Error("fixture aborted"));
    await expect(provider.listReleaseGroupsPage(artist, 0, controller.signal)).rejects.toThrow(
      "fixture aborted"
    );
  });
});

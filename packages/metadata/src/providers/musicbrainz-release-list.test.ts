import { expect, it, vi } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { MusicBrainzProvider } from "./musicbrainz.js";

const group = "11111111-1111-4111-8111-111111111111";
const release = "abcdef01-2222-4222-8222-222222222222";
const methods = ["releasesForGroup", "tracksForReleaseGroup"] as const;
function fixture(list: unknown) {
  const request = vi.fn<HttpRequester["request"]>(async (url) => {
    const body = new URL(String(url)).pathname.endsWith("/release")
      ? list
      : {
          id: release,
          "release-group": { id: group },
          media: [{ position: 1, "track-count": 1, tracks: [{ position: 1, title: "First" }] }],
        };
    return {
      statusCode: 200,
      headers: {},
      url: String(url),
      body: Buffer.from(JSON.stringify(body)),
      text: () => JSON.stringify(body),
      json: () => body,
    };
  });
  return { provider: new MusicBrainzProvider({ request }), request };
}

for (const method of methods) {
  it.each([
    null,
    [],
    { releases: null },
    { releases: {} },
    { releases: [null] },
    { releases: [{}] },
    { releases: [{ id: "invalid" }] },
    { releases: [{ id: release }, { id: release.toUpperCase() }] },
  ])(`${method} refuses malformed or duplicate release-list evidence %#`, async (list) => {
    const { provider, request } = fixture(list);
    await expect(provider[method](group)).rejects.toThrow(/release-list evidence/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  const limit = method === "releasesForGroup" ? 50 : 25;
  const candidates = Array.from({ length: limit }, (_, index) => ({
    id:
      index === 0 ? release : `${index.toString(16).padStart(8, "0")}-1111-4111-8111-111111111111`,
    title: "Edition",
    date: "2001-09",
  }));
  it(`${method} refuses a provider response larger than its requested limit`, async () => {
    const { provider, request } = fixture({ releases: [...candidates, { id: group }] });
    await expect(provider[method](group)).rejects.toThrow(/release-list evidence/);
    expect(request).toHaveBeenCalledTimes(1);
  });
  it(`${method} retains exact valid boundary and date precision`, async () => {
    const view = await fixture({ releases: candidates }).provider[method](group);
    if (Array.isArray(view)) {
      expect(view).toHaveLength(limit);
      expect(view[0]!.date).toBe("2001-09");
    } else {
      expect(view!.candidates).toHaveLength(limit);
      expect(view!.date).toBe("2001-09");
    }
  });
  it.each([{}, { releases: [] }])(`${method} preserves empty-result behavior %#`, async (list) => {
    const { provider, request } = fixture(list);
    expect(await provider[method](group)).toEqual(method === "releasesForGroup" ? [] : null);
    expect(request).toHaveBeenCalledTimes(1);
  });
}

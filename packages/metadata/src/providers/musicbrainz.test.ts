import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { MusicBrainzProvider } from "./musicbrainz.js";
import { RateLimitError } from "../governance.js";

/**
 * MusicBrainz adapter tests. The governance policy (1 req/s spacing) is enforced by the
 * ProviderGovernor and proven in governance.test.ts; here we prove the adapter's own
 * obligations: an IDENTIFIED User-Agent on every request, correct release-group mapping
 * (search + by-MBID), and 429 -> RateLimitError so the governor can back off.
 */

const MBID = "b1a9c0e9-d987-4042-ae91-78d6a3267d69";
const ARTIST_MBID = "83d91898-7763-47d7-b03b-b92132375c47";

const SEARCH_BODY = {
  "release-groups": [
    {
      id: MBID,
      title: "The Dark Side of the Moon",
      "first-release-date": "1973-03-01",
      "primary-type": "Album",
      "artist-credit": [{ name: "Pink Floyd", artist: { id: ARTIST_MBID, name: "Pink Floyd" } }],
      tags: [
        { name: "progressive rock", count: 8 },
        { name: "rock", count: 3 },
      ],
      score: 100,
    },
  ],
};

const LOOKUP_BODY = {
  id: MBID,
  title: "The Dark Side of the Moon",
  "first-release-date": "1973-03-01",
  "primary-type": "Album",
  "artist-credit": [{ name: "Pink Floyd", artist: { id: ARTIST_MBID, name: "Pink Floyd" } }],
  genres: [
    { name: "progressive rock", count: 9 },
    { name: "psychedelic rock", count: 4 },
  ],
};

describe("MusicBrainzProvider", () => {
  let server: Server;
  let base: string;
  let lastReq: { url: string; userAgent: string | undefined } | null = null;
  let rateLimit = false;
  let artistResponse: unknown = null;
  let releaseResponse: unknown = null;

  beforeEach(async () => {
    rateLimit = false;
    artistResponse = null;
    releaseResponse = null;
    lastReq = null;
    server = createServer((req: IncomingMessage, res) => {
      lastReq = { url: req.url ?? "", userAgent: req.headers["user-agent"] };
      if (rateLimit) {
        res.writeHead(429, { "retry-after": "3", "content-type": "application/json" }).end("{}");
        return;
      }
      if ((req.url ?? "").includes("/artist/")) {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(artistResponse));
        return;
      }
      if ((req.url ?? "").includes("/release/")) {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(releaseResponse));
        return;
      }
      const isLookup = (req.url ?? "").includes("/release-group/");
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(isLookup ? LOOKUP_BODY : SEARCH_BODY));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterEach(() => server.close());

  it("retains the requested release's release-group evidence", async () => {
    releaseResponse = {
      id: ARTIST_MBID,
      "release-group": { id: MBID },
      media: [{ position: 1, "track-count": 1, tracks: [{ position: 1, title: "First" }] }],
    };
    const provider = new MusicBrainzProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
      { endpoint: base }
    );
    expect(await provider.releaseTracks(ARTIST_MBID)).toMatchObject({
      releaseMbid: ARTIST_MBID,
      releaseGroupMbid: MBID,
    });
    expect(new URL(lastReq!.url, base).searchParams.get("inc")?.split(" ")).toContain(
      "release-groups"
    );
  });

  it.each([null, {}, { id: MBID }])(
    "rejects a response that does not prove the requested release: %j",
    async (response) => {
      releaseResponse = response;
      const provider = new MusicBrainzProvider(
        new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
        { endpoint: base }
      );
      await expect(provider.releaseTracks(ARTIST_MBID)).rejects.toThrow(
        /requested release identity/
      );
    }
  );

  it.each([
    { position: 2, "track-count": 1 },
    { position: 2, "track-count": 2, tracks: [{ position: 1, title: "Only half" }] },
    {
      position: 2,
      "track-count": 1,
      tracks: [
        { position: 1, title: "First" },
        { position: 2, title: "Extra" },
      ],
    },
    { position: 2, "track-count": -1, tracks: [] },
    { position: 2, tracks: [{ position: 1, title: "Unproven count" }] },
    { position: 1, "track-count": 1, tracks: [{ position: 1, title: "Duplicate disc" }] },
    { position: 3, "track-count": 1, tracks: [{ position: 1, title: "Missing disc" }] },
    {
      position: 2,
      "track-count": 2,
      tracks: [
        { position: 1, title: "First" },
        { position: 1, title: "Duplicate position" },
      ],
    },
    {
      position: 2,
      "track-count": 2,
      tracks: [
        { position: 1, title: "First" },
        { position: 3, title: "Missing position" },
      ],
    },
  ])(
    "rejects incomplete disc evidence instead of flattening a partial release: %j",
    async (medium) => {
      releaseResponse = {
        id: ARTIST_MBID,
        "release-group": { id: MBID },
        media: [
          {
            position: 1,
            "track-count": 1,
            tracks: [{ position: 1, title: "Complete first disc" }],
          },
          medium,
        ],
      };
      const provider = new MusicBrainzProvider(
        new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
        { endpoint: base }
      );
      await expect(provider.releaseTracks(ARTIST_MBID)).rejects.toThrow(/complete track list/);
    }
  );

  it.each([64, 65])("bounds complete release media at %i", async (count) => {
    releaseResponse = {
      id: ARTIST_MBID,
      "release-group": { id: MBID },
      media: Array.from({ length: count }, (_, i) => ({
        position: i + 1,
        "track-count": 1,
        tracks: [{ position: 1, title: "Fixture track" }],
      })),
    };
    const provider = new MusicBrainzProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
      { endpoint: base }
    );
    if (count === 64)
      expect((await provider.releaseTracks(ARTIST_MBID)).tracks).toHaveLength(count);
    else await expect(provider.releaseTracks(ARTIST_MBID)).rejects.toThrow(/complete track list/);
  });

  it.each([10000, 10001])("bounds complete release tracks at %i", async (count) => {
    releaseResponse = {
      id: ARTIST_MBID,
      "release-group": { id: MBID },
      media: [
        {
          position: 1,
          "track-count": count,
          tracks: Array.from({ length: count }, (_, i) => ({
            position: i + 1,
            title: "Fixture track",
          })),
        },
      ],
    };
    const provider = new MusicBrainzProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
      { endpoint: base }
    );
    if (count === 10000)
      expect((await provider.releaseTracks(ARTIST_MBID)).tracks).toHaveLength(count);
    else
      await expect(provider.releaseTracks(ARTIST_MBID)).rejects.toThrow(
        /complete track list limit/
      );
  });

  it("looks up an exact artist with a bounded release sample", async () => {
    artistResponse = {
      id: ARTIST_MBID,
      name: "Selected artist",
      country: "GB",
      type: "Person",
      disambiguation: "Fixture",
      "release-groups": Array.from({ length: 30 }, (_, i) => ({ title: `Album ${i}` })),
    };
    const provider = new MusicBrainzProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
      { endpoint: base }
    );
    const result = await provider.lookupArtist(ARTIST_MBID);
    expect(result).toMatchObject({ mbid: ARTIST_MBID, name: "Selected artist", country: "GB" });
    expect(result.releaseGroups).toHaveLength(25);
    expect(lastReq?.url).toContain(`/artist/${ARTIST_MBID}?inc=release-groups&fmt=json`);
  });
  it("OM019 reads an artist profile with band-member relations in both directions", async () => {
    const member = "11111111-1111-4111-8111-111111111111";
    const band = "22222222-2222-4222-8222-222222222222";
    artistResponse = {
      id: ARTIST_MBID,
      name: "Fixture Band",
      type: "Group",
      country: "GB",
      area: { name: "United Kingdom" },
      "life-span": { begin: "1965", end: "2014", ended: true },
      tags: [{ name: "rock", count: 2 }, { name: "progressive rock", count: 9 }],
      relations: [
        { type: "member of band", direction: "backward", begin: "1965", end: null, ended: false, artist: { id: member, name: "Member One" } },
        { type: "member of band", direction: "forward", artist: { id: band, name: "Side Band" } },
        { type: "member of band", direction: "backward", artist: { id: "not-an-mbid", name: "Broken" } },
        { type: "collaboration", direction: "forward", artist: { id: band, name: "Ignored" } },
      ],
    };
    const provider = new MusicBrainzProvider(new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }), { endpoint: base });
    const profile = await provider.artistProfile(ARTIST_MBID);
    expect(lastReq?.url).toContain(`/artist/${ARTIST_MBID}?inc=artist-rels+tags&fmt=json`);
    expect(profile).toMatchObject({ type: "Group", begin: "1965", end: "2014", ended: true, area: "United Kingdom" });
    expect(profile.tags[0]).toBe("progressive rock");
    expect(profile.members).toEqual([{ mbid: member, name: "Member One", begin: "1965", end: null, ended: false }]);
    expect(profile.memberOf.map((entry) => entry.name)).toEqual(["Side Band"]);
  });
  it("rejects a different artist identity and malformed lookup response", async () => {
    const provider = new MusicBrainzProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
      { endpoint: base }
    );
    artistResponse = { id: MBID, name: "Wrong artist" };
    await expect(provider.lookupArtist(ARTIST_MBID)).rejects.toThrow("requested identity");
    artistResponse = null;
    await expect(provider.lookupArtist(ARTIST_MBID)).rejects.toThrow("requested identity");
  });

  it("sends an identified User-Agent (app + version + contact) on every request", async () => {
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
    const provider = new MusicBrainzProvider(http, {
      endpoint: base,
      contact: "https://ops.example",
    });
    await provider.fetch({ domain: "music", title: "dark side" });
    expect(lastReq?.userAgent).toBe("Mediarr/0.1 ( https://ops.example )");
    // an identified UA must carry an application token and a contact in parentheses
    expect(lastReq?.userAgent).toMatch(/^Mediarr\/\S+ \( .+ \)$/);
  });

  it("maps a release-group SEARCH result to fields + aliases", async () => {
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
    const provider = new MusicBrainzProvider(http, { endpoint: base });
    const result = await provider.fetch({ domain: "music", title: "The Dark Side of the Moon" });
    expect(result.fields.title).toBe("The Dark Side of the Moon");
    expect(result.fields.artist).toBe("Pink Floyd");
    expect(result.fields.year).toBe(1973);
    expect(result.fields.albumType).toBe("Album");
    expect(result.fields.genres).toEqual(["progressive rock", "rock"]); // count-ranked tags
    expect(result.aliases).toEqual([
      { namespace: "music", value: MBID },
      { namespace: "musicbrainz-artist", value: ARTIST_MBID },
    ]);
    expect(result.confidence).toBe(0.95); // search score 100 -> capped at 0.95
  });

  it("looks up by MBID (alias) and prefers curated genres over tags", async () => {
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] });
    const provider = new MusicBrainzProvider(http, { endpoint: base });
    const result = await provider.fetch({ domain: "music", aliasValue: MBID });
    expect(lastReq?.url).toContain(`/release-group/${MBID}`);
    expect(result.fields.genres).toEqual(["progressive rock", "psychedelic rock"]);
    expect(result.confidence).toBe(0.97); // by-MBID is authoritative
  });

  it("raises RateLimitError on HTTP 429 so the governor backs off", async () => {
    rateLimit = true;
    const http = new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"], retries: 0 });
    const provider = new MusicBrainzProvider(http, { endpoint: base });
    await expect(provider.fetch({ domain: "music", title: "x" })).rejects.toBeInstanceOf(
      RateLimitError
    );
  });
});

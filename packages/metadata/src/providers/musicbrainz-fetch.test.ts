import { expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { SafeHttpClient, type HttpRequester } from "@mediarr/networking";
import { MusicBrainzProvider } from "./musicbrainz.js";

const mbid = "11111111-1111-4111-8111-111111111111";
function provider(body: unknown) {
  const request = vi.fn<HttpRequester["request"]>(async (url) => ({
    statusCode: 200,
    headers: {},
    body: Buffer.from(JSON.stringify(body)),
    url: String(url),
    text: () => JSON.stringify(body),
    json: () => body,
  }));
  return { adapter: new MusicBrainzProvider({ request }), request };
}

it.each([true, false])(
  "preserves credited names and exact join phrases for lookup=%s",
  async (lookup) => {
    const release = {
      id: mbid,
      title: "Collaboration",
      "artist-credit": [
        { name: "First", joinphrase: " feat. " },
        { name: "Second", joinphrase: " & " },
        { name: "Third", joinphrase: " (live)" },
      ],
    };
    const { adapter } = provider(lookup ? release : { "release-groups": [release] });
    expect(
      (
        await adapter.fetch({
          domain: "music",
          ...(lookup ? { aliasValue: mbid } : { title: "Collaboration" }),
        })
      ).fields.artist
    ).toBe("First feat. Second & Third (live)");
  }
);

it.each([null, 42, {}, "\n", "Bad\u0000join", "x".repeat(1001)])(
  "rejects malformed or unbounded artist join phrases: %j",
  async (joinphrase) => {
    const { adapter } = provider({
      id: mbid,
      title: "Album",
      "artist-credit": [{ name: "Artist", joinphrase }],
    });
    await expect(adapter.fetch({ domain: "music", aliasValue: mbid })).rejects.toThrow(
      /artist join phrase/
    );
  }
);

it("retains empty joins without inventing separators and bounds the complete credit", async () => {
  const single = provider({
    id: mbid,
    title: "Album",
    "artist-credit": [{ name: "Artist", joinphrase: "" }],
  });
  expect((await single.adapter.fetch({ domain: "music", aliasValue: mbid })).fields.artist).toBe(
    "Artist"
  );
  const compound = provider({
    id: mbid,
    title: "Album",
    "artist-credit": [{ name: "First", joinphrase: "" }, { name: "Second" }],
  });
  expect((await compound.adapter.fetch({ domain: "music", aliasValue: mbid })).fields.artist).toBe(
    "FirstSecond"
  );
  const oversized = provider({
    id: mbid,
    title: "Album",
    "artist-credit": [{ name: "a".repeat(501), joinphrase: " & " }, { name: "b".repeat(501) }],
  });
  await expect(oversized.adapter.fetch({ domain: "music", aliasValue: mbid })).rejects.toThrow(
    /display text/
  );
});

it("retains significant final join-phrase whitespace rather than normalizing provider evidence", async () => {
  const { adapter } = provider({
    id: mbid,
    title: "Album",
    "artist-credit": [{ name: "Artist", joinphrase: " (live)  " }],
  });
  expect((await adapter.fetch({ domain: "music", aliasValue: mbid })).fields.artist).toBe(
    "Artist (live)  "
  );
});

it("rejects metadata for another release-group", async () => {
  const { adapter } = provider({
    id: "22222222-2222-4222-8222-222222222222",
    title: "Wrong album",
  });
  await expect(adapter.fetch({ domain: "music", aliasValue: mbid })).rejects.toThrow();
});

it.each(["invalid", "", "x".repeat(10000), `${mbid}\n`])(
  "rejects malformed explicit identity before search",
  async (aliasValue) => {
    const { adapter, request } = provider({
      "release-groups": [{ id: mbid, title: "Search winner" }],
    });
    await expect(
      adapter.fetch({ domain: "music", aliasValue, title: "Search winner" })
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  }
);

it.each(["", " ", "X".repeat(1001), "Bad\u0000title", "Bad\ntitle", null])(
  "rejects invalid album display data: %j",
  async (title) => {
    const { adapter } = provider({ id: mbid, title });
    await expect(adapter.fetch({ domain: "music", aliasValue: mbid })).rejects.toThrow();
  }
);

it("rejects unsupported domains without HTTP", async () => {
  const { adapter, request } = provider({ id: mbid, title: "Album" });
  await expect(adapter.fetch({ domain: "movie", aliasValue: mbid })).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it.each([
  null,
  {},
  { "release-groups": {} },
  { "release-groups": [{ id: "invalid", title: "Album" }] },
  {
    "release-groups": [
      { id: mbid, title: "Album" },
      { id: mbid, title: "Unexpected" },
    ],
  },
])("rejects malformed search response: %j", async (body) => {
  const { adapter } = provider(body);
  await expect(adapter.fetch({ domain: "music", title: "Album" })).rejects.toThrow();
});

it.each([
  { id: `${mbid}\n` },
  { "first-release-date": "2020\n" },
  { "first-release-date": "2020oops" },
  { "first-release-date": "2020-02-30" },
  { "artist-credit": {} },
  { "artist-credit": [{ name: "Artist", artist: { id: "invalid", name: "Artist" } }] },
  { genres: [{ name: "Bad\u0000genre" }] },
  { tags: Array.from({ length: 257 }, () => ({ name: "Tag" })) },
  { score: "100" },
])("rejects malformed optional display evidence: %j", async (extra) => {
  const { adapter } = provider({ id: mbid, title: "Album", ...extra });
  await expect(adapter.fetch({ domain: "music", aliasValue: mbid })).rejects.toThrow();
});

it("bounds transport before JSON and accepts case-insensitive identity with trimmed title", async () => {
  const id = "abcdefab-cdef-4abc-8abc-abcdefabcdef";
  const { adapter, request } = provider({
    id: id.toUpperCase(),
    title: " Album ",
    "first-release-date": "2024-02-29",
  });
  const signal = new AbortController().signal;
  expect(await adapter.fetch({ domain: "music", aliasValue: id }, { signal })).toMatchObject({
    fields: { title: "Album", year: 2024 },
  });
  expect(request).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ maxResponseBytes: 262144, signal })
  );
});

it("preserves title search and omits an unknown year", async () => {
  const { adapter } = provider({ "release-groups": [{ id: mbid, title: "Album", score: 90 }] });
  expect(await adapter.fetch({ domain: "music", title: "Album" })).toMatchObject({
    fields: { title: "Album" },
    confidence: 0.9,
  });
  expect((await adapter.fetch({ domain: "music", title: "Album" })).fields).not.toHaveProperty(
    "year"
  );
});

it("rejects an oversized actual HTTP response before parsing its otherwise valid fields", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: mbid, title: "Album", ignored: "x".repeat(262144) }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address() as { port: number };
    const adapter = new MusicBrainzProvider(
      new SafeHttpClient({ allowPrivateHosts: ["127.0.0.1"] }),
      {
        endpoint: `http://127.0.0.1:${address.port}`,
      }
    );
    await expect(adapter.fetch({ domain: "music", aliasValue: mbid })).rejects.toThrow();
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

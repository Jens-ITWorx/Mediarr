import { expect, it, vi } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { MusicBrainzProvider } from "./musicbrainz.js";

const group = "11111111-1111-4111-8111-111111111111";
const release = "22222222-2222-4222-8222-222222222222";
const media = [{ position: 1, "track-count": 1, tracks: [{ position: 1, title: "Track" }] }];
function fixture(date: unknown, detailDate: unknown = date) {
  const request = vi.fn<HttpRequester["request"]>(async (url) => {
    const parsed = new URL(String(url));
    const value = parsed.pathname.endsWith("/release-group")
      ? {
          "release-group-count": 1,
          "release-groups": [{ id: group, title: "Album", "first-release-date": date }],
        }
      : parsed.pathname.endsWith(`/release-group/${group}`)
        ? { id: group, title: "Album", "first-release-date": date }
        : parsed.pathname.endsWith("/release")
          ? { releases: [{ id: release, title: "Edition", date, media }] }
          : {
              id: release,
              title: "Edition",
              date: detailDate,
              media,
              "release-group": { id: group },
            };
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
      url: String(url),
      text: () => JSON.stringify(value),
      json: () => value,
    };
  });
  return { provider: new MusicBrainzProvider({ request }), request };
}

it.each(["0001", "1973", "1973-03", "1973-03-01", "2000-02-29", "2024-02-29"])(
  "retains exact first-release evidence without inventing month/day: %s",
  async (date) => {
    const { provider } = fixture(date);
    const result = await provider.fetch({ domain: "music", aliasValue: group });
    expect(result.fields.firstReleaseDate).toBe(date);
    expect(result.fields.year).toBe(Number(date.slice(0, 4)));
    expect((await provider.listReleaseGroupsPage(release)).releaseGroups[0]).toMatchObject({
      firstReleaseDate: date,
      year: Number(date.slice(0, 4)),
    });
    expect((await provider.releasesForGroup(group))[0]!.date).toBe(date);
    expect((await provider.releaseTracks(release)).date).toBe(date);
    expect((await provider.tracksForReleaseGroup(group))!.date).toBe(date);
  }
);

it.each([undefined, ""])("does not manufacture an unknown date or year: %s", async (date) => {
  const { provider } = fixture(date);
  const result = await provider.fetch({ domain: "music", aliasValue: group });
  expect(result.fields).not.toHaveProperty("firstReleaseDate");
  expect(result.fields).not.toHaveProperty("year");
  expect((await provider.listReleaseGroupsPage(release)).releaseGroups[0]).toMatchObject({
    firstReleaseDate: null,
    year: null,
  });
  expect((await provider.releasesForGroup(group))[0]!.date).toBeNull();
  expect((await provider.releaseTracks(release)).date).toBeNull();
  expect((await provider.tracksForReleaseGroup(group))!.date).toBeNull();
});

const invalidDates = [
  "2020oops",
  "2023-02-29",
  "1900-02-29",
  "2020-04-31",
  "2020-00",
  "2020-13",
  "2020-01-00",
  "0000",
  "2020\n",
  2020,
  {},
];
it.each(invalidDates)(
  "quarantines malformed catalog date rather than deriving a year: %j",
  async (date) => {
    const { provider } = fixture(date);
    const page = await provider.listReleaseGroupsPage(release);
    expect(page.releaseGroups).toEqual([]);
    expect(page.skipped).toBe(1);
    expect(page.nextOffset).toBeNull();
  }
);

it.each(invalidDates)(
  "refuses malformed date before ranking release candidates: %j",
  async (date) => {
    const { provider, request } = fixture(date);
    await expect(provider.releasesForGroup(group)).rejects.toThrow(/release date/);
    expect(request).toHaveBeenCalledTimes(1);
  }
);

it.each(invalidDates)("refuses malformed exact-edition date: %j", async (date) => {
  await expect(fixture(date).provider.releaseTracks(release)).rejects.toThrow(/release date/);
});

it.each(invalidDates)(
  "refuses malformed fallback candidate before selecting an edition: %j",
  async (date) => {
    const { provider, request } = fixture(date);
    await expect(provider.tracksForReleaseGroup(group)).rejects.toThrow(/release date/);
    expect(request).toHaveBeenCalledTimes(1);
  }
);

it("retains validated same-edition list evidence when detail omits its date", async () => {
  const { provider, request } = fixture("1973-03-01");
  request.mockImplementationOnce(async (url) => {
    const value = { releases: [{ id: release, title: "Edition", date: "1973-03-01", media }] };
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
      url: String(url),
      text: () => JSON.stringify(value),
      json: () => value,
    };
  });
  request.mockImplementationOnce(async (url) => {
    const value = { id: release, title: "Edition", media };
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
      url: String(url),
      text: () => JSON.stringify(value),
      json: () => value,
    };
  });
  expect((await provider.tracksForReleaseGroup(group))!.date).toBe("1973-03-01");
});

it("does not borrow a chosen release's date or tracks for a different edition response", async () => {
  const { provider, request } = fixture("1973-03-01");
  request.mockImplementationOnce(async (url) => {
    const value = { releases: [{ id: release, title: "Edition", date: "1973-03-01", media }] };
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
      url: String(url),
      text: () => JSON.stringify(value),
      json: () => value,
    };
  });
  request.mockImplementationOnce(async (url) => {
    const value = { id: group, title: "Wrong edition", media };
    return {
      statusCode: 200,
      headers: {},
      body: Buffer.from(JSON.stringify(value)),
      url: String(url),
      text: () => JSON.stringify(value),
      json: () => value,
    };
  });
  await expect(provider.tracksForReleaseGroup(group)).rejects.toThrow(/requested release identity/);
});

it.each(["", null])(
  "retains an explicit unknown edition date rather than substituting its list date: %j",
  async (date) => {
    expect(
      (await fixture("1973-03-01", date).provider.tracksForReleaseGroup(group))!.date
    ).toBeNull();
  }
);

it("keeps a specific edition's date separate from its release-group first date", async () => {
  const { provider } = fixture("1973", "2001-09-24");
  expect(
    (await provider.fetch({ domain: "music", aliasValue: group })).fields.firstReleaseDate
  ).toBe("1973");
  expect((await provider.releaseTracks(release)).date).toBe("2001-09-24");
  expect((await provider.tracksForReleaseGroup(group))!.date).toBe("2001-09-24");
});

it.each(["2023-02-29", "junk", 2020])(
  "does not hide invalid fetched edition evidence behind a valid list date: %j",
  async (date) => {
    const { provider, request } = fixture("1973-03-01", date);
    await expect(provider.tracksForReleaseGroup(group)).rejects.toThrow(/release date/);
    expect(request).toHaveBeenCalledTimes(2);
  }
);

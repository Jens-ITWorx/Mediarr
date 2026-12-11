import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ListeningGapFacts } from "../components/ListeningGapPanel.js";
import {
  buildLastFmConfiguration,
  lastFmDraft,
  preselectListeningRecommendation,
  readListeningConnections,
  readListeningGapPreview,
} from "./listening-gaps.js";
const id = "11111111-2222-4333-8444-555555555555",
  album = "22222222-2222-4333-8444-555555555555",
  other = "33333333-2222-4333-8444-555555555555",
  revision = "a".repeat(64);
function fixture() {
  return {
    integrationId: id,
    period: "3month",
    observedAt: "2026-11-16T13:00:00.000Z",
    incomplete: true,
    inspectedArtists: 1,
    artists: [
      {
        artistMbid: id,
        artistId: null,
        name: "Exact artist",
        playCount: 32,
        status: "ready",
        reasonCode: null,
        incomplete: true,
        recommendations: [
          {
            releaseGroupMbid: album,
            title: "Exact primary album",
            year: 2025,
            firstReleaseDate: "2025",
          },
        ],
      },
    ],
  };
}
it("binds the dated bounded proposal to the requested source and period", () => {
  expect(readListeningGapPreview(fixture(), id, "3month", 10)).not.toBeNull();
  expect(readListeningGapPreview(fixture(), other, "3month", 10)).toBeNull();
  expect(readListeningGapPreview(fixture(), id, "1month", 10)).toBeNull();
  expect(
    readListeningGapPreview({ ...fixture(), inspectedArtists: 4 }, id, "3month", 10)
  ).toBeNull();
});
it("never recommends from a zero count, unresolved identity, duplicate identity or unverified artist", () => {
  const value = fixture(),
    row = value.artists[0]!;
  for (const changed of [
    { ...row, playCount: 0 },
    { ...row, status: "unresolved" },
    { ...row, artistMbid: null },
    { ...row, recommendations: [...row.recommendations, ...row.recommendations] },
  ])
    expect(readListeningGapPreview({ ...value, artists: [changed] }, id, "3month", 10)).toBeNull();
  expect(
    readListeningGapPreview(
      { ...value, inspectedArtists: 2, artists: [row, row] },
      id,
      "3month",
      10
    )
  ).toBeNull();
});
it("keeps ready-but-empty partial catalogues truthful without treating them as a complete discography", () => {
  const value = fixture();
  value.artists[0]!.recommendations = [];
  const parsed = readListeningGapPreview(value, id, "3month", 10)!;
  const html = renderToStaticMarkup(createElement(ListeningGapFacts, { value: parsed }));
  expect(html).toContain("Three months");
  expect(html).toContain("not lifetime totals");
  expect(html).toContain("not a complete discography");
  expect(html).toContain("grants no monitoring or acquisition authority");
});
it("uses fixed-host explicit Last.fm config and preserves sealed credentials via omission", () => {
  const draft = { ...lastFmDraft()!, username: "household_1", apiKey: "a".repeat(32) };
  const payload = buildLastFmConfiguration(draft, null, false)!;
  expect(payload.settings).toEqual({ username: "household_1", apiKey: "a".repeat(32) });
  expect(payload.settings).not.toHaveProperty("url");
  const row = {
    id,
    kind: "lastfm",
    name: "Chart",
    enabled: true,
    revision,
    settings: { username: "household_1", apiKey: "redacted" },
  };
  expect(lastFmDraft(row)?.apiKey).toBe("");
  expect(
    buildLastFmConfiguration({ ...draft, apiKey: "" }, revision, true)?.settings
  ).not.toHaveProperty("apiKey");
  expect(buildLastFmConfiguration({ ...draft, apiKey: "" }, revision, false)).toBeNull();
  for (const patch of [{ username: "../invalid" }, { apiKey: "wrong" }, { name: "x".repeat(81) }])
    expect(buildLastFmConfiguration({ ...draft, ...patch }, null, false)).toBeNull();
});
it("projects only enabled Last.fm connection metadata and refuses unversioned configuration", () => {
  const row = {
    id,
    kind: "lastfm",
    name: "Chart",
    enabled: true,
    revision,
    settings: { apiKey: "redacted" },
  };
  expect(readListeningConnections({ integrations: [row, { kind: "plex" }] })).toEqual([
    { id, kind: "lastfm", name: "Chart", enabled: true, revision },
  ]);
  expect(readListeningConnections({ integrations: [{ ...row, revision: undefined }] })).toBeNull();
  expect(readListeningConnections({ integrations: [{ ...row, enabled: false }] })).toEqual([]);
});
it("hands off only the exact still-missing recommendation to the existing add review", () => {
  const choice = { artistMbid: id, artistName: "Exact artist", releaseGroupMbid: album },
    groups = [
      { mbid: album, inLibrary: false },
      { mbid: other, inLibrary: false },
    ];
  expect([...preselectListeningRecommendation(new Set(), groups, choice, id)]).toEqual([album]);
  expect([...preselectListeningRecommendation(new Set(), groups, choice, other)]).toEqual([]);
  expect([
    ...preselectListeningRecommendation(new Set(), [{ mbid: album, inLibrary: true }], choice, id),
  ]).toEqual([]);
  expect([...preselectListeningRecommendation(new Set([other]), groups, choice, id)]).toEqual([
    other,
    album,
  ]);
});

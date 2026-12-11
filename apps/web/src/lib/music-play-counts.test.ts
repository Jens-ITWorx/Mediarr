import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MusicCountSummary } from "../components/MusicPlayCountCoverage.js";
import { MusicCountFileFacts } from "../components/MusicPlayCountDialog.js";
import {
  musicCountJobAck,
  readMusicCountBinding,
  readMusicCountConnections,
  readMusicCountCoverage,
  readMusicCountFacts,
  readMusicRefreshStatus,
  type MusicCountScope,
} from "./music-play-counts.js";
const id = "11111111-2222-4333-8444-555555555555",
  file = "22222222-2222-4333-8444-555555555555",
  second = "33333333-2222-4333-8444-555555555555",
  now = Date.parse("2026-11-16T14:00:00.000Z"),
  date = "2026-11-16T13:00:00.000Z";
const scope: MusicCountScope = { kind: "album", albumId: id, editionId: id },
  selected = { id, kind: "navidrome" as const, name: "Household" },
  target = { trackId: id, albumId: id, editionId: id, fileAssetId: file, title: "Track" };
function row(trackId = id, playCount: number | null = 12) {
  return {
    trackId,
    albumId: id,
    editionId: id,
    fileAssetId: file,
    title: "Track",
    playCount,
    lastPlayedAt: null,
    observedAt: date,
    reasonCode: playCount === null ? "binding-required" : null,
  };
}
function fixture() {
  const first = row(),
    zero = row(second, 0);
  return {
    integrationId: id,
    scope,
    coverage: {
      totalTracks: 2,
      knownTracks: 2,
      unknownTracks: 0,
      unresolvedAlbums: 0,
      incomplete: false,
      complete: true,
    },
    observedAtRange: { oldest: date, newest: date },
    totalPlayCount: 12,
    neverPlayed: false,
    neverPlayedTracks: [zero],
    mostPlayedTracks: [first],
    rankingComplete: true,
    tracks: { items: [first, zero], offset: 0, limit: 50, total: 2 },
    albums: {
      items: [
        {
          albumId: id,
          editionId: id,
          title: "Album",
          totalTracks: 2,
          knownTracks: 2,
          totalPlayCount: 12,
          neverPlayed: false,
        },
      ],
      total: 1,
      incomplete: false,
    },
    refreshing: false,
  };
}
function facts(playCount: number | null = 0) {
  return {
    integrationId: id,
    fileAssetId: file,
    reasonCode: null,
    connection: { kind: "navidrome", name: "Household" },
    source: {
      domain: "music",
      identityId: id,
      parentId: id,
      editionId: id,
      artistId: id,
      representationId: null,
    },
    progress: {
      playCount,
      countEvidence: playCount === null ? "unknown" : "navidrome-0.64.2-zero",
      lastPlayedAt: null,
      observedAt: date,
    },
  };
}
it("accepts exact dated complete album coverage and validates source, selection and page boundaries", () => {
  const value = fixture();
  expect(readMusicCountCoverage(value, id, scope, 0, 50, now)?.totalPlayCount).toBe(12);
  expect(readMusicCountCoverage(value, second, scope, 0, 50, now)).toBeNull();
  expect(readMusicCountCoverage(value, id, { ...scope, editionId: second }, 0, 50, now)).toBeNull();
  expect(readMusicCountCoverage(value, id, scope, 50, 50, now)).toBeNull();
  expect(
    readMusicCountCoverage(
      { ...value, tracks: { ...value.tracks, items: [] } },
      id,
      scope,
      0,
      50,
      now
    )
  ).toBeNull();
});
it("keeps partial coverage and totals unknown rather than counting missing tracks as zero", () => {
  const value = fixture();
  value.coverage = { ...value.coverage, complete: false, knownTracks: 1, unknownTracks: 1 };
  const partial = {
    ...value,
    totalPlayCount: null,
    neverPlayed: null,
    rankingComplete: false,
    mostPlayedTracks: [],
    tracks: { ...value.tracks, items: [row(id, null), row(second, 0)] },
  };
  expect(readMusicCountCoverage(partial, id, scope, 0, 50, now)?.totalPlayCount).toBeNull();
  expect(
    readMusicCountCoverage({ ...partial, neverPlayed: true }, id, scope, 0, 50, now)
  ).toBeNull();
  expect(
    readMusicCountCoverage({ ...partial, rankingComplete: true }, id, scope, 0, 50, now)
  ).toBeNull();
  expect(
    readMusicCountCoverage({ ...partial, totalPlayCount: 0 }, id, scope, 0, 50, now)
  ).toBeNull();
});
it("refuses stale, duplicate, foreign-edition or evidence-free known track counters", () => {
  const value = fixture();
  for (const changed of [
    { ...row(), observedAt: "2026-11-14T00:00:00.000Z" },
    { ...row(), fileAssetId: null },
    { ...row(), reasonCode: "counter-shared-across-tracks" },
    { ...row(), editionId: second },
    row(second),
  ])
    expect(
      readMusicCountCoverage(
        { ...value, tracks: { ...value.tracks, items: [changed, row(second, 0)] } },
        id,
        scope,
        0,
        50,
        now
      )
    ).toBeNull();
});
it("does not invent rankings or zero qualifications from unknown records", () => {
  const value = fixture();
  expect(
    readMusicCountCoverage({ ...value, neverPlayedTracks: [row(id, null)] }, id, scope, 0, 50, now)
  ).toBeNull();
  expect(
    readMusicCountCoverage({ ...value, mostPlayedTracks: [row(id, 0)] }, id, scope, 0, 50, now)
  ).toBeNull();
  expect(
    readMusicCountCoverage(
      { ...value, coverage: { ...value.coverage, knownTracks: 1 } },
      id,
      scope,
      0,
      50,
      now
    )
  ).toBeNull();
});
it("binds individual counts to the file, track, edition and provider-qualified zero", () => {
  expect(readMusicCountFacts(facts(), selected, target)?.progress.playCount).toBe(0);
  expect(readMusicCountFacts({ ...facts(), fileAssetId: second }, selected, target)).toBeNull();
  expect(
    readMusicCountFacts(
      { ...facts(), source: { ...facts().source, identityId: second } },
      selected,
      target
    )
  ).toBeNull();
  expect(readMusicCountFacts(facts(2), selected, target)).toBeNull();
  expect(readMusicCountFacts(facts(), { ...selected, kind: "plex" }, target)).toBeNull();
  const unknown = { ...facts(null), source: null, reasonCode: "binding-needs-review" };
  expect(readMusicCountFacts(unknown, selected, target)?.progress.playCount).toBeNull();
});
it("requires an exact fresh private binding token but permits unknown counts on a proved binding", () => {
  const value = {
    ...facts(null),
    status: "ready",
    previewToken: id,
    expiresAt: "2026-11-16T14:10:00.000Z",
    existingRevision: null,
  };
  expect(readMusicCountBinding(value, selected, target, now)?.status).toBe("ready");
  for (const patch of [
    { expiresAt: date },
    { previewToken: null },
    { source: null },
    { expiresAt: "2026-11-17T00:00:00.000Z" },
  ])
    expect(readMusicCountBinding({ ...value, ...patch }, selected, target, now)).toBeNull();
});
it("validates safe account choices and small refresh status/queue acknowledgements", () => {
  expect(readMusicCountConnections({ connections: [selected], incomplete: false })).not.toBeNull();
  expect(
    readMusicCountConnections({ connections: [selected, selected], incomplete: false })
  ).toBeNull();
  expect(readMusicRefreshStatus({ refreshing: true, jobId: id, status: "running" })).not.toBeNull();
  expect(readMusicRefreshStatus({ refreshing: true, jobId: null, status: "running" })).toBeNull();
  expect(
    readMusicRefreshStatus({ refreshing: false, jobId: id, status: "succeeded" })
  ).not.toBeNull();
  expect(musicCountJobAck({ jobId: id })).toBe(true);
  expect(musicCountJobAck({ status: "queued" })).toBe(false);
});
it("renders dated household scope and never displays an unknown count as zero", () => {
  const value = fixture(),
    complete = readMusicCountCoverage(value, id, scope, 0, 50, now)!;
  const html = renderToStaticMarkup(createElement(MusicCountSummary, { value: complete }));
  expect(html).toContain("Recorded source total: 12");
  expect(html).toContain("not lifetime totals");
  expect(html).toContain("No retention or deletion authority");
  const unknown = readMusicCountFacts(
    { ...facts(null), source: null, reasonCode: "binding-needs-review" },
    selected,
    target
  )!;
  const unknownHtml = renderToStaticMarkup(createElement(MusicCountFileFacts, { value: unknown }));
  expect(unknownHtml).toContain("Count unknown");
  expect(unknownHtml).not.toContain("0 plays");
});

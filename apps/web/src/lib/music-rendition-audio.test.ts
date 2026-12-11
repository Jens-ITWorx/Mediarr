import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  audioReviewPath,
  parseAudioReview,
  parseAudioAck,
  audioAnalyzeBody,
  createAudioTicket,
  audioTicketIsCurrent,
  compareRenditionAudioTags,
  type AudioLiveContext,
} from "./music-rendition-audio.js";

const target = {
  albumIdentityId: randomUUID(),
  editionId: randomUUID(),
  representationId: randomUUID(),
  trackId: randomUUID(),
  fileAssetId: randomUUID(),
};
const actorId = randomUUID();
const view = () => ({
  version: 1,
  actorUserId: actorId,
  target,
  root: { id: randomUUID(), label: "Archive" },
  catalog: {
    title: "Track",
    artist: "Artist",
    album: "Album",
    date: null,
    discNumber: 1,
    trackNumber: 2,
  },
  file: {
    id: target.fileAssetId,
    fileName: "unclassified.flac",
    sizeBytes: 100,
    missing: false,
    revision: "a".repeat(64),
    inspection: null,
    evidenceStatus: "unavailable",
    access: { canAnalyze: true, reason: null },
  },
});

const editionCredits = () => ({
  status: "recorded" as const,
  release: [{ name: "Various Artists", joinphrase: "", artistMbid: randomUUID() }],
  track: [
    { name: "Singer One", joinphrase: " feat. ", artistMbid: randomUUID() },
    { name: "Guest Two", joinphrase: " & ", artistMbid: null },
    { name: "Guest Three", joinphrase: "", artistMbid: randomUUID() },
  ],
});
const creditedView = () => ({
  ...view(),
  catalog: { ...view().catalog, artist: "Library owner" },
  artistCredits: editionCredits(),
  file: {
    ...view().file,
    evidenceStatus: "recorded",
    inspection: {
      version: 1,
      observedAt: "2026-10-15T12:00:00.000Z",
      technical: {
        container: "flac",
        codec: "flac",
        durationSeconds: 60,
        bitrate: null,
        channels: 2,
        sampleRate: 44100,
        bitsPerSample: 16,
      },
      tags: {
        title: "Track",
        artist: "Singer One feat. Guest Two & Guest Three",
        albumArtist: "Various Artists",
        album: "Album",
        date: null,
        discNumber: 1,
        trackNumber: 2,
        trackTotal: null,
      },
    },
  },
});

describe("scoped rendition edition-credit comparison", () => {
  it("retains bounded unbroken credit and owner names without truncating or conflating them", () => {
    const input = creditedView();
    const performer = "P".repeat(1000),
      releaseArtist = "R".repeat(1000),
      owner = "O".repeat(1000);
    const current = parseAudioReview(
      {
        ...input,
        catalog: { ...input.catalog, artist: owner },
        artistCredits: {
          status: "recorded",
          track: [{ name: performer, joinphrase: "", artistMbid: null }],
          release: [{ name: releaseArtist, joinphrase: "", artistMbid: null }],
        },
        file: {
          ...input.file,
          inspection: {
            ...input.file.inspection,
            tags: { ...input.file.inspection.tags, artist: performer, albumArtist: releaseArtist },
          },
        },
      },
      target,
      actorId
    );
    expect(current.catalog.artist).toBe(owner);
    const fields = compareRenditionAudioTags(current);
    expect(fields.find((row) => row.label === "Artist")).toMatchObject({
      expected: performer,
      status: "matched",
    });
    expect(fields.find((row) => row.label === "Album artist")).toMatchObject({
      expected: releaseArtist,
      status: "matched",
    });
  });
  it("accepts additive credits while keeping old audio DTOs and analysis bodies valid", () => {
    const legacy = parseAudioReview(view(), target, actorId);
    const input = creditedView();
    const current = parseAudioReview(input, target, actorId);
    expect(current.artistCredits).toEqual(input.artistCredits);
    expect(current.catalog.artist).toBe("Library owner");
    expect(audioAnalyzeBody(current, actorId)).toEqual(audioAnalyzeBody(legacy, actorId));
    expect(current.file.revision).toBe(legacy.file.revision);
  });
  it("compares ordered track credits and release credits separately, never using library ownership", () => {
    const current = parseAudioReview(creditedView(), target, actorId);
    const fields = compareRenditionAudioTags(current);
    expect(fields.map((row) => row.label)).toEqual([
      "Title",
      "Artist",
      "Album artist",
      "Album",
      "Disc",
      "Track",
    ]);
    expect(fields.find((row) => row.label === "Artist")).toMatchObject({
      expected: "Singer One feat. Guest Two & Guest Three",
      actual: "Singer One feat. Guest Two & Guest Three",
      status: "matched",
    });
    expect(fields.find((row) => row.label === "Album artist")).toMatchObject({
      expected: "Various Artists",
      actual: "Various Artists",
      status: "matched",
    });
    expect(fields.some((row) => row.expected === "Library owner")).toBe(false);
    current.artistCredits!.track!.reverse();
    expect(compareRenditionAudioTags(current).find((row) => row.label === "Artist")?.status).toBe(
      "different"
    );
  });
  it.each(["absent", "unknown", "invalid", "no-track", "no-release"] as const)(
    "keeps %s credits unknown instead of falling back to the library owner",
    (kind) => {
      const input = creditedView();
      const evidence =
        kind === "absent"
          ? undefined
          : kind === "unknown" || kind === "invalid"
            ? { status: kind, release: null, track: null }
            : {
                ...input.artistCredits,
                ...(kind === "no-track" ? { track: null } : { release: null }),
              };
      const { artistCredits: _credits, ...legacy } = input;
      expect(_credits).toBeDefined();
      const current = parseAudioReview(
        evidence === undefined ? legacy : { ...input, artistCredits: evidence },
        target,
        actorId
      );
      const fields = compareRenditionAudioTags(current);
      const labels =
        kind === "no-track"
          ? ["Artist"]
          : kind === "no-release"
            ? ["Album artist"]
            : ["Artist", "Album artist"];
      for (const label of labels)
        expect(fields.find((row) => row.label === label)).toMatchObject({
          expected: null,
          status: "unknown",
        });
    }
  );
  it("does not compare stale or unavailable embedded tags as current audio evidence", () => {
    for (const evidenceStatus of ["stale", "invalid", "unavailable"]) {
      const current = parseAudioReview(
        { ...creditedView(), file: { ...creditedView().file, evidenceStatus } },
        target,
        actorId
      );
      expect(
        compareRenditionAudioTags(current).find((row) => row.label === "Artist")
      ).toMatchObject({
        expected: "Singer One feat. Guest Two & Guest Three",
        actual: null,
        status: "unknown",
      });
    }
  });
  it("rejects unverified credit contents and freezes captured edition credits", () => {
    const input = creditedView();
    expect(() =>
      parseAudioReview(
        { ...input, artistCredits: { ...input.artistCredits, status: "invalid" } },
        target,
        actorId
      )
    ).toThrow();
    expect(() =>
      parseAudioReview(
        {
          ...input,
          artistCredits: {
            ...input.artistCredits,
            track: [{ ...input.artistCredits.track[0], localArtistId: randomUUID() }],
          },
        },
        target,
        actorId
      )
    ).toThrow();
    const current = parseAudioReview(input, target, actorId);
    const ticket = createAudioTicket({
      scope: "scope",
      generation: 1,
      connectivity: 0,
      actorId,
      key: "review",
      review: current,
    });
    expect(Object.isFrozen(ticket.review.artistCredits?.track?.[0])).toBe(true);
    current.artistCredits!.track![0]!.name = "Other performer";
    expect(ticket.review.artistCredits!.track![0]!.name).toBe("Singer One");
  });
});

describe("scoped rendition audio intent", () => {
  it("scopes the route and query to the exact five identities", () => {
    const url = new URL(audioReviewPath(target), "http://fixture");
    expect(url.pathname).toBe(
      `/music/albums/${target.albumIdentityId}/representations/${target.representationId}/tracks/${target.trackId}/audio-review`
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({
      editionId: target.editionId,
      fileAssetId: target.fileAssetId,
    });
  });
  it.each(["albumIdentityId", "editionId", "representationId", "trackId", "fileAssetId"] as const)(
    "refuses another %s in reviews and acknowledgements",
    (field) => {
      const foreign = { ...target, [field]: randomUUID() };
      expect(() => parseAudioReview({ ...view(), target: foreign }, target, actorId)).toThrow();
      expect(() =>
        parseAudioAck(
          { version: 1, target: foreign, jobId: randomUUID(), disposition: "queued" },
          target
        )
      ).toThrow();
    }
  );
  it("refuses actor adoption, inconsistent source identity and private path extensions", () => {
    expect(() => parseAudioReview(view(), target, randomUUID())).toThrow();
    expect(() =>
      parseAudioReview({ ...view(), file: { ...view().file, id: randomUUID() } }, target, actorId)
    ).toThrow();
    expect(() => parseAudioReview({ ...view(), path: "/private" }, target, actorId)).toThrow();
    expect(() =>
      parseAudioReview({ ...view(), root: { ...view().root, path: "/private" } }, target, actorId)
    ).toThrow();
  });
  it("retains unknown inspection without inferring codec from a filename", () => {
    const review = parseAudioReview(view(), target, actorId);
    expect(review.file.inspection).toBeNull();
    expect(review.file.evidenceStatus).toBe("unavailable");
    expect(audioAnalyzeBody(review, actorId)).toEqual({
      version: 1,
      editionId: target.editionId,
      fileAssetId: target.fileAssetId,
      expectedActorUserId: actorId,
      expectedRevision: "a".repeat(64),
    });
  });
  it("requires current permission, revision, source presence and actor for analysis", () => {
    const review = parseAudioReview(view(), target, actorId);
    expect(() => audioAnalyzeBody(review, randomUUID())).toThrow();
    for (const file of [
      { ...review.file, access: { canAnalyze: false, reason: "Held" } },
      { ...review.file, revision: null },
      { ...review.file, missing: true },
    ])
      expect(() => audioAnalyzeBody({ ...review, file }, actorId)).toThrow();
  });
  it("accepts only a strict queued or reused job acknowledgement", () => {
    const ack = { version: 1, target, jobId: randomUUID(), disposition: "queued" };
    expect(parseAudioAck(ack, target)).toEqual(ack);
    expect(parseAudioAck({ ...ack, disposition: "reused" }, target).disposition).toBe("reused");
    expect(() => parseAudioAck({ ...ack, status: "succeeded" }, target)).toThrow();
    expect(() => parseAudioAck({ ...ack, jobId: "invalid" }, target)).toThrow();
  });
  it("freezes captured consent and revokes it after context, connectivity or lifetime changes", () => {
    const review = parseAudioReview(view(), target, actorId);
    const ticket = createAudioTicket({
      scope: "track",
      generation: 1,
      connectivity: 2,
      actorId,
      key: "consent",
      review,
    });
    const live: AudioLiveContext = {
      scope: "track",
      generation: 1,
      connectivity: 2,
      actorId,
      role: "admin",
      parentCurrent: true,
      sessionError: false,
      alive: true,
    };
    expect(Object.isFrozen(ticket.review.file.access)).toBe(true);
    review.file.revision = "b".repeat(64);
    expect(ticket.review.file.revision).toBe("a".repeat(64));
    expect(audioTicketIsCurrent(ticket, live, true, "consent")).toBe(true);
    for (const change of [
      { scope: "another-track" },
      { generation: 2 },
      { connectivity: 3 },
      { actorId: randomUUID() },
      { role: "user" },
      { parentCurrent: false },
      { sessionError: true },
      { alive: false },
    ])
      expect(audioTicketIsCurrent(ticket, { ...live, ...change }, true, "consent")).toBe(false);
    expect(audioTicketIsCurrent(ticket, live, false, "consent")).toBe(false);
    expect(audioTicketIsCurrent(ticket, live, true, null)).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import {
  musicRepresentationReadinessPath,
  musicRepresentationJobStatus,
  musicRepresentationReason,
  musicRepresentationStatus,
  musicRepresentationTarget,
  musicRepresentationPolicySource,
  parseMusicRepresentationReadiness,
} from "./music-representation-readiness.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const editionId = "22222222-2222-4222-8222-222222222222";
const slot = () => ({
  id: "33333333-3333-4333-8333-333333333333",
  key: "flac",
  status: "prepared",
  canAcquire: false,
  reason: "consumers_pending",
  target: { version: 1, tier: "lossless", codec: "flac" },
  root: { id: "44444444-4444-4444-8444-444444444444", label: "Archive root" },
  profile: { id: "55555555-5555-4555-8555-555555555555", name: "Music goals" },
});
const fixture = () => ({
  version: 1,
  albumId,
  editionId,
  revision: "a".repeat(64),
  status: "prepared",
  canActivate: false,
  reason: "consumers_pending",
  slots: [slot()],
});

describe("read-only Music representation readiness", () => {
  it("retains bounded effective policy values and provenance independently of acquisition", () => {
    const quality = {
      requireComplete: { value: false, source: "entity" },
      minFormatTier: { value: "lossy", source: "library" },
      renditionTarget: {
        value: { version: 1, tier: "lossy", codec: "mp3" },
        source: "representation",
      },
    };
    const parsed = parseMusicRepresentationReadiness(
      { ...fixture(), slots: [{ ...slot(), quality }] },
      albumId
    );
    expect(parsed.slots[0]).toMatchObject({ quality, canAcquire: false });
    expect(parsed.canActivate).toBe(false);
    expect(musicRepresentationPolicySource(parsed.slots[0]!.quality!.minFormatTier.source)).toBe(
      "Root"
    );
  });
  it.each([
    null,
    {},
    {
      requireComplete: { value: "false", source: "default" },
      minFormatTier: { value: "lossy", source: "domain" },
    },
    {
      requireComplete: { value: true, source: "request" },
      minFormatTier: { value: "lossy", source: "domain" },
    },
    {
      requireComplete: { value: true, source: "default", scopeId: "/private" },
      minFormatTier: { value: "lossy", source: "domain" },
    },
    {
      requireComplete: { value: true, source: "default" },
      minFormatTier: { value: "unknown", source: "domain" },
    },
    {
      requireComplete: { value: true, source: "default" },
      minFormatTier: { value: "lossless", source: "domain" },
      renditionTarget: { value: { version: 1, tier: "lossy", codec: "mp3" }, source: "entity" },
    },
    {
      requireComplete: { value: true, source: "default" },
      minFormatTier: { value: "lossy", source: "domain" },
      ignoredPeers: ["private"],
    },
  ])("refuses malformed or private effective policy %j", (quality) => {
    expect(() =>
      parseMusicRepresentationReadiness({ ...fixture(), slots: [{ ...slot(), quality }] }, albumId)
    ).toThrow();
  });
  it.each([
    ["queued", null, null, "Queued"],
    ["running", null, null, "Acquiring"],
    ["cancelling", null, null, "Cancelling"],
    ["cancelled", null, null, "Cancelled"],
    ["succeeded", "partial", 1, "Partially fulfilled"],
    ["succeeded", "blocked", 0, "Review required"],
    ["succeeded", "fulfilled", 1, "Completed"],
    ["succeeded", "suppressed", null, "Suppressed"],
  ])(
    "renders bounded job feedback without opening authority (%s, %s)",
    (status, outcome, fulfilledTracks, label) => {
      const latestJob = { id: albumId, status, outcome, fulfilledTracks };
      const parsed = parseMusicRepresentationReadiness(
        { ...fixture(), slots: [{ ...slot(), latestJob }] },
        albumId
      );
      expect(musicRepresentationJobStatus(parsed.slots[0]!.latestJob!)).toBe(label);
      expect(parsed.slots[0]!.canAcquire).toBe(false);
    }
  );
  it.each([
    { status: "succeeded", outcome: null, fulfilledTracks: null },
    { status: "queued", outcome: "fulfilled", fulfilledTracks: 1 },
    { status: "succeeded", outcome: "partial", fulfilledTracks: null },
    { status: "succeeded", outcome: "suppressed", fulfilledTracks: 1 },
    { status: "succeeded", outcome: "fulfilled", fulfilledTracks: 10001 },
    { status: "available", outcome: null, fulfilledTracks: null },
    { status: "queued", outcome: null, fulfilledTracks: null, payload: { actorUserId: albumId } },
  ])("refuses incoherent or private job feedback %j", (patch) => {
    expect(() =>
      parseMusicRepresentationReadiness(
        { ...fixture(), slots: [{ ...slot(), latestJob: { id: albumId, ...patch } }] },
        albumId
      )
    ).toThrow();
  });
  it("retains optional registered-only track counts without opening acquisition", () => {
    const tracks = { total: 2, registered: 1, unmapped: 1, registeredMissing: 1 };
    const parsed = parseMusicRepresentationReadiness(
      { ...fixture(), slots: [{ ...slot(), tracks }] },
      albumId
    );
    expect(parsed.slots[0]!.tracks).toEqual(tracks);
    expect(parsed.slots[0]!.canAcquire).toBe(false);
  });
  it.each([
    { total: 0, registered: 0, unmapped: 0, registeredMissing: 0 },
    { total: 2, registered: 1, unmapped: 2, registeredMissing: 0 },
    { total: 2, registered: 1, unmapped: 1, registeredMissing: 2 },
    { total: 2, registered: -1, unmapped: 3, registeredMissing: 0 },
    { total: 2, registered: 0.5, unmapped: 1.5, registeredMissing: 0 },
    { total: 10001, registered: 0, unmapped: 10001, registeredMissing: 0 },
    { total: 2, registered: 1, unmapped: 1, registeredMissing: 0, physical: true },
  ])("refuses inconsistent or physical track-count claims %j", (tracks) => {
    expect(() =>
      parseMusicRepresentationReadiness({ ...fixture(), slots: [{ ...slot(), tracks }] }, albumId)
    ).toThrow();
  });
  it("binds GET paths and parsed responses to the exact album", () => {
    expect(musicRepresentationReadinessPath(albumId)).toBe(
      `/music/albums/${albumId}/representations/readiness`
    );
    expect(parseMusicRepresentationReadiness(fixture(), albumId)).toEqual(fixture());
    expect(() => parseMusicRepresentationReadiness(fixture(), editionId)).toThrow();
    expect(() => musicRepresentationReadinessPath("../private")).toThrow();
  });

  it("preserves two independent roots and technical goals without physical evidence", () => {
    const second = {
      ...slot(),
      id: "66666666-6666-4666-8666-666666666666",
      key: "mp3",
      target: { version: 1, tier: "lossy", codec: "mp3" },
      root: { id: "77777777-7777-4777-8777-777777777777", label: "Portable root" },
    };
    const parsed = parseMusicRepresentationReadiness(
      { ...fixture(), slots: [slot(), second] },
      albumId
    );
    expect(
      parsed.slots.map((value) => [value.root?.label, musicRepresentationTarget(value.target)])
    ).toEqual([
      ["Archive root", "Lossless / FLAC"],
      ["Portable root", "Lossy / MP3"],
    ]);
    expect(parsed.canActivate).toBe(false);
    expect(parsed.slots.every((value) => value.canAcquire === false)).toBe(true);
  });

  it.each([true, null, undefined, 0, "false"])(
    "refuses an open or malformed authority flag %s",
    (flag) => {
      expect(() =>
        parseMusicRepresentationReadiness({ ...fixture(), canActivate: flag }, albumId)
      ).toThrow();
      expect(() =>
        parseMusicRepresentationReadiness(
          { ...fixture(), slots: [{ ...slot(), canAcquire: flag }] },
          albumId
        )
      ).toThrow();
    }
  );

  it.each([
    { version: 2 },
    { albumId: "bad" },
    { editionId: "bad" },
    { revision: "bad" },
    { status: "active" },
    { reason: "private_reason" },
    { physicalCount: 2 },
    { slots: null },
    { slots: Array.from({ length: 65 }, slot) },
    { slots: [slot(), slot()] },
  ])("refuses malformed top-level evidence %j", (patch) => {
    expect(() => parseMusicRepresentationReadiness({ ...fixture(), ...patch }, albumId)).toThrow(
      "could not be verified"
    );
  });

  it.each([
    { id: "bad" },
    { key: "x".repeat(33) },
    { status: "available" },
    { reason: "private_reason" },
    { acquired: true },
    { target: { version: 1, tier: "lossless", codec: "mp3" } },
    { target: { version: 1, tier: "lossless", codec: "unknown" } },
    { target: { version: 1, tier: "lossless", codec: "flac", path: "/private" } },
    { root: { id: albumId, label: "Archive", path: "/private" } },
    { root: { id: albumId, label: "" } },
    { profile: { id: albumId, name: "x".repeat(81) } },
    { profile: { id: "bad", name: "Music goals" } },
  ])("refuses malformed nested evidence %j", (patch) => {
    expect(() =>
      parseMusicRepresentationReadiness({ ...fixture(), slots: [{ ...slot(), ...patch }] }, albumId)
    ).toThrow();
  });

  it("retains empty and review states with unknown labels", () => {
    expect(
      parseMusicRepresentationReadiness(
        { ...fixture(), status: "unconfigured", slots: [] },
        albumId
      ).slots
    ).toEqual([]);
    const parsed = parseMusicRepresentationReadiness(
      {
        ...fixture(),
        editionId: null,
        status: "needs_review",
        reason: "edition_unavailable",
        slots: [
          {
            ...slot(),
            key: null,
            root: null,
            profile: null,
            target: null,
            status: "needs_review",
            reason: "configuration_invalid",
          },
        ],
      },
      albumId
    );
    expect(musicRepresentationTarget(parsed.slots[0]!.target)).toBe("Unknown");
    expect(musicRepresentationTarget({ version: 1, tier: "lossy" })).toBe("Lossy / Any codec");
    expect(musicRepresentationStatus(parsed.status)).toBe("Review required");
    expect(musicRepresentationStatus("unconfigured")).toBe("Not configured");
    expect(musicRepresentationStatus("prepared")).toBe("Prepared");
  });

  it.each([
    ["consumers_pending", "Command review required."],
    ["configuration_invalid", "Representation configuration could not be verified."],
    ["edition_unavailable", "The selected edition could not be verified."],
    ["policy_invalid", "The effective Music quality policy could not be verified."],
    ["limit_exceeded", "Representation configuration exceeds the 64-slot limit."],
    [
      "policy_conflict",
      "The representation target conflicts with the effective Music quality policy.",
    ],
    ["edition_changed", "The selected edition differs from the prepared representation edition."],
  ] as const)("labels the public reason %s precisely", (reason, label) => {
    expect(musicRepresentationReason(reason)).toBe(label);
  });
});

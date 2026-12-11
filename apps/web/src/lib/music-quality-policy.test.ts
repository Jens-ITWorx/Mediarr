import { describe, expect, it } from "vitest";
import {
  currentMusicQualityChange,
  musicQualityChange,
  musicQualityPolicyPath,
  musicPolicySourceLabel,
  parseMusicQualityAcknowledgement,
  parseMusicQualityPolicy,
  musicQualityTargetPath,
  parseMusicQualityView,
  parseMusicScopedQualityAcknowledgement,
} from "./music-quality-policy.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const editionId = "22222222-2222-4222-8222-222222222222";
const fixture = () => ({
  albumId,
  editionId,
  revision: "a".repeat(64),
  status: "ready" as const,
  effective: { requireComplete: true, minFormatTier: "lossless" as const },
  overrides: { requireComplete: null, minFormatTier: null },
  provenance: {
    requireComplete: { scopeType: "default", scopeId: null },
    minFormatTier: { scopeType: "domain", scopeId: "music" },
  },
  access: { canEdit: true, reason: null },
});

describe("Music quality policy boundary", () => {
  it("preserves and verifies exact target set/reset acknowledgements", () => {
    const base = fixture();
    const target = { version: 1, tier: "lossy", codec: "mp3" } as const;
    const desired = { ...base.overrides, minFormatTier: "lossy" as const, renditionTarget: target };
    const change = musicQualityChange(base, desired)!;
    expect(change.set).toEqual({ minFormatTier: "lossy", renditionTarget: target });
    const ack = {
      ...base,
      revision: "b".repeat(64),
      effective: { ...base.effective, minFormatTier: "lossy" as const, renditionTarget: target },
      overrides: desired,
      provenance: {
        ...base.provenance,
        renditionTarget: { scopeType: "entity", scopeId: albumId },
      },
    };
    expect(parseMusicQualityAcknowledgement(ack, base, change).overrides).toEqual(desired);
    expect(() =>
      parseMusicQualityAcknowledgement(
        { ...ack, overrides: { ...desired, renditionTarget: { ...target, codec: "aac" } } },
        base,
        change
      )
    ).toThrow();
    expect(musicQualityChange(ack, { ...desired, renditionTarget: null })?.reset).toEqual([
      "renditionTarget",
    ]);
  });
  const artistId = "33333333-3333-4333-8333-333333333333";
  const artistTarget = { kind: "artist" as const, id: artistId };
  const artistFixture = () => {
    const { albumId: _album, editionId: _edition, ...common } = fixture();
    return { ...common, artistId };
  };
  it.each(["album", "artist"] as const)("rejects inconsistent %s target evidence", (kind) => {
    const base = kind === "album" ? fixture() : artistFixture();
    const scope = kind === "album" ? { kind, id: albumId } : { kind, id: artistId };
    const target = { version: 1, tier: "lossy", codec: "mp3" } as const;
    const provenance = {
      ...base.provenance,
      renditionTarget: { scopeType: "domain", scopeId: "music" },
    };
    for (const patch of [
      { effective: { ...base.effective, minFormatTier: "lossy", renditionTarget: target } },
      { provenance },
      { effective: { ...base.effective, renditionTarget: target }, provenance },
    ])
      expect(() => parseMusicQualityView({ ...base, ...patch }, scope)).toThrow();
  });
  it("accepts ready artist defaults without any album or edition", () => {
    expect(parseMusicQualityView(artistFixture(), artistTarget)).toEqual(artistFixture());
    expect(musicQualityTargetPath(artistTarget)).toBe(`/music/artists/${artistId}/quality-policy`);
    expect(musicQualityTargetPath({ kind: "album", id: albumId })).toBe(
      musicQualityPolicyPath(albumId)
    );
    expect(() => musicQualityTargetPath({ kind: "artist", id: "../bad" })).toThrow();
  });
  it.each([
    { artistId: albumId },
    { albumId },
    { editionId: null },
    { revision: "bad" },
    { effective: null },
    { provenance: null },
    { status: "blocked" },
    { access: { canEdit: true, reason: "x".repeat(1025) } },
  ])("rejects malformed or cross-scope Artist DTO %j", (patch) => {
    expect(() => parseMusicQualityView({ ...artistFixture(), ...patch }, artistTarget)).toThrow();
  });
  it("recognizes only the canonical artist source namespace as Artist", () => {
    expect(musicPolicySourceLabel("source", `artist:${artistId}`)).toBe("Artist");
    for (const value of [
      null,
      artistId,
      "artist:not-a-uuid",
      `artist:${artistId}:suffix`,
      `monitor:${artistId}`,
    ])
      expect(musicPolicySourceLabel("source", value)).toBe("Source");
    expect(musicPolicySourceLabel("entity", `artist:${artistId}`)).toBe("Album");
  });
  it("generates disjoint Artist set/reset and refuses stale or revoked evidence", () => {
    const base = {
      ...artistFixture(),
      overrides: { requireComplete: true, minFormatTier: "lossy" as const },
    };
    const desired = { requireComplete: null, minFormatTier: "lossless" as const };
    expect(currentMusicQualityChange(base, base, desired)).toEqual({
      expectedRevision: base.revision,
      set: { minFormatTier: "lossless" },
      reset: ["requireComplete"],
    });
    for (const changed of [
      { ...base, revision: "b".repeat(64) },
      { ...base, artistId: albumId },
      { ...base, access: { canEdit: false, reason: "Observe" } },
      fixture(),
    ])
      expect(() => currentMusicQualityChange(base, changed, desired)).toThrow();
  });
  it("verifies Artist acknowledgements without accepting an album DTO or wrong overrides", () => {
    const base = artistFixture();
    const change = currentMusicQualityChange(base, base, {
      requireComplete: false,
      minFormatTier: null,
    });
    const ack = {
      ...base,
      revision: "b".repeat(64),
      overrides: { requireComplete: false, minFormatTier: null },
    };
    expect(parseMusicScopedQualityAcknowledgement(ack, base, change)).toEqual(ack);
    for (const invalid of [
      fixture(),
      { ...ack, editionId },
      { ...ack, artistId: albumId },
      { ...ack, overrides: base.overrides },
      { ...ack, revision: base.revision },
    ])
      expect(() => parseMusicScopedQualityAcknowledgement(invalid, base, change)).toThrow();
  });
  it("renders only known provenance labels, including for inherited object keys", () => {
    expect(musicPolicySourceLabel("entity")).toBe("Album");
    for (const scope of ["unknown", "__proto__", "constructor", "toString"])
      expect(musicPolicySourceLabel(scope)).toBe("Other scope");
  });
  it("parses inherited, explicit, readonly and blocked states", () => {
    expect(parseMusicQualityPolicy(fixture(), albumId).overrides.minFormatTier).toBeNull();
    expect(
      parseMusicQualityPolicy(
        { ...fixture(), overrides: { requireComplete: false, minFormatTier: "lossy" } },
        albumId
      ).overrides.requireComplete
    ).toBe(false);
    expect(
      parseMusicQualityPolicy(
        { ...fixture(), access: { canEdit: false, reason: "Conditional policy" } },
        albumId
      ).access.canEdit
    ).toBe(false);
    expect(
      parseMusicQualityPolicy(
        {
          ...fixture(),
          status: "blocked",
          revision: null,
          effective: null,
          provenance: null,
          editionId: null,
          access: { canEdit: false, reason: "Review editions" },
        },
        albumId
      ).status
    ).toBe("blocked");
  });
  it.each([
    { albumId: editionId },
    { albumId: "../escape" },
    { editionId: null },
    { revision: "x".repeat(64) },
    { effective: null },
    { provenance: null },
    { status: "unknown" },
    { payload: "/private/raw" },
    { effective: { requireComplete: 1, minFormatTier: "lossless" } },
    { overrides: { requireComplete: null, minFormatTier: "flac" } },
    { access: { canEdit: true, reason: "x".repeat(1025) } },
    { access: { canEdit: true, reason: "bad\u0000reason" } },
    {
      provenance: {
        requireComplete: { scopeType: "x".repeat(65), scopeId: null },
        minFormatTier: { scopeType: "global", scopeId: null },
      },
    },
    { status: "blocked" },
  ])("rejects malformed or inconsistent DTO %j", (patch) => {
    expect(() => parseMusicQualityPolicy({ ...fixture(), ...patch }, albumId)).toThrow();
  });
  it("encodes only a validated album path", () => {
    expect(musicQualityPolicyPath(albumId)).toBe(`/music/albums/${albumId}/quality-policy`);
    expect(() => musicQualityPolicyPath("../album")).toThrow();
  });
  it("generates independent explicit overrides and resets without overlap", () => {
    const base = fixture();
    expect(musicQualityChange(base, { requireComplete: false, minFormatTier: null })).toEqual({
      expectedRevision: base.revision,
      set: { requireComplete: false },
      reset: [],
    });
    const explicit = {
      ...base,
      overrides: { requireComplete: false, minFormatTier: "lossy" as const },
    };
    expect(
      musicQualityChange(explicit, { requireComplete: null, minFormatTier: "lossless" })
    ).toEqual({
      expectedRevision: base.revision,
      set: { minFormatTier: "lossless" },
      reset: ["requireComplete"],
    });
    expect(musicQualityChange(base, base.overrides)).toBeNull();
    expect(
      musicQualityChange(
        { ...base, access: { canEdit: false, reason: "Read only" } },
        { requireComplete: false, minFormatTier: null }
      )
    ).toBeNull();
  });
  it.each([
    { revision: "b".repeat(64) },
    { editionId: albumId },
    { access: { canEdit: false, reason: "Observe" } },
    { effective: { requireComplete: false, minFormatTier: "lossy" as const } },
  ])("refuses stale/revoked same-save evidence %j", (patch) => {
    expect(() =>
      currentMusicQualityChange(
        fixture(),
        { ...fixture(), ...patch },
        { requireComplete: false, minFormatTier: null }
      )
    ).toThrow();
  });
  it("validates acknowledgements against both requested changes and unchanged overrides", () => {
    const base = fixture();
    const change = currentMusicQualityChange(base, base, {
      requireComplete: false,
      minFormatTier: null,
    });
    const ack = {
      ...base,
      revision: "b".repeat(64),
      effective: { ...base.effective, requireComplete: false },
      overrides: { requireComplete: false, minFormatTier: null },
    };
    expect(parseMusicQualityAcknowledgement(ack, base, change).revision).toBe(ack.revision);
    for (const patch of [
      { revision: base.revision },
      { editionId: albumId },
      { overrides: base.overrides },
      { overrides: { requireComplete: false, minFormatTier: "lossy" } },
    ])
      expect(() => parseMusicQualityAcknowledgement({ ...ack, ...patch }, base, change)).toThrow();
    expect(() =>
      parseMusicQualityAcknowledgement(ack, base, { ...change, reset: ["requireComplete"] })
    ).toThrow();
  });
});

import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  PolicyRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
} from "@mediarr/domain";
import {
  captureMusicDesiredRenditionBinding,
  validateSavedMusicDesiredRenditionBinding,
} from "./desired-rendition-binding.js";
import {
  readMusicRenditionDesiredAssignment,
  saveMusicRenditionDesiredAssignment,
} from "./rendition-desired-assignment.js";
import { captureMusicRenditionBinding } from "./rendition-binding.js";
import {
  parseDesiredRenditionTransferEnvelope,
  serializeDesiredRenditionTransferEnvelope,
} from "./desired-rendition-transfer-envelope.js";
import type { PeerCandidate } from "./types.js";

const flac = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
const mp3 = { version: 1 as const, tier: "lossy" as const, codec: "mp3" };
type MutableWire = {
  integrity?: string;
  candidate: { username: string };
  binding: { root: { id: string } };
  desiredBinding: { root: { id: string } };
  trackId: string;
  [key: string]: unknown;
};

describe("desired rendition transfer envelope v4", () => {
  let ctx: TestDbContext;
  let albumId: string;
  let editionId: string;
  let representationId: string;
  let trackIds: string[];
  let desiredProfileId: string;
  let desiredRootId: string;

  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const music = new MusicRepository(db);
    const artistId = await music.createArtist({ name: "Envelope fixture" });
    const album = await music.addAlbum(artistId, {
      title: "Envelope fixture album",
      releaseYear: 2024,
      tracks: [
        { disc: 1, track: 1, title: "First track", durationSeconds: 60 },
        { disc: 1, track: 2, title: "Second track", durationSeconds: 90 },
      ],
    });
    albumId = album.albumId;
    editionId = album.editionId;
    trackIds = (
      await db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", editionId)
        .orderBy("track_number")
        .execute()
    ).map((row) => row.id);
    const roots = new RootFolderRepository(db);
    const preparedRootId = await roots.create({
      domain: "music",
      path: path.join(tmpdir(), "mediarr-envelope-prepared"),
      label: "Prepared",
    });
    desiredRootId = await roots.create({
      domain: "music",
      path: path.join(tmpdir(), "mediarr-envelope-desired"),
      label: "Desired",
    });
    const profiles = new RepresentationProfileRepository(db);
    const slot = (rootFolderId: string, audioTarget: typeof flac | typeof mp3) => [
      {
        key: "primary",
        label: "Primary",
        qualityProfileId: null,
        rootFolderId,
        clientTag: "music-primary",
        required: true,
        audioTarget,
      },
    ];
    const preparedProfileId = await profiles.create({
      domain: "music",
      name: "Prepared profile",
      slots: slot(preparedRootId, flac),
    });
    desiredProfileId = await profiles.create({
      domain: "music",
      name: "Desired profile",
      slots: slot(desiredRootId, mp3),
    });
    representationId = randomUUID();
    await db
      .insertInto("music_representations")
      .values({
        id: representationId,
        edition_id: editionId,
        slot_key: "primary",
        profile_id: preparedProfileId,
        root_folder_id: preparedRootId,
        audio_target: JSON.stringify(flac),
        configuration_revision: "a".repeat(64),
        status: "prepared",
        created_at: new Date().toISOString(),
      })
      .execute();
    await new PolicyRepository(db).setFields(
      { scopeType: "library", scopeId: desiredRootId },
      { minFormatTier: "lossy" }
    );
    const target = { albumIdentityId: albumId, editionId, representationId };
    const desired = await readMusicRenditionDesiredAssignment(db, target);
    await saveMusicRenditionDesiredAssignment(
      db,
      target,
      {
        expectedRevision: desired.revision,
        assignment: { profileId: desiredProfileId, rootFolderId: desiredRootId, audioTarget: mp3 },
      },
      async () => {}
    );
  });

  afterEach(async () => ctx.cleanup());

  const target = () => ({ albumIdentityId: albumId, editionId, representationId });
  const desiredBinding = async (trackId = trackIds[0]!) => {
    const preparedBinding = await captureMusicRenditionBinding(ctx.handle.db, target());
    const track = preparedBinding.tracks.find((entry) => entry.id === trackId)!;
    return captureMusicDesiredRenditionBinding(ctx.handle.db, {
      target: target(),
      preparedBinding,
      track,
    });
  };
  const candidate = (): PeerCandidate => ({
    id: "peer-folder-1",
    username: "peer-one",
    online: true,
    hasFreeUploadSlot: true,
    uploadSpeed: 5_000_000,
    queueLength: 0,
    folder: "@@/Album",
    files: [{ filename: "@@/Album/01 First track.flac", sizeBytes: 30_000_000, extension: "flac" }],
    totalSizeBytes: 30_000_000,
    audioFileCount: 1,
    observedAt: new Date().toISOString(),
  });
  const encode = async () =>
    serializeDesiredRenditionTransferEnvelope(await desiredBinding(), candidate());
  const resign = (wire: string, edit: (value: MutableWire) => void) => {
    const value = JSON.parse(wire) as MutableWire;
    delete value.integrity;
    edit(value);
    value.integrity = createHash("sha256").update(JSON.stringify(value)).digest("hex");
    return JSON.stringify(value);
  };

  it("retains the original prepared binding and derives lossy policy from the desired goal", async () => {
    const desired = await desiredBinding();
    const envelope = parseDesiredRenditionTransferEnvelope(
      serializeDesiredRenditionTransferEnvelope(desired, candidate())
    );
    expect(envelope.version).toBe(4);
    expect(envelope.batchId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(envelope.destination).toBe(`mediarr/${envelope.batchId}`);
    expect(envelope.binding).toEqual(desired.preparedBinding);
    expect(envelope.binding.root.id).not.toBe(desired.root.id);
    expect(envelope.desiredBinding).toEqual(desired);
    expect(envelope.trackId).toBe(desired.track.id);
    expect(envelope.policy).toEqual({
      requireLossless: false,
      allowUpgrade: false,
      preserveSource: true,
    });
    expect(envelope.desiredBinding.canAcquire).toBe(false);
  });

  it("derives lossless policy when the explicit desired goal overrides the profile default", async () => {
    const db = ctx.handle.db;
    const before = await readMusicRenditionDesiredAssignment(db, target());
    await saveMusicRenditionDesiredAssignment(
      db,
      target(),
      {
        expectedRevision: before.revision,
        assignment: { profileId: desiredProfileId, rootFolderId: desiredRootId, audioTarget: flac },
      },
      async () => {}
    );
    const desired = await desiredBinding();
    expect(desired.audioGoal).toEqual(flac);
    expect(desired.slot.audioTarget).toEqual(mp3);
    const envelope = parseDesiredRenditionTransferEnvelope(
      serializeDesiredRenditionTransferEnvelope(desired, candidate())
    );
    expect(envelope.policy).toEqual({
      requireLossless: true,
      allowUpgrade: false,
      preserveSource: true,
    });
    expect(envelope.binding.audioGoal).toEqual(flac);
  });

  it("rejects integrity corruption, cross-track scope substitution, and a substituted desired root", async () => {
    const wire = await encode();
    const corrupted = JSON.parse(wire) as MutableWire;
    corrupted.candidate.username = "other-peer";
    expect(() => parseDesiredRenditionTransferEnvelope(JSON.stringify(corrupted))).toThrow();
    expect(() =>
      parseDesiredRenditionTransferEnvelope(
        resign(wire, (value) => {
          value.trackId = trackIds[1]!;
        })
      )
    ).toThrow();
    expect(() =>
      parseDesiredRenditionTransferEnvelope(
        resign(wire, (value) => {
          value.desiredBinding.root.id = value.binding.root.id;
        })
      )
    ).toThrow();
  });

  it("rejects duplicate candidate files, extra fields, and non-plain candidate prototypes", async () => {
    const desired = await desiredBinding();
    const wire = await encode();
    const duplicate = candidate();
    duplicate.files.push({ ...duplicate.files[0]! });
    expect(() => serializeDesiredRenditionTransferEnvelope(desired, duplicate)).toThrow();
    expect(() =>
      parseDesiredRenditionTransferEnvelope(
        resign(wire, (value) => {
          value.unexpected = true;
        })
      )
    ).toThrow();
    expect(() =>
      serializeDesiredRenditionTransferEnvelope(
        desired,
        Object.assign(Object.create({ inherited: true }), candidate())
      )
    ).toThrow();
  });

  it("rejects non-canonical duplicate-key JSON and inputs beyond the envelope byte bound", async () => {
    const wire = await encode();
    expect(() =>
      parseDesiredRenditionTransferEnvelope(wire.replace('"version":4', '"version":4,"version":4'))
    ).toThrow();
    expect(() => parseDesiredRenditionTransferEnvelope(" ".repeat(64 * 1024 * 1024 + 1))).toThrow();
    const desired = await desiredBinding();
    expect(() =>
      validateSavedMusicDesiredRenditionBinding({ ...desired, canAcquire: true })
    ).toThrow();
  });

  it("rejects rehashed destructive policies and destinations belonging to another batch", async () => {
    const wire = await encode();
    for (const policy of [
      { requireLossless: false, allowUpgrade: true, preserveSource: true },
      { requireLossless: false, allowUpgrade: false, preserveSource: false },
      { requireLossless: true, allowUpgrade: false, preserveSource: true },
    ]) {
      expect(() =>
        parseDesiredRenditionTransferEnvelope(
          resign(wire, (value) => {
            value.policy = policy;
          })
        )
      ).toThrow();
    }
    expect(() =>
      parseDesiredRenditionTransferEnvelope(
        resign(wire, (value) => {
          value.destination = `mediarr/${randomUUID()}`;
        })
      )
    ).toThrow();
  });

  it("counts actual audio files while allowing a non-audio cover alongside one track", async () => {
    const desired = await desiredBinding();
    const twoTracks = candidate();
    twoTracks.files.push({
      ...twoTracks.files[0]!,
      filename: "@@/Album/02 Second track.flac",
    });
    expect(twoTracks.audioFileCount).toBe(1);
    expect(() => serializeDesiredRenditionTransferEnvelope(desired, twoTracks)).toThrow();
    const disguisedTrack = candidate();
    disguisedTrack.files.push({
      filename: "@@/Album/02 Second track.flac",
      sizeBytes: 100,
      extension: "jpg",
    });
    expect(() => serializeDesiredRenditionTransferEnvelope(desired, disguisedTrack)).toThrow();
    const withCover = candidate();
    withCover.files.push({
      filename: "@@/Album/cover.jpg",
      sizeBytes: 100,
      extension: "jpg",
    });
    withCover.totalSizeBytes += 100;
    expect(
      parseDesiredRenditionTransferEnvelope(
        serializeDesiredRenditionTransferEnvelope(desired, withCover)
      ).candidate.files
    ).toHaveLength(2);
    const windowsCandidate = candidate();
    windowsCandidate.files[0]!.filename = "@@\\Album\\01 First track.FLAC";
    windowsCandidate.files[0]!.extension = "FLAC";
    expect(() =>
      serializeDesiredRenditionTransferEnvelope(desired, windowsCandidate)
    ).not.toThrow();
  });

  it("rejects getters and serialization hooks without invoking them", async () => {
    const desired = await desiredBinding();
    let invoked = 0;
    const accessorCandidate = candidate();
    Object.defineProperty(accessorCandidate, "username", {
      enumerable: true,
      get: () => {
        invoked++;
        return "unexpected-peer";
      },
    });
    expect(() => serializeDesiredRenditionTransferEnvelope(desired, accessorCandidate)).toThrow();
    const hookedCandidate = {
      ...candidate(),
      toJSON: () => {
        invoked++;
        return candidate();
      },
    };
    expect(() => serializeDesiredRenditionTransferEnvelope(desired, hookedCandidate)).toThrow();
    expect(invoked).toBe(0);
  });
});

import { mkdtemp, writeFile, lstat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import type { MusicAudioInspection, MusicTaggingProfile } from "@mediarr/contracts";
import { compareMusicBrainzTags, musicTagObservationIsCurrent, type MusicBrainzTagReference } from "./musicTagComparison.js";
const reference: MusicBrainzTagReference = { status: "recorded", releaseMbid: "11111111-2222-4333-8444-555555555555", recordingMbid: "66666666-7777-4888-9999-aaaaaaaaaaaa", title: "Exact recording title", trackNumber: 2, albumArtist: "Various Artists" };
const profile: MusicTaggingProfile = { version: 1, fields: ["title", "trackNumber", "albumArtist"], policy: "overwrite-managed", artwork: "preserve", replayGain: "preserve" };
const inspection: MusicAudioInspection = { version: 1, observedAt: "2026-11-16T10:00:00.000Z", technical: { container: "flac", codec: "flac", durationSeconds: 60, bitrate: 700000, channels: 2, sampleRate: 44100, bitsPerSample: 16 }, tags: { title: "Wrong title", artist: "Track performer", albumArtist: "Library owner", album: "Album", date: null, discNumber: 1, trackNumber: 1, trackTotal: 2 } };
const observed = { inspection, status: "recorded" as const, currentPhysical: true, ownershipProven: true };
it("compares only exact recording-bound tags and reports the pinned writer's actual field scope", () => {
  const result = compareMusicBrainzTags(reference, observed, profile);
  expect(result).toMatchObject({ status: "recorded", releaseMbid: reference.status === "recorded" ? reference.releaseMbid : null, fields: [
    { field: "title", current: "Wrong title", expected: "Exact recording title", status: "different", managed: true, writable: true },
    { field: "trackNumber", current: "1", expected: "2", status: "different", managed: true, writable: true },
    { field: "albumArtist", current: "Library owner", expected: "Various Artists", status: "different", managed: true, writable: true },
  ] });
  const mp3 = compareMusicBrainzTags(reference, { ...observed, inspection: { ...inspection, technical: { ...inspection.technical, container: "mp3", codec: "mp3" } } }, { ...profile, fields: ["title", "trackNumber"] });
  expect(mp3.fields[2]).toMatchObject({ status: "different", managed: false, writable: true });
});
it("never claims a current difference from missing/corrupt binding, stale bytes or unknown ownership", () => {
  for (const candidate of [
    compareMusicBrainzTags({ status: "unknown", reason: "recording-identity-missing" }, observed, profile),
    compareMusicBrainzTags({ status: "invalid", reason: "musicbrainz-evidence-invalid" }, observed, profile),
    compareMusicBrainzTags(reference, { ...observed, currentPhysical: false }, profile),
    compareMusicBrainzTags(reference, { ...observed, ownershipProven: false }, profile),
    compareMusicBrainzTags(reference, { ...observed, inspection: null }, profile),
  ]) {
    expect(candidate.status).not.toBe("recorded");
    expect(candidate.fields.every(field => field.status === "unknown" && field.current === null)).toBe(true);
  }
});
it("reproves current registered containment and nanosecond identity without reading media bytes", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mediarr-tag-diff-"));
  try {
    const file = path.join(dir, "file.flac"); await writeFile(file, "synthetic tags");
    const stat = await lstat(file, { bigint: true });
    const source = { deviceId: stat.dev.toString(), inode: stat.ino.toString(), sizeBytes: Number(stat.size), mtimeNs: stat.mtimeNs.toString(), ctimeNs: stat.ctimeNs.toString(), linkCount: 1 as const };
    const root = { id: "fixture", path: dir, kind: "library" as const, domain: "music" as const, writable: true };
    expect(await musicTagObservationIsCurrent(file, root, source)).toBe(true);
    expect(await musicTagObservationIsCurrent(file, { ...root, path: path.join(dir, "other") }, source)).toBe(false);
    await writeFile(file, "changed external bytes");
    expect(await musicTagObservationIsCurrent(file, root, source)).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

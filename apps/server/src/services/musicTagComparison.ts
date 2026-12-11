import { lstat } from "node:fs/promises";
import { musicArtistCreditName, type MusicAudioInspection, type MusicTaggingProfile, type musicBrainzTagComparisonSchema } from "@mediarr/contracts";
import type { z } from "zod";
import type { readMusicEditionCreditEvidence } from "./musicArtistCredits.js";
import { containPath, type RegisteredRoot } from "@mediarr/storage";

export type MusicBrainzTagReference =
  | { status: "recorded"; releaseMbid: string; recordingMbid: string; title: string; trackNumber: number; albumArtist: string | null }
  | { status: "unknown" | "invalid"; reason: "musicbrainz-evidence-missing" | "musicbrainz-evidence-invalid" | "recording-identity-missing" };
export type MusicTagComparison = z.infer<typeof musicBrainzTagComparisonSchema>;
export function musicBrainzTagReference(result: Awaited<ReturnType<typeof readMusicEditionCreditEvidence>>, trackId: string): MusicBrainzTagReference {
  if (result.status !== "recorded") return { status: result.status, reason: result.status === "invalid" ? "musicbrainz-evidence-invalid" : "musicbrainz-evidence-missing" };
  const track = result.tracks.get(trackId);
  if (!track) return { status: "invalid", reason: "musicbrainz-evidence-invalid" };
  if (!track.recordingId) return { status: "unknown", reason: "recording-identity-missing" };
  return { status: "recorded", releaseMbid: result.evidence.releaseMbid, recordingMbid: track.recordingId, title: track.title, trackNumber: track.track, albumArtist: musicArtistCreditName(result.evidence.release) };
}
/** Cached observations gain no current-file authority until containment and exact stat proof pass. */
export async function musicTagObservationIsCurrent(
  filePath: string,
  root: RegisteredRoot,
  source: { deviceId: string; inode: string; sizeBytes: number; mtimeNs: string; ctimeNs: string; linkCount: 1 }
): Promise<boolean> {
  try {
    await containPath(filePath, [root]);
    const actual = await lstat(filePath, { bigint: true });
    return actual.isFile() && !actual.isSymbolicLink() && actual.nlink === 1n &&
      actual.dev.toString() === source.deviceId && actual.ino.toString() === source.inode &&
      actual.size === BigInt(source.sizeBytes) && actual.mtimeNs.toString() === source.mtimeNs && actual.ctimeNs.toString() === source.ctimeNs;
  } catch { return false; }
}

export async function projectMusicBrainzTags(
  reference: MusicBrainzTagReference,
  observation: { path: string; root: RegisteredRoot | null; source: Parameters<typeof musicTagObservationIsCurrent>[2] | null; inspection: MusicAudioInspection | null; status: "recorded" | "unavailable" | "stale" | "invalid"; ownershipProven: boolean },
  profile: MusicTaggingProfile
): Promise<MusicTagComparison> {
  const currentPhysical = reference.status === "recorded" && observation.ownershipProven && observation.status === "recorded" && observation.source !== null && observation.root !== null
    ? await musicTagObservationIsCurrent(observation.path, observation.root, observation.source) : false;
  return compareMusicBrainzTags(reference, { ...observation, currentPhysical }, profile);
}

/** Exact typed provider binding only; filenames, owner artists and album-title similarity are absent. */
export function compareMusicBrainzTags(
  reference: MusicBrainzTagReference,
  observation: { inspection: MusicAudioInspection | null; status: "recorded" | "unavailable" | "stale" | "invalid"; currentPhysical: boolean; ownershipProven: boolean },
  profile: MusicTaggingProfile
): MusicTagComparison {
  const reason: MusicTagComparison["reason"] = reference.status !== "recorded" ? reference.reason :
    !observation.ownershipProven ? "ownership-unverified" :
    observation.status !== "recorded" ? `inspection-${observation.status}` :
    !observation.inspection ? "inspection-unavailable" :
    !observation.currentPhysical ? "inspection-stale" : null;
  const status = reason === null ? "recorded" :
    reference.status === "invalid" || observation.status === "invalid" ? "invalid" :
    reason === "inspection-stale" ? "stale" : "unknown";
  const inspection = status === "recorded" ? observation.inspection : null;
  const expected = reference.status === "recorded" ? reference : null;
  const writableCodec = inspection?.technical.container === inspection?.technical.codec
    ? inspection?.technical.codec : null;
  const fields = (["title", "trackNumber", "albumArtist"] as const).map((field) => {
    const found = inspection?.tags[field] ?? null;
    const value = expected?.[field] ?? null;
    const current = found === null ? null : String(found), target = value === null ? null : String(value);
    return { field, current, expected: target,
      status: status !== "recorded" || target === null ? "unknown" as const : current === target ? "match" as const : "different" as const,
      managed: profile.fields.includes(field),
      writable: writableCodec === "flac" || writableCodec === "mp3" };
  });
  return { status, reason, releaseMbid: expected?.releaseMbid ?? null, recordingMbid: expected?.recordingMbid ?? null, fields };
}

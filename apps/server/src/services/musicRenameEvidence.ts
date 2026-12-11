import {
  MusicRenameProofConflict,
  parseMusicRenameEvidence as parseCore,
  parseMusicRenditionRenameEvidence,
  parseMusicRenameBindings,
  parseMusicRenditionRenameBindings,
  readMusicRenameJournal as readCore,
  readMusicRenditionRenameJournal,
  MUSIC_RENAME_PAYLOAD_LIMIT,
  assertMusicRenameStatus as assertCore,
} from "@mediarr/storage";
import type { Db } from "@mediarr/database";
import { musicRenditionOrganizationTargetSchema } from "@mediarr/contracts";
import type { RenameEvidence } from "./renameEvidence.js";
import { renameConflict } from "./renameEvidence.js";

export {
  boundedMusicRenameText,
  boundedMusicRenameEnum,
  MUSIC_RENAME_PAYLOAD_LIMIT,
  MUSIC_RENAME_STATES,
  MUSIC_JOURNAL_STATES,
} from "@mediarr/storage";

function mapError(error: unknown): never {
  if (error instanceof MusicRenameProofConflict) renameConflict(error.message);
  throw error;
}
export function parseMusicRenameEvidence(payload: string): RenameEvidence {
  try {
    if (Buffer.byteLength(payload) > MUSIC_RENAME_PAYLOAD_LIMIT)
      throw new MusicRenameProofConflict();
    const raw = JSON.parse(payload) as { bindings?: unknown };
    if (typeof raw.bindings !== "string") throw new MusicRenameProofConflict();
    const binding = parseStoredMusicBindings(raw.bindings);
    return binding.kind === "music-rendition"
      ? parseMusicRenditionRenameEvidence(payload)
      : parseCore(payload);
  } catch (error) {
    return mapError(error);
  }
}
export function parseStoredMusicBindings(bindings: string) {
  try {
    if (bindings.length > 32_000) throw new MusicRenameProofConflict();
    const discriminator = JSON.parse(bindings) as { kind?: unknown; version?: unknown };
    if (discriminator.kind === "music" && discriminator.version === 1)
      return parseMusicRenameBindings(bindings);
    if (discriminator.kind === "music-rendition" && discriminator.version === 2)
      return parseMusicRenditionRenameBindings(bindings);
    throw new MusicRenameProofConflict();
  } catch (error) {
    return mapError(error);
  }
}
export function renditionRenameTarget(evidence: RenameEvidence) {
  if (!evidence.resourceRef.startsWith("album:")) return null;
  const binding = parseStoredMusicBindings(evidence.bindings);
  return binding.kind === "music-rendition"
    ? musicRenditionOrganizationTargetSchema.parse({
        albumIdentityId: binding.ownership.albumId,
        editionId: binding.ownership.editionId,
        representationId: binding.ownership.representationId,
        trackId: binding.ownership.trackId,
        fileAssetId: binding.ownership.fileAssetId,
      })
    : null;
}
export function assertMusicRenameStatus(status: string): void {
  try {
    assertCore(status);
  } catch (error) {
    mapError(error);
  }
}
export async function readMusicRenameJournal(db: Db, evidence: RenameEvidence, completed = false) {
  try {
    return await (renditionRenameTarget(evidence) ? readMusicRenditionRenameJournal : readCore)(
      db,
      evidence,
      completed
    );
  } catch (error) {
    return mapError(error);
  }
}

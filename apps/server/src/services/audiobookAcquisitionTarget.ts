import { applicationMessage } from "@mediarr/contracts/api-messages";
import path from "node:path";
import { AppError, ErrorCode, type AudiobookDesiredAssignmentSnapshot } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  readAudiobookAcquisitionMaterial,
  readAudiobookDesiredAssignment,
  audiobookDesiredAssignmentSha256,
  audiobookRepresentationLabel,
  audiobookRepresentationWishDescriptor,
  readAudiobookRepresentationWish,
  readOpenAudiobookRepresentationWish,
  type AudiobookRepresentationWishDescriptor,
} from "@mediarr/audiobooks";
import { isWithin } from "@mediarr/storage";
import type { AudiobookIntentContext } from "@mediarr/acquisition";
import { audiobookSearchDigest, captureAudiobookSearchTarget } from "./audiobookSearchTarget.js";

const unavailable = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.audiobook_acquisition_identity_or_registered_5bfb33ca99"),
    409
  );

async function desiredScope(
  db: Db,
  state: AudiobookDesiredAssignmentSnapshot,
  libraryRoot: string
) {
  if (state.source !== "desired") return null;
  if (
    !path.isAbsolute(libraryRoot) ||
    libraryRoot.includes("\0") ||
    Buffer.byteLength(libraryRoot) > 4096
  )
    throw unavailable();
  let selectedRoot = libraryRoot;
  const selectedRootId = state.assignment.rootFolderId;
  if (selectedRootId !== null) {
    const bytes = isPostgresDb(db) ? sql`octet_length(path)` : sql`length(cast(path as blob))`;
    const row = await db
      .selectFrom("root_folders")
      .select(sql<string | null>`case when ${bytes} <= 4096 then path else null end`.as("path"))
      .where("id", "=", selectedRootId)
      .where("domain", "=", "audiobook")
      .executeTakeFirst();
    if (
      !row?.path ||
      !path.isAbsolute(row.path) ||
      row.path.includes("\0") ||
      !isWithin(path.resolve(libraryRoot), path.resolve(row.path))
    )
      throw unavailable();
    selectedRoot = row.path;
  }
  return {
    qualityProfileId: state.assignment.qualityProfileId,
    libraryRoot: selectedRoot,
    desiredAssignment: {
      sequence: state.sequence,
      assignmentSha256: audiobookDesiredAssignmentSha256(state.sequence, state.assignment),
      rootAuthoritySha256: audiobookSearchDigest({
        domain: "audiobook",
        registeredRoot: libraryRoot,
        selectedRootId,
        selectedRoot,
      }),
    },
  };
}

/** SQL evidence only, usable within a locked RC import phase; never grants filesystem authority. */
export async function readAudiobookDesiredAcquisitionScope(
  db: Db,
  editionId: string,
  libraryRoot: string
) {
  return desiredScope(db, await readAudiobookDesiredAssignment(db, editionId), libraryRoot);
}

/**
 * Ledger #286: which representation wish (if any) this capture targets. A new dispatch follows the
 * edition's one wanted wish, but only while a complete current copy exists (otherwise the edition is
 * a plain Missing/replacement acquisition). Import recovery passes the original payload's wish
 * (or null when it had none), so a later wish never changes an admitted acquisition.
 */
async function captureWish(
  db: Db,
  editionId: string,
  original: AudiobookRepresentationWishDescriptor | null | undefined
) {
  if (original === null) return null;
  if (original !== undefined) {
    const wish = await readAudiobookRepresentationWish(db, original.id);
    if (
      !wish ||
      wish.editionId !== editionId ||
      JSON.stringify(audiobookRepresentationWishDescriptor(wish)) !== JSON.stringify(original)
    )
      throw unavailable();
    return wish;
  }
  const wish = await readOpenAudiobookRepresentationWish(db, editionId);
  if (!wish) return null;
  const current = await db
    .selectFrom("audiobook_representations")
    .select("id")
    .where("edition_identity_id", "=", editionId)
    .where("status", "=", "filled")
    .limit(1)
    .executeTakeFirst();
  return current ? wish : null;
}

/** SQL-only capture: search and future import share one exact Edition/policy snapshot. */
export async function captureAudiobookAcquisitionTarget(
  db: Db,
  resourceRef: string,
  libraryRoot: string,
  authorize: (transaction: Db) => Promise<void>,
  options: {
    legacy?: boolean;
    /** import recovery: the original payload's wish, or null when it carried none */
    representationWish?: AudiobookRepresentationWishDescriptor | null;
  } = {}
): Promise<AudiobookIntentContext> {
  const editionId =
    /^audiobook-edition:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.exec(
      resourceRef
    )?.[1];
  if (
    !editionId ||
    !path.isAbsolute(libraryRoot) ||
    libraryRoot.includes("\0") ||
    Buffer.byteLength(libraryRoot) > 4096
  )
    throw unavailable();
  const read = async (trx: Db) => {
    if (!(await hasConsistentReadIsolation(trx))) throw unavailable();
    await authorize(trx);
    const material = await readAudiobookAcquisitionMaterial(trx, editionId);
    const { desiredState, ...captured } = await captureAudiobookSearchTarget(
      trx,
      resourceRef,
      authorize,
      { ...(options.legacy !== undefined ? { legacy: options.legacy } : {}) }
    );
    let wish;
    try {
      wish = await captureWish(trx, editionId, options.representationWish);
    } catch {
      throw unavailable();
    }
    // a new dispatch of an upgrade whose profile target drifted since it was recorded would land
    // under a label naming the wrong rendition: refuse it (detection re-records the upgrade)
    if (
      wish?.purpose === "upgrade" &&
      options.representationWish === undefined &&
      (!captured.policy.audioPolicy ||
        audiobookRepresentationLabel(captured.policy.audioPolicy.target) !== wish.label)
    )
      throw unavailable();
    // an alternative copy is searched and verified against its own exact rendition goal; an upgrade
    // follows the edition's current profile target
    const search =
      wish?.audioTarget && captured.policy.audioPolicy
        ? {
            ...captured,
            policy: {
              ...captured.policy,
              audioPolicy: { ...captured.policy.audioPolicy, target: wish.audioTarget },
            },
          }
        : captured;
    const representationWish = wish ? audiobookRepresentationWishDescriptor(wish) : undefined;
    const scope = desiredState ? await desiredScope(trx, desiredState, libraryRoot) : null;
    const selectedRoot = scope?.libraryRoot ?? libraryRoot;
    const desiredAssignment = scope?.desiredAssignment;
    await authorize(trx);
    const after = await readAudiobookAcquisitionMaterial(trx, editionId);
    if (JSON.stringify(material) !== JSON.stringify(after)) throw unavailable();
    return {
      ...material,
      ...search,
      qualityProfileId: desiredState
        ? desiredState.assignment.qualityProfileId
        : material.qualityProfileId,
      libraryRoot: selectedRoot,
      ...(desiredAssignment ? { desiredAssignment } : {}),
      ...(representationWish ? { representationWish } : {}),
      fingerprint: audiobookSearchDigest({
        material,
        search: search.fingerprint,
        libraryRoot: selectedRoot,
        ...(desiredAssignment ? { desiredAssignment } : {}),
        ...(representationWish
          ? { representationWish, wishTarget: search.policy.audioPolicy?.target ?? null }
          : {}),
      }),
    };
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

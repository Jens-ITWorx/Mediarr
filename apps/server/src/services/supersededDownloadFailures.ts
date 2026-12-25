import type { Db } from "@mediarr/database";
import type { AttentionInbox } from "./operations.js";

/** The download Attention kinds a later successful import makes obsolete. */
const SUPERSEDED_KINDS = ["download-failed", "download-stalled"] as const;

/**
 * Close "download failed" and "download stalled" items whose title has since been imported for the
 * same version through another grab, or whose version the library already holds in full: a file that
 * arrived through Radarr, Sonarr or a library scan answers the failure just as well. Radarr and Sonarr keep such failures in history only; leaving
 * them open made Attention list one film eight times after it was already in the library. A failure
 * of a 2160p grab is not answered by a 1080p import: the representation slot has to match. History
 * and the grab rows stay as they are; only the Attention item is resolved.
 */
export async function recoverSupersededDownloadFailures(
  db: Db,
  attention: Pick<AttentionInbox, "recover">
): Promise<number> {
  const open = await db
    .selectFrom("attention_incidents")
    .select(["fingerprint", "affected"])
    .where("source", "=", "download-recovery")
    .where("kind", "in", [...SUPERSEDED_KINDS])
    .where("state", "in", ["open", "snoozed"])
    .limit(500)
    .execute();
  const byGrab = new Map<string, string[]>();
  for (const row of open) {
    let grabId: unknown;
    try {
      grabId = row.affected ? (JSON.parse(row.affected) as { grabId?: unknown }).grabId : undefined;
    } catch {
      continue;
    }
    if (typeof grabId !== "string") continue;
    byGrab.set(grabId, [...(byGrab.get(grabId) ?? []), row.fingerprint]);
  }
  if (byGrab.size === 0) return 0;
  const failed = await db
    .selectFrom("grabs")
    .select(["id", "resource_ref", "representation_slot_id", "representation_slot_key", "grabbed_at"])
    .where("id", "in", [...byGrab.keys()])
    .execute();
  let recovered = 0;
  for (const grab of failed) {
    if (!grab.resource_ref) continue;
    let later = db
      .selectFrom("grabs")
      .select("id")
      .where("resource_ref", "=", grab.resource_ref)
      .where("status", "=", "imported")
      .where("id", "!=", grab.id)
      .where("grabbed_at", ">=", grab.grabbed_at);
    later =
      grab.representation_slot_key == null
        ? later.where("representation_slot_key", "is", null)
        : later.where("representation_slot_key", "=", grab.representation_slot_key);
    const answered =
      (await later.limit(1).executeTakeFirst()) !== undefined ||
      (grab.representation_slot_id != null && (await representationFilled(db, grab.representation_slot_id)));
    if (!answered) continue;
    for (const fingerprint of byGrab.get(grab.id) ?? []) {
      await attention.recover(fingerprint);
      recovered++;
    }
  }
  return recovered;
}

/**
 * True when the movie or episode version a grab served is filled (its quality goal is met, so no
 * upgrade is wanted) and at least one of its files is still on disk.
 */
async function representationFilled(db: Db, representationId: string): Promise<boolean> {
  const movie = await db
    .selectFrom("movie_representations as r")
    .innerJoin("movie_representation_files as rf", "rf.representation_id", "r.id")
    .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
    .select("r.id")
    .where("r.id", "=", representationId)
    .where("r.status", "=", "filled")
    .where("f.missing_since", "is", null)
    .limit(1)
    .executeTakeFirst();
  if (movie) return true;
  const episode = await db
    .selectFrom("episode_representations as r")
    .innerJoin("episode_representation_files as rf", "rf.representation_id", "r.id")
    .innerJoin("file_assets as f", "f.id", "rf.file_asset_id")
    .select("r.id")
    .where("r.id", "=", representationId)
    .where("r.status", "=", "filled")
    .where("f.missing_since", "is", null)
    .limit(1)
    .executeTakeFirst();
  return episode !== undefined;
}

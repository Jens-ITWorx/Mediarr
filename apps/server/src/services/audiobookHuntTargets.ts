import { sql, type Db } from "@mediarr/database";
import { audiobookAcquisitionAdmissibility } from "@mediarr/audiobooks";

const PAGE_SIZE = 200;
const MAX_SCANNED_EDITION_IDS = 400;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface AudiobookHuntTarget {
  resourceRef: string;
  cursorKey: `a:${string}`;
  representationSlot: null;
}

export interface AudiobookHuntTargetPage {
  targets: AudiobookHuntTarget[];
  nextCursor: string | null;
  complete: boolean;
}

interface EditionCandidate {
  id: string;
  hasRepresentation: boolean;
  hasFulfillment: boolean;
  hasActiveGrab: boolean;
  hasExclusion: boolean;
}

/** Bounded advisory scan. Acquisition admission revalidates current policy and authority. */
export async function listAudiobookHuntTargets(
  db: Db,
  afterEditionId: string | null,
  limit: number
): Promise<AudiobookHuntTargetPage> {
  if (afterEditionId !== null && !UUID.test(afterEditionId))
    throw new Error("Invalid Audio Edition cursor");
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE)
    throw new Error("Audio Hunt target limit must be an integer between 1 and 200");

  const targets: AudiobookHuntTarget[] = [];
  let cursor = afterEditionId;
  let scanned = 0;
  let complete = false;

  while (scanned < MAX_SCANNED_EDITION_IDS) {
    const pageLimit = Math.min(PAGE_SIZE, MAX_SCANNED_EDITION_IDS - scanned);
    let query = db
      .selectFrom("audiobook_editions as e")
      .innerJoin("media_identities as ei", "ei.id", "e.identity_id")
      .innerJoin("works as w", "w.identity_id", "e.work_identity_id")
      .innerJoin("media_identities as wi", "wi.id", "w.identity_id")
      .innerJoin("authors as a", "a.identity_id", "w.author_identity_id")
      .innerJoin("media_identities as ai", "ai.id", "a.identity_id")
      .select([
        "e.identity_id as id",
        sql<boolean>`exists (
          select 1 from audiobook_representations r
          where r.edition_identity_id = e.identity_id
        )`.as("hasRepresentation"),
        sql<boolean>`exists (
          select 1 from audiobook_import_fulfillments f
          where f.edition_identity_id = e.identity_id
        )`.as("hasFulfillment"),
        sql<boolean>`exists (
          select 1 from grabs g
          where g.resource_ref = 'audiobook-edition:' || e.identity_id
            and g.status in ('pending', 'dispatching', 'dispatch_unknown', 'reconciliation_required', 'sent', 'downloading', 'completed')
        )`.as("hasActiveGrab"),
        sql<boolean>`exists (
          select 1 from acquisition_exclusions x
          where x.cleared_at is null
            and (
              x.scope_type = 'global'
              or (x.scope_type = 'domain' and x.domain = 'audiobook')
              or (x.scope_type = 'item' and x.resource_ref = 'audiobook-edition:' || e.identity_id)
            )
        )`.as("hasExclusion"),
      ])
      .where("ei.kind", "=", "audiobook-edition")
      .where("wi.kind", "=", "work")
      .where("ai.kind", "=", "author")
      .where("e.monitored", "=", 1)
      .where("w.monitored", "=", 1)
      .where("a.monitored", "=", 1)
      .orderBy("e.identity_id", "asc")
      .limit(pageLimit);
    if (cursor !== null) query = query.where("e.identity_id", ">", cursor);

    const rows = (await query.execute()) as EditionCandidate[];
    if (rows.length === 0) {
      complete = true;
      break;
    }

    let stoppedAtLimit = false;
    let lastIndex = -1;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!;
      scanned++;
      lastIndex = index;
      cursor = row.id;
      // a pristine Edition, or one reopened by a reviewed replacement (all representations retired)
      if (
        !UUID.test(row.id) ||
        row.hasActiveGrab ||
        row.hasExclusion ||
        (await audiobookAcquisitionAdmissibility(db, row.id)).kind === "blocked"
      )
        continue;

      targets.push({
        resourceRef: `audiobook-edition:${row.id}`,
        cursorKey: `a:${row.id}`,
        representationSlot: null,
      });
      if (targets.length >= limit) {
        stoppedAtLimit = true;
        break;
      }
    }

    if (stoppedAtLimit) {
      complete = rows.length < pageLimit && lastIndex === rows.length - 1;
      break;
    }
    if (rows.length < pageLimit) {
      complete = true;
      break;
    }
  }

  return { targets, nextCursor: cursor, complete };
}

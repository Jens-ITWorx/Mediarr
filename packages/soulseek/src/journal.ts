import type { Db } from "@mediarr/database";
import { ImportJournalProofConflict, readBoundedImportJournal } from "@mediarr/storage";

export class MusicFulfillmentConflict extends Error {
  constructor(message = "Music import evidence changed; review the journal before retrying") {
    super(message);
    this.name = "MusicFulfillmentConflict";
  }
}

/** Domain error boundary over the shared bounded import-journal reader. */
export async function readMusicImportJournal(db: Db, planId: string) {
  try {
    return await readBoundedImportJournal(db, planId);
  } catch (error) {
    if (error instanceof ImportJournalProofConflict)
      throw new MusicFulfillmentConflict(
        "Music import journal is incomplete or exceeds its evidence limit"
      );
    throw error;
  }
}

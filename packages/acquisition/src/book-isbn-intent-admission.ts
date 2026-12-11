import { BookMonitoringService } from "@mediarr/books";
import { lockBookIsbnWrite, type Db } from "@mediarr/database";

export interface BookIsbnIntentWitness {
  readonly resourceRef: string;
  readonly format: string;
  readonly manual: boolean;
  readonly intent: Readonly<{
    targetId: string | null;
    qualityProfileId: string | null;
    snapshot: string;
  }>;
}

const issued = new WeakMap<BookIsbnIntentWitness, Db>();

export class BookIsbnIntentAdmissionError extends Error {
  constructor() {
    super("Book acquisition intent changed or is unavailable");
    this.name = "BookIsbnIntentAdmissionError";
  }
}

export function isBookResource(resourceRef: string): boolean {
  return resourceRef.startsWith("book-edition:") || resourceRef.startsWith("book-work:");
}

/** Capture before search/cached selection, never by recapturing at the durable write boundary. */
export async function captureBookIsbnIntent(
  db: Db,
  resourceRef: string,
  format: string,
  targetId?: string | null,
  manual = true
): Promise<BookIsbnIntentWitness | null> {
  const monitoring = new BookMonitoringService(db);
  const intent =
    targetId === undefined && manual
      ? await monitoring.manualIntent(resourceRef, format)
      : await monitoring.acquisitionIntent(resourceRef, format, targetId ?? null, manual);
  if (!intent) return null;
  const witness = Object.freeze({ resourceRef, format, manual, intent: Object.freeze(intent) });
  issued.set(witness, db);
  return witness;
}

export function assertBookIsbnIntentScope(
  db: Db,
  witness: BookIsbnIntentWitness | null | undefined,
  resourceRef: string,
  format: string | null | undefined
): asserts witness is BookIsbnIntentWitness {
  if (
    !witness ||
    issued.get(witness) !== db ||
    witness.resourceRef !== resourceRef ||
    witness.format !== format
  )
    throw new BookIsbnIntentAdmissionError();
}

/** SQL only: share the material writer guard, recapture on this connection before AND after writing. */
export async function withBookIsbnIntentAdmission<T>(
  db: Db,
  witness: BookIsbnIntentWitness,
  write: (trx: Db) => Promise<T>
): Promise<T> {
  assertBookIsbnIntentScope(db, witness, witness.resourceRef, witness.format);
  const apply = async (trx: Db) => {
    await lockBookIsbnWrite(trx);
    const monitoring = new BookMonitoringService(trx);
    const check = async () => {
      const current = await monitoring.acquisitionIntent(
        witness.resourceRef,
        witness.format,
        witness.intent.targetId,
        witness.manual
      );
      if (
        !current ||
        current.snapshot !== witness.intent.snapshot ||
        current.targetId !== witness.intent.targetId ||
        current.qualityProfileId !== witness.intent.qualityProfileId
      )
        throw new BookIsbnIntentAdmissionError();
    };
    await check();
    const result = await write(trx);
    await check();
    return result;
  };
  return db.isTransaction ? apply(db) : db.transaction().execute(apply);
}

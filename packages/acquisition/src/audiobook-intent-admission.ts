import { createHash } from "node:crypto";
import {
  hasConsistentReadIsolation,
  isPostgresDb,
  lockBookIsbnWrite,
  lockQualityProfileReferences,
  nowIso,
  sql,
  type Db,
  BookIsbnWriteError,
  QualityProfileReferenceError,
} from "@mediarr/database";
import {
  audiobookAcquisitionAdmissibility,
  audiobookAlternateAdmissibility,
  lockAudiobookImportParents,
  serializeAudiobookAcquisitionPayload,
  type AudiobookAcquisitionPayload,
  type AudiobookDesiredAssignmentDescriptor,
  type AudiobookRepresentationWishDescriptor,
  AudiobookAcquisitionMaterialError,
  AudiobookFulfillmentConflict,
} from "@mediarr/audiobooks";
import {
  lockCustomFormats,
  type DecisionPolicy,
  type DecisionTarget,
  type DomainMatcher,
} from "@mediarr/release-engine";
import type { SearchIntent } from "@mediarr/indexers";

export interface AudiobookIntentContext {
  editionId: string;
  qualityProfileId: string | null;
  materialBindingSha256: string;
  monitored: boolean;
  libraryRoot: string;
  fingerprint: string;
  policy: DecisionPolicy;
  target: DecisionTarget;
  intent: SearchIntent;
  matcher: DomainMatcher;
  desiredAssignment?: AudiobookDesiredAssignmentDescriptor;
  /** Ledger #286: this acquisition fills the wanted representation wish beside the current copy. */
  representationWish?: AudiobookRepresentationWishDescriptor;
}
type Issuer = {
  db: Db;
  resolve: (transaction: Db, resourceRef: string) => Promise<AudiobookIntentContext | null>;
  verifyAudiobookDesiredScope?: (
    transaction: Db,
    payload: AudiobookAcquisitionPayload
  ) => Promise<boolean>;
  authorize: (transaction: Db) => Promise<void>;
  revision: string;
};
export interface AudiobookIntentWitness {
  readonly resourceRef: string;
  readonly fingerprint: string;
  readonly payload: Readonly<AudiobookAcquisitionPayload>;
  readonly policy: DecisionPolicy;
  readonly target: DecisionTarget;
  readonly intent: SearchIntent;
  readonly matcher: DomainMatcher;
}
const issued = new WeakMap<AudiobookIntentWitness, Issuer>();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const refId = (ref: string) =>
  /^audiobook-edition:([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.exec(
    ref
  )?.[1];
export class AudiobookIntentAdmissionError extends Error {
  constructor() {
    super("Audiobook target, policy or acquisition authority changed or is unavailable");
    this.name = "AudiobookIntentAdmissionError";
  }
}
const invalid = () => new AudiobookIntentAdmissionError();
const unavailable = (error: unknown) =>
  error instanceof AudiobookIntentAdmissionError ||
  error instanceof BookIsbnWriteError ||
  error instanceof QualityProfileReferenceError ||
  error instanceof AudiobookAcquisitionMaterialError ||
  error instanceof AudiobookFulfillmentConflict;
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}
function clone<T>(value: T): T {
  let raw: string;
  try {
    raw = JSON.stringify(value);
  } catch {
    throw invalid();
  }
  if (typeof raw !== "string" || Buffer.byteLength(raw) > 1_048_576) throw invalid();
  return freeze(JSON.parse(raw) as T);
}
function snapshot(context: AudiobookIntentContext | null, resourceRef: string, manual: boolean) {
  const editionId = refId(resourceRef);
  if (
    !context ||
    !editionId ||
    context.editionId !== editionId ||
    !context.policy?.audioPolicy ||
    typeof context.monitored !== "boolean" ||
    (!manual && !context.monitored) ||
    !/^[a-f0-9]{64}$/.test(context.fingerprint) ||
    context.target?.resourceRef !== resourceRef ||
    context.target.domain !== "audiobook" ||
    context.intent?.domain !== "audiobook" ||
    context.matcher?.nonVideo !== true ||
    typeof context.matcher.matchIdentity !== "function" ||
    typeof context.matcher.evaluateDomainPolicy !== "function"
  )
    throw invalid();
  const policy = clone(context.policy),
    target = clone(context.target),
    intent = clone(context.intent);
  let payload: AudiobookAcquisitionPayload;
  try {
    payload = JSON.parse(
      serializeAudiobookAcquisitionPayload({
        ...(context.desiredAssignment === undefined
          ? { version: 1 as const }
          : { version: 2 as const, desiredAssignment: context.desiredAssignment }),
        editionId,
        manual,
        materialBindingSha256: context.materialBindingSha256,
        policySha256: digest(policy),
        qualityProfileId: context.qualityProfileId,
        resolvedProfileId: policy.profileId,
        audioTarget: policy.audioPolicy!.target,
        libraryRoot: context.libraryRoot,
        ...(context.representationWish ? { representationWish: context.representationWish } : {}),
      })
    ) as AudiobookAcquisitionPayload;
  } catch {
    throw invalid();
  }
  const revision = digest({ payload, fingerprint: context.fingerprint, target, intent });
  return {
    payload: freeze(payload),
    fingerprint: context.fingerprint,
    policy,
    target,
    intent,
    matcher: Object.freeze({ ...context.matcher }),
    revision,
  };
}
/**
 * A pristine Edition, or one whose representations were all retired by a reviewed replacement. A
 * representation wish (ledger #286) is admitted only beside a complete current copy instead.
 */
async function untouched(db: Db, editionId: string, wish?: AudiobookRepresentationWishDescriptor) {
  if (wish) {
    if ((await audiobookAlternateAdmissibility(db, editionId, wish.id)).kind !== "alternate")
      throw invalid();
    return;
  }
  if ((await audiobookAcquisitionAdmissibility(db, editionId)).kind === "blocked") throw invalid();
}
async function consistent<T>(db: Db, read: (transaction: Db) => Promise<T>): Promise<T> {
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db))) throw invalid();
    return read(db);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

/** Capture before provider selection. Only the original database and issuer may use this witness. */
export async function captureAudiobookIntent(
  db: Db,
  resourceRef: string,
  options: Pick<Issuer, "resolve" | "authorize" | "verifyAudiobookDesiredScope"> & {
    manual: boolean;
  }
): Promise<AudiobookIntentWitness | null> {
  const editionId = refId(resourceRef);
  if (!editionId || typeof options.manual !== "boolean") throw invalid();
  try {
    const captured = await consistent(db, async (trx) => {
      await options.authorize(trx);
      const before = snapshot(await options.resolve(trx, resourceRef), resourceRef, options.manual);
      if (
        before.payload.version === 2 &&
        (await options.verifyAudiobookDesiredScope?.(trx, before.payload)) !== true
      )
        throw invalid();
      await untouched(trx, editionId, before.payload.representationWish);
      await options.authorize(trx);
      const after = snapshot(await options.resolve(trx, resourceRef), resourceRef, options.manual);
      if (after.revision !== before.revision) throw invalid();
      if (
        after.payload.version === 2 &&
        (await options.verifyAudiobookDesiredScope?.(trx, after.payload)) !== true
      )
        throw invalid();
      await untouched(trx, editionId, after.payload.representationWish);
      return before;
    });
    const { revision, ...values } = captured;
    const witness = Object.freeze({ resourceRef, ...values });
    issued.set(witness, {
      db,
      resolve: options.resolve,
      authorize: options.authorize,
      revision,
      ...(options.verifyAudiobookDesiredScope
        ? { verifyAudiobookDesiredScope: options.verifyAudiobookDesiredScope }
        : {}),
    });
    return witness;
  } catch (error) {
    if (unavailable(error)) return null;
    throw error;
  }
}
export function assertAudiobookIntentScope(
  db: Db,
  witness: AudiobookIntentWitness | null | undefined,
  resourceRef: string
): asserts witness is AudiobookIntentWitness {
  if (
    !witness ||
    issued.get(witness)?.db !== db ||
    witness.resourceRef !== resourceRef ||
    witness.payload.editionId !== refId(resourceRef)
  )
    throw invalid();
}

/** SQL only. The caller must atomically claim an available grab and record its original intent. */
export async function withAudiobookIntentAdmission<T>(
  db: Db,
  witness: AudiobookIntentWitness,
  write: (transaction: Db) => Promise<T>
): Promise<T> {
  assertAudiobookIntentScope(db, witness, witness?.resourceRef);
  const issuer = issued.get(witness)!;
  const apply = async (trx: Db) => {
    await lockBookIsbnWrite(trx);
    await lockAudiobookImportParents(trx, witness.payload.editionId);
    await lockCustomFormats(trx);
    await lockQualityProfileReferences(trx, [
      witness.payload.qualityProfileId,
      witness.payload.resolvedProfileId,
    ]);
    // Delay API and migration writers use this same revision row before changing selection/policy.
    await trx
      .insertInto("app_settings")
      .values({ key: "delay.profiles.revision", value: "initial", updated_at: nowIso() })
      .onConflict((oc) => oc.column("key").doNothing())
      .execute();
    await trx
      .updateTable("app_settings")
      .set({ value: sql.ref("value") })
      .where("key", "=", "delay.profiles.revision")
      .execute();
    const check = async () => {
      const current = snapshot(
        // New dispatch always uses current desires; historical resolution belongs to import recovery.
        await issuer.resolve(trx, witness.resourceRef),
        witness.resourceRef,
        witness.payload.manual
      );
      if (current.revision !== issuer.revision) throw invalid();
      if (
        witness.payload.version === 2 &&
        (await issuer.verifyAudiobookDesiredScope?.(trx, witness.payload)) !== true
      )
        throw invalid();
      await untouched(trx, witness.payload.editionId, witness.payload.representationWish);
    };
    await issuer.authorize(trx);
    await check();
    const result = await write(trx);
    await issuer.authorize(trx);
    await check();
    return result;
  };
  try {
    return await consistent(db, apply);
  } catch (error) {
    if (unavailable(error)) throw invalid();
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "40001", "40P01", "55P03"].includes(
        String(error.code)
      )
    )
      throw invalid();
    throw error;
  }
}

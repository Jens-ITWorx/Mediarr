import { createHash } from "node:crypto";
import { recordPostImportSource } from "./import-completion.js";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import {
  hasConsistentReadIsolation,
  isPostgresDb,
  lockBookIsbnWrite,
  nowIso,
  sql,
  type Db,
} from "@mediarr/database";
import {
  AudiobookImport,
  completeAudiobookAcquisitionIntent,
  fulfillAudiobookImport,
  linkAudiobookAcquisitionPlan,
  lockAudiobookImportParents,
  readAudiobookAcquisitionIntent,
  requireAudiobookMetadata,
  type AudiobookAcquisitionIntent,
  type AudiobookAcquisitionPayload,
  parseAudiobookDesiredAssignmentDescriptor,
  type AudiobookFulfillmentPayload,
  type AuthorizeAudiobookMetadata,
  type AudioProbeRunner,
} from "@mediarr/audiobooks";
import type { EffectCapability } from "@mediarr/effects";
import {
  containExistingPath,
  ImportExecutor,
  importOperationsForPlan,
  partialPathFor,
  verifyTargetContainment,
  type ImportPlan,
  type ImportPolicy,
} from "@mediarr/storage";
import type { AudiobookIntentContext } from "./audiobook-intent-admission.js";

export interface AcquiredAudiobookImportDeps {
  db: Db;
  expectedLibraryRoot: string;
  resolveCurrent: (
    transaction: Db,
    resourceRef: string,
    originalPayload?: AudiobookAcquisitionPayload
  ) => Promise<AudiobookIntentContext | null>;
  verifyAudiobookDesiredScope?: (
    transaction: Db,
    payload: AudiobookAcquisitionPayload
  ) => Promise<boolean>;
  authorizeMetadata: AuthorizeAudiobookMetadata;
  authorizeWrite: () => Promise<EffectCapability | null>;
  assertActive: (transaction?: Db) => Promise<void>;
  importPolicy: ImportPolicy;
  probeRunner?: AudioProbeRunner;
  verifyTarget?: (targetPath: string) => Promise<boolean>;
  onImported?: (transaction: Db, grabId: string, planId: string) => Promise<void>;
}
export interface AcquiredAudiobookImportInput {
  grabId: string;
  sourceRoot?: string;
  sourceFiles?: readonly { path: string }[];
}
export interface AcquiredAudiobookImportResult {
  status: "imported" | "review" | "rejected";
  grabId: string;
  planId: string | null;
  representationId: string | null;
  files: string[];
  reason: string | null;
}
export type AcquiredAudiobookImportPreflight =
  | AcquiredAudiobookImportResult
  | {
      status: "ready";
      grabId: string;
      editionId: string;
      planId: string | null;
      requiresSources: boolean;
    };
export class AcquiredAudiobookImportError extends Error {
  constructor(
    message = "Original Audio acquisition authority or recovery evidence changed or is unavailable"
  ) {
    super(message);
    this.name = "AcquiredAudiobookImportError";
  }
}
const invalid = (message?: string) => new AcquiredAudiobookImportError(message);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const absolute = (value: unknown): value is string =>
  typeof value === "string" &&
  path.isAbsolute(value) &&
  !value.includes("\0") &&
  Buffer.byteLength(value) <= 4096;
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
interface Journal {
  id: string;
  rawPlan: string;
  rawFulfillment: string;
  plan: ImportPlan;
  audioFiles: ImportPlan["files"];
  fulfillment: AudiobookFulfillmentPayload;
}
interface State {
  containerTarget?: "m4b";
  intent: AudiobookAcquisitionIntent;
  journal: Journal | null;
  journalCompleted: boolean;
  fulfillmentCompleted: boolean;
  representationId: string | null;
  alreadyImported: boolean;
}
function reader(deps: AcquiredAudiobookImportDeps, grabId: string) {
  let originalPayload: string | undefined,
    journal: Journal | null = null;
  const read = async (trx: Db, fullScope: boolean): Promise<State> => {
    if (typeof deps.assertActive !== "function" || !absolute(deps.expectedLibraryRoot))
      throw invalid();
    await deps.assertActive(trx);
    const intent = await readAudiobookAcquisitionIntent(trx, grabId);
    if (!intent || (originalPayload !== undefined && intent.rawPayload !== originalPayload))
      throw invalid();
    originalPayload ??= intent.rawPayload;
    const original = intent.payload,
      resourceRef = `audiobook-edition:${original.editionId}`;
    const verifyDesiredScope = async () => {
      if (
        original.version === 2 &&
        (await deps.verifyAudiobookDesiredScope?.(trx, original)) !== true
      )
        throw invalid("The desired Audio assignment or writable root authority changed");
    };
    if (original.version === 1 && original.libraryRoot !== deps.expectedLibraryRoot)
      throw invalid("The registered Audio library root changed");
    await verifyDesiredScope();
    const grab = await trx
      .selectFrom("grabs")
      .select("status")
      .where("id", "=", grabId)
      .where("resource_ref", "=", resourceRef)
      .where("status", "in", ["completed", "imported"])
      .executeTakeFirst();
    if (!grab || (grab.status === "imported" && intent.status !== "completed")) throw invalid();
    let expectedMaterial = original.materialBindingSha256;
    let journalCompleted = false,
      fulfillmentCompleted = false,
      representationId: string | null = null;
    if (intent.planId) {
      if (journal && journal.id !== intent.planId) throw invalid();
      if (!journal) {
        const row = await trx
          .selectFrom("import_plans as p")
          .innerJoin("audiobook_import_fulfillments as f", "f.plan_id", "p.id")
          .select([
            sql<
              string | null
            >`case when ${isPostgresDb(trx) ? sql`octet_length(p.plan)` : sql`length(cast(p.plan as blob))`} <= 33554432 then p.plan else null end`.as(
              "plan"
            ),
            sql<
              string | null
            >`case when ${isPostgresDb(trx) ? sql`octet_length(f.payload)` : sql`length(cast(f.payload as blob))`} <= 262144 then f.payload else null end`.as(
              "payload"
            ),
          ])
          .where("p.id", "=", intent.planId)
          .where("f.edition_identity_id", "=", original.editionId)
          .executeTakeFirst();
        if (!row?.plan || !row.payload) throw invalid();
        const plan = JSON.parse(row.plan) as ImportPlan,
          fulfillment = JSON.parse(row.payload) as AudiobookFulfillmentPayload;
        if (
          plan.id !== intent.planId ||
          plan.preserveSource !== true ||
          plan.captureTargetIdentity !== true ||
          !Array.isArray(plan.files) ||
          plan.files.length < 1 ||
          plan.files.length > 4100 ||
          plan.files.some(
            (file) =>
              !absolute(file.sourcePath) || !absolute(file.targetPath) || file.strategy === "move"
          ) ||
          fulfillment.version !== 1 ||
          fulfillment.bindingVersion !== 2 ||
          Object.hasOwn(fulfillment, "purpose") ||
          fulfillment.libraryRoot !== original.libraryRoot ||
          typeof fulfillment.binding !== "string" ||
          hash(fulfillment.binding) !== original.materialBindingSha256 ||
          !Array.isArray(fulfillment.targets) ||
          !Array.isArray(fulfillment.parts) ||
          fulfillment.parts.length > 4096
        )
          throw invalid();
        const audioTargets = new Set(fulfillment.parts.map((part) => part.target));
        const audioFiles = plan.files.filter((file) => audioTargets.has(file.targetPath));
        if (
          !audioTargets.size ||
          audioTargets.size !== fulfillment.parts.length ||
          audioFiles.length !== audioTargets.size
        )
          throw invalid();
        journal = {
          id: intent.planId,
          rawPlan: row.plan,
          rawFulfillment: row.payload,
          plan,
          audioFiles,
          fulfillment,
        };
      }
      const retained = await trx
        .selectFrom("import_plans as p")
        .innerJoin("audiobook_import_fulfillments as f", "f.plan_id", "p.id")
        .select([
          "p.status as planStatus",
          "f.status as fulfillmentStatus",
          "f.representation_id as representationId",
        ])
        .where("p.id", "=", journal.id)
        .where("p.plan", "=", journal.rawPlan)
        .where("f.payload", "=", journal.rawFulfillment)
        .where("f.edition_identity_id", "=", original.editionId)
        .executeTakeFirst();
      if (!retained) throw invalid();
      journalCompleted = retained.planStatus === "completed";
      fulfillmentCompleted = retained.fulfillmentStatus === "completed";
      representationId = retained.representationId;
      if (fulfillmentCompleted) {
        if (!journalCompleted || !representationId) throw invalid();
        // FUF's only permitted V2 binding enrichment is its own null-duration fill.
        const completedBinding = JSON.parse(journal.fulfillment.binding) as {
          edition: { total_duration_seconds: number | null };
        };
        if (
          completedBinding.edition.total_duration_seconds === null &&
          journal.fulfillment.totalDurationSeconds !== null
        ) {
          if (!Number.isFinite(journal.fulfillment.totalDurationSeconds)) throw invalid();
          completedBinding.edition.total_duration_seconds = Math.round(
            journal.fulfillment.totalDurationSeconds
          );
        }
        expectedMaterial = hash(JSON.stringify(completedBinding));
      }
    } else if (journal) throw invalid();
    let containerTarget: "m4b" | undefined;
    if (fullScope) {
      const current = await deps.resolveCurrent(trx, resourceRef, original);
      containerTarget = current?.policy.audioPolicy?.container;
      if (
        !current ||
        current.editionId !== original.editionId ||
        current.qualityProfileId !== original.qualityProfileId ||
        current.materialBindingSha256 !== expectedMaterial ||
        current.libraryRoot !== original.libraryRoot ||
        current.policy.profileId !== original.resolvedProfileId ||
        hash(JSON.stringify(current.policy)) !== original.policySha256 ||
        JSON.stringify(current.policy.audioPolicy?.target) !==
          JSON.stringify(original.audioTarget) ||
        typeof current.monitored !== "boolean" ||
        (!original.manual && !current.monitored)
      )
        throw invalid();
      if (
        original.version === 2 &&
        JSON.stringify(parseAudiobookDesiredAssignmentDescriptor(current.desiredAssignment)) !==
          JSON.stringify(original.desiredAssignment)
      )
        throw invalid();
    }
    await verifyDesiredScope();
    await deps.assertActive(trx);
    return {
      intent,
      journal,
      journalCompleted,
      fulfillmentCompleted,
      representationId,
      alreadyImported: grab.status === "imported",
      ...(containerTarget ? { containerTarget } : {}),
    };
  };
  // FOJ/FUF own RC transactions: do not invent snapshot consistency for their callbacks.
  // Their existing journal/binding locks protect writes; full scope is checked outside the phase.
  const within = async <T>(
    transaction: Db | undefined,
    work: (trx: Db, fullScope: boolean) => Promise<T>
  ) => {
    if (transaction) {
      if (!transaction.isTransaction) throw invalid();
      return work(transaction, await hasConsistentReadIsolation(transaction));
    }
    return consistent(deps.db, (trx) => work(trx, true));
  };
  const check = (transaction?: Db) => within(transaction, read);
  const authorizeMetadata: AuthorizeAudiobookMetadata = (transaction) =>
    within(transaction, async (trx, fullScope) => {
      await read(trx, fullScope);
      const capability = await deps.authorizeMetadata(trx);
      await read(trx, fullScope);
      return capability;
    });
  return { check, authorizeMetadata };
}
const review = (
  grabId: string,
  reason: string,
  planId: string | null = null
): AcquiredAudiobookImportResult => ({
  status: "review",
  grabId,
  planId,
  representationId: null,
  files: [],
  reason,
});

/** SQL-only admission before the caller maps or enumerates any download output. */
export async function preflightAcquiredAudiobookImport(
  deps: AcquiredAudiobookImportDeps,
  input: Pick<AcquiredAudiobookImportInput, "grabId">
): Promise<AcquiredAudiobookImportPreflight> {
  try {
    const guard = reader(deps, input.grabId);
    await requireAudiobookMetadata(guard.authorizeMetadata);
    const state = await guard.check();
    return {
      status: "ready",
      grabId: input.grabId,
      editionId: state.intent.payload.editionId,
      planId: state.intent.planId,
      requiresSources: !state.journalCompleted,
    };
  } catch (error) {
    return review(
      input.grabId,
      error instanceof Error ? error.message : "Audio import preflight refused"
    );
  }
}

/** Exact retained child only: reuse FOJ/FUF and never infer authority or create a replacement plan. */
export async function importAcquiredAudiobook(
  deps: AcquiredAudiobookImportDeps,
  input: AcquiredAudiobookImportInput
): Promise<AcquiredAudiobookImportResult> {
  let planId: string | null = null;
  try {
    if (deps.db.isTransaction)
      throw invalid("Audio import cannot hold a caller transaction over byte work");
    const guard = reader(deps, input.grabId);
    await requireAudiobookMetadata(guard.authorizeMetadata);
    let state = await guard.check();
    planId = state.intent.planId;
    if (state.alreadyImported && state.intent.status === "completed")
      return {
        status: "imported",
        grabId: input.grabId,
        planId,
        representationId: state.representationId,
        files: [],
        reason: null,
      };
    const editionId = state.intent.payload.editionId,
      libraryRoot = state.intent.payload.libraryRoot;
    const sources = input.sourceFiles?.map((source) => ({ path: source.path }));
    let checkRoot = async (_source?: string) => {};
    if (!state.journalCompleted) {
      if (
        !absolute(input.sourceRoot) ||
        (!state.journal && (!sources?.length || sources.length > 4096))
      )
        throw invalid(
          "A current mapped download root and original sources are required while byte work remains"
        );
      const sourceRoot = input.sourceRoot,
        canonicalRoot = await realpath(sourceRoot),
        identity = await lstat(canonicalRoot, { bigint: true });
      if (!identity.isDirectory()) throw invalid();
      checkRoot = async (source) => {
        const currentRoot = await realpath(sourceRoot),
          current = await lstat(currentRoot, { bigint: true });
        if (
          currentRoot !== canonicalRoot ||
          !current.isDirectory() ||
          current.dev !== identity.dev ||
          current.ino !== identity.ino ||
          (source && !(await containExistingPath(canonicalRoot, source)))
        )
          throw invalid("Admitted Audio download root or source containment changed");
      };
      const originalSources = state.journal
        ? state.journal.audioFiles.map((file) => file.sourcePath)
        : sources!.map((source) => source.path);
      if (
        !originalSources.length ||
        originalSources.some((source) => !absolute(source)) ||
        new Set(originalSources).size !== originalSources.length
      )
        throw invalid();
      if (
        state.journal &&
        sources &&
        JSON.stringify(sources.map((source) => source.path).sort()) !==
          JSON.stringify([...originalSources].sort())
      )
        throw invalid("Mapped sources differ from the original Audio journal");
      for (const source of originalSources) await checkRoot(source);
    }
    const assertActive = async (transaction?: Db) => {
      await guard.check(transaction);
      if (!transaction) await checkRoot();
    };
    const authorizeWrite = async () => {
      await requireAudiobookMetadata(guard.authorizeMetadata);
      await assertActive();
      const capability = await deps.authorizeWrite();
      await requireAudiobookMetadata(guard.authorizeMetadata);
      await assertActive();
      return capability;
    };
    if (!state.journal) {
      const result = await new AudiobookImport(deps.db, {
        importPolicy: deps.importPolicy,
        libraryRoot,
        ...(input.sourceRoot ? { sourceRoot: input.sourceRoot } : {}),
        preserveSource: true,
        audioTarget: state.intent.payload.audioTarget,
        ...(state.containerTarget ? { containerTarget: state.containerTarget } : {}),
        authorizeMutate: guard.authorizeMetadata,
        authorizeWrite,
        assertActive,
        ...(deps.probeRunner ? { probeRunner: deps.probeRunner } : {}),
        ...(deps.verifyTarget ? { verifyTarget: deps.verifyTarget } : {}),
        onPlanCreated: async (trx, originalPlanId) => {
          await assertActive(trx);
          await linkAudiobookAcquisitionPlan(
            trx,
            input.grabId,
            originalPlanId,
            guard.authorizeMetadata
          );
          await assertActive(trx);
        },
      }).importRepresentation(editionId, {
        sourceFiles: sources!,
        // Ledger #286: a wish lands beside the current copy as a non-default representation.
        ...(state.intent.payload.representationWish
          ? { alternate: { label: state.intent.payload.representationWish.label } }
          : {}),
      });
      state = await guard.check();
      planId = state.intent.planId;
      if (result.status !== "imported")
        return {
          ...review(input.grabId, result.reason ?? "Audio import requires review", planId),
          status: result.status,
        };
    } else if (!state.journalCompleted) {
      const journal = state.journal;
      // Validate the exact original operation recipe once before resuming it, not a second engine.
      const expected = importOperationsForPlan(journal.plan);
      const operations = await deps.db
        .selectFrom("file_operations")
        .select([
          "step_index",
          "kind",
          sql<
            string | null
          >`case when ${isPostgresDb(deps.db) ? sql`octet_length(source_path)` : sql`length(cast(source_path as blob))`} <= 4096 then source_path else null end`.as(
            "source_path"
          ),
          sql<
            string | null
          >`case when ${isPostgresDb(deps.db) ? sql`octet_length(target_path)` : sql`length(cast(target_path as blob))`} <= 4096 then target_path else null end`.as(
            "target_path"
          ),
          sql<
            string | null
          >`case when ${isPostgresDb(deps.db) ? sql`octet_length(expected)` : sql`length(cast(expected as blob))`} <= 8192 then expected else null end`.as(
            "expected"
          ),
        ])
        .where("plan_id", "=", journal.id)
        .orderBy("step_index")
        .limit(expected.length + 1)
        .execute();
      if (
        operations.length !== expected.length ||
        operations.some((operation, index) => {
          const original = expected[index]!;
          if (!operation.expected) return true;
          const values = JSON.parse(operation.expected) as Record<string, unknown>;
          delete values.targetReceipt;
          return (
            operation.step_index !== original.step_index ||
            operation.kind !== original.kind ||
            operation.source_path !== original.source_path ||
            operation.target_path !== original.target_path ||
            JSON.stringify(values) !== original.expected
          );
        })
      )
        throw invalid("Original Audio journal operations changed");
      const sourceAtTarget = new Map(
        journal.audioFiles.flatMap(
          (file) =>
            [
              [path.resolve(file.targetPath), file.sourcePath],
              [path.resolve(partialPathFor(file.targetPath)), file.sourcePath],
            ] as [string, string][]
        )
      );
      const report = await new ImportExecutor(deps.db, {
        authorizeWrite,
        guardJournalWrite: (trx) => assertActive(trx),
        verifyTarget: async (target) => {
          await assertActive();
          await checkRoot(sourceAtTarget.get(path.resolve(target)));
          const applicable = journal.fulfillment.targets.filter(
            (witness) =>
              path.resolve(witness.targetPath) === path.resolve(target) ||
              path.resolve(partialPathFor(witness.targetPath)) === path.resolve(target) ||
              path.dirname(path.resolve(witness.targetPath)) === path.resolve(target)
          );
          const allowed =
            applicable.length > 0 &&
            (await Promise.all(applicable.map(verifyTargetContainment))).every(Boolean) &&
            (!deps.verifyTarget || (await deps.verifyTarget(target)));
          await assertActive();
          await checkRoot(sourceAtTarget.get(path.resolve(target)));
          return allowed;
        },
      }).execute(journal.id);
      if (report.status !== "completed")
        return review(
          input.grabId,
          report.reason ?? "Original Audio journal requires review",
          journal.id
        );
      state = await guard.check();
    }
    if (!state.fulfillmentCompleted) {
      await fulfillAudiobookImport(
        deps.db,
        state.intent.planId!,
        editionId,
        libraryRoot,
        guard.authorizeMetadata
      );
      state = await guard.check();
    }
    if (!state.journalCompleted || !state.fulfillmentCompleted || !state.representationId)
      throw invalid();
    const representationId = state.representationId;
    const transaction = deps.db.transaction();
    await (
      isPostgresDb(deps.db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(async (trx) => {
      await lockBookIsbnWrite(trx);
      await lockAudiobookImportParents(trx, editionId);
      await requireAudiobookMetadata(guard.authorizeMetadata, trx);
      await completeAudiobookAcquisitionIntent(
        trx,
        input.grabId,
        representationId,
        guard.authorizeMetadata
      );
      const updated = await trx
        .updateTable("grabs")
        .set({
          status: "imported",
          completed_at: nowIso(),
          import_plan_id: state.intent.planId!,
          failure_reason: null,
        })
        .where("id", "=", input.grabId)
        .where("resource_ref", "=", `audiobook-edition:${editionId}`)
        .where("status", "in", ["completed", "imported"])
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) !== 1) throw invalid();
      await recordPostImportSource(
        trx,
        input.grabId,
        state.intent.planId!,
        state.journal!.fulfillment.parts.map((part) => part.target)
      );
      await deps.onImported?.(trx, input.grabId, state.intent.planId!);
      await requireAudiobookMetadata(guard.authorizeMetadata, trx);
    });
    return {
      status: "imported",
      grabId: input.grabId,
      planId: state.intent.planId,
      representationId,
      files: state.journal!.fulfillment.parts.map((part) => part.target),
      reason: null,
    };
  } catch (error) {
    try {
      planId = (await readAudiobookAcquisitionIntent(deps.db, input.grabId))?.planId ?? null;
    } catch {
      /* Corrupt evidence remains review-only. */
    }
    return review(
      input.grabId,
      error instanceof Error ? error.message : "Audio import refused",
      planId
    );
  }
}

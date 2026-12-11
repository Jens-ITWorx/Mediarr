import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { EffectCapability } from "@mediarr/effects";
import path from "node:path";
import { nowIso, type Db } from "@mediarr/database";
import {
  AudiobookQualityPolicySchema,
  audioRenditionObservation,
  type AudiobookQualityPolicy,
} from "@mediarr/contracts";
import { NamingEngine } from "@mediarr/naming";
import {
  ImportExecutor,
  planImport,
  captureTargetContainment,
  sourceContentSnapshot,
  verifyTargetContainment,
  readBoundedImportJournal,
  type ImportPlan,
  type ImportPolicy,
  type Recycler,
} from "@mediarr/storage";
import { generateM4B, type FfmpegRunner } from "./m4b.js";
import type { AudioProbeRunner } from "./probe.js";
import {
  lockAudiobookImportParents,
  requireAudiobookMetadata,
  type AuthorizeAudiobookMetadata,
} from "./fulfillment.js";
import { boundedCell, readGenerationAuthority } from "./generation-authority.js";
import {
  checkGeneratedSourceBudget,
  fulfillGeneratedAudiobook,
  serializeGeneratedFulfillment,
  parseGeneratedFulfillment,
  assertGeneratedAudiobookCompletion,
  MAX_GENERATED_FULFILLMENT_BYTES,
  type GeneratedAudiobookCompletion,
  type GeneratedSource,
  type GeneratedAudiobookPayload,
} from "./generated-fulfillment.js";
import { generationDigest } from "./generation-authority.js";
import {
  TransformSourceAuthority,
  TransformSourceConflict,
  type TransformSource,
} from "./transform-source-authority.js";

class TransformAuthorityChanged extends Error {
  constructor() {
    super("Audiobook metadata or execution authority changed; review before retrying.");
  }
}

const transformMetadata = readGenerationAuthority;
const metadataRevision = (value: Awaited<ReturnType<typeof transformMetadata>>) => value.revision;

function retainedSourceRevision(authority: TransformSourceAuthority): string {
  return generationDigest({
    binding: authority.original,
    sources: authority.sources.map((source) => ({
      partId: source.part.id,
      fileAssetId: source.part.fileAssetId,
      path: source.part.asset.path,
      snapshot: source.snapshot,
      containment: source.containment,
    })),
  });
}

/** Full-byte review outside SQL writer transactions; this grants no generation or deletion rights. */
export async function captureAudiobookRetainedSourceReview(
  db: Db,
  editionId: string,
  representationId: string,
  sourceLibraryRoot: string,
  assertCurrent: (transaction?: Db) => Promise<void>,
  signal?: AbortSignal
) {
  const authority = await TransformSourceAuthority.capture(
    db,
    editionId,
    representationId,
    sourceLibraryRoot,
    false,
    assertCurrent,
    signal
  );
  return Object.freeze({
    revision: retainedSourceRevision(authority),
    assertCurrent: (transaction: Db) => authority.assertCurrent(transaction),
  });
}

class ExistingGeneratedContinuation extends Error {
  constructor(readonly result: M4bTransformResult) {
    super("An admitted generated M4B continuation already exists.");
  }
}

/** Discovery is not adoption: only an explicitly admitted generated profile can supply a review ID. */
export async function readAudiobookGeneratedContinuation(
  db: Db,
  editionId: string,
  sourceRepresentationId: string,
  libraryRoot: string,
  excludePlanId?: string
): Promise<M4bTransformResult | null> {
  let cursor: string | undefined,
    bytes = 0;
  for (let count = 0; count <= 32; count++) {
    let query = db
      .selectFrom("audiobook_import_fulfillments")
      .select([
        boundedCell(db, "plan_id", 36).as("id"),
        boundedCell(db, "payload", MAX_GENERATED_FULFILLMENT_BYTES).as("payload"),
        boundedCell(db, "representation_id", 36).as("representationId"),
        boundedCell(db, "status", 32).as("status"),
      ])
      .where("edition_identity_id", "=", editionId)
      .orderBy("plan_id")
      .limit(1);
    if (excludePlanId !== undefined) query = query.where("plan_id", "!=", excludePlanId);
    if (cursor !== undefined) query = query.where("plan_id", ">", cursor);
    const row = await query.executeTakeFirst();
    if (!row) return null;
    if (
      count === 32 ||
      !row.id ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(row.id) ||
      !row.payload ||
      !["pending", "completed"].includes(row.status ?? "") ||
      (bytes += Buffer.byteLength(row.payload)) > 1_048_576
    )
      throw new TransformAuthorityChanged();
    let value: unknown;
    try {
      value = JSON.parse(row.payload);
    } catch {
      throw new TransformAuthorityChanged();
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new TransformAuthorityChanged();
    if (Object.hasOwn(value, "purpose")) {
      const p = parseGeneratedFulfillment(row.payload);
      if (p.generation.sourceRepresentationId === sourceRepresentationId) {
        if (path.resolve(p.libraryRoot) !== path.resolve(libraryRoot))
          throw new TransformAuthorityChanged();
        const proof = await readBoundedImportJournal(db, row.id);
        const plan = JSON.parse(proof.journal.plan) as ImportPlan;
        if (
          plan.id !== row.id ||
          generationDigest(plan) !== p.generation.planDigest ||
          plan.files.length !== 1 ||
          plan.files[0]!.targetPath !== p.parts[0]!.target ||
          plan.files[0]!.sourceContentSha256 !== p.generation.provenance.outputChecksum
        )
          throw new TransformAuthorityChanged();
        return {
          status: "review",
          fulfillmentPlanId: row.id,
          representationId:
            row.status === "completed" &&
            row.representationId &&
            /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
              row.representationId
            )
              ? row.representationId
              : null,
          file: p.parts[0]!.target,
          provenance: null,
          reason:
            "An admitted generated M4B journal already exists. Review its recorded metadata and source state; no generation or source recycling was repeated.",
        };
      }
    } else {
      const original = value as Record<string, unknown>;
      if (
        Object.hasOwn(original, "generation") ||
        original.version !== 1 ||
        (Object.hasOwn(original, "bindingVersion") && original.bindingVersion !== 2) ||
        typeof original.binding !== "string" ||
        !original.binding.trim() ||
        !Array.isArray(original.parts) ||
        !original.parts.length ||
        !Array.isArray(original.targets) ||
        !original.targets.length
      )
        throw new TransformAuthorityChanged();
    }
    cursor = row.id;
  }
  throw new TransformAuthorityChanged();
}

/**
 * Optional multi-file → single-M4B transformation. Ordering is strict: generate + validate in
 * staging → journaled commit of the new representation → ONLY THEN (by explicit policy) recycle the
 * sources. Originals are never destroyed before the generated representation verifies, and the
 * multi-file representation is left intact unless recycling is explicitly requested — so an upgrade
 * never destroys another valid representation.
 */
export interface M4bTransformResult {
  status: "generated" | "validation-failed" | "rejected" | "review";
  representationId: string | null;
  file: string | null;
  provenance: unknown;
  reason: string | null;
  fulfillmentPlanId?: string;
  /** FS↔DB truth (R3): source files that could NOT be recycled — the source representation was kept. */
  reconciliationRequired?: { path: string; reason: string }[];
}

export class AudiobookTransform {
  constructor(
    private readonly db: Db,
    private readonly opts: {
      importPolicy: ImportPolicy;
      libraryRoot: string;
      /** Retained sources may remain in the configured namespace outside a selected target subroot. */
      sourceLibraryRoot?: string;
      audioPolicy?: AudiobookQualityPolicy;
      ffmpeg: FfmpegRunner;
      namingEngine?: NamingEngine;
      probeRunner?: AudioProbeRunner;
      recycleBin?: Recycler;
      authorizeWrite?: () => Promise<EffectCapability | null>;
      authorizeMutate?: AuthorizeAudiobookMetadata;
    }
  ) {}

  async toM4B(
    editionIdentityId: string,
    sourceRepresentationId: string,
    input: {
      recycleSources?: boolean;
      bitrate?: string;
      asin?: string | null;
      coverPath?: string | null;
      signal?: AbortSignal;
      assertActive?: (transaction?: Db) => Promise<void>;
      expectedSourceRevision?: string;
    } = {}
  ): Promise<M4bTransformResult> {
    const policy =
      this.opts.audioPolicy === undefined
        ? null
        : AudiobookQualityPolicySchema.safeParse(this.opts.audioPolicy);
    if (
      policy &&
      (!policy.success ||
        audioRenditionObservation(policy.data.target, ["aac"]).status !== "matches")
    )
      return fail("Desired Audio generation requires an AAC-compatible technical target.");
    if (
      input.expectedSourceRevision !== undefined &&
      (!/^[a-f0-9]{64}$/.test(input.expectedSourceRevision) || input.recycleSources === true)
    )
      return fail("A retained-source review cannot authorize source recycling.");
    if (
      this.opts.sourceLibraryRoot !== undefined &&
      (!path.isAbsolute(this.opts.sourceLibraryRoot) ||
        Buffer.byteLength(this.opts.sourceLibraryRoot) > 4096 ||
        this.opts.sourceLibraryRoot.includes("\0") ||
        input.recycleSources === true)
    )
      return fail("An alternate source namespace is valid only for retained, contained originals.");
    if (this.db.isTransaction)
      return fail("Audiobook transformation requires short database transactions.");
    let interrupted = false;
    const authorizeMutate: AuthorizeAudiobookMetadata =
      this.opts.authorizeMutate ?? (async () => null);
    const assertExecution = async (trx?: Db) => {
      if (interrupted) throw new TransformAuthorityChanged();
      try {
        input.signal?.throwIfAborted();
        await input.assertActive?.(trx);
        await requireAudiobookMetadata(authorizeMutate, trx);
        await input.assertActive?.(trx);
        input.signal?.throwIfAborted();
      } catch {
        interrupted = true;
        throw new TransformAuthorityChanged();
      }
    };
    let captured: Awaited<ReturnType<typeof transformMetadata>>;
    try {
      captured = await this.db.transaction().execute(async (trx) => {
        await assertExecution(trx);
        await lockAudiobookImportParents(trx, editionIdentityId);
        const first = await transformMetadata(trx, editionIdentityId);
        const existing = await readAudiobookGeneratedContinuation(
          trx,
          editionIdentityId,
          sourceRepresentationId,
          this.opts.libraryRoot
        );
        if (existing) throw new ExistingGeneratedContinuation(existing);
        await assertExecution(trx);
        const finalExisting = await readAudiobookGeneratedContinuation(
          trx,
          editionIdentityId,
          sourceRepresentationId,
          this.opts.libraryRoot
        );
        if (finalExisting) throw new ExistingGeneratedContinuation(finalExisting);
        if (
          metadataRevision(await transformMetadata(trx, editionIdentityId)) !==
          metadataRevision(first)
        )
          throw new TransformAuthorityChanged();
        return first;
      });
    } catch (error) {
      if (error instanceof ExistingGeneratedContinuation) return error.result;
      return fail(new TransformAuthorityChanged().message);
    }
    let sources: TransformSourceAuthority | undefined;
    let completion: GeneratedAudiobookCompletion | undefined;
    const assertCurrent = async (
      connection?: Db,
      sourceRemoved = false,
      onlySource?: TransformSource
    ) => {
      const check = async (trx: Db) => {
        await assertExecution(trx);
        await lockAudiobookImportParents(trx, editionIdentityId);
        const compare = async () => {
          if (
            metadataRevision(await transformMetadata(trx, editionIdentityId)) !==
            metadataRevision(captured)
          )
            throw new TransformAuthorityChanged();
          try {
            if (onlySource) await sources?.assertSource(trx, onlySource);
            else await sources?.assertCurrent(trx, sourceRemoved);
            if (completion) await assertGeneratedAudiobookCompletion(trx, completion);
          } catch {
            throw new TransformSourceConflict();
          }
        };
        await compare();
        await assertExecution(trx);
        await compare();
      };
      try {
        if (connection?.isTransaction) await check(connection);
        else await this.db.transaction().execute(check);
      } catch (error) {
        interrupted = true;
        if (error instanceof TransformSourceConflict) throw error;
        throw new TransformAuthorityChanged();
      }
    };
    const { edition, work, author, narrators, chapters } = captured;
    try {
      sources = await TransformSourceAuthority.capture(
        this.db,
        editionIdentityId,
        sourceRepresentationId,
        this.opts.sourceLibraryRoot ?? this.opts.libraryRoot,
        input.recycleSources === true,
        assertCurrent,
        input.signal
      );
    } catch (error) {
      return fail(
        error instanceof TransformSourceConflict
          ? error.message
          : new TransformSourceConflict().message
      );
    }
    const sourceAuthority = sources;
    if (
      input.expectedSourceRevision !== undefined &&
      retainedSourceRevision(sourceAuthority) !== input.expectedSourceRevision
    )
      return fail(new TransformSourceConflict().message);
    const sourceRep = sourceAuthority.original.representation;
    const sourceFiles = sourceAuthority.sources.map((source) => source.part.asset.path);
    const generatedSources: GeneratedSource[] = sourceAuthority.sources.map((source) => ({
      partId: source.part.id,
      fileAssetId: source.part.fileAssetId,
      path: source.part.asset.path,
      reviewed: source.reviewed,
    }));
    try {
      checkGeneratedSourceBudget(generatedSources);
    } catch {
      return fail("Generated source evidence exceeds its safe limit; originals retained.");
    }
    const assertSourceBytes = async (onlySource?: TransformSource) => {
      try {
        await sourceAuthority.assertBytes(onlySource);
      } catch {
        throw new TransformSourceConflict();
      }
    };

    const stagingParent = await realpath(tmpdir());
    const stagingDir = await mkdtemp(path.join(stagingParent, "mediarr-m4b-"));
    let admittedPlanId: string | undefined;
    let admittedTarget: string | undefined;
    let registeredRepresentationId: string | null = null;
    try {
      await assertCurrent();
      await assertSourceBytes();
      await assertCurrent();
      const outputStaged = path.join(stagingDir, "output.m4b");
      const gen = await generateM4B({
        sourceFiles,
        sourceRepresentationId,
        outputPath: outputStaged,
        stagingDir,
        chapters,
        tags: {
          title: work.title,
          artist: author.name,
          album: work.title,
          album_artist: author.name,
          composer: narrators.join(", "),
          date: work.first_published_year != null ? String(work.first_published_year) : null,
        },
        ...(input.coverPath ? { coverPath: input.coverPath } : {}),
        ...(sourceRep.duration != null ? { expectedDurationSeconds: sourceRep.duration } : {}),
        chapterSource: chapters[0]?.source ?? "derived",
        ffmpeg: this.opts.ffmpeg,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(this.opts.probeRunner ? { probeRunner: this.opts.probeRunner } : {}),
        ...(input.bitrate ? { bitrate: input.bitrate } : {}),
      });
      await assertCurrent();
      await assertSourceBytes();
      await assertCurrent();
      if (gen.status !== "generated" || !gen.outputPath) {
        // sources are UNTOUCHED — validation failed before any commit or recycle
        return {
          status: "validation-failed",
          representationId: null,
          file: null,
          provenance: gen.provenance,
          reason: gen.reason,
        };
      }

      if (policy?.success) {
        const observed = await lstat(gen.outputPath);
        const bounds = policy.data.sizeBytes;
        if (
          !observed.isFile() ||
          audioRenditionObservation(
            policy.data.target,
            gen.probe?.audioStreams.map((stream) => stream.codec) ?? []
          ).status !== "matches" ||
          (bounds?.min !== undefined && observed.size < bounds.min) ||
          (bounds?.max !== undefined && observed.size > bounds.max)
        ) {
          return {
            status: "validation-failed",
            representationId: null,
            file: null,
            provenance: gen.provenance,
            reason:
              "Generated M4B does not satisfy the desired Audio target or size bounds; originals retained.",
          };
        }
      }

      // commit: journaled placement of the validated M4B (single file)
      const naming = this.opts.namingEngine ?? new NamingEngine();
      const target = path.resolve(
        naming
          .audiobook({
            author: author.name,
            title: work.title,
            subtitle: edition.subtitle,
            series: work.series_name,
            seriesPosition: work.series_position,
            narrator: narrators.length ? narrators.join(", ") : null,
            year: work.first_published_year,
            language: edition.language,
            isbn: edition.isbn,
            asin: input.asin ?? null,
            part: null,
            disc: null,
            extension: ".m4b",
          })
          .fullPath(this.opts.libraryRoot)
      );
      const staged = await sourceContentSnapshot(gen.outputPath);
      if (staged.sha256 !== gen.provenance.outputChecksum) throw new TransformAuthorityChanged();
      const plan = await planImport({
        authorizeProbe: async () => (await this.opts.authorizeWrite?.()) ?? null,
        files: [
          {
            sourcePath: gen.outputPath,
            targetPath: target,
            role: "media",
            sourceContentSha256: staged.sha256,
          },
        ],
        policy: this.opts.importPolicy,
        preserveSource: false,
      });
      plan.captureTargetIdentity = true;
      const containment = await captureTargetContainment(this.opts.libraryRoot, target);
      const payload: GeneratedAudiobookPayload = {
        version: 1,
        purpose: "generated-m4b",
        bindingVersion: 2,
        durationStorageVersion: 1,
        binding: captured.binding,
        libraryRoot: path.resolve(this.opts.libraryRoot),
        targets: [containment],
        parts: [
          {
            target,
            disc: 1,
            part: 1,
            title: work.title,
            durationSeconds: gen.probe?.durationSeconds ?? null,
          },
        ],
        chapters: [],
        kind: "single-file",
        container: gen.probe?.container ?? "mp4-aac",
        quality: sourceRep.quality,
        isDefault: false,
        totalDurationSeconds: gen.probe?.durationSeconds ?? null,
        generation: {
          authorityRevision: captured.revision,
          sourceRepresentationId,
          sourcePolicy: input.recycleSources ? "recycle" : "retain",
          sources: generatedSources,
          provenance: gen.provenance!,
          planDigest: generationDigest(plan),
        },
      };
      const serialized = serializeGeneratedFulfillment(payload);
      const executor = new ImportExecutor(this.db, {
        ...(input.signal ? { signal: input.signal } : {}),
        guardJournalWrite: async (trx) => {
          await assertCurrent(trx);
        },
        authorizeWrite: async () => {
          await assertCurrent();
          const capability = (await this.opts.authorizeWrite?.()) ?? null;
          await assertCurrent();
          return capability;
        },
        verifyTarget: async () => {
          await assertCurrent();
          return verifyTargetContainment(containment);
        },
      });
      await executor.createPlan(plan, async (trx) => {
        await assertCurrent(trx);
        const existing = await readAudiobookGeneratedContinuation(
          trx,
          editionIdentityId,
          sourceRepresentationId,
          this.opts.libraryRoot
        );
        if (existing) throw new ExistingGeneratedContinuation(existing);
        await trx
          .insertInto("audiobook_import_fulfillments")
          .values({
            plan_id: plan.id,
            edition_identity_id: editionIdentityId,
            payload: serialized,
            status: "pending",
            representation_id: null,
            created_at: nowIso(),
            completed_at: null,
          })
          .execute();
        await assertCurrent(trx);
        const finalExisting = await readAudiobookGeneratedContinuation(
          trx,
          editionIdentityId,
          sourceRepresentationId,
          this.opts.libraryRoot,
          plan.id
        );
        if (finalExisting) throw new ExistingGeneratedContinuation(finalExisting);
        const intent = await trx
          .selectFrom("audiobook_import_fulfillments")
          .select(["payload", "status"])
          .where("plan_id", "=", plan.id)
          .executeTakeFirst();
        if (intent?.payload !== serialized || intent.status !== "pending")
          throw new TransformAuthorityChanged();
      });
      admittedPlanId = plan.id;
      admittedTarget = target;
      const report = await executor.execute(plan.id);
      if (report.status !== "completed")
        return {
          status: "review",
          representationId: null,
          file: target,
          provenance: gen.provenance,
          reason: "journaled import of generated M4B failed",
          fulfillmentPlanId: plan.id,
        };
      await assertCurrent();
      await assertSourceBytes();
      await assertCurrent();
      const fulfilled = await fulfillGeneratedAudiobook(
        this.db,
        plan.id,
        editionIdentityId,
        this.opts.libraryRoot,
        async (trx) => {
          await assertCurrent(trx);
          const capability = await authorizeMutate(trx);
          await assertCurrent(trx);
          return capability;
        },
        (proof) => {
          completion = proof;
        }
      );
      const repId = fulfilled.representationId;
      registeredRepresentationId = repId;

      // recycle sources ONLY now, by explicit policy, after the generated representation is committed.
      // FS↔DB truth (R3): the source representation is deleted ONLY if EVERY source file was actually
      // recycled. A swallowed recycle failure would orphan a source file on disk while the DB dropped
      // its representation. On any failure we keep the source representation so the files stay tracked.
      const reconciliationRequired: { path: string; reason: string }[] = [];
      let retirementUnconfirmed = false;
      if (input.recycleSources && this.opts.recycleBin) {
        for (const [index, source] of sourceAuthority.sources.entries()) {
          const f = source.part.asset.path;
          const assertThisSource = () => assertCurrent(undefined, false, source);
          try {
            await assertThisSource();
            if (!this.opts.recycleBin.recycleFileReviewedFenced)
              throw new Error(
                "Recycler cannot preserve the original source proof; original retained for review."
              );
            const receipt = await this.opts.recycleBin.recycleFileReviewedFenced(
              f,
              `superseded by generated M4B for edition ${editionIdentityId}`,
              source.reviewed,
              async () => {
                await assertThisSource();
                await assertSourceBytes(source);
                await assertThisSource();
              }
            );
            await sourceAuthority.recordRecycled(source, receipt);
            await assertThisSource();
          } catch (err) {
            reconciliationRequired.push({
              path: f,
              reason:
                err instanceof TransformSourceConflict
                  ? err.message
                  : interrupted
                    ? new TransformAuthorityChanged().message
                    : "Source could not be recycled with its original proof; review the retained representations.",
            });
            reconciliationRequired.push(
              ...sourceAuthority.sources.slice(index + 1).map((remaining) => ({
                path: remaining.part.asset.path,
                reason:
                  "Source retained because an earlier source could not be recycled with its original proof.",
              }))
            );
            break;
          }
        }
        if (reconciliationRequired.length === 0) {
          try {
            await assertCurrent();
            await assertSourceBytes();
            await assertCurrent();
            await this.db.transaction().execute(async (trx) => {
              await assertCurrent(trx);
              const deleted = await trx
                .deleteFrom("audiobook_representations")
                .where("id", "=", sourceRepresentationId)
                .where("edition_identity_id", "=", editionIdentityId)
                .executeTakeFirst();
              if (Number(deleted.numDeletedRows) !== 1) throw new TransformSourceConflict();
              await assertCurrent(trx, true);
            });
          } catch {
            retirementUnconfirmed = true;
            reconciliationRequired.push(
              ...sourceFiles.map((file) => ({
                path: file,
                reason:
                  "Source files have already been recycled; source representation retirement could not be confirmed. Review the recorded recycle receipts before retrying.",
              }))
            );
          }
        }
      }

      return {
        status: "generated",
        representationId: repId,
        file: target,
        provenance: gen.provenance,
        reason: retirementUnconfirmed
          ? "M4B generated and source files recycled; source representation retirement requires reconciliation."
          : reconciliationRequired.length
            ? `M4B generated; ${reconciliationRequired.length} source file(s) require recycling reconciliation.`
            : null,
        fulfillmentPlanId: plan.id,
        ...(reconciliationRequired.length ? { reconciliationRequired } : {}),
      };
    } catch (error) {
      if (error instanceof ExistingGeneratedContinuation) return error.result;
      if (admittedPlanId)
        return {
          status: "review",
          representationId: registeredRepresentationId,
          file: admittedTarget ?? null,
          provenance: null,
          fulfillmentPlanId: admittedPlanId,
          reason:
            "Generated M4B journal retained; review this import before recovering metadata. Originals were not recycled.",
        };
      if (error instanceof TransformSourceConflict) return fail(error.message);
      if (error instanceof TransformAuthorityChanged || interrupted)
        return fail(new TransformAuthorityChanged().message);
      throw error;
    } finally {
      // Cleanup remains best-effort, but never follows a substituted staging directory.
      await (async () => {
        if (
          !path.isAbsolute(stagingDir) ||
          path.dirname(stagingDir) !== stagingParent ||
          !path.basename(stagingDir).startsWith("mediarr-m4b-")
        )
          return;
        const info = await lstat(stagingDir);
        if (
          !info.isDirectory() ||
          info.isSymbolicLink() ||
          (await realpath(stagingDir)) !== stagingDir
        )
          return;
        await rm(stagingDir, { recursive: true, force: true });
      })().catch(() => undefined);
    }
  }
}

function fail(reason: string): M4bTransformResult {
  return { status: "rejected", representationId: null, file: null, provenance: null, reason };
}

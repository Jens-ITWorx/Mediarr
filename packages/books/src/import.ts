import path from "node:path";
import { lockBookIsbnWrite, type Db } from "@mediarr/database";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { BookRepository, BookIsbnAdmissionError, checkBookIsbnAvailability } from "@mediarr/domain";
import type { NamingEngine } from "@mediarr/naming";
import {
  ImportExecutor,
  planImport,
  reconcileImportedFiles,
  ReviewedSourceChangedError,
  captureTargetContainment,
  verifyTargetContainment,
  WorkbenchPathError,
  sourceContentSnapshot,
  withPresentFileBinding,
  type ImportPolicy,
} from "@mediarr/storage";
import { identifyBook, type BookTruth } from "./identify.js";
import { matchBook, type BookCandidate } from "./matcher.js";
import { lookupBookIdentity } from "./identity-lookup.js";
import { detectBookConflicts, type BookConflict } from "./conflicts.js";
import {
  applyBookSeriesNamingContext, assertBookSeriesNamingContext, bookSeriesNamingRevision,
  readBookSeriesNamingContext, type BookSeriesNamingContext, type BookSeriesNamingLookup,
} from "./series-naming.js";
import { extractEpubCover, writeCover, type CoverEvidence } from "./cover.js";
import {
  readBookImportTemplates,
  assertBookImportTemplates,
  bookImportPath,
  BookImportNamingError,
  type BookImportTemplates,
} from "./import-naming.js";
import {
  admitBookImport, captureBookImportPayload, fulfillBookImport, recordBookMaterializedRoot,
  verifyBookImportTarget, BookFulfillmentConflict, BookImportBindingConflict,
  type AuthorizeBookFulfillment, type BookImportPayload,
} from "./fulfillment.js";
import {
  BookMetadataService,
  fileEvidence,
  filenameEvidence,
  providerEvidence,
  type BookMetadataReconciliation,
  type FieldEvidence,
} from "./metadata.js";

/**
 * Book import (§33) — COMPOSES the existing engines rather than adding a second mover: identification
 * (Media Truth for documents) → the shared naming engine → `planImport` + `ImportExecutor` (journaled,
 * crash-safe) → `file_asset` reconciliation → the format asset attached to a canonical edition.
 *
 * A file whose container is unidentifiable, or whose bytes contradict its extension, fails CLOSED.
 * Placing a mystery file into an author's folder under a confident name is worse than not importing.
 */

export type BookImportStatus = "imported" | "rejected" | "failed";

export interface BookImportResult {
  importPlanId?: string;
  status: BookImportStatus;
  reason: string | null;
  targetPath: string | null;
  fileAssetId: string | null;
  truth: BookTruth | null;
  candidate: BookCandidate | null;
  /** Typed immutable-review conflict propagated from planning/journal fences. */
  sourceChanged?: boolean;
  /** Immutable reviewed configuration changed; this does not imply a source-byte change. */
  reviewChanged?: boolean;
  /** Blocking current pinned-Edition evidence; no guessed attachment is performed. */
  conflicts?: BookConflict[];
  /** reconciled metadata + its provenance, when an identity was resolved */
  metadata?: BookMetadataReconciliation | null;
  /** where the cover came from, or why there is none */
  cover?: { path: string | null; evidence: CoverEvidence } | null;
}

export interface BookImportOptions {
  libraryRoot: string;
  importPolicy: ImportPolicy;
  preserveSource: boolean;
  authorizeWrite?: () => Promise<EffectCapability | null>;
  /** Pinned attachment and recovery use a current, transaction-bound metadata capability. */
  authorizeMetadata?: AuthorizeBookFulfillment;
  naming?: NamingEngine;
  /**
   * Minimum confidence required to import automatically. Below this the file is REJECTED for operator
   * review (the Workbench) rather than guessed into the library.
   */
  minConfidence?: number;
  /**
   * Metadata a PROVIDER already resolved for this work. Supplied by the caller because provider
   * fetching is governed centrally (budgets, rate limits, credentials) — the importer must not reach
   * out to the network on its own.
   */
  providerMetadata?: { fields: Record<string, unknown>; origin: string; confidence: number } | null;
  /** extract and persist the EPUB's declared cover alongside the book */
  extractCover?: boolean;
  /**
   * Caller-owned destination fence (Partial takeover, ledger #218). Checked before the File
   * Operation Journal is created and at every journal step; a refusal writes nothing.
   */
  verifyTarget?: (targetPath: string) => Promise<boolean>;
}

export interface BookImportTarget {
  /** Server-owned original execution provenance, never a client-supplied recovery override. */
  provenance?: BookImportPayload["provenance"];
  /** existing canonical edition to attach to; when absent the identity is created from evidence */
  editionId?: string;
  workIdentityId?: string;
  /**
   * The identity this import is KNOWN to be for, supplied by acquisition. When present it is the
   * authority for naming and linking: the pipeline already resolved which Work it dispatched a grab
   * for, so re-deriving that from the downloaded filename would be strictly worse information — and
   * would fail outright for formats that carry no metadata (a PDF named `Dune.pdf` has no author in
   * it). File-derived evidence still fills the gaps the canonical record does not cover.
   */
  canonical?: {
    author: string;
    title: string;
    series?: string | null;
    seriesPosition?: number | null;
    language?: string | null;
  };
  /**
   * Immutable-plan fences used by the Manual Import Workbench. They are checked after canonical
   * document identification/naming and before the File Operation Journal is created, so an
   * operator-reviewed target, representation or strategy can never be silently replaced by the
   * importer's newly computed answer.
   */
  expectedTargetPath?: string;
  expectedFormat?: Exclude<BookTruth["format"], "unknown" | "cbz">;
  expectedStrategy?: "hardlink" | "copy" | "move";
  /** Full source digest from an immutable Workbench review. */
  expectedSourceContentSha256?: string;
  /** Expected server-issued Book naming content revision from an immutable Workbench review. */
  expectedNamingRevision?: string;
  /** Workbench target-containment fence, checked by every journal step. */
  verifyTargetContainment?: (targetPath: string) => Promise<boolean>;
}

const DEFAULT_MIN_CONFIDENCE = 0.6;

export class BookImporter {
  constructor(
    private readonly db: Db,
    private readonly opts: BookImportOptions
  ) {}

  async import(sourcePath: string, target: BookImportTarget = {}): Promise<BookImportResult> {
    const identifiedSource = target.editionId
      ? await sourceContentSnapshot(sourcePath).catch(() => null) : null;
    const truth = await identifyBook(sourcePath);
    const empty = { targetPath: null, fileAssetId: null, truth, candidate: null };
    let retainedImportPlanId: string | null = null;

    if (truth.format === "unknown") {
      return {
        status: "rejected",
        reason: truth.warning ?? "unrecognised ebook container",
        ...empty,
      };
    }
    if (truth.format === "cbz") {
      // A CBZ is a comic, and comics have their own domain. Importing it as a book would file it
      // under the wrong library entirely.
      return { status: "rejected", reason: "file is a comic archive, not a book", ...empty };
    }
    if (truth.extensionMismatch) {
      return {
        status: "rejected",
        reason: truth.warning ?? "the filename extension contradicts the ebook container",
        ...empty,
      };
    }

    if (this.db.isTransaction)
      return {
        status: "rejected",
        reason: "Book filesystem imports require their own short SQL admission transactions.",
        ...empty,
      };

    let templates: BookImportTemplates;
    try {
      templates = await readBookImportTemplates(this.db);
    } catch (error) {
      if (error instanceof BookImportNamingError)
        return {
          status: "rejected",
          reason: error.message,
          ...(target.expectedNamingRevision !== undefined ? { reviewChanged: true } : {}),
          ...empty,
        };
      throw error;
    }
    let seriesContext: BookSeriesNamingContext | undefined;
    let namingChanged = false;
    const namingStillCurrent = async (db: Db = this.db) => {
      try {
        await assertBookImportTemplates(db, templates);
        if (seriesContext && seriesLookup)
          await assertBookSeriesNamingContext(db, seriesContext, seriesLookup, seriesWorkId);
      } catch (error) {
        if (!(error instanceof BookImportNamingError)) throw error;
        namingChanged = true;
      }
      return !namingChanged;
    };
    const assertNaming = async (db: Db) => {
      if (!(await namingStillCurrent(db)))
        throw new BookImportNamingError("Book naming or series authority changed; review the retained import.");
    };

    const readPinnedEdition = async (db: Db = this.db) =>
      target.editionId
        ? db
            .selectFrom("book_editions as edition")
            .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
            .innerJoin("authors as author", "author.identity_id", "work.author_identity_id")
            .innerJoin("media_identities as wi", "wi.id", "work.identity_id")
            .innerJoin("media_identities as ai", "ai.id", "author.identity_id")
            .select([
              "edition.id",
              "edition.kind",
              "edition.isbn",
              "edition.work_identity_id",
              "author.identity_id as authorId",
              "wi.kind as workKind",
              "ai.kind as authorKind",
            ])
            .where("edition.id", "=", target.editionId)
            .executeTakeFirst()
        : undefined;
    const pinned = await readPinnedEdition();
    const targetConflict = (message: string): BookConflict => ({
      code: "EDITION_AMBIGUOUS",
      message,
      remediation:
        "Refresh and explicitly review the current ebook Edition and Work before importing.",
      evidence: [`pinned Edition=${target.editionId}`],
      blocking: true,
    });
    if (
      target.editionId &&
      (!pinned ||
        pinned.kind !== "ebook" ||
        pinned.workKind !== "work" ||
        pinned.authorKind !== "author" ||
        (target.workIdentityId && target.workIdentityId !== pinned.work_identity_id))
    ) {
      const conflict = targetConflict(
        "The pinned ebook Edition or its current Work/Author binding could not be verified."
      );
      return { status: "rejected", reason: conflict.message, ...empty, conflicts: [conflict] };
    }
    const isbnConflicts = pinned
      ? detectBookConflicts({ truth, targetIsbn: pinned.isbn }).filter(
          (conflict) => conflict.code === "ISBN_CONFLICT" || conflict.code === "ISBN_INVALID"
        )
      : [];
    if (isbnConflicts.length)
      return {
        status: "rejected",
        reason: isbnConflicts[0]!.message,
        ...empty,
        conflicts: isbnConflicts,
      };
    let pinnedChanged = false;
    const pinnedStillCurrent = async (db: Db = this.db) => {
      if (
        target.editionId &&
        JSON.stringify(await readPinnedEdition(db)) !== JSON.stringify(pinned)
      )
        pinnedChanged = true;
      // A witnessed mismatch remains review work even if the row later changes back.
      return !pinnedChanged;
    };
    const changedTarget = (plannedTargetPath: string | null = null) => {
      const conflict = targetConflict(
        "The pinned Edition binding or ISBN changed during import; review the retained file and target before retrying."
      );
      return {
        status: "failed" as const,
        ...(retainedImportPlanId ? { importPlanId: retainedImportPlanId } : {}),
        reason: conflict.message,
        ...empty,
        targetPath: plannedTargetPath,
        conflicts: [conflict],
      };
    };
    const pinnedTargetDrift = new Error("Pinned ISBN target changed during SQL admission");

    const fileCandidate = matchBook(truth);
    if (!fileCandidate) {
      return { status: "rejected", reason: "could not identify the book", ...empty };
    }

    // A known canonical target outranks anything derived from the file — acquisition already knows
    // which Work it grabbed for. Without a target, the file's own evidence is all there is.
    const canonical = target.canonical;
    let candidate: BookCandidate = canonical
      ? {
          ...fileCandidate,
          author: canonical.author,
          title: canonical.title,
          series: canonical.series ?? fileCandidate.series,
          seriesPosition: canonical.seriesPosition ?? fileCandidate.seriesPosition,
          language: canonical.language ?? fileCandidate.language,
          confidence: 1,
          evidence: [
            { signal: "canonical-target", detail: `${canonical.author} — ${canonical.title}` },
            ...fileCandidate.evidence,
          ],
        }
      : fileCandidate;

    const seriesWorkId = target.workIdentityId ?? pinned?.work_identity_id;
    const seriesLookup: BookSeriesNamingLookup = { author: candidate.author, title: candidate.title };
    try {
      seriesContext = await readBookSeriesNamingContext(this.db, seriesLookup, seriesWorkId);
      candidate = applyBookSeriesNamingContext(candidate, seriesContext);
      if (target.expectedNamingRevision !== undefined &&
          target.expectedNamingRevision !== bookSeriesNamingRevision(templates, seriesContext))
        throw new BookImportNamingError("Book naming or series authority changed; review the import.");
    } catch (error) {
      if (!(error instanceof BookImportNamingError)) throw error;
      return { status: "rejected", reason: error.message, reviewChanged: true, ...empty };
    }

    if (!candidate.author) {
      return {
        status: "rejected",
        reason: "no author could be determined — a book cannot be filed without one",
        ...empty,
        candidate,
      };
    }
    const minConfidence = this.opts.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
    if (candidate.confidence < minConfidence) {
      return {
        status: "rejected",
        reason: `identification confidence ${candidate.confidence} is below ${minConfidence} — sent for manual review instead of guessed`,
        ...empty,
        candidate,
      };
    }

    let targetPath: string;
    try {
      targetPath = path.normalize(
        bookImportPath(this.opts.libraryRoot, candidate, templates, this.opts.naming)
      );
    } catch (error) {
      if (error instanceof BookImportNamingError)
        return { status: "rejected", reason: error.message, ...empty, candidate };
      throw error;
    }

    if (target.expectedFormat && candidate.format !== target.expectedFormat) {
      return {
        status: "rejected",
        reason: `reviewed format ${target.expectedFormat} no longer matches canonical content ${candidate.format}`,
        targetPath,
        fileAssetId: null,
        truth,
        candidate,
      };
    }
    if (
      target.expectedTargetPath &&
      path.resolve(target.expectedTargetPath) !== path.resolve(targetPath)
    ) {
      return {
        status: "rejected",
        reason: `canonical target changed since review (reviewed "${target.expectedTargetPath}", now "${targetPath}")`,
        targetPath,
        fileAssetId: null,
        truth,
        candidate,
      };
    }

    try {
      // Pin the physical library before planning probes or journal effects, including callers
      // outside the Workbench. A witnessed replacement remains refused even if restored later.
      const requireMetadata = async (trx?: Db) => {
        if (target.editionId)
          assertCapability(await this.opts.authorizeMetadata?.(trx), "DB_MUTATE", "books.import.fulfill");
      };
      await requireMetadata();
      if (target.editionId) {
        if (!identifiedSource) throw new ReviewedSourceChangedError(sourcePath);
        const identifiedAgain = await sourceContentSnapshot(sourcePath, identifiedSource.identity).catch(() => null);
        if (!identifiedAgain || identifiedAgain.sha256 !== identifiedSource.sha256 ||
            identifiedAgain.mtimeNs !== identifiedSource.mtimeNs || identifiedAgain.ctimeNs !== identifiedSource.ctimeNs ||
            (target.expectedSourceContentSha256 && target.expectedSourceContentSha256 !== identifiedSource.sha256))
          throw new ReviewedSourceChangedError(sourcePath);
      }
      const containment = await captureTargetContainment(this.opts.libraryRoot, targetPath);
      const declaredRoot = path.resolve(this.opts.libraryRoot);
      let materializedRoot = containment.rootPath === declaredRoot ? containment : null;
      let containmentChanged = false;
      let retainedPlanId: string | null = null;
      let durableRootRecorded = containment.rootPath === declaredRoot;
      const rootStillCurrent = async () => {
        if (!(await verifyTargetContainment(containment))) containmentChanged = true;
        if (!containmentChanged && !materializedRoot) {
          try {
            // An absent library initially uses its existing ancestor. Bind the library object
            // once mkdir materializes it, before any following payload step can write there.
            const current = await captureTargetContainment(declaredRoot, targetPath);
            if (current.rootPath === declaredRoot) materializedRoot = current;
          } catch {
            containmentChanged = true;
          }
        }
        if (materializedRoot && !(await verifyTargetContainment(materializedRoot)))
          containmentChanged = true;
        if (!containmentChanged && retainedPlanId && materializedRoot && !durableRootRecorded) {
          try {
            await recordBookMaterializedRoot(this.db, retainedPlanId, materializedRoot);
            durableRootRecorded = true;
          } catch { containmentChanged = true; }
        }
        return !containmentChanged;
      };
      const assertRoot = async () => {
        if (!(await rootStillCurrent()))
          throw new WorkbenchPathError(
            "Book library root or target containment changed; review the retained journal before retrying.",
            "ROOT_UNAVAILABLE"
          );
      };
      if (!target.editionId) {
        try {
          if (truth.isbnEvidenceInvalid)
            throw new BookIsbnAdmissionError(
              "Stated ISBN evidence is invalid; review it before importing."
            );
          await this.db
            .transaction()
            .execute((trx) => checkBookIsbnAvailability(trx, candidate.isbn ?? null));
        } catch (error) {
          if (error instanceof BookIsbnAdmissionError)
            return {
              status: "rejected",
              reason: error.message,
              targetPath,
              fileAssetId: null,
              truth,
              candidate,
            };
          throw error;
        }
      }
      const isbnStillAvailable = async () => {
        if (target.editionId || !candidate.isbn) return true;
        try {
          await this.db
            .transaction()
            .execute((trx) => checkBookIsbnAvailability(trx, candidate.isbn));
          return true;
        } catch {
          return false;
        }
      };
      if (this.opts.verifyTarget && !(await this.opts.verifyTarget(targetPath)))
        return {
          status: "rejected",
          reason: "book destination is outside the current import scope",
          targetPath,
          fileAssetId: null,
          truth,
          candidate,
        };
      const plan = await planImport({
        authorizeProbe: this.opts.authorizeWrite ?? (async () => null),
        files: [
          {
            sourcePath,
            targetPath,
            role: "media",
            ...(identifiedSource || target.expectedSourceContentSha256
              ? { sourceContentSha256: identifiedSource?.sha256 ?? target.expectedSourceContentSha256! }
              : {}),
          },
        ],
        policy: this.opts.importPolicy,
        preserveSource: this.opts.preserveSource,
      });
      if (target.editionId && (!identifiedSource || plan.files[0]?.sourceDevice !== identifiedSource.identity.deviceId ||
          plan.files[0]?.sourceInode !== identifiedSource.identity.inode))
        throw new ReviewedSourceChangedError(sourcePath);
      if (target.editionId) plan.captureTargetIdentity = true;
      const fulfillment = target.editionId ? await captureBookImportPayload(this.db, plan, {
        editionId: target.editionId, libraryRoot: this.opts.libraryRoot, containment, templates,
        format: candidate.format as BookImportPayload["format"], provenance: target.provenance ?? { kind: "direct" },
        namingContext: { author: candidate.author!, title: candidate.title, series: candidate.series,
          seriesPosition: candidate.seriesPosition, language: candidate.language },
        ...(seriesContext.authorityRevision ? { seriesAuthorityRevision: seriesContext.authorityRevision } : {}),
      }) : null;
      let fulfillmentChanged = false;
      const fulfillmentStillCurrent = async () => {
        if (fulfillment && retainedPlanId && !(await verifyBookImportTarget(this.db, retainedPlanId, fulfillment)))
          fulfillmentChanged = true;
        return !fulfillmentChanged;
      };
      const effectiveStrategy = plan.files.find((file) => file.role === "media")?.strategy ?? null;
      const strategyMatches =
        !target.expectedStrategy ||
        effectiveStrategy === target.expectedStrategy ||
        (target.expectedStrategy === "hardlink" && effectiveStrategy === "reflink");
      if (!strategyMatches) {
        return {
          status: "rejected",
          reason: `reviewed ${target.expectedStrategy?.toUpperCase()} would now execute as ${effectiveStrategy?.toUpperCase() ?? "UNKNOWN"}; re-plan before importing`,
          targetPath,
          fileAssetId: null,
          truth,
          candidate,
        };
      }
      const executor = new ImportExecutor(this.db, {
        authorizeWrite: this.opts.authorizeWrite ?? (async () => null),
        verifyTarget: async (destination: string) => {
          await requireMetadata();
          if (!(await rootStillCurrent())) return false;
          if (!(await fulfillmentStillCurrent())) return false;
          if (!(await pinnedStillCurrent())) return false;
          if (!(await namingStillCurrent())) return false;
          if (!(await isbnStillAvailable())) return false;
          if (
            target.verifyTargetContainment &&
            !(await target.verifyTargetContainment(destination))
          )
            return false;
          if (this.opts.verifyTarget && !(await this.opts.verifyTarget(destination))) return false;
          return (await pinnedStillCurrent()) && (await namingStillCurrent()) &&
            (await rootStillCurrent()) && (await fulfillmentStillCurrent());
        },
      });
      if (!(await pinnedStillCurrent())) return changedTarget(targetPath);
      await assertRoot();
      await executor.createPlan(plan, async (trx) => {
        await assertRoot();
        if (target.editionId) {
          await lockBookIsbnWrite(trx);
          if (!(await pinnedStillCurrent(trx))) throw pinnedTargetDrift;
        } else await checkBookIsbnAvailability(trx, candidate.isbn ?? null);
        await assertNaming(trx);
        await requireMetadata(trx);
        if (fulfillment) await admitBookImport(trx, fulfillment);
        await assertNaming(trx);
        await assertRoot();
      });
      if (fulfillment) retainedPlanId = plan.id;
      retainedImportPlanId = plan.id;
      const report = await executor.execute(plan.id);
      await assertRoot();
      if (!(await pinnedStillCurrent())) return changedTarget(targetPath);
      if (fulfillmentChanged)
        throw new BookFulfillmentConflict("Original pinned Book import evidence changed; review its retained journal");
      if (report.status !== "completed") {
        if (namingChanged)
          throw new BookImportNamingError(
            "Book naming changed; review the retained journal before retrying."
          );
        if (!(await pinnedStillCurrent())) return changedTarget(targetPath);
        return {
          status: "failed",
          reason: `journaled import ${report.status}`,
          importPlanId: plan.id,
          ...(report.sourceChanged ? { sourceChanged: true } : {}),
          targetPath,
          fileAssetId: null,
          truth,
          candidate,
        };
      }
      if (!(await pinnedStillCurrent())) return changedTarget(targetPath);
      const register = async (db: Db) => {
        await assertRoot();
        await reconcileImportedFiles(db, plan.id);
        const asset = await db
          .selectFrom("file_assets")
          .select("id")
          .where("path", "=", targetPath)
          .executeTakeFirst();
        if (!asset) throw new Error("imported file was not reconciled into the inventory");
        const editionId = target.editionId ?? (await this.#ensureEdition(
          candidate,
          seriesContext?.workIdentityId
            ? { ...target, workIdentityId: seriesContext.workIdentityId }
            : target,
          db
        ));
        if (!(await pinnedStillCurrent(db))) throw pinnedTargetDrift;
        await assertRoot();
        await withPresentFileBinding(db, asset.id, (trx) =>
          new BookRepository(trx).attachFormatAsset(editionId, asset.id, candidate.format)
        );
        if (!(await pinnedStillCurrent(db))) throw pinnedTargetDrift;
        await assertRoot();
        return { asset, editionId };
      };
      // ISBN admission and every provisional metadata row commit together, never across file effects.
      const finalize = async (trx: Db) => {
        await assertRoot();
        if (target.editionId) {
          await lockBookIsbnWrite(trx);
          if (!(await pinnedStillCurrent(trx))) throw pinnedTargetDrift;
        } else await checkBookIsbnAvailability(trx, candidate.isbn ?? null);
        await assertNaming(trx);
        const registered = await register(trx);
        // An unbound import may just have created its own Work in this transaction.
        if (seriesContext?.workIdentityId) await assertNaming(trx);
        else await assertBookImportTemplates(trx, templates);
        await assertRoot();
        return registered;
      };
      const registered = fulfillment
        ? await fulfillBookImport(this.db, plan.id, {
            editionId: fulfillment.binding.editionId, workIdentityId: fulfillment.binding.workId,
            libraryRoot: this.opts.libraryRoot,
          }, this.opts.authorizeMetadata ?? (async () => null)).then((result) => ({
            asset: { id: result.fileAssetId }, editionId: result.editionId,
          }))
        : await this.db.transaction().execute(finalize);
      const { asset, editionId } = registered;

      // §1 — reconcile every source of truth about this book against the canonical identity, keeping
      // provenance. Provider evidence outranks the file, which outranks the filename; a locked field
      // is left alone and a losing value is kept as an inspectable candidate.
      const workId =
        target.workIdentityId ??
        (
          await this.db
            .selectFrom("book_editions")
            .select(["work_identity_id"])
            .where("id", "=", editionId)
            .executeTakeFirst()
        )?.work_identity_id ??
        null;

      let metadata: BookMetadataReconciliation | null = null;
      if (workId) {
        const evidence: FieldEvidence[] = [
          ...filenameEvidence(path.basename(sourcePath)),
          ...fileEvidence(truth),
        ];
        if (this.opts.providerMetadata) {
          evidence.push(
            ...providerEvidence(
              this.opts.providerMetadata.fields,
              this.opts.providerMetadata.origin,
              this.opts.providerMetadata.confidence
            )
          );
        }
        metadata = await new BookMetadataService(this.db).apply(workId, evidence);
      }

      // §2 — only a DECLARED cover is used; an undeclared image is reported, never promoted.
      let cover: { path: string | null; evidence: CoverEvidence } | null = null;
      if (this.opts.extractCover !== false && candidate.format === "epub") {
        const extracted = await extractEpubCover(targetPath);
        cover = { path: null, evidence: extracted.evidence };
        if (extracted.cover) {
          try {
            await assertRoot();
            const written = await writeCover(targetPath, extracted.cover);
            cover = { path: written, evidence: extracted.evidence };
            if (written && workId) {
              await new BookMetadataService(this.db).apply(workId, [
                {
                  field: "cover",
                  value: written,
                  source: "file",
                  origin: `epub:${extracted.cover.origin}`,
                  confidence: 0.85,
                },
              ]);
            }
          } catch (err) {
            // The journaled book import and graph attachment have already completed. Optional cover
            // persistence must fail closed without falsely rolling back or re-running that effect.
            cover = {
              path: null,
              evidence: {
                ...extracted.evidence,
                reason: `declared cover was not persisted: ${(err as Error).message}`,
              },
            };
          }
        }
      }

      return {
        status: "imported",
        importPlanId: plan.id,
        reason: null,
        targetPath,
        fileAssetId: asset.id,
        truth,
        candidate,
        metadata,
        cover,
      };
    } catch (err) {
      if (err === pinnedTargetDrift || err instanceof BookImportBindingConflict) return changedTarget(targetPath);
      return {
        status: "failed",
        ...(retainedImportPlanId ? { importPlanId: retainedImportPlanId } : {}),
        reason: (err as Error).message,
        ...(err instanceof ReviewedSourceChangedError ? { sourceChanged: true } : {}),
        ...(err instanceof BookImportNamingError || err instanceof WorkbenchPathError || err instanceof BookFulfillmentConflict
          ? { reviewChanged: true } : {}),
        targetPath,
        fileAssetId: null,
        truth,
        candidate,
      };
    }
  }

  /** Create (or reuse) Author → Work → Edition from the evidence the file supplied. */
  async #ensureEdition(
    candidate: BookCandidate,
    target: BookImportTarget,
    db: Db
  ): Promise<string> {
    const books = new BookRepository(db);
    if (target.workIdentityId) {
      return books.addEdition(target.workIdentityId, {
        kind: "ebook",
        ...(candidate.isbn ? { isbn: candidate.isbn } : {}),
        ...(candidate.language ? { language: candidate.language } : {}),
      });
    }
    const authorName = candidate.author!;
    const existing = await lookupBookIdentity(db, authorName, candidate.title);
    const authorId =
      existing.author?.id ?? (await books.createAuthor({ name: authorName }));
    const workId =
      existing.work?.id ??
      (await books.addWork(authorId, {
        title: candidate.title,
        ...(candidate.series ? { seriesName: candidate.series } : {}),
        ...(candidate.seriesPosition != null ? { seriesPosition: candidate.seriesPosition } : {}),
        ...(candidate.year != null ? { firstPublishedYear: candidate.year } : {}),
      }));

    return books.addEdition(workId, {
      kind: "ebook",
      ...(candidate.isbn ? { isbn: candidate.isbn } : {}),
      ...(candidate.language ? { language: candidate.language } : {}),
    });
  }
}

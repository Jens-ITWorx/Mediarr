import { lstat, mkdtemp, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertCapability, EffectCapabilityError, type EffectCapability } from "@mediarr/effects";
import { isPostgresDb, lockBookIsbnWrite, nowIso, type Db } from "@mediarr/database";
import {
  AudioRenditionTargetSchema,
  audioRenditionObservation,
  type AudioRenditionTarget,
} from "@mediarr/contracts";
import { NamingEngine } from "@mediarr/naming";
import {
  ImportExecutor,
  planImport,
  sourceContentSnapshot,
  captureTargetContainment,
  verifyTargetContainment,
  partialPathFor,
  containExistingPath,
  type ImportPolicy,
  type ImportPlan,
} from "@mediarr/storage";
import {
  probeAudiobookFile,
  extensionMatchesTruth,
  type AudioProbeRunner,
  type AudiobookProbe,
} from "./probe.js";
import { MAX_AUDIOBOOK_PART_COUNT, resolveAudiobookFiles, type ResolveResult } from "./resolver.js";
import type { ChapterInput } from "./chapters.js";
import {
  audiobookImportBinding,
  audiobookMaterialBindingRows,
  requireAudiobookMetadata,
  lockAudiobookImportParents,
  fulfillAudiobookImport,
  AudiobookFulfillmentConflict,
  type AuthorizeAudiobookMetadata,
  type AudiobookFulfillmentPayload,
  requirePersistedAudiobookDurationSeconds,
} from "./fulfillment.js";
import { buildSidecars, type SidecarFile } from "./sidecars.js";
import { AUDIOBOOK_WISH_LABEL } from "./representation-wishes.js";
import { AudiobookRepository } from "./repository.js";

type StagedObject = { path: string; dev: bigint; ino: bigint };

/** Generated metadata is private scratch, never an overwrite of operator-staged metadata.
 * Journal-referenced sources survive an unsuccessful import so recovery can still use them. */
async function stageSidecars(
  sidecars: SidecarFile[],
  authorizeWrite: () => Promise<EffectCapability | null>
): Promise<{ files: StagedObject[]; cleanup: () => Promise<void> }> {
  if (!sidecars.length) return { files: [], cleanup: async () => undefined };
  assertCapability(await authorizeWrite(), "FILESYSTEM_WRITE", "audiobooks.sidecars.stage");
  const directory = await mkdtemp(path.join(tmpdir(), "mediarr-audiobook-sidecars-"));
  const directoryIdentity = await lstat(directory, { bigint: true });
  const files: StagedObject[] = [];
  const cleanup = async (): Promise<void> => {
    const currentDirectory = await lstat(directory, { bigint: true }).catch(() => null);
    if (
      !currentDirectory?.isDirectory() ||
      currentDirectory.dev !== directoryIdentity.dev ||
      currentDirectory.ino !== directoryIdentity.ino
    )
      return;
    for (const file of files) {
      const current = await lstat(file.path, { bigint: true }).catch(() => null);
      if (!current) continue;
      if (!current.isFile() || current.dev !== file.dev || current.ino !== file.ino) return;
      const capability = await authorizeWrite();
      if (!capability) return;
      assertCapability(capability, "FILESYSTEM_WRITE", "audiobooks.sidecars.cleanup");
      await unlink(file.path);
    }
    const capability = await authorizeWrite();
    if (!capability) return;
    assertCapability(capability, "FILESYSTEM_WRITE", "audiobooks.sidecars.cleanup");
    // Empty-directory removal only: unexpected content is preserved, never recursively deleted.
    await rmdir(directory).catch(() => undefined);
  };
  try {
    for (const sidecar of sidecars) {
      assertCapability(await authorizeWrite(), "FILESYSTEM_WRITE", "audiobooks.sidecars.stage");
      const staged = path.join(directory, sidecar.name);
      // The private directory protects scratch. Preserve the prior publication mode under umask:
      // hardlink/move retains this mode when the journal places metadata for external readers.
      await writeFile(staged, sidecar.content, { flag: "wx", mode: 0o666 });
      const identity = await lstat(staged, { bigint: true });
      files.push({ path: staged, dev: identity.dev, ino: identity.ino });
    }
    return { files, cleanup };
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
}

/**
 * Representation-aware audiobook acquisition/import. Staged files → Media Truth (per file: readable
 * audio, extension matches the bytes) → deterministic multi-file resolver (missing/duplicate/
 * completeness) → JOURNALED import (no direct mover) → parts + chapters + sidecars. An incomplete or
 * inconsistent set is NEVER silently imported — it fails to review. Composes the shared Naming / File
 * Operation Journal foundations.
 */
export interface AudiobookImportResult {
  status: "imported" | "review" | "rejected";
  representationId: string | null;
  fulfillmentPlanId?: string;
  files: string[];
  chapterCount: number;
  reason: string | null;
  resolve?: ResolveResult;
  rejected?: { path: string; reason: string }[];
}

export class AudiobookImport {
  readonly #repo: AudiobookRepository;
  constructor(
    private readonly db: Db,
    private readonly opts: {
      importPolicy: ImportPolicy;
      libraryRoot: string;
      namingEngine?: NamingEngine;
      probeRunner?: AudioProbeRunner;
      authorizeWrite?: () => Promise<EffectCapability | null>;
      authorizeMutate?: AuthorizeAudiobookMetadata;
      audioTarget?: AudioRenditionTarget;
      /** Profile format convention, separate from codec: one MPEG-4 audio file named .m4b. */
      containerTarget?: "m4b";
      preserveSource?: boolean;
      /** An admitted download root always implies source preservation. */
      sourceRoot?: string;
      assertActive?: (transaction?: Db) => Promise<void>;
      verifyTarget?: (targetPath: string) => Promise<boolean>;
      /** SQL-only linkage; a refusal rolls back the journal and its fulfillment together. */
      onPlanCreated?: (transaction: Db, planId: string) => Promise<void>;
    }
  ) {
    this.#repo = new AudiobookRepository(db);
  }

  async importRepresentation(
    editionIdentityId: string,
    input: {
      sourceFiles: { path: string }[];
      kind?: "multi-file" | "single-file";
      quality?: string | null;
      isDefault?: boolean;
      coverPath?: string | null;
      description?: string | null;
      asin?: string | null;
      sidecarPolicy?: { opf?: boolean; nfo?: boolean; desc?: boolean };
      /**
       * Ledger #286: an extra representation beside the current copy. It is journaled into the
       * sibling folder "<book folder> [<label>]", is never the default representation and leaves the
       * edition's chapters alone, so the current copy's files and timeline stay untouched.
       */
      alternate?: { label: string };
    }
  ): Promise<AudiobookImportResult> {
    const assertActive = this.opts.assertActive;
    const onPlanCreated = this.opts.onPlanCreated;
    await assertActive?.();
    if (input.sourceFiles.length > MAX_AUDIOBOOK_PART_COUNT)
      return {
        status: "review",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "Audiobook source file count exceeds the supported limit; review the source set.",
      };
    const alternate = input.alternate;
    if (alternate !== undefined && !AUDIOBOOK_WISH_LABEL.test(alternate.label))
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "The alternative representation label is invalid; review the wish.",
      };
    const sourceFiles = input.sourceFiles.map((file) => ({ path: file.path }));
    const goal =
      this.opts.audioTarget === undefined
        ? null
        : AudioRenditionTargetSchema.safeParse(this.opts.audioTarget);
    if (goal && !goal.success)
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "Acquired Audio target is invalid; review the acquisition intent.",
      };
    const sourceRoot = this.opts.sourceRoot;
    const preserveSource = this.opts.preserveSource === true || sourceRoot !== undefined;
    const rootWitness = sourceRoot
      ? await (async () => {
          try {
            const root = await realpath(sourceRoot),
              identity = await lstat(root, { bigint: true });
            return identity.isDirectory() ? { root, dev: identity.dev, ino: identity.ino } : null;
          } catch {
            return null;
          }
        })()
      : null;
    const sourcesCurrent = async (paths: readonly string[] = []) => {
      if (!sourceRoot) return true;
      if (!rootWitness) return false;
      try {
        const root = await realpath(sourceRoot),
          identity = await lstat(root, { bigint: true });
        if (
          root !== rootWitness.root ||
          !identity.isDirectory() ||
          identity.dev !== rootWitness.dev ||
          identity.ino !== rootWitness.ino
        )
          return false;
        for (const file of paths) if (!(await containExistingPath(root, file))) return false;
        return true;
      } catch {
        return false;
      }
    };
    if (!(await sourcesCurrent(sourceFiles.map((file) => file.path))))
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "Sources are outside the admitted download root or that root changed.",
      };
    const assertCurrent = async (transaction?: Db, sourcePath?: string) => {
      await assertActive?.(transaction);
      if (!(await sourcesCurrent(sourcePath ? [sourcePath] : [])))
        throw new AudiobookFulfillmentConflict("Admitted download source containment changed");
    };
    const edition = await this.#repo.getEditionRow(editionIdentityId);
    if (!edition)
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "edition not found",
      };
    const work = await this.#repo.getWork(edition.work_identity_id);
    const author = work ? await this.#repo.getAuthor(work.author_identity_id) : undefined;
    if (!work || !author)
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "work/author not found",
      };
    const narrators = await this.#repo.listNarrators(editionIdentityId);
    const binding = await audiobookImportBinding(this.db, editionIdentityId, 2);
    // Naming, resolver and sidecars must use the same metadata witnessed by the
    // binding. A metadata edit between these reads must not admit stale output.
    const witnessed = JSON.parse(binding) as {
      edition: unknown;
      work: unknown;
      author: unknown;
      narrators: unknown;
    };
    const material = audiobookMaterialBindingRows({ edition, work, author });
    if (
      JSON.stringify(material.edition) !== JSON.stringify(witnessed.edition) ||
      JSON.stringify(material.work) !== JSON.stringify(witnessed.work) ||
      JSON.stringify(material.author) !== JSON.stringify(witnessed.author) ||
      JSON.stringify(narrators) !== JSON.stringify(witnessed.narrators)
    )
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "Edition metadata changed while capturing the import binding; reload and review",
      };
    const authorizeMutate: AuthorizeAudiobookMetadata = async (trx) => {
      await assertCurrent(trx);
      const capability = (await this.opts.authorizeMutate?.(trx)) ?? null;
      await assertCurrent(trx);
      return capability;
    };

    // 1) Media Truth per file: readable audio + the extension must match the actual bytes
    const probes: { path: string; probe: AudiobookProbe }[] = [];
    const measuredDigests = new Map<string, string>();
    const rejected: { path: string; reason: string }[] = [];
    for (const f of sourceFiles) {
      await assertCurrent(undefined, f.path);
      const before = await sourceContentSnapshot(f.path).catch(() => null);
      if (!before) {
        rejected.push({ path: f.path, reason: "source is not a stable regular file" });
        continue;
      }
      const probe = await probeAudiobookFile(f.path, this.opts.probeRunner).catch(() => null);
      await assertCurrent(undefined, f.path);
      const after = await sourceContentSnapshot(f.path, before.identity).catch(() => null);
      if (
        !after ||
        before.sha256 !== after.sha256 ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs
      ) {
        rejected.push({
          path: f.path,
          reason: "source object or bytes changed during Media Truth probing",
        });
        continue;
      }
      if (!probe || !probe.hasAudio) {
        rejected.push({ path: f.path, reason: "not readable audio (corrupt or non-audio)" });
        continue;
      }
      if (!extensionMatchesTruth(path.extname(f.path), probe)) {
        rejected.push({
          path: f.path,
          reason: `extension ${path.extname(f.path)} does not match measured container ${probe.container}`,
        });
        continue;
      }
      probes.push({ path: f.path, probe });
      measuredDigests.set(f.path, after.sha256);
    }
    if (!(await sourcesCurrent(sourceFiles.map((file) => file.path))))
      throw new AudiobookFulfillmentConflict(
        "Admitted download source containment changed during probing"
      );
    if (
      goal?.success &&
      probes.some(
        ({ probe }) =>
          audioRenditionObservation(
            goal.data,
            probe.audioStreams.map((stream) => stream.codec)
          ).status !== "matches"
      )
    )
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "Measured audio streams do not match the exact acquired target.",
        rejected,
      };
    if (
      this.opts.containerTarget === "m4b" &&
      (sourceFiles.length !== 1 ||
        probes.length !== 1 ||
        path.extname(sourceFiles[0]!.path).toLowerCase() !== ".m4b" ||
        !probes[0]!.probe.formatName
          ?.split(",")
          .some((format) => ["mp4", "m4a", "mov"].includes(format.trim().toLowerCase())))
    )
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason:
          "The current Audio profile requires one measured MPEG-4 audio file with the explicit .m4b book convention.",
        rejected,
      };
    if (probes.length === 0)
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "no readable audio files passed Media Truth",
        rejected,
      };

    // 2) deterministic ordering + missing/duplicate/completeness
    const resolve = resolveAudiobookFiles(
      probes.map((p) => ({
        path: p.path,
        disc: p.probe.tags.disc,
        track: p.probe.tags.track,
        durationSeconds: p.probe.durationSeconds,
        title: p.probe.tags.title,
      })),
      {
        // a single-file alternative (for example one M4B beside an MP3 part set) is complete by
        // construction; any multi-file set still has to match the edition's part count
        expectedPartCount:
          alternate !== undefined && probes.length === 1 ? null : edition.expected_part_count,
        expectedTotalDurationSeconds: edition.total_duration_seconds,
      }
    );

    try {
      for (const part of resolve.parts)
        requirePersistedAudiobookDurationSeconds(part.durationSeconds);
      requirePersistedAudiobookDurationSeconds(resolve.totalDurationSeconds);
    } catch (error) {
      if (!(error instanceof AudiobookFulfillmentConflict)) throw error;
      return {
        status: "review",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: error.message,
        resolve,
        rejected,
      };
    }

    // a misleading-extension or corrupt file already excluded some inputs → surface as review too
    if (!resolve.complete || rejected.length > 0) {
      await requireAudiobookMetadata(authorizeMutate);
      const repId = await this.db.transaction().execute(async (trx) => {
        await lockAudiobookImportParents(trx, editionIdentityId);
        if ((await audiobookImportBinding(trx, editionIdentityId, 2)) !== binding)
          throw new AudiobookFulfillmentConflict("edition changed during probing");
        await requireAudiobookMetadata(authorizeMutate, trx);
        const repo = new AudiobookRepository(trx);
        const repId = await repo.createRepresentation({
          editionIdentityId,
          kind: input.kind ?? (probes.length > 1 ? "multi-file" : "single-file"),
          container: probes[0]!.probe.container,
          quality: input.quality ?? null,
          source: "acquired",
          isDefault: input.isDefault ?? false,
        });
        for (const part of resolve.parts)
          await repo.addPart({
            representationId: repId,
            disc: part.disc,
            part: part.part,
            title: part.title,
            durationSeconds: requirePersistedAudiobookDurationSeconds(part.durationSeconds),
            status: "present",
          });
        for (const m of resolve.missing)
          await repo.addPart({
            representationId: repId,
            disc: m.disc,
            part: m.part,
            status: "missing",
          });
        await repo.setRepresentationStatus(repId, "incomplete", {
          totalDurationSeconds: requirePersistedAudiobookDurationSeconds(
            resolve.totalDurationSeconds
          ),
          partCount: resolve.parts.length,
        });
        await requireAudiobookMetadata(authorizeMutate, trx);
        return repId;
      });
      return {
        status: "review",
        representationId: repId,
        files: [],
        chapterCount: 0,
        reason: resolve.missing.length
          ? "missing parts"
          : resolve.duplicates.length
            ? "duplicate parts"
            : rejected.length
              ? "some files failed Media Truth"
              : "incomplete set",
        resolve,
        rejected,
      };
    }

    // 3) complete + consistent → journaled import
    const naming = this.opts.namingEngine ?? new NamingEngine();
    const multi = resolve.parts.length > 1;
    const multiDisc = new Set(resolve.parts.map((part) => part.disc)).size > 1;
    const container = probes[0]!.probe.container;
    const files: { sourcePath: string; targetPath: string; role: "media" }[] = [];
    const partTargets: { part: (typeof resolve.parts)[number]; target: string }[] = [];
    let bookFolder = "";
    const alternateSuffix = alternate ? ` [${alternate.label}]` : "";
    // the alternate copy's folder is a sibling of the book folder, never the book folder itself
    const relocate = (target: string) =>
      alternate
        ? `${path.posix.dirname(target)}${alternateSuffix}/${path.posix.basename(target)}`
        : target;
    for (const part of resolve.parts) {
      const ext = path.extname(part.path) || ".mp3";
      const named = naming.audiobook({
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
        part: multi ? part.part : null,
        disc: part.disc > 1 || multi ? part.disc : null,
        extension: ext,
      });
      if (alternate && named.folders.length === 0)
        return {
          status: "review",
          representationId: null,
          files: [],
          chapterCount: 0,
          reason:
            "An alternative representation needs a book folder in the Audiobook naming template; review the naming settings.",
        };
      const namedTarget = relocate(named.fullPath(this.opts.libraryRoot));
      // Part numbering starts over per disc; default templates must never collapse distinct files.
      const target = multiDisc
        ? path
            .join(
              path.dirname(namedTarget),
              `Disc ${String(part.disc).padStart(2, "0")} - ${path.basename(namedTarget)}`
            )
            .replace(/\\/g, "/")
        : namedTarget;
      bookFolder =
        [this.opts.libraryRoot.replace(/\\/g, "/").replace(/\/+$/, ""), ...named.folders].join(
          "/"
        ) + alternateSuffix;
      files.push({ sourcePath: part.path, targetPath: target, role: "media" });
      partTargets.push({ part, target });
    }

    // sidecars (deterministic local metadata) + cover, staged then journaled into the book folder
    const sidecars = buildSidecars(
      {
        title: work.title,
        subtitle: edition.subtitle,
        authors: [author.name],
        narrators,
        series: work.series_name,
        seriesPosition: work.series_position,
        publisher: edition.publisher,
        publishedDate: edition.publication_date,
        language: edition.language,
        isbn: edition.isbn,
        asin: input.asin ?? null,
        description: input.description ?? null,
        abridged: edition.abridged == null ? null : edition.abridged === 1,
      },
      input.sidecarPolicy ?? { opf: true, desc: Boolean(input.description) }
    );
    const authorizeWrite = async () => {
      await assertCurrent();
      const capability = (await this.opts.authorizeWrite?.()) ?? null;
      await assertCurrent();
      return capability;
    };
    const generated = await stageSidecars(sidecars, authorizeWrite);
    for (const [index, staged] of generated.files.entries()) {
      files.push({
        sourcePath: staged.path,
        targetPath: `${bookFolder}/${sidecars[index]!.name}`,
        role: "media",
      });
    }
    if (input.coverPath)
      files.push({
        sourcePath: input.coverPath,
        targetPath: `${bookFolder}/cover${path.extname(input.coverPath) || ".jpg"}`,
        role: "media",
      });

    // Reuse the registered-root fence at every journal effect, including mkdir ancestors.
    const targets = await Promise.all(
      files.map((f) => captureTargetContainment(this.opts.libraryRoot, f.targetPath))
    );
    const admittedSourcePaths = new Set(sourceFiles.map((file) => path.resolve(file.path)));
    const sourceAtTarget = new Map(
      files
        .filter((file) => admittedSourcePaths.has(path.resolve(file.sourcePath)))
        .flatMap(
          (file) =>
            [
              [path.resolve(file.targetPath), file.sourcePath],
              [path.resolve(partialPathFor(file.targetPath)), file.sourcePath],
            ] as [string, string][]
        )
    );
    const verifyTarget = async (target: string) => {
      await assertCurrent(undefined, sourceAtTarget.get(path.resolve(target)));
      if (this.opts.verifyTarget) {
        const permitted = await this.opts.verifyTarget(target);
        await assertCurrent(undefined, sourceAtTarget.get(path.resolve(target)));
        if (!permitted) return false;
      }
      const applicable = targets.filter(
        (t) =>
          path.resolve(t.targetPath) === path.resolve(target) ||
          path.resolve(partialPathFor(t.targetPath)) === path.resolve(target) ||
          path.dirname(path.resolve(t.targetPath)) === path.resolve(target)
      );
      return (
        applicable.length > 0 &&
        (await Promise.all(applicable.map(verifyTargetContainment))).every(Boolean)
      );
    };
    let journaled = false;
    const executor = new ImportExecutor(this.db, {
      authorizeWrite,
      verifyTarget,
      ...(assertActive ? { guardJournalWrite: async (trx) => assertActive(trx) } : {}),
    });
    let plan: ImportPlan;
    try {
      const fencedFiles = await Promise.all(
        files.map(async (f) => ({
          ...f,
          sourceContentSha256:
            measuredDigests.get(f.sourcePath) ?? (await sourceContentSnapshot(f.sourcePath)).sha256,
        }))
      );
      plan = await planImport({
        files: fencedFiles,
        authorizeProbe: authorizeWrite,
        policy: this.opts.importPolicy,
        preserveSource,
      });
      plan.captureTargetIdentity = true;
      const payload: AudiobookFulfillmentPayload = {
        version: 1,
        bindingVersion: 2,
        binding,
        libraryRoot: this.opts.libraryRoot,
        targets,
        parts: partTargets.map(({ part, target }) => ({
          target,
          disc: part.disc,
          part: part.part,
          title: part.title,
          durationSeconds: part.durationSeconds,
        })),
        chapters: alternate ? [] : this.#embeddedChapters(probes, resolve),
        kind: multi ? "multi-file" : "single-file",
        container,
        quality: input.quality ?? null,
        isDefault: alternate ? false : (input.isDefault ?? true),
        totalDurationSeconds: resolve.totalDurationSeconds,
      };
      await requireAudiobookMetadata(authorizeMutate);
      const materialized = async (trx: Db) => {
        await lockAudiobookImportParents(trx, editionIdentityId);
        if ((await audiobookImportBinding(trx, editionIdentityId, 2)) !== binding)
          throw new AudiobookFulfillmentConflict("edition changed before journal materialization");
        await requireAudiobookMetadata(authorizeMutate, trx);
        await trx
          .insertInto("audiobook_import_fulfillments")
          .values({
            plan_id: plan.id,
            edition_identity_id: editionIdentityId,
            payload: JSON.stringify(payload),
            status: "pending",
            representation_id: null,
            created_at: nowIso(),
            completed_at: null,
          })
          .execute();
        await onPlanCreated?.(trx, plan.id);
        await requireAudiobookMetadata(authorizeMutate, trx);
      };
      if (onPlanCreated) {
        const transaction = this.db.transaction();
        await (
          isPostgresDb(this.db) ? transaction.setIsolationLevel("repeatable read") : transaction
        ).execute(async (trx) => {
          await lockBookIsbnWrite(trx);
          await new ImportExecutor(trx, { authorizeWrite }).createPlan(plan, materialized);
        });
      } else {
        await executor.createPlan(plan, materialized);
      }
      journaled = true;
    } finally {
      if (!journaled) await generated.cleanup().catch(() => undefined);
    }
    const report = await executor.execute(plan.id);
    if (report.status !== "completed")
      return {
        status: "rejected",
        representationId: null,
        files: [],
        chapterCount: 0,
        reason: "journaled import failed",
      };
    await generated.cleanup().catch(() => undefined);
    try {
      const fulfilled = await fulfillAudiobookImport(
        this.db,
        plan.id,
        editionIdentityId,
        this.opts.libraryRoot,
        authorizeMutate
      );
      return {
        status: "imported",
        ...fulfilled,
        fulfillmentPlanId: plan.id,
        reason: null,
        resolve,
      };
    } catch (error) {
      if (
        !(error instanceof AudiobookFulfillmentConflict) &&
        !(error instanceof EffectCapabilityError)
      )
        throw error;
      return {
        status: "review",
        representationId: null,
        files: partTargets.map((p) => p.target),
        chapterCount: 0,
        fulfillmentPlanId: plan.id,
        reason:
          error instanceof EffectCapabilityError
            ? "files placed; metadata pending until runtime permits recovery"
            : error.message,
        resolve,
      };
    }
  }

  /** Adopt embedded chapters (single-file: file chapters; multi-file: one chapter per part) unless a manual lock exists. */
  #embeddedChapters(
    probes: { path: string; probe: AudiobookProbe }[],
    resolve: ResolveResult
  ): ChapterInput[] {
    let incoming: ChapterInput[] = [];
    if (probes.length === 1 && probes[0]!.probe.chapters.length > 0) {
      incoming = probes[0]!.probe.chapters.map((c, i) => ({
        idx: i,
        title: c.title ?? `Chapter ${i + 1}`,
        startSeconds: c.startSeconds,
        endSeconds: c.endSeconds ?? null,
      }));
    } else if (resolve.parts.length > 1) {
      let cursor = 0;
      incoming = resolve.parts.map((p, i) => {
        const start = cursor;
        cursor += p.durationSeconds ?? 0;
        return {
          idx: i,
          title: p.title ?? `Part ${p.part}`,
          startSeconds: start,
          endSeconds: p.durationSeconds != null ? cursor : null,
        };
      });
    }
    return incoming;
  }
}

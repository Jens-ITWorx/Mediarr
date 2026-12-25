import { readComicArchivePolicy, ComicArchivePolicyError } from "./archive-policy.js";
import path from "node:path";
import { mkdir, readdir, lstat, rm } from "node:fs/promises";
import type { EffectCapability } from "@mediarr/effects";
import type { Db } from "@mediarr/database";
import { NamingEngine } from "@mediarr/naming";
import { AcquisitionExclusionRepository } from "@mediarr/domain";
import {
  containExistingPath,
  GeneralUnpackError,
  ImportExecutor,
  planImport,
  prepareDomainImport, admitDomainImport, completeDomainImport, executeDomainImport,
  readDomainImport, findDomainImport, retainDomainImportStaging, domainImportDigest,
  lockDomainImportEntity, lockDomainImportParent, assertDomainImportAttachment, DomainImportCompletionConflict,
  domainImportRecord, domainImportString, domainImportStrings, captureTargetContainment, verifyTargetContainment,
  sourceContentSnapshot, assertDomainImportAuthority,
  cleanupCompletedDomainImportStaging, prepareDomainImportProbe,
  type DomainImportAuthority, type DomainImportIntent, type CompletedDomainAsset,
  isMediarrInternalEntryName,
  type ImportPolicy,
} from "@mediarr/storage";
import { detectArchiveFormat, stageComicInfoUpdate, type RarExtractor } from "./archive.js";
import type { ComicInfo } from "./comicinfo.js";
import { parseIssueIdentifier } from "./issue-identifier.js";
import { ComicRepository } from "./repository.js";
import { scanComicFile } from "./library-scan.js";

/**
 * Import completed comic download(s) through the SHARED File Operation Journal — no comics-specific
 * mover. Composes: archive integrity validation → comic naming → planImport + ImportExecutor
 * (journaled, crash-safe) → file_asset reconciliation → link to the issue identity. A corrupt or
 * mismatched archive fails CLOSED (status "failed" + reason) so the caller can blocklist the
 * release and let the Hunt engine try the next candidate instead of re-importing the bad result.
 */

export interface ComicImportResult {
  status: "imported" | "failed" | "nothing_to_import" | "review";
  importedFiles: string[];
  linkedIssues: string[];
  reason: string | null;
}

export interface ComicImportOptions {
  assertActive?: (transaction?: Db) => Promise<void>;
  assertCurrentPolicy?: (transaction?: Db, source?: string) => Promise<void>;
  /** V3-C1 broker-bound FILESYSTEM_WRITE authorizer for the journaled import */
  authorizeWrite?: () => Promise<EffectCapability | null>;
  outputPath: string;
  /** Canonical registered download root that owns outputPath. */
  sourceRoot: string;
  resourceRef: string; // comic-issue:<id> | comic-volume:<seriesId>
  libraryRoot: string;
  importPolicy: ImportPolicy;
  preserveSource: boolean;
  namingEngine?: NamingEngine;
  rar?: RarExtractor;
  /**
   * Write Mediarr's series/issue metadata into ComicInfo.xml of the LIBRARY copy (master TODO 303).
   * The downloaded archive (possibly still seeding) is never modified: a tagged copy is staged and
   * imported instead. CBR archives and failed staging fall back to importing the original.
   */
  writeComicInfo?: boolean;
  /** staging directory for tagged copies (defaults to the OS temp dir) */
  stageDir?: string;
  completionAuthority?: DomainImportAuthority;
  acquisitionWitness?: Record<string, unknown>;
}

export interface ComicTagPatchInput {
  series: {
    title: string;
    publisher: string | null;
    start_year: number | null;
    total_issues: number | null;
    description?: string | null;
  };
  issue: { issueIdentifier: string; title: string | null; coverDate: string | null };
}

/** Mediarr's identity for this issue, as ComicInfo fields (only what is known). */
export function comicInfoPatch(input: ComicTagPatchInput): Partial<ComicInfo> {
  const date = /^(\d{4})(?:-(\d{2}))?/.exec(input.issue.coverDate ?? "");
  return {
    series: input.series.title,
    number: input.issue.issueIdentifier,
    ...(input.issue.title ? { title: input.issue.title } : {}),
    ...(input.series.publisher ? { publisher: input.series.publisher } : {}),
    ...(input.series.total_issues ? { count: input.series.total_issues } : {}),
    ...(input.series.start_year ? { volume: input.series.start_year } : {}),
    ...(date ? { year: Number(date[1]), ...(date[2] ? { month: Number(date[2]) } : {}) } : {}),
  };
}

export async function importComicGrabFiles(
  db: Db,
  opts: ComicImportOptions
): Promise<ComicImportResult> {
  try {
    return await importComicGrabFilesCore(db, opts);
  } catch (error) {
    if (error instanceof ComicArchivePolicyError || error instanceof DomainImportCompletionConflict)
      return { status: "review", importedFiles: [], linkedIssues: [], reason: error.message };
    throw error;
  }
}
async function importComicGrabFilesCore(
  db: Db,
  opts: ComicImportOptions
): Promise<ComicImportResult> {
  const initial = await readComicArchivePolicy(db, opts.resourceRef);
  const current = async (transaction: Db = db, source?: string) => {
    await opts.assertActive?.(transaction);
    const fresh = await readComicArchivePolicy(transaction, opts.resourceRef);
    if (fresh.revision !== initial.revision) throw new ComicArchivePolicyError();
    if (source && fresh.policy) {
      const format = detectArchiveFormat(source);
      if (!fresh.policy.allowedFormats.some((allowed) => allowed === format))
        throw new ComicArchivePolicyError();
    }
  };
  opts = { ...opts, assertCurrentPolicy: current };
  await assertDomainImportAuthority(db, comicAuthority(opts));
  const repo = new ComicRepository(db);
  const naming = opts.namingEngine ?? new NamingEngine();
  const [kind, id] = opts.resourceRef.split(":") as [string, string];
  // Before source traversal/validation/tag staging: recover exact original per-item contexts. A
  // consumed source or an existing target can never cause a fresh plan or GUID/name-based adoption.
  const operationRef = opts.completionAuthority?.operationRef ?? opts.completionAuthority?.jobId;
  let prior = db.selectFrom("domain_import_completions").select("plan_id").where("domain", "=", "comic");
  prior = kind === "comic-issue" ? prior.where("entity_id", "=", id) : prior.where("parent_id", "=", id);
  // A volume retry resumes its own grab, not an unrelated held issue in the same series. Any
  // competing per-issue context is still checked before that exact item's staging/admission.
  if (kind === "comic-volume" && operationRef) prior = prior.where("operation_ref", "=", operationRef);
  prior = prior.where(eb => eb.or([eb("status", "!=", "completed"), ...(operationRef ? [eb("operation_ref", "=", operationRef)] : [])]));
  const originals = await prior.orderBy("created_at").limit(129).execute();
  if (originals.length > 128) throw new DomainImportCompletionConflict("comic pack recovery budget exceeded");
  const recoveredFiles: string[] = [], recoveredIssues: string[] = [], recoveredSources = new Set<string>();
  for (const row of originals) {
    try {
      const original = await readDomainImport(db, row.plan_id);
      if (original.intent.data.resourceRef !== opts.resourceRef)
        throw new DomainImportCompletionConflict("original comic scope differs; review the original item", row.plan_id);
      const result = await recoverComicImport(db, row.plan_id, opts, true);
      recoveredFiles.push(...result.importedFiles); recoveredIssues.push(...result.linkedIssues);
      recoveredSources.add(original.intent.sourceKey);
    } catch (error) {
      return { status: "review", importedFiles: recoveredFiles, linkedIssues: recoveredIssues,
        reason: error instanceof DomainImportCompletionConflict ? error.message : `Original import ${row.plan_id} needs review; previously completed items remain recorded` };
    }
  }
  if (kind === "comic-issue" && originals.length) return { status: "imported", importedFiles: recoveredFiles, linkedIssues: recoveredIssues, reason: null };
  const archives = (await collectArchives(opts.outputPath, opts.sourceRoot))
    .filter(archive => !recoveredSources.has(domainImportDigest(path.resolve(archive))));
  for (const archive of archives) await current(db, archive);
  if (!archives.length) return recoveredFiles.length ? { status: "imported", importedFiles: recoveredFiles, linkedIssues: recoveredIssues, reason: null }
    : { status: "failed", importedFiles: [], linkedIssues: [], reason: "no comic archives (.cbz/.cbr) at output path" };

  // A RAR comic the available tools cannot read says nothing about the download: it waits for review
  // instead of being recorded as a broken release.
  for (const archive of archives) {
    if (detectArchiveFormat(archive) !== "cbr") continue;
    const reason = !(await opts.rar?.available())
      ? "no tool is available to open RAR comics (.cbr)"
      : await opts.rar!.inspect(archive).then(
          () => null,
          (error: unknown) =>
            error instanceof GeneralUnpackError && error.code === "EXTRACTOR_UNAVAILABLE" ? error.message : null
        );
    if (reason) return { status: "review", importedFiles: recoveredFiles, linkedIssues: recoveredIssues, reason };
  }

  if (kind === "comic-issue") {
    const foundIssue = await repo.getIssue(id);
    if (!foundIssue)
      return { status: "failed", importedFiles: [], linkedIssues: [], reason: "issue not found" };
    if (!(await repo.getSeries(foundIssue.seriesIdentityId)))
      return { status: "failed", importedFiles: [], linkedIssues: [], reason: "series not found" };
    // integrity gate: a corrupt archive must fail closed (blocklist), never import
    const archive = archives[0]!;
    const binding = await comicBinding(db, id, opts);
    const { issue, series } = binding;
    const sourceWitness = await sourceContentSnapshot(archive, undefined, opts.completionAuthority?.signal);
    const scan = await scanComicFile(archive, opts.rar);
    if (!scan.ok) {
      return {
        status: "failed",
        importedFiles: [],
        linkedIssues: [],
        reason: `archive failed validation: ${scan.issues.join("; ")}`,
      };
    }
    const target = comicTargetPath(naming, opts.libraryRoot, {
      series: series.title,
      year: series.start_year,
      issueIdentifier: issue.issueIdentifier,
      issueNumber: issue.issueNumber,
      title: issue.title,
      ext: path.extname(archive) || ".cbz",
    });
    const tagged = opts.writeComicInfo
      ? await stageTagged(archive, comicInfoPatch({ series, issue }), opts)
      : null;
    return journalComicImport(db, { source: tagged ?? archive, originalSource: archive, target, opts,
      issueId: issue.identityId, parentId: issue.seriesIdentityId, bindingDigest: binding.digest,
      originalFileAssetId: issue.fileAssetId, originalWanted: issue.wanted, facts: fileFacts(scan), staged: tagged !== null, sourceWitness });
  }

  if (kind === "comic-volume") {
    const series = await repo.getSeries(id);
    if (!series)
      return { status: "failed", importedFiles: [], linkedIssues: [], reason: "series not found" };
    const importedFiles: string[] = [...recoveredFiles];
    const linkedIssues: string[] = [...recoveredIssues];
    const seriesWitness = domainImportDigest(comicSeriesBinding(series));
    for (const archive of archives) {
      try {
        await current(db, archive);
      } catch (error) {
        if (error instanceof ComicArchivePolicyError)
          return { status: "review", importedFiles, linkedIssues, reason: error.message };
        throw error;
      }
      const sourceWitness = await sourceContentSnapshot(archive, undefined, opts.completionAuthority?.signal);
      const scan = await scanComicFile(archive, opts.rar);
      if (!scan.ok) continue; // skip a corrupt file in a pack; the rest still import
      const issueIdentifier =
        scan.issueIdentifier ?? parseIssueIdentifier(path.basename(archive)).display;
      const issueId = await repo.upsertIssue(id, { issueIdentifier });
      // A different originating grab may already own this issue's incomplete journal.
      const held = await findDomainImport(db, "comic", issueId, operationRef);
      if (held) {
        try {
          const result = await recoverComicImport(db, held.intent.planId, opts, true);
          importedFiles.push(...result.importedFiles); linkedIssues.push(...result.linkedIssues); continue;
        } catch (error) {
          opts.completionAuthority?.signal?.throwIfAborted();
          return { status: "review", importedFiles, linkedIssues, reason: error instanceof DomainImportCompletionConflict
            ? error.message : `Original import ${held.intent.planId} needs review; previously completed items remain recorded` };
        }
      }
      const binding = await comicBinding(db, issueId, opts);
      const issue = binding.issue;
      const pinnedSeries = binding.series;
      if (domainImportDigest(comicSeriesBinding(binding.series)) !== seriesWitness)
        throw new DomainImportCompletionConflict("comic pack series/naming metadata changed during archive inspection");
      const target = comicTargetPath(naming, opts.libraryRoot, {
        series: pinnedSeries.title,
        year: pinnedSeries.start_year,
        issueIdentifier: issue.issueIdentifier,
        issueNumber: issue.issueNumber,
        title: issue.title,
        ext: path.extname(archive) || ".cbz",
      });
      const tagged =
        opts.writeComicInfo
          ? await stageTagged(
              archive,
              comicInfoPatch({
                series: pinnedSeries,
                issue: { issueIdentifier: issue.issueIdentifier, title: issue.title, coverDate: issue.coverDate },
              }),
              opts
            )
          : null;
      try {
        const result = await journalComicImport(db, { source: tagged ?? archive, originalSource: archive, target, opts,
          issueId, parentId: id, bindingDigest: binding.digest, originalFileAssetId: issue.fileAssetId, originalWanted: issue.wanted,
          facts: fileFacts(scan), staged: tagged !== null, sourceWitness });
        importedFiles.push(...result.importedFiles); linkedIssues.push(...result.linkedIssues);
      } catch (error) {
        if (error instanceof ComicArchivePolicyError || error instanceof DomainImportCompletionConflict)
          return { status: "review", importedFiles, linkedIssues, reason: error.message };
        throw error;
      }
    }
    if (importedFiles.length === 0) {
      return {
        status: "failed",
        importedFiles: [],
        linkedIssues: [],
        reason: "no valid issues imported from the pack",
      };
    }
    return { status: "imported", importedFiles, linkedIssues, reason: null };
  }

  return {
    status: "nothing_to_import",
    importedFiles: [],
    linkedIssues: [],
    reason: `unsupported comic ref "${kind}"`,
  };
}

function fileFacts(scan: Awaited<ReturnType<typeof scanComicFile>>) {
  const format =
    scan.inspected && (scan.format === "cbz" || scan.format === "cbr") ? scan.format : null;
  const observed = scan.inspected && format ? scan.imageCount : null;
  const declared = scan.comicInfo?.pageCount;
  return {
    detectedArchiveFormat: format,
    observedPageCount: observed,
    observedPageCountSource: observed === null ? null : "archive-image-entry-inspection",
    declaredPageCount: Number.isInteger(declared) && declared! >= 0 ? declared! : null,
    declaredPageCountSource:
      Number.isInteger(declared) && declared! >= 0 ? "comicinfo-page-count" : null,
  } as const;
}

// -- helpers -----------------------------------------------------------------

function comicTargetPath(
  naming: NamingEngine,
  libraryRoot: string,
  ctx: {
    series: string;
    year: number | null;
    issueIdentifier: string;
    issueNumber: number | null;
    title: string | null;
    ext: string;
  }
): string {
  const named = naming.comic({
    series: ctx.series,
    year: ctx.year,
    issueIdentifier: ctx.issueIdentifier,
    issueNumber: ctx.issueNumber,
    title: ctx.title,
    extension: ctx.ext,
  });
  return path.resolve(named.fullPath(libraryRoot));
}

/** A tagged copy in staging, or null when the original should be imported as-is. */
async function stageTagged(
  archive: string,
  patch: Partial<ComicInfo>,
  opts: ComicImportOptions
): Promise<string | null> {
  if (detectArchiveFormat(archive) !== "cbz") return null;
  if (opts.stageDir) await mkdir(opts.stageDir, { recursive: true });
  const staged = await stageComicInfoUpdate(
    archive,
    patch,
    opts.stageDir ? { stageDir: opts.stageDir } : {}
  );
  return staged.ok && staged.stagedPath ? staged.stagedPath : null;
}

function comicAuthority(opts: ComicImportOptions): DomainImportAuthority {
  const base = opts.completionAuthority;
  return { authorizeMutation: async () => null, ...base,
    assertCurrent: async db => { await base?.assertCurrent?.(db); await opts.assertActive?.(db); await opts.assertCurrentPolicy?.(db); } };
}

/** No credentials leave this witness: only immutable grab identity and current config digests. */
export async function readComicImportAcquisitionWitness(db: Db, grabId: string): Promise<Record<string, unknown>> {
  const grab = await db.selectFrom("grabs").selectAll().where("id", "=", grabId).executeTakeFirst();
  if (!grab || !grab.resource_ref?.startsWith("comic-") || !["completed", "imported"].includes(grab.status) || !grab.download_client_id)
    throw new DomainImportCompletionConflict("original comic grab is no longer importable");
  const client = await db.selectFrom("download_clients").selectAll().where("id", "=", grab.download_client_id).executeTakeFirst();
  if (!client || client.enabled !== 1) throw new DomainImportCompletionConflict("original comic client is unavailable or disabled");
  const contract = await db.selectFrom("seed_contracts").select("id").where("grab_id", "=", grabId).executeTakeFirst();
  return { grabId, clientId: client.id, grabDigest: domainImportDigest([grab.id, grab.resource_ref,
    grab.download_client_id, grab.external_client_job_id, grab.output_path, grab.actor_user_id ?? null, grab.idempotency_key]),
    clientDigest: domainImportDigest(client), seedContractId: contract?.id ?? null, preserveSource: contract !== undefined };
}

async function comicBinding(db: Db, issueId: string, opts: ComicImportOptions) {
  await lockDomainImportEntity(db, "comic", issueId);
  const repo = new ComicRepository(db), issue = await repo.getIssue(issueId);
  if (!issue) throw new DomainImportCompletionConflict("comic issue is missing");
  await lockDomainImportParent(db, "comic", issue.seriesIdentityId);
  const series = await repo.getSeries(issue.seriesIdentityId);
  if (!series) throw new DomainImportCompletionConflict("comic series is missing");
  if (await new AcquisitionExclusionRepository(db).find({ resourceRef: opts.resourceRef }) ||
    await new AcquisitionExclusionRepository(db).find({ resourceRef: `comic-issue:${issueId}` }))
    throw new DomainImportCompletionConflict("a current acquisition exclusion prevents comic completion");
  const policy = await readComicArchivePolicy(db, opts.resourceRef);
  const setting = await db.selectFrom("app_settings").select("value").where("key", "=", "comics.writeComicInfo").executeTakeFirst();
  const acquisition = opts.acquisitionWitness?.grabId;
  const currentAcquisition = typeof acquisition === "string" ? await readComicImportAcquisitionWitness(db, acquisition) : null;
  if (domainImportDigest(currentAcquisition) !== domainImportDigest(opts.acquisitionWitness ?? null))
    throw new DomainImportCompletionConflict("comic grab/client configuration changed");
  if (currentAcquisition && currentAcquisition.preserveSource !== opts.preserveSource)
    throw new DomainImportCompletionConflict("current comic seed contract requires a different source-preservation policy");
  const digest = domainImportDigest({ issue: [issue.identityId, issue.seriesIdentityId, issue.issueIdentifier,
    issue.issueNumber, issue.issueKind, issue.editionType, issue.title, issue.coverDate, issue.monitored],
    series: comicSeriesBinding(series), revision: policy.revision, currentTagSetting: setting?.value ?? null,
    configured: [opts.libraryRoot, opts.sourceRoot, opts.resourceRef, opts.importPolicy, opts.preserveSource, opts.writeComicInfo ?? false], acquisition: currentAcquisition });
  return { issue, series, digest };
}
function comicSeriesBinding(series: NonNullable<Awaited<ReturnType<ComicRepository["getSeries"]>>>) {
  return [series.identity_id, series.title, series.publisher, series.start_year, series.total_issues, series.description, series.monitored];
}
async function assertComicBinding(db: Db, intent: DomainImportIntent, opts: ComicImportOptions, assets: CompletedDomainAsset[], completed: boolean) {
  if (intent.data.resourceRef !== opts.resourceRef) throw new DomainImportCompletionConflict("comic resource scope changed", intent.planId);
  const current = await comicBinding(db, intent.entityId, opts);
  await assertDomainImportAttachment(db, intent, { digest: current.digest, fileAssetId: current.issue.fileAssetId,
    wanted: current.issue.wanted, assets, completed, resourceRef: `comic-issue:${intent.entityId}` });
}

async function journalComicImport(db: Db, input: {
  source: string; originalSource: string; target: string; opts: ComicImportOptions; issueId: string; parentId: string;
  bindingDigest: string; originalFileAssetId: string | null; originalWanted: boolean; facts: ReturnType<typeof fileFacts>; staged: boolean;
  sourceWitness: Awaited<ReturnType<typeof sourceContentSnapshot>>;
}): Promise<ComicImportResult> {
  const { opts } = input;
  let admitted: string | null = null;
  const stagingRoot = input.staged ? path.dirname(input.source) : null;
  try {
    const original = await containExistingPath(opts.sourceRoot, input.originalSource);
    if (!original) throw new DomainImportCompletionConflict("comic original source left its registered root");
    const sourceContainment = await captureTargetContainment(opts.sourceRoot, original);
    const freshSource = await sourceContentSnapshot(original, input.sourceWitness.identity, opts.completionAuthority?.signal);
    if (freshSource.sha256 !== input.sourceWitness.sha256 || freshSource.mtimeNs !== input.sourceWitness.mtimeNs ||
      freshSource.ctimeNs !== input.sourceWitness.ctimeNs)
      throw new DomainImportCompletionConflict("original comic archive changed during inspection/tag staging");
    const probe = await prepareDomainImportProbe({ libraryRoot: opts.libraryRoot, targetPaths: [input.target],
      authorizeWrite: opts.authorizeWrite ?? (async () => null), assertCurrent: async () => {
        await assertDomainImportAuthority(db, comicAuthority(opts));
        const fresh = await comicBinding(db, input.issueId, opts);
        if (fresh.digest !== input.bindingDigest || fresh.issue.fileAssetId !== input.originalFileAssetId || fresh.issue.wanted !== input.originalWanted)
          throw new DomainImportCompletionConflict("current canonical source, policy or destination differs");
      } });
    const plan = await planImport({ authorizeProbe: probe.authorizeProbe,
      files: [{ sourcePath: input.source, targetPath: input.target, role: "media" }],
      policy: input.staged ? { preferHardlink: false, allowReflink: false, allowMove: true } : opts.importPolicy,
      preserveSource: input.staged ? false : opts.preserveSource,
      retainCopiedSource: true });
    const authority = comicAuthority(opts);
    const intent = await prepareDomainImport(db, { domain: "comic", entityId: input.issueId, parentId: input.parentId,
      sourceKey: domainImportDigest(path.resolve(input.originalSource)), bindingDigest: input.bindingDigest,
      libraryRoot: opts.libraryRoot, sourceRoot: opts.sourceRoot, ...(stagingRoot ? { stagingRoot } : {}), plan, targetEvidence: probe.evidence,
      data: { originalFileAssetId: input.originalFileAssetId, originalWanted: input.originalWanted,
        resourceRef: opts.resourceRef, facts: input.facts,
        sourceRoot: opts.sourceRoot, originalSource: input.originalSource, sourceContainment,
        originalSourceWitness: input.sourceWitness,
        preserveSource: opts.preserveSource, writeComicInfo: opts.writeComicInfo ?? false,
        acquisitionWitness: opts.acquisitionWitness ?? null }, authority });
    admitted = plan.id;
    await new ImportExecutor(db, { authorizeWrite: opts.authorizeWrite ?? (async () => null) }).createPlan(plan,
      trx => admitDomainImport(trx, intent, authority, async () => {
        if (!(await verifyTargetContainment(sourceContainment))) throw new DomainImportCompletionConflict("comic source containment changed", plan.id);
        await assertComicBinding(trx, intent, opts, [], false);
      }));
    return await recoverComicImport(db, plan.id, opts, true);
  } finally {
    if (stagingRoot && (!admitted || !(await retainDomainImportStaging(db, admitted, stagingRoot).catch(() => true))))
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Metadata completion uses every original receipt; it never rescans or tags the downloaded archive. */
export async function recoverComicImport(db: Db, planId: string, opts: ComicImportOptions, resume = false): Promise<ComicImportResult> {
  const original = await readDomainImport(db, planId);
  if (original.intent.domain !== "comic") throw new DomainImportCompletionConflict("wrong completion domain", planId);
  const authority = comicAuthority(opts);
  if (resume) await executeDomainImport(db, planId, authority, { authorizeWrite: opts.authorizeWrite ?? (async () => null),
    assertBinding: (db, intent) => assertComicBinding(db, intent, opts, [], false) });
  const result = await completeDomainImport(db, planId, authority, {
    assertBinding: (db, intent, assets, completed) => assertComicBinding(db, intent, opts, assets, completed),
    link: async (trx, intent, assets): Promise<ComicImportResult> => {
      const raw = domainImportRecord(intent.data.facts);
      const format = raw.detectedArchiveFormat;
      if (format !== null && format !== "cbz" && format !== "cbr" && format !== "pdf")
        throw new DomainImportCompletionConflict("invalid recorded comic format", planId);
      const count = (value: unknown) => {
        if (value === null) return null;
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
          throw new DomainImportCompletionConflict("invalid recorded comic page count", planId);
        return value;
      };
      const text = (value: unknown) => value === null ? null : domainImportString(value);
      await new ComicRepository(trx).linkIssueFile(intent.entityId, assets[0]!.fileAssetId, {
        detectedArchiveFormat: format, observedPageCount: count(raw.observedPageCount),
        observedPageCountSource: text(raw.observedPageCountSource), declaredPageCount: count(raw.declaredPageCount),
        declaredPageCountSource: text(raw.declaredPageCountSource) });
      return { status: "imported", importedFiles: [assets[0]!.path], linkedIssues: [intent.entityId], reason: null };
    },
    parseResult: (value): ComicImportResult => {
      const result = domainImportRecord(value);
      if (result.status !== "imported" || result.reason !== null) throw new DomainImportCompletionConflict("invalid comic completion result", planId);
      return { status: "imported", importedFiles: domainImportStrings(result.importedFiles), linkedIssues: domainImportStrings(result.linkedIssues), reason: null };
    },
  });
  await cleanupCompletedDomainImportStaging(db, planId, authority, opts.authorizeWrite ?? (async () => null)).catch(() => undefined);
  return result;
}

async function collectArchives(root: string, sourceRoot: string): Promise<string[]> {
  const isArchive = (p: string): boolean =>
    /\.(cbz|cbr)$/i.test(p) || detectArchiveFormat(p) === "cbz" || detectArchiveFormat(p) === "cbr";
  const st = await lstat(root).catch(() => null);
  if (!st) return [];
  if (st.isFile()) {
    const contained = await containExistingPath(sourceRoot, root);
    return contained && isArchive(contained) ? [contained] : [];
  }
  if (!st.isDirectory()) return [];
  const out: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (isMediarrInternalEntryName(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        const contained = await containExistingPath(sourceRoot, full);
        if (contained && isArchive(contained)) out.push(contained);
      }
    }
  };
  await walk(root);
  return out.sort();
}

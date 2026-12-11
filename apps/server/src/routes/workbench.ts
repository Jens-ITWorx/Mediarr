import { containPublicVideoSource,canRegisterExistingVideoFile,videoReviewRevision } from "../services/videoExistingRegistration.js";
import { RepresentationProfileRepository } from "@mediarr/domain";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { planItemSchema } from "@mediarr/contracts/requests/workbench";
import {
  postWorkbenchExistingLibrariesScanBodySchema,
  getWorkbenchRepresentationGapsQuerySchema,
  getWorkbenchUnregisteredMediaByCandidateIdTargetsParamsSchema,
  requestSchema_3819946c5d,
  getWorkbenchRepairsQuerySchema,
  getWorkbenchDiscoverQuerySchema,
  getWorkbenchOrphansQuerySchema,
  postWorkbenchStrikesByFingerprintForgiveParamsSchema,
  postWorkbenchOrphansPreviewBodySchema,
  postWorkbenchPlansBodySchema,
  getWorkbenchBrowseQuerySchema,
  postWorkbenchScanBodySchema,
  postWorkbenchReconciliationByIdRejectBodySchema,
  requestSchema_ad69493013,
  postWorkbenchRepresentationGapsApplyBodySchema_9006,
  getWorkbenchMovieSlotTargetQuerySchema,
  getWorkbenchMovieSlotReviewQuerySchema,
  getWorkbenchEpisodeSlotTargetQuerySchema,
  getWorkbenchSeriesEpisodesQuerySchema,
  postWorkbenchUnregisteredMediaByCandidateIdBindBodySchema,
  postWorkbenchQuarantineByIdResolveBodySchema,
  postWorkbenchOrphansApplyBodySchema,
  getWorkbenchPlansByIdParamsSchema,
  postWorkbenchPlanBodySchema,
  getWorkbenchUnregisteredMediaByCandidateIdTargetsQuerySchema,
  postWorkbenchRepresentationGapsApplyBodySchema,
  postWorkbenchExistingLibrariesJobsByIdCancelParamsSchema,
  postWorkbenchUnregisteredMediaAnalyzeBodySchema,
} from "@mediarr/contracts/requests/workbench";
import type { Db } from "@mediarr/database";
import {
  containPath,
  containWritablePath,
  discoverUnregisteredMedia,
  unregisteredMediaAnalysisDomain,
  unregisteredMediaDomainForRoot,
  WorkbenchPathError,
  planHash as workbenchPlanHash,
  WorkbenchRepairError,
  type PlanItemInput,
  type WorkbenchMapping,
} from "@mediarr/workbench";
import type { FastifyInstance } from "fastify";
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import {
  ADULT_INTEGRITY_REPORT_KEY,
  adultFileAssetIds,
  adultNotFound,
  isAdultRootId,
  mentionsAdult,
  privacyScope,
  freshPrivacyScope,
  scopeList,
} from "../services/adultScope.js";
import { AudiobookPartGapReconciliationService } from "../services/audiobookPartGapReconciliation.js";
import { BookFormatGapReconciliationService } from "../services/bookFormatGapReconciliation.js";
import {
  countInterruptedBookImports,
  findInterruptedBookPlacements,
  withInterruptedBookPlacements,
  type BookPlacementScan,
} from "../services/bookPlacementRecovery.js";
import { ComicGapReconciliationService } from "../services/comicGapReconciliation.js";
import { existingDomains, type ExistingLibraryReport } from "../services/existing-library.js";
import { browseActivityFolder } from "../services/activityPathBrowser.js";
import { currentAdminReadScope } from "../services/currentAdminReadScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import { prepareWorkbenchScan, readWorkbenchScan } from "../services/workbenchScan.js";
import {
  addIgnoredFolder,
  ignoredAncestor,
  listIgnoredFolders,
  normalizeIgnoredRelative,
  removeIgnoredFolder,
} from "../services/workbenchIgnoredFolders.js";
import { PodcastGapReconciliationService } from "../services/podcastGapReconciliation.js";
import {
  attachRepresentationGapRepairs,
  representationGapReport,
} from "../services/representationGapIntegrity.js";
import {
  RepresentationGapRepairError,
  RepresentationGapRepairService,
} from "../services/representationGapRepair.js";
import { recordReleaseAction } from "../services/releaseActionHistory.js";
import type { Runtime } from "../services/runtime.js";
import { currentVideoComparisonScope } from "../services/videoComparisonAccess.js";
import { videoLibraryVisibilityPredicate } from "../services/videoLibraryFilters.js";
import {
  readWorkbenchTargetEvidence,
  WorkbenchTargetEvidenceError,
} from "../services/workbench-target-evidence.js";
import {
  UnregisteredMediaBindingError,
  UnregisteredMediaBindingService,
} from "../services/unregistered-media-binding.js";

/**
 * Manual Import & Repair Workbench API (M30). ONE generic cross-domain surface: discover sources
 * INSIDE registered roots → inspect evidence-rich matches + ownership + Media Truth → create a
 * DURABLE reviewed plan → execute that plan by id.
 *
 * Two invariants shape this module:
 *  1. No arbitrary host path is ever accepted. Every caller-supplied path is proven to resolve inside
 *     a registered root (symlinks resolved) before it is touched — the workbench is not a file browser.
 *  2. Execution never accepts effects from the client. It takes a plan id; the reviewed effects and
 *     the evidence they were judged against come from the database and are re-verified before any
 *     filesystem operation.
 */

const INTEGRITY_REPORT_KEY = "integrity.lastReport";
const PREFLIGHT_REPAIR_LIMIT = 5000;
const PREFLIGHT_INTEGRITY_LIMIT = 500;

function integrityReport(value: unknown): { scannedAt?: unknown; unknownFiles?: unknown } | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as { scannedAt?: unknown; unknownFiles?: unknown })
    : null;
}

function comparablePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLocaleLowerCase("en-US") : resolved;
}

/** Lexical containment (the report stores resolved scan paths); used only to hide, never to allow. */
function isWithinRoot(rootPath: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(rootPath), path.resolve(candidate));
  return relative === "" || (!(relative === ".." || relative.startsWith(`..${path.sep}`)) && !path.isAbsolute(relative));
}

function physicalKey(deviceId: string, inode: string): string {
  return `${deviceId}\u0000${inode}`;
}

async function readIntegrityReport(
  db: Db,
  key: string
): Promise<{ scannedAt?: unknown; unknownFiles?: unknown }> {
  const reportRow = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", key)
    .executeTakeFirst();
  if (!reportRow) return {};
  try {
    return integrityReport(JSON.parse(reportRow.value)) ?? {};
  } catch {
    // A malformed historical report is never discovery authority. Returning no candidates asks
    // the operator to refresh the underlying observation rather than guessing at host paths.
    return {};
  }
}

function reportUnknownFiles(report: { unknownFiles?: unknown }): string[] {
  return Array.isArray(report.unknownFiles)
    ? report.unknownFiles.filter((value): value is string => typeof value === "string")
    : [];
}

/**
 * Turns the last durable Library Integrity observation into current Workbench evidence. The report
 * itself is not trusted as current: every item is re-contained, lstat/stat paired and compared to
 * current inventory/ownership before it can be offered for analysis.
 */
/**
 * Journal-derived Book placements are recomputed for every list/preflight read. A follow-up targets/
 * bind/analyze call for a candidate the operator just reviewed may reuse that projection briefly; the
 * binding transaction itself still re-proves containment, physical identity and registration.
 */
const PLACEMENT_REUSE_MS = 30_000;
const placementCache = new WeakMap<Db, Map<boolean, { at: number; scan: BookPlacementScan }>>();

async function integrityUnknownMedia(
  db: Db,
  runtime: Runtime,
  adultVisible: boolean,
  options: { reusePlacements?: boolean } = {}
) {
  // The public report never contains the adult library root (master TODO 259); its findings live
  // in a separate private report that is read only inside the adult privacy scope.
  const [report, adultReport] = await Promise.all([
    readIntegrityReport(db, INTEGRITY_REPORT_KEY),
    adultVisible ? readIntegrityReport(db, ADULT_INTEGRITY_REPORT_KEY) : Promise.resolve(null),
  ]);
  // Defence in depth: a report written before the split could still name a path under the adult
  // root; outside the scope such a path takes no part in discovery.
  const adultRoot = adultVisible
    ? null
    : (runtime.workbench.roots().find((root) => isAdultRootId(root.id)) ?? null);
  const unknownFiles = [
    ...reportUnknownFiles(report).filter(
      (value) => adultRoot === null || !isWithinRoot(adultRoot.path, value)
    ),
    ...(adultReport ? reportUnknownFiles(adultReport) : []),
  ];
  const observedUniquePaths = new Set(unknownFiles).size;
  const [assets, ownedPhysical] = await Promise.all([
    db.selectFrom("file_assets").select("path").execute(),
    db
      .selectFrom("ownership_claims")
      .innerJoin("physical_files", "physical_files.id", "ownership_claims.physical_file_id")
      .select(["physical_files.device_id", "physical_files.inode"])
      .where("ownership_claims.active", "=", 1)
      .where("ownership_claims.owner_kind", "=", "library")
      .execute(),
  ]);
  const registeredPaths = new Set(assets.map((asset) => comparablePath(asset.path)));
  const registeredPhysical = new Set(
    ownedPhysical.map((row) => physicalKey(row.device_id, row.inode))
  );
  const roots = runtime.workbench.roots().filter((root) => adultVisible || !isAdultRootId(root.id));
  const discover = (paths: Iterable<string>) =>
    discoverUnregisteredMedia({
      paths,
      roots,
      isRegistered: (identity) =>
        registeredPaths.has(comparablePath(identity.path)) ||
        registeredPhysical.has(physicalKey(identity.deviceId, identity.inode)),
    });
  // Ledger #282: journaled Book placements whose follow-through was interrupted are durable recovery
  // evidence even before (or between) Library Integrity scans. Detection is read-only.
  const cached = placementCache.get(db)?.get(adultVisible);
  const reuse = options.reusePlacements && cached && Date.now() - cached.at < PLACEMENT_REUSE_MS;
  const scan = reuse
    ? cached.scan
    : await findInterruptedBookPlacements(db, roots, {
        // Mirror the Integrity privacy filter: an adult root nested under the Book root and
        // private-correlation journals take no part outside the adult scope.
        hiddenRoots: adultRoot ? [adultRoot.path] : [],
        hidePrivateCorrelations: !adultVisible,
        isRegistered: (identity) =>
          registeredPaths.has(comparablePath(identity.path)) ||
          registeredPhysical.has(physicalKey(identity.deviceId, identity.inode)),
      });
  if (!reuse) {
    if (!placementCache.has(db)) placementCache.set(db, new Map());
    placementCache.get(db)!.set(adultVisible, { at: Date.now(), scan });
  }
  const integrityCandidates = await discover(unknownFiles);
  const candidates = await withInterruptedBookPlacements(
    integrityCandidates,
    unknownFiles,
    scan.placements,
    discover,
    comparablePath
  );
  return {
    scannedAt: typeof report.scannedAt === "string" ? report.scannedAt : null,
    observed: unknownFiles.length,
    observedUniquePaths,
    /** Integrity-derived candidates only; journal findings must not mask Integrity truncation. */
    integrityEvaluated: integrityCandidates.length,
    interruptedBookImports: countInterruptedBookImports(candidates),
    interruptedBookImportsTruncated: scan.truncated,
    candidates,
  };
}

const UNREGISTERED_SUMMARY_TTL_MS = 60_000;

const unregisteredSummaryQuery = z
  .object({ domain: z.enum(["movie", "series", "comic", "book", "audiobook", "music", "podcast", "creator", "rom"]) })
  .strict();

/** OM017: distinct folders (per root) and files of one domain among `available` findings. */
export function unregisteredFolderCount(
  candidates: readonly { status: string; domain: string | null; rootId: string | null; relativePath: string | null }[],
  domain: string
): { folders: number; files: number } {
  const folders = new Set<string>();
  let files = 0;
  for (const candidate of candidates) {
    if (candidate.status !== "available" || candidate.domain !== domain || !candidate.relativePath) continue;
    files += 1;
    const parts = candidate.relativePath.split(/[\\/]/);
    folders.add(`${candidate.rootId ?? ""}\u0000${parts.slice(0, -1).join("/")}`);
  }
  return { folders: folders.size, files };
}

function unregisteredSummary(
  observed: number,
  candidates: Awaited<ReturnType<typeof integrityUnknownMedia>>["candidates"]
) {
  return {
    observed,
    available: candidates.filter((candidate) => candidate.status === "available").length,
    registered: candidates.filter((candidate) => candidate.status === "registered").length,
    stale: candidates.filter((candidate) => candidate.status === "stale").length,
    interruptedBookImports: countInterruptedBookImports(candidates),
  };
}

/** Map a containment failure to a stable API error instead of leaking host filesystem detail. */
function toApiError(err: unknown): never {
  if (err instanceof WorkbenchRepairError) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.message_77b302af2e", {
        apiValue0: `${err.code}`,
        apiValue1: `${err.message}`,
      }),
      409
    );
  }
  if (err instanceof WorkbenchPathError && err.detail === "CURSOR_INVALID") {
    // a stale or forged continuation: the client offers "rescan from the start"
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.the_listing_position_is_no_fb16685853"),
      409,
      { reason: "CURSOR_INVALID" }
    );
  }
  if (err instanceof WorkbenchPathError) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.message_77b302af2e", {
        apiValue0: `${err.code}`,
        apiValue1: `${err.detail ?? err.message}`,
      }),
      400
    );
  }
  throw err;
}

export function registerWorkbenchRoutes(
  app: FastifyInstance,
  _db: Db,
  runtime: Runtime,
  databaseDriver: "sqlite" | "postgres" = "sqlite"
): void {
  const unregisteredBindings = new UnregisteredMediaBindingService(
    _db,
    () => runtime.workbench.roots(),
    databaseDriver
  );
  const representationGapRepairs = new RepresentationGapRepairService(
    _db,
    databaseDriver,
    runtime.workbench.roots()
  );
  const podcastGapRepairs = new PodcastGapReconciliationService(
    _db,
    databaseDriver,
    runtime.workbench.roots()
  );
  const bookFormatGapRepairs = new BookFormatGapReconciliationService(
    _db,
    databaseDriver,
    runtime.workbench.roots()
  );
  const audiobookPartGapRepairs = new AudiobookPartGapReconciliationService(
    _db,
    databaseDriver,
    runtime.workbench.roots()
  );
  const comicGapRepairs = new ComicGapReconciliationService(
    _db,
    databaseDriver,
    runtime.workbench.roots()
  );
  const orphanRemediation = runtime.orphanRemediation;

  /**
   * Resolve a current candidate within the caller's privacy scope. Outside the adult scope the
   * private adult report is never read, so an adult finding (stale ones included) simply does not
   * exist and answers exactly like any unknown or changed id.
   */
  async function currentUnregisteredCandidate(
    req: Parameters<typeof privacyScope>[0],
    candidateId: string
  ) {
    const result = await integrityUnknownMedia(_db, runtime, (await privacyScope(req, _db)).adult, {
      reusePlacements: true,
    });
    const candidate = result.candidates.find((item) => item.id === candidateId);
    if (!candidate)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.unregistered_media_evidence_changed_refresh_c5250518ec"),
        409
      );
    return candidate;
  }

  function isAdultCandidate(candidate: { rootId: string | null; domain: string | null }): boolean {
    return isAdultRootId(candidate.rootId) || candidate.domain === "adult";
  }

  function bindingApiError(error: unknown): never {
    if (error instanceof UnregisteredMediaBindingError)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.message_77b302af2e", {
          apiValue0: `${error.code}`,
          apiValue1: `${error.message}`,
        }),
        409
      );
    throw error;
  }

  app.get(
    "/workbench/browse",
    {
      schema: {
        querystring: getWorkbenchBrowseQuerySchema,
      },
    },
    async (req) => {
      const scope = await currentAdminReadScope(req, _db);
      const roots = runtime.workbench.roots(), rootsRevision = JSON.stringify(roots);
      const q = req.query as { rootId: string; relative: string; offset: number };
      // the adult library root does not exist outside the adult privacy scope
      if (isAdultRootId(q.rootId) && !(await privacyScope(req, _db)).adult) throw adultNotFound();
      try {
        const page = await browseActivityFolder(roots, q.rootId, q.relative, q.offset, scope.adult);
        // OP102: mark folders the operator chose to ignore (the current one and its subfolders)
        const ignored = await listIgnoredFolders(_db, q.rootId);
        const current = ignoredAncestor(page.relativePath, ignored);
        if ((await currentAdminReadScope(req, _db)).key !== scope.key || JSON.stringify(runtime.workbench.roots()) !== rootsRevision)
          throw new AppError(ErrorCode.FORBIDDEN, "The current folder read scope changed.", 403);
        return {
          ...page,
          ignored: current ? { id: current.id, relativePath: current.relativePath } : null,
          entries: page.entries.map((entry) => ({
            ...entry,
            ignored: entry.directory && ignoredAncestor(entry.relativePath, ignored) !== null,
          })),
        };
      } catch (err) {
        return toApiError(err);
      }
    }
  );

  // OP102: folders hidden from the import browser. Hiding is bookkeeping only: no disk access.
  app.get("/workbench/ignored-folders", { schema: { tags: ["workbench"] } }, async (req) => {
    requireAdmin(req);
    const adult = (await privacyScope(req, _db)).adult;
    const roots = runtime.workbench.roots().filter((r) => adult || !isAdultRootId(r.id));
    const byId = new Map(roots.map((root) => [root.id, root]));
    const rows = (await listIgnoredFolders(_db)).filter(
      (row) => adult || !isAdultRootId(row.rootId)
    );
    return {
      folders: rows.map((row) => ({
        ...row,
        rootPath: byId.get(row.rootId)?.path ?? null,
      })),
    };
  });
  app.post("/workbench/ignored-folders", { schema: { tags: ["workbench"] } }, async (req, reply) => {
    const authorize = currentAdminDatabaseWrite(req, runtime, "workbench.ignored-folder.add");
    const parsed = z
      .object({ rootId: z.string().min(1).max(200), relativePath: z.string().max(4096) })
      .strict()
      .safeParse(req.body);
    const body = parsed.success ? parsed.data : { rootId: "", relativePath: "" };
    if (isAdultRootId(body.rootId) && !(await privacyScope(req, _db)).adult) throw adultNotFound();
    const root = runtime.workbench.roots().find((r) => r.id === body.rootId);
    const relativePath = normalizeIgnoredRelative(body.relativePath);
    if (!root || !relativePath)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.workbench_ignore_folder_invalid"),
        400
      );
    const folder = await _db.transaction().execute(async (trx) => {
      await authorize(trx);
      return addIgnoredFolder(trx, root.id, relativePath);
    });
    reply.code(201);
    return { folder };
  });
  app.delete("/workbench/ignored-folders/:id", { schema: { tags: ["workbench"] } }, async (req) => {
    const authorize = currentAdminDatabaseWrite(req, runtime, "workbench.ignored-folder.remove");
    const { id } = req.params as { id: string };
    const row = (await listIgnoredFolders(_db)).find((folder) => folder.id === id);
    if (!row || (isAdultRootId(row.rootId) && !(await privacyScope(req, _db)).adult))
      throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.workbench_ignore_folder_not_found"), 404);
    await _db.transaction().execute(async (trx) => {
      await authorize(trx);
      await removeIgnoredFolder(trx, id);
    });
    return { removed: true };
  });
  app.get("/workbench/existing-libraries", async (req) => {
    requireAdmin(req);
    const registered = runtime.workbench
      .roots()
      .filter((r) => r.kind === "library" && existingDomains.some((d) => d === r.domain));
    const roots = await Promise.all(
      registered.map(async (r) => {
        const available = await lstat(r.path)
          .then(async (st) => {
            if (!st.isDirectory() || st.isSymbolicLink()) return false;
            await access(r.path, constants.R_OK);
            return true;
          })
          .catch(() => false);
        return { id: r.id, domain: r.domain, path: r.path, available };
      })
    );
    const jobs = await Promise.all(
      registered.map(async (root) => {
        const row = await _db
          .selectFrom("jobs")
          .selectAll()
          .where("type", "=", "library.scan-existing")
          .where("resource_ref", "=", root.id)
          .orderBy("queued_at", "desc")
          .executeTakeFirst();
        if (!row) return null;
        const payload = JSON.parse(row.payload) as { mode: "preview" | "apply"; cursor?: string };
        return {
          id: row.id,
          rootId: root.id,
          mode: payload.mode,
          continued: !!payload.cursor,
          status: row.status,
          phase: row.phase,
          waitingReason: row.waiting_reason,
          result: row.result ? (JSON.parse(row.result) as ExistingLibraryReport) : null,
          error: row.error ? (JSON.parse(row.error) as { message: string }).message : null,
        };
      })
    );
    return { roots, jobs: jobs.filter((job) => job !== null) };
  });
  app.post(
    "/workbench/existing-libraries/scan",
    {
      schema: {
        body: postWorkbenchExistingLibrariesScanBodySchema,
      },
    },
    async (req) => {
      requireAdmin(req);
      const body = req.body as {
        rootId: string;
        mode: "preview" | "apply";
        continueJobId?: string;
      };
      const root = runtime.workbench
        .roots()
        .find(
          (r) =>
            r.id === body.rootId &&
            r.kind === "library" &&
            existingDomains.some((d) => d === r.domain)
        );
      if (!root)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.select_a_registered_library_root_756d0cc7a8"),
          400
        );
      const available = await lstat(root.path)
        .then((st) => st.isDirectory() && !st.isSymbolicLink())
        .catch(() => false);
      if (!available)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.library_folder_is_unavailable_check_820605c6f5"),
          400
        );
      let cursor: string | undefined;
      if (body.continueJobId) {
        const previous = await _db
          .selectFrom("jobs")
          .selectAll()
          .where("id", "=", body.continueJobId)
          .where("type", "=", "library.scan-existing")
          .where("resource_ref", "=", root.id)
          .where("status", "=", "succeeded")
          .executeTakeFirst();
        const report = previous?.result
          ? (JSON.parse(previous.result) as ExistingLibraryReport)
          : null;
        if (!report?.cursor || report.mode !== body.mode)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.no_matching_scan_continuation_is_aa60a04277"),
            409
          );
        cursor = report.cursor;
      }
      const jobId = await runtime.engine.enqueue(
        "library.scan-existing",
        { rootId: root.id, mode: body.mode, ...(cursor ? { cursor } : {}) },
        {
          idempotencyKey: root.id,
          resourceRef: root.id,
          correlationId: req.id,
          workload: "archival",
        }
      );
      return { jobId };
    }
  );
  app.post(
    "/workbench/existing-libraries/jobs/:id/cancel",
    { schema: { params: postWorkbenchExistingLibrariesJobsByIdCancelParamsSchema } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const job = await _db
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", id)
        .where("type", "=", "library.scan-existing")
        .executeTakeFirst();
      if (!job)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.library_scan_job_not_found_0823425488"),
          404
        );
      await runtime.engine.requestCancel(id);
      return { ok: true as const };
    }
  );
  /** The registered roots the operator may discover within — the workbench's whole visible world. */
  app.get("/workbench/roots", { schema: { tags: ["workbench"] } }, async (req) => {
    requireAdmin(req);
    const adult = (await privacyScope(req, _db)).adult;
    return {
      roots: runtime.workbench
        .roots()
        .filter((r) => adult || !isAdultRootId(r.id))
        .map((r) => ({
          id: r.id,
          kind: r.kind,
          domain: r.domain ?? null,
          path: r.path,
          writable: r.writable,
        })),
    };
  });

  /**
   * R4: Library Integrity identifies unknown supported media paths, but that historical report is not enough
   * to authorize a repair. Rebuild only a read-only, current evidence view here. The response never
   * exposes raw host paths; the follow-up analysis endpoint accepts only current opaque candidate
   * ids and resolves the source again server-side.
   */
  app.get("/workbench/unregistered-media", { schema: { tags: ["workbench"] } }, async (req) => {
    requireAdmin(req);
    const result = await integrityUnknownMedia(_db, runtime, (await privacyScope(req, _db)).adult);
    const candidates = await scopeList(req, _db, result.candidates);
    return {
      scannedAt: result.scannedAt,
      summary: unregisteredSummary(result.observed, candidates),
      interruptedBookImportsTruncated: result.interruptedBookImportsTruncated,
      candidates: candidates.map(({ path: _path, ...candidate }) => candidate),
    };
  });

  /**
   * OM017: how many folders of one domain hold supported media nobody registered, from the same
   * current evidence the Workbench list uses (only `available` findings count). Read-only; the
   * library header shows it and links to the Workbench filtered on that domain.
   */
  // Each library page asks for its own count, and one discovery reads every registered path and
  // checks every unknown file on the share (4-5 s on live). The header is advisory: one discovery
  // per privacy scope is shared by concurrent requests and reused for a minute; a failure is never
  // kept. The Workbench list itself always discovers afresh.
  const summaryCache = new Map<boolean, { at: number; value: ReturnType<typeof integrityUnknownMedia> }>();
  const sharedDiscovery = (adult: boolean) => {
    const cached = summaryCache.get(adult);
    if (cached && Date.now() - cached.at < UNREGISTERED_SUMMARY_TTL_MS) return cached.value;
    const value = integrityUnknownMedia(_db, runtime, adult, { reusePlacements: true });
    summaryCache.set(adult, { at: Date.now(), value });
    value.catch(() => {
      if (summaryCache.get(adult)?.value === value) summaryCache.delete(adult);
    });
    return value;
  };
  app.get(
    "/workbench/unregistered-media/summary",
    { schema: { querystring: unregisteredSummaryQuery, tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const { domain } = req.query as z.infer<typeof unregisteredSummaryQuery>;
      const result = await sharedDiscovery((await privacyScope(req, _db)).adult);
      const candidates = await scopeList(req, _db, result.candidates);
      return { domain, scannedAt: result.scannedAt, ...unregisteredFolderCount(candidates, domain) };
    }
  );

  /**
   * Read-only cross-domain representation-gap integrity projection. This reports contradictions where
   * canonical state claims media is fulfilled/present while no current live FileAsset backs it.
   * Ordinary Wanted/missing state is intentionally excluded. Raw filesystem paths never leave this route.
   */
  app.get(
    "/workbench/representation-gaps",
    {
      schema: {
        querystring: getWorkbenchRepresentationGapsQuerySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { limit } = req.query as { limit: number };
      const fullReport = await representationGapReport(_db, limit);
      const gaps = await scopeList(req, _db, fullReport.gaps);
      const report =
        gaps.length === fullReport.gaps.length
          ? fullReport
          : {
              ...fullReport,
              gaps,
              total: fullReport.total - (fullReport.gaps.length - gaps.length),
            };
      const repairCandidates = await runtime.workbench.repairCandidatesForAssets(
        report.gaps.flatMap((gap) => (gap.fileAssetId ? [gap.fileAssetId] : []))
      );
      return attachRepresentationGapRepairs(report, repairCandidates);
    }
  );

  const representationGapTargetSchema = requestSchema_ad69493013;

  function representationGapApiError(error: unknown): never {
    if (error instanceof RepresentationGapRepairError)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.message_77b302af2e", {
          apiValue0: `${error.code}`,
          apiValue1: `${error.message}`,
        }),
        409
      );
    throw error;
  }

  /**
   * Read-only evidence fence for one exact Movie/Episode, Podcast, Book, Audiobook or Comic contradiction.
   * It creates no state and remains available in Observe; apply is a separate centrally-gated POST.
   */
  app.post(
    "/workbench/representation-gaps/preview",
    {
      schema: {
        body: z.object({ targetRef: representationGapTargetSchema }).strict(),
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { targetRef } = req.body as { targetRef: string };
      try {
        if (targetRef.startsWith("podcast-episode:"))
          return await podcastGapRepairs.preview(targetRef);
        if (targetRef.startsWith("book-format-target:"))
          return await bookFormatGapRepairs.preview(targetRef);
        if (targetRef.startsWith("audiobook-part:"))
          return await audiobookPartGapRepairs.preview(targetRef);
        if (targetRef.startsWith("comic-issue:")) return await comicGapRepairs.preview(targetRef);
        return await representationGapRepairs.preview(targetRef);
      } catch (error) {
        return representationGapApiError(error);
      }
    }
  );

  /**
   * Apply one explicitly reviewed evidence token. The service repeats all evidence checks in the
   * serialized transaction; this endpoint never accepts a desired status or mapping mutation.
   */
  app.post(
    "/workbench/representation-gaps/apply",
    {
      schema: {
        body: z
          .object({
            targetRef: representationGapTargetSchema,
            evidenceToken: postWorkbenchRepresentationGapsApplyBodySchema,
            reviewed: postWorkbenchRepresentationGapsApplyBodySchema_9006,
          })
          .strict(),
        tags: ["workbench"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { targetRef, evidenceToken } = req.body as {
        targetRef: string;
        evidenceToken: string;
        reviewed: true;
      };
      try {
        const input = {
          targetRef,
          evidenceToken,
          actorId: actor.id,
          correlationId: req.id,
        };
        if (targetRef.startsWith("podcast-episode:")) return await podcastGapRepairs.apply(input);
        if (targetRef.startsWith("book-format-target:"))
          return await bookFormatGapRepairs.apply(input);
        if (targetRef.startsWith("audiobook-part:"))
          return await audiobookPartGapRepairs.apply(input);
        if (targetRef.startsWith("comic-issue:")) return await comicGapRepairs.apply(input);
        return await representationGapRepairs.apply(input);
      } catch (error) {
        return representationGapApiError(error);
      }
    }
  );

  /**
   * Bounded ownership-proven orphan evidence. Only previously library-owned physical files with no
   * current owner/canonical file/torrent reference are eligible. Host paths remain server-private.
   */
  app.get(
    "/workbench/orphans",
    {
      schema: {
        querystring: getWorkbenchOrphansQuerySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { limit } = req.query as { limit: number };
      const report = await orphanRemediation.candidates(limit);
      return { ...report, candidates: await scopeList(req, _db, report.candidates) };
    }
  );

  /**
   * Full-byte, read-only review fence for one opaque orphan candidate. No plan, job, ownership
   * mutation or filesystem effect is created by preview.
   */
  app.post(
    "/workbench/orphans/preview",
    {
      schema: {
        body: postWorkbenchOrphansPreviewBodySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { candidateId } = req.body as { candidateId: string };
      if (
        (await orphanRemediation.domainForAccess(candidateId)) === "adult" && !(await freshPrivacyScope(req, _db)).adult)
        throw adultNotFound();
      return orphanRemediation.preview(candidateId);
    }
  );

  /**
   * Explicit reviewed soft-removal. Observe/Safe mode is rejected by the central EffectBroker before
   * a durable plan is written; execution re-proves the full digest, physical identity and ownerless
   * state and can only move the file into Mediarr's recoverable recycle bin.
   */
  app.post(
    "/workbench/orphans/apply",
    {
      schema: {
        body: postWorkbenchOrphansApplyBodySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { candidateId, evidenceToken } = req.body as {
        candidateId: string;
        evidenceToken: string;
        reviewed: true;
      };
      if (
        (await orphanRemediation.domainForAccess(candidateId, evidenceToken)) === "adult" && !(await freshPrivacyScope(req, _db)).adult)
        throw adultNotFound();
      return orphanRemediation.apply({
        candidateId,
        evidenceToken,
        actorId: actor.id,
        correlationId: req.id,
      });
    }
  );

  /**
   * Read-only first-run readiness projection. This intentionally reports evidence categories and
   * handoffs, not a rebuild operation: identity creation/adoption remains a separate reviewed flow.
   */
  app.get(
    "/workbench/restore-rebuild/preflight",
    { schema: { tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const adultVisible = (await privacyScope(req, _db)).adult;
      const rootsByEffectiveDomainAndPath = new Map<
        string,
        { root: ReturnType<Runtime["workbench"]["roots"]>[number]; domain: string | null }
      >();
      for (const root of runtime.workbench.roots()) {
        if (root.kind !== "library") continue;
        // the adult library root is not listed outside the adult privacy scope
        if (!adultVisible && isAdultRootId(root.id)) continue;
        const normalizedDomain = unregisteredMediaDomainForRoot(root);
        const domain = normalizedDomain ?? root.domain ?? null;
        const key = `${domain ?? "unknown"}\u0000${comparablePath(root.path)}`;
        if (!rootsByEffectiveDomainAndPath.has(key)) {
          rootsByEffectiveDomainAndPath.set(key, { root, domain });
        }
      }
      const roots = [...rootsByEffectiveDomainAndPath.values()].map(async ({ root, domain }) => {
        const supported = unregisteredMediaDomainForRoot(root) !== null;
        if (!supported) {
          return { id: root.id, domain, status: "unsupported" as const };
        }
        const available = await lstat(root.path)
          .then(async (stat) => {
            if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
            await access(root.path, constants.R_OK);
            return true;
          })
          .catch(() => false);
        return {
          id: root.id,
          domain,
          status: available ? ("available" as const) : ("unavailable" as const),
        };
      });
      const [rootViews, repairCandidates, integrity, representationGaps, assetCountRow] =
        await Promise.all([
          Promise.all(roots),
          runtime.workbench.repairCandidates("all", PREFLIGHT_REPAIR_LIMIT),
          integrityUnknownMedia(_db, runtime, adultVisible),
          representationGapReport(_db, PREFLIGHT_INTEGRITY_LIMIT),
          _db
            .selectFrom("file_assets")
            .select(({ fn }) => fn.countAll<number>().as("count"))
            .executeTakeFirstOrThrow(),
        ]);
      const unavailableRoots = rootViews.filter((root) => root.status === "unavailable").length;
      const unsupportedRoots = rootViews.filter((root) => root.status === "unsupported").length;
      const sourceAssets = Number(assetCountRow.count);
      const staleIntegrity = integrity.candidates.filter(
        (candidate) => candidate.status === "stale"
      ).length;
      const reviewIntegrity = integrity.candidates.filter(
        (candidate) => candidate.status === "available"
      ).length;
      return {
        roots: rootViews,
        categories: {
          actionableExistingBinding: {
            count: repairCandidates.filter((candidate) => candidate.actionable).length,
            total: repairCandidates.length,
            reviewRequired: repairCandidates.filter((candidate) => !candidate.actionable).length,
            evaluation: {
              sourceAssets,
              evaluatedAssets: Math.min(sourceAssets, PREFLIGHT_REPAIR_LIMIT),
              limit: PREFLIGHT_REPAIR_LIMIT,
              truncated: sourceAssets > PREFLIGHT_REPAIR_LIMIT,
            },
          },
          reviewOnlyUnregistered: {
            count: reviewIntegrity,
            stale: staleIntegrity,
            interruptedBookImports: integrity.interruptedBookImports,
            interruptedBookImportsTruncated: integrity.interruptedBookImportsTruncated,
            scannedAt: integrity.scannedAt,
            evaluation: {
              observedUniquePaths: integrity.observedUniquePaths,
              evaluatedCandidates: integrity.integrityEvaluated,
              limit: PREFLIGHT_INTEGRITY_LIMIT,
              truncated: integrity.observedUniquePaths > integrity.integrityEvaluated,
            },
          },
          representationGaps: {
            count: representationGaps.total,
            truncated: representationGaps.truncated,
            byDomain: representationGaps.byDomain,
            byKind: representationGaps.byKind,
          },
          unsupportedOrUnavailableRoots: {
            count: unavailableRoots + unsupportedRoots,
            unavailableRoots,
            unsupportedRoots,
          },
        },
        handoffs: {
          repairs: "/workbench#workbench-repairs",
          representationGaps: "/workbench#workbench-representation-gaps",
          unregisteredMedia: "/workbench#workbench-unregistered-media",
          integrity: "/studio#studio-integrity",
        },
      };
    }
  );

  /**
   * A review-only podcast/creator/comic/Book/audiobook/ROM finding has deliberately insufficient filename
   * evidence for a generic Workbench plan. This bounded lookup offers only existing, currently unbound
   * (or proven missing) identities in the same domain; it never accepts a host path or creates an
   * identity. Book results stop at existing edition-pinned format targets, and Audiobook results stop
   * at existing parts under existing representation/edition/work/author identities.
   */
  app.get(
    "/workbench/unregistered-media/:candidateId/targets",
    {
      schema: {
        params: getWorkbenchUnregisteredMediaByCandidateIdTargetsParamsSchema,
        querystring: getWorkbenchUnregisteredMediaByCandidateIdTargetsQuerySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { candidateId } = req.params as { candidateId: string };
      const { query } = req.query as { query?: string };
      try {
        const candidate = await currentUnregisteredCandidate(req, candidateId);
        return {
          candidateId,
          domain: candidate.domain,
          targets: await unregisteredBindings.listTargets(candidate, query ?? ""),
        };
      } catch (error) {
        return bindingApiError(error);
      }
    }
  );

  /**
   * Explicit DB-only recovery binding. This route is intentionally NOT a DENY_ALL exemption: Observe
   * blocks it because it changes canonical inventory/identity state. The service revalidates the
   * opaque Integrity candidate and source object inside its transaction; it makes no filesystem call
   * that writes, moves, copies or deletes source media.
   */
  app.post(
    "/workbench/unregistered-media/:candidateId/bind",
    {
      schema: {
        params: getWorkbenchUnregisteredMediaByCandidateIdTargetsParamsSchema,
        body: postWorkbenchUnregisteredMediaByCandidateIdBindBodySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const { candidateId } = req.params as { candidateId: string };
      const { targetId } = req.body as { targetId: string };
      try {
        const candidate = await currentUnregisteredCandidate(req, candidateId);
        const retry = await unregisteredBindings.alreadyBound(candidate, targetId);
        if (retry) return retry;
        return await unregisteredBindings.bind(candidate, targetId, {
          actorId: actor.id,
          correlationId: req.id,
        });
      } catch (error) {
        return bindingApiError(error);
      }
    }
  );

  /**
   * Analyze only a current candidate that came from the last integrity report. This is intentionally
   * a read-only POST: Media Truth/matching can be expensive, but it creates no mapping, plan,
   * inventory record, job or filesystem effect. A reviewed manual plan remains a separate action.
   */
  app.post(
    "/workbench/unregistered-media/analyze",
    {
      schema: {
        body: postWorkbenchUnregisteredMediaAnalyzeBodySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { candidateIds } = req.body as { candidateIds: string[] };
      // Resolved within the caller's scope: outside it an adult finding is just an unknown id.
      const result = await integrityUnknownMedia(
        _db,
        runtime,
        (await privacyScope(req, _db)).adult,
        { reusePlacements: true }
      );
      const byId = new Map(result.candidates.map((candidate) => [candidate.id, candidate]));
      const uniqueIds = [...new Set(candidateIds)];
      const selected = uniqueIds.map((id) => byId.get(id));
      if (selected.some((candidate) => candidate && isAdultCandidate(candidate))) {
        // No CandidateAnalyzer matcher exists for the adult domain; filename analysis would be
        // misleading. Adult findings are bound to an existing adult item instead.
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.adult_findings_cannot_be_analyzed_b92a6251bd"),
          409
        );
      }
      if (
        selected.length !== uniqueIds.length ||
        selected.some(
          (candidate) => candidate?.status !== "available" || !candidate.path || !candidate.domain
        )
      ) {
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.unregistered_media_evidence_changed_refresh_74286a1279"),
          409
        );
      }
      const candidates = [];
      for (const candidate of selected) {
        const domain = unregisteredMediaAnalysisDomain(candidate!.domain!);
        if (!domain)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.this_finding_has_no_analyzer_713217b564"),
            409
          );
        const [analyzed] = await runtime.workbench.analyze([candidate!.path!], {
          domain,
          repairReason:
            "Discovered by Library Integrity. Review the proposed binding before creating any manual plan.",
        });
        if (analyzed) candidates.push(analyzed);
      }
      return {
        candidates,
        summary: {
          total: candidates.length,
          matched: candidates.filter((candidate) => candidate.status === "matched").length,
          review: candidates.filter((candidate) => candidate.status === "review").length,
          unsupported: candidates.filter((candidate) => candidate.status === "unsupported").length,
        },
      };
    }
  );

  /**
   * Bounded, paginated, symlink-safe discovery inside ONE registered root. GET (not POST) so it stays
   * a read: it never mutates and is never a candidate for the mutating-route gate.
   */
  app.get(
    "/workbench/discover",
    {
      schema: {
        querystring: getWorkbenchDiscoverQuerySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const q = req.query as { path: string; cursor?: string; limit?: number };
      const adultRoot = runtime.workbench.roots().find((r) => isAdultRootId(r.id));
      if (adultRoot && !(await privacyScope(req, _db)).adult) {
        const relative = path.relative(path.resolve(adultRoot.path), path.resolve(q.path));
        if (relative === "" || (!(relative === ".." || relative.startsWith(`..${path.sep}`)) && !path.isAbsolute(relative)))
          throw adultNotFound();
      }
      try {
        return await runtime.workbench.discover(q.path, q.cursor ?? null, {
          ...(q.limit !== undefined ? { limit: q.limit } : {}),
        });
      } catch (err) {
        return toApiError(err);
      }
    }
  );

  /** Durable, cancellable selected-file analysis. Results confer no import authority. */
  const scanParams = z.object({ id: z.string().uuid() }).strict();
  const enqueueScan = async (actorUserId: string, body: unknown, correlationId: string) => {
    const prepared = await prepareWorkbenchScan(_db, runtime.workbench, actorUserId, body);
    return runtime.engine.enqueue("workbench.scan", prepared.payload, {
      actorUserId, resourceRef: prepared.resourceRef, idempotencyKey: prepared.idempotencyKey,
      correlationId, maxAttempts: 1, timeoutMs: 6 * 3600_000,
    });
  };
  app.post("/workbench/scans", {
    schema: { body: postWorkbenchScanBodySchema, tags: ["workbench"] },
  }, async (req, reply) => {
    const user = requireAdmin(req);
    const jobId = await enqueueScan(user.id, req.body, req.id);
    reply.code(202);
    return { jobId };
  });
  app.get("/workbench/scans/:id", { schema: { params: scanParams, querystring: z.object({ includeResults: z.enum(["true", "false"]).default("false") }).strict(), tags: ["workbench"] } }, async req => {
    const user = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const status = await readWorkbenchScan(_db, runtime.workbench, id, user.id, "status");
    const includeResults = (req.query as { includeResults: string }).includeResults === "true";
    if (includeResults && (status.job.status === "queued" || status.job.status === "running"))
      throw new AppError(ErrorCode.CONFLICT, "Scan results are available after the active scan stops.", 409);
    const { job, payload, result, candidates } = includeResults
      ? await readWorkbenchScan(_db, runtime.workbench, id, user.id) : status;
    return {
      jobId: job.id, status: job.status, progressCurrent: job.progress_current,
      progressTotal: job.progress_total, phase: job.phase, candidates,
      scanned: result?.scanned ?? job.progress_current ?? 0, remaining: result?.remaining ?? payload.files.length - (job.progress_current ?? 0),
      incomplete: result?.incomplete ?? true, stoppedReason: result?.stoppedReason ?? "interrupted",
    };
  });
  app.post("/workbench/scans/:id/cancel", { schema: { params: scanParams, tags: ["workbench"] } }, async req => {
    const user = requireAdmin(req);
    const { job } = await readWorkbenchScan(_db, runtime.workbench, (req.params as { id: string }).id, user.id, "cancel");
    await runtime.engine.requestCancel(job.id);
    return { ok: true as const };
  });
  app.post("/workbench/scans/:id/retry", { schema: { params: scanParams, tags: ["workbench"] } }, async (req, reply) => {
    const user = requireAdmin(req);
    const { job, payload } = await readWorkbenchScan(_db, runtime.workbench, (req.params as { id: string }).id, user.id, "retry");
    if (job.status === "queued" || job.status === "running")
      throw new AppError(ErrorCode.CONFLICT, "This Workbench scan is still active.", 409);
    const jobId = await enqueueScan(user.id, { files: payload.files.map(file => file.path),
      ...(payload.repairReason ? { repairReason: payload.repairReason } : {}),
      ...(payload.domain ? { domain: payload.domain } : {}) }, req.id);
    reply.code(202);
    return { jobId, previousJobId: job.id };
  });

  /** Analyze specific candidate files. Every path must resolve inside a registered root. */
  app.post(
    "/workbench/scan",
    {
      schema: {
        body: postWorkbenchScanBodySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const b = req.body as { files: string[]; repairReason?: string; domain?: string };
      const roots = runtime.workbench.roots();
      const paths: string[] = [];
      try {
        for (const f of b.files) paths.push((await containPath(f, roots)).absolutePath);
      } catch (err) {
        return toApiError(err);
      }
      const candidates = await runtime.workbench.analyze(paths, {
        ...(b.repairReason ? { repairReason: b.repairReason } : {}),
        ...(b.domain ? { domain: b.domain } : {}),
      });
      return {
        candidates,
        summary: {
          total: candidates.length,
          matched: candidates.filter((c) => c.status === "matched").length,
          review: candidates.filter((c) => c.status === "review").length,
          unsupported: candidates.filter((c) => c.status === "unsupported").length,
        },
      };
    }
  );

  /** Dry-run preview for approved mappings. Never touches disk. */
  app.post(
    "/workbench/plan",
    { schema: { body: postWorkbenchPlanBodySchema, tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const { mappings } = req.body as { mappings: WorkbenchMapping[] };
      const plan = runtime.workbench.plan(mappings);
      return { ...plan, planHash: workbenchPlanHash(plan) };
    }
  );

  /**
   * Persist a REVIEWED plan. This captures the source identity (dev/inode/type/size), target topology,
   * ownership expectation and representation target the operator approved against — the evidence
   * execution is later re-verified with. It performs no filesystem write and no external call.
   */
  app.post(
    "/workbench/plans",
    {
      schema: {
        body: postWorkbenchPlansBodySchema,
        tags: ["workbench"],
      },
    },
    async (req, reply) => {
      requireAdmin(req);
      const b = req.body as {
        items: z.infer<typeof planItemSchema>[];
        origin: string;
        originRef?: string | null;
      };
      const roots = runtime.workbench.roots();
      const preview = runtime.workbench.plan(b.items as WorkbenchMapping[]);
      const items: PlanItemInput[] = [];
      try {
        for (const [i, raw] of b.items.entries()) {
          // sources must be inside a registered root; targets additionally inside a WRITABLE one
          const source = await containPath(raw.filePath, roots);
          const target = await containWritablePath(raw.targetPath, roots);
          const previewItem = preview.items[i]!;
          items.push({
            ...raw,
            filePath: source.absolutePath,
            targetPath: target.absolutePath,
            // the dry-run planner is the authority on strategy/ops/delta — no second implementation
            strategy: previewItem.strategy,
            ops: previewItem.ops,
            warnings: previewItem.warnings,
            storageDeltaBytes: previewItem.storageDeltaBytes,
            targetRoot: target.root.path,
            identityRevision: raw.identityRevision ?? null,
            representationTarget: raw.representationTarget ?? null,
            episodeTargets: raw.episodeTargets ?? [],
          });
        }
      } catch (err) {
        return toApiError(err);
      }

      const observe = await runtime.mode.observeStatus();
      const plan = await runtime.workbench.createPlan(items, {
        origin: b.origin,
        originRef: b.originRef ?? null,
        createdBy: (req as { user?: { id?: string } }).user?.id ?? null,
        safeMode: observe.observe,
      });
      reply.code(201);
      return plan;
    }
  );

  app.get("/workbench/plans", { schema: { tags: ["workbench"] } }, async (req) => {
    requireAdmin(req);
    return { plans: await scopeList(req, _db, await runtime.workbench.listPlans(50)) };
  });

  app.get(
    "/workbench/plans/:id",
    { schema: { params: getWorkbenchPlansByIdParamsSchema, tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const plan = await runtime.workbench.loadPlan(id);
      if (!plan)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.plan_not_found_a99e17f84f"),
          404
        );
      if (
        !(await privacyScope(req, _db)).adult &&
        mentionsAdult(plan, await adultFileAssetIds(_db))
      )
        throw adultNotFound();
      return plan;
    }
  );

  /**
   * Execute a reviewed plan. The body carries NO effects — only the plan id. Safe Mode / Observe is
   * resolved server-side by the central mutation guard, so a client cannot ask for a real effect.
   */
  app.post(
    "/workbench/plans/:id/execute",
    { schema: { params: getWorkbenchPlansByIdParamsSchema, tags: ["workbench"] } },
    async (req, reply) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const plan = await runtime.workbench.loadPlan(id);
      if (!plan)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.plan_not_found_a99e17f84f"),
          404
        );
      if (plan.status === "executed") {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.plan_already_executed_c0db1c18ec"),
          409
        );
      }
      if (plan.status === "stale") {
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.plan_stale_this_plan_no_11b99e5d64"),
          409
        );
      }
      const jobId = await runtime.engine.enqueue("workbench.executePlan", { planId: id });
      reply.code(202);
      return { queued: true, jobId, planId: id, operationCount: plan.operationCount };
    }
  );

  /** Re-verify a reviewed plan against the live system without executing anything. */
  app.post(
    "/workbench/plans/:id/verify",
    { schema: { params: getWorkbenchPlansByIdParamsSchema, tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const plan = await runtime.workbench.loadPlan(id);
      if (!plan)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.plan_not_found_a99e17f84f"),
          404
        );
      // plan-only execution path: verification runs, effects do not
      const result = await runtime.workbench.executePlan(id, { safeMode: true });
      return { planId: id, stale: result.stale, conflicts: result.conflicts };
    }
  );

  // -- deterministic DB-only repair -------------------------------------------

  const repairApplySchema = requestSchema_3819946c5d;

  const containVideoReviewSource = (sourcePath:string) => containPublicVideoSource(_db,runtime.workbench.roots(),sourcePath);

  app.get(
    "/workbench/target-evidence",
    {
      schema: {
        querystring: z.object({
          targetPath: z.string().min(1).max(4096),
          representationTarget: z.string().max(256).optional(),
          inPlace:z.literal("1").optional(),
        }),
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const q = req.query as { targetPath: string; representationTarget?: string;inPlace?:"1" };
      const before = await currentVideoComparisonScope(req, _db);
      const result = await readWorkbenchTargetEvidence(
        _db,
        runtime.workbench.roots(),
        q.targetPath,
        q.representationTarget
      ).catch((error) => {
        if (error instanceof WorkbenchTargetEvidenceError)
          throw new AppError(
            ErrorCode.VALIDATION_FAILED,
            "Target is outside a readable library destination",
            400
          );
        throw error;
      });
      let registration=false;
      const marker=q.representationTarget?.match(/^(movie|episode)-slot:([^:]{1,200}):([\w.-]{1,64})$/);
      if(q.inPlace==="1"&&marker) {
        const input={slotKey:marker[3]!,sourcePath:q.targetPath,readOnly:true};
        const target=marker[1]==="movie"?await runtime.orchestrator.movieSlotTarget({...input,movieId:marker[2]!}):await runtime.orchestrator.episodeSlotTarget({...input,episodeId:marker[2]!});
        registration=await canRegisterExistingVideoFile(_db,runtime.workbench.roots(),q.targetPath,target);
      }
      if ((await currentVideoComparisonScope(req, _db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Workbench review scope changed", 403);
      return registration?{...result,disposition:"registration" as const}:result;
    }
  );

  app.get(
    "/workbench/series-episodes",
    { schema: { querystring: getWorkbenchSeriesEpisodesQuerySchema, tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const q = req.query as z.infer<typeof getWorkbenchSeriesEpisodesQuerySchema>,
        before = await currentVideoComparisonScope(req, _db);
      const series = await _db
        .selectFrom("series")
        .select(["identity_id", "title"])
        .where("identity_id", "=", q.seriesId)
        .where(videoLibraryVisibilityPredicate("series", false))
        .executeTakeFirst();
      if (!series) throw new AppError(ErrorCode.NOT_FOUND, "Library series unavailable", 404);
      const seasons = await _db
        .selectFrom("episodes")
        .select("season_number")
        .distinct()
        .where("series_identity_id", "=", q.seriesId)
        .orderBy("season_number")
        .limit(1001)
        .execute();
      let query = _db
        .selectFrom("episodes")
        .select([
          "identity_id as id",
          "title",
          "season_number as seasonNumber",
          "episode_number as episodeNumber",
        ])
        .where("series_identity_id", "=", q.seriesId);
      if (q.season !== undefined) query = query.where("season_number", "=", q.season);
      const rows = await query
        .orderBy("season_number")
        .orderBy("episode_number")
        .orderBy("identity_id")
        .offset(q.offset)
        .limit(101)
        .execute();
      if ((await currentVideoComparisonScope(req, _db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Episode target scope changed", 403);
      return {
        series: { id: series.identity_id, title: series.title },
        seasons: seasons.slice(0, 1000).map((row) => row.season_number),
        seasonsComplete: seasons.length <= 1000,
        episodes: rows.slice(0, 100),
        nextOffset: rows.length > 100 ? q.offset + 100 : null,
      };
    }
  );
  app.get(
    "/workbench/episode-slots",
    {
      schema: {
        querystring: z.object({ episodeId: z.string().min(1).max(200) }),
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { episodeId } = req.query as { episodeId: string },
        before = await currentVideoComparisonScope(req, _db);
      const episode = await _db
        .selectFrom("episodes")
        .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
        .select(["episodes.identity_id", "series.representation_profile_id"])
        .where("episodes.identity_id", "=", episodeId)
        .where(videoLibraryVisibilityPredicate("series", false))
        .executeTakeFirst();
      if (!episode) throw new AppError(ErrorCode.NOT_FOUND, "Library episode unavailable", 404);
      const profile = await new RepresentationProfileRepository(_db).resolveForItem(
        "series",
        episode.representation_profile_id
      );
      const rows = await _db
        .selectFrom("episode_representations as r")
        .leftJoin("episode_representation_files as rf", "rf.representation_id", "r.id")
        .leftJoin("file_assets as f", "f.id", "rf.file_asset_id")
        .select(["r.slot_key", "f.path", "f.missing_since"])
        .where("r.episode_identity_id", "=", episodeId)
        .limit(2000)
        .execute();
      const slots = profile?.slots ?? [];
      if ((await currentVideoComparisonScope(req, _db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Episode slot scope changed", 403);
      return {
        representations: slots.map((slot) => ({
          slot: slot.key,
          label: slot.label || slot.key,
          filePath:
            rows.find((row) => row.slot_key === slot.key && row.path && row.missing_since === null)
              ?.path ?? null,
        })),
      };
    }
  );
  app.get(
    "/workbench/episode-slot-review",
    { schema: { querystring: getWorkbenchEpisodeSlotTargetQuerySchema, tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const q = req.query as z.infer<typeof getWorkbenchEpisodeSlotTargetQuerySchema>,
        before = await currentVideoComparisonScope(req, _db);
      const episode = await _db
        .selectFrom("episodes")
        .innerJoin("series", "series.identity_id", "episodes.series_identity_id")
        .select([
          "episodes.identity_id",
          "episodes.title",
          "episodes.season_number",
          "episodes.episode_number",
          "series.title as seriesTitle",
        ])
        .where("episodes.identity_id", "=", q.episodeId)
        .where(videoLibraryVisibilityPredicate("series", false))
        .executeTakeFirst();
      if (!episode) throw new AppError(ErrorCode.NOT_FOUND, "Library episode unavailable", 404);
      const source = await containVideoReviewSource(q.sourcePath),
        target = await runtime.orchestrator.episodeSlotTarget({
          episodeId: q.episodeId,
          slotKey: q.slot,
          sourcePath: source.absolutePath,
          readOnly: true,
        });
      if (!target.ok) throw new AppError(ErrorCode.CONFLICT, target.reason, 409);
      const sourceRevision=await videoReviewRevision(source.absolutePath,target.contextRevision);
      const [candidate] = await runtime.workbench.analyze([source.absolutePath], {
        domain: "episode",
      });
      if(await videoReviewRevision(source.absolutePath,target.contextRevision)!==sourceRevision)throw new AppError(ErrorCode.CONFLICT,"Source changed during analysis; review it again",409);
      if (
        !candidate ||
        candidate.filePath !== source.absolutePath ||
        candidate.integrity?.status !== "healthy" ||
        !candidate.media?.video ||
        !candidate.ownership ||
        !Array.isArray(candidate.ownership.owners) ||
        typeof candidate.ownership.classification !== "string" ||
        typeof candidate.ownership.torrentOwned !== "boolean" ||
        candidate.sizeBytes <= 0
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          "Source integrity or ownership requires review",
          409
        );
      if(q.inPlace==="1")await containPublicVideoSource(_db,runtime.workbench.roots(),source.absolutePath,true);
      const reviewedPath=q.inPlace==="1"?source.absolutePath:target.targetPath;
      const registration=q.inPlace==="1"&&await canRegisterExistingVideoFile(_db,runtime.workbench.roots(),source.absolutePath,target);
      const representationTarget = `episode-slot:${q.episodeId}:${q.slot}`,
        evidence = await readWorkbenchTargetEvidence(
          _db,
          runtime.workbench.roots(),
          reviewedPath,
          representationTarget
        );
      if ((await currentVideoComparisonScope(req, _db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Episode review scope changed", 403);
      const title = `${episode.seriesTitle} · S${episode.season_number}E${episode.episode_number}${episode.title ? ` · ${episode.title}` : ""}`;
      return {
        targetPath: reviewedPath,
        representationTarget,
        label: `${title} · ${target.label}`,
        evidence:registration?{...evidence,disposition:"registration" as const}:evidence,
        candidate: {
          ...candidate,
          identityRevision:sourceRevision,
          ...(registration?{importStrategy:"register" as const}:{}),
          match: {
            domain: "episode",
            title,
            confidence: 1,
            evidence: [{ signal: "operator-identity", detail: episode.identity_id }],
          },
          status: "matched",
          confidence: 1,
          reason: null,
          destinationPreview: reviewedPath,
          representationTarget,
        },
      };
    }
  );

  // Explicit identity selection refines only the match. Integrity and ownership remain measured.
  app.get(
    "/workbench/movie-slot-review",
    { schema: { querystring: getWorkbenchMovieSlotReviewQuerySchema, tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const q = req.query as z.infer<typeof getWorkbenchMovieSlotReviewQuerySchema>;
      const before = await currentVideoComparisonScope(req, _db);
      const movie = await _db
        .selectFrom("movies")
        .select(["identity_id", "title"])
        .where("identity_id", "=", q.movieId)
        .where(videoLibraryVisibilityPredicate("movie", false))
        .executeTakeFirst();
      if (!movie) throw new AppError(ErrorCode.NOT_FOUND, "Library target unavailable", 404);
      const source = await containVideoReviewSource(q.sourcePath);
      const target = await runtime.orchestrator.movieSlotTarget({
        movieId: q.movieId,
        slotKey: q.slot,
        sourcePath: source.absolutePath,
        readOnly: true,
      });
      if (!target.ok) throw new AppError(ErrorCode.CONFLICT, target.reason, 409);
      if(q.inPlace==="1")await containPublicVideoSource(_db,runtime.workbench.roots(),source.absolutePath,true);
      const reviewedPath=q.inPlace==="1"?source.absolutePath:target.targetPath;
      const registration=q.inPlace==="1"&&await canRegisterExistingVideoFile(_db,runtime.workbench.roots(),source.absolutePath,target);
      const representationTarget = `movie-slot:${q.movieId}:${q.slot}`;
      const sourceRevision=await videoReviewRevision(source.absolutePath,target.contextRevision);
      const [candidate] = await runtime.workbench.analyze([source.absolutePath], {
        domain: "movie",
      });
      if(await videoReviewRevision(source.absolutePath,target.contextRevision)!==sourceRevision)throw new AppError(ErrorCode.CONFLICT,"Source changed during analysis; review it again",409);
      if (
        !candidate ||
        candidate.filePath !== source.absolutePath ||
        candidate.integrity?.status !== "healthy" ||
        !candidate.media?.video ||
        !candidate.ownership ||
        !Array.isArray(candidate.ownership.owners) ||
        typeof candidate.ownership.classification !== "string" ||
        typeof candidate.ownership.torrentOwned !== "boolean" ||
        candidate.sizeBytes <= 0
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          "Source integrity or ownership requires review",
          409
        );
      const evidence = await readWorkbenchTargetEvidence(
        _db,
        runtime.workbench.roots(),
        reviewedPath,
        representationTarget
      );
      if ((await currentVideoComparisonScope(req, _db)).key !== before.key)
        throw new AppError(ErrorCode.FORBIDDEN, "Workbench review scope changed", 403);
      return {
        targetPath: reviewedPath,
        representationTarget,
        label: `${movie.title} · ${target.label}`,
        evidence:registration?{...evidence,disposition:"registration" as const}:evidence,
        candidate: {
          ...candidate,
          identityRevision:sourceRevision,
          ...(registration?{importStrategy:"register" as const}:{}),
          match: {
            domain: "movie",
            title: movie.title,
            confidence: 1,
            evidence: [{ signal: "operator-identity", detail: movie.identity_id }],
          },
          status: "matched",
          confidence: 1,
          reason: null,
          destinationPreview: reviewedPath,
          representationTarget,
        },
      };
    }
  );

  // Representation override (TODO 140): where a reviewed file would land in one movie slot.
  // Pure naming/placement resolution — the plan stores this path and execution re-checks it.
  app.get(
    "/workbench/movie-slot-target",
    {
      schema: {
        querystring: getWorkbenchMovieSlotTargetQuerySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const q = req.query as { movieId: string; slot: string; sourcePath: string };
      const target = await runtime.orchestrator.movieSlotTarget({
        movieId: q.movieId,
        slotKey: q.slot,
        sourcePath: q.sourcePath,
      });
      if (!target.ok) throw new AppError(ErrorCode.VALIDATION_FAILED, target.reason, 400);
      if (target.filled)
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.that_version_already_has_a_57e3f33172"),
          409
        );
      return {
        targetPath: target.targetPath,
        representationTarget: `movie-slot:${q.movieId}:${q.slot}`,
        label: target.label,
      };
    }
  );

  app.get(
    "/workbench/repairs",
    {
      schema: {
        querystring: getWorkbenchRepairsQuerySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const q = req.query as { mode: "all" | "restore" | "rebuild"; limit: number };
      const candidates = await scopeList(
        req,
        _db,
        await runtime.workbench.repairCandidates(q.mode, q.limit)
      );
      return {
        candidates,
        summary: {
          total: candidates.length,
          actionable: candidates.filter((c) => c.actionable).length,
          reviewRequired: candidates.filter((c) => !c.actionable).length,
          restore: candidates.filter((c) => c.kind !== "rebuild_ownership").length,
          rebuild: candidates.filter((c) => c.kind !== "restore_presence").length,
          mediaBytesMutated: false,
        },
      };
    }
  );

  app.post(
    "/workbench/repairs/preview",
    {
      schema: {
        body: repairApplySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const b = req.body as { candidateIds: string[] };
      try {
        return await runtime.workbench.applyRepairs(b.candidateIds, { dryRun: true });
      } catch (err) {
        return toApiError(err);
      }
    }
  );

  app.post(
    "/workbench/repairs/apply",
    {
      schema: {
        body: repairApplySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      const actor = requireAdmin(req);
      const b = req.body as { candidateIds: string[]; dryRun: boolean };
      try {
        if (!b.dryRun) {
          const decision = await runtime.mutationGuard.authorize(
            "workbench.repair.apply",
            "mutate"
          );
          if (!decision.allowed) {
            throw new AppError(
              ErrorCode.EFFECT_DENIED,
              applicationMessage("apiMessage.workbench_repair_apply_denied_da72b55bb3", {
                apiValue0: `${decision.reason}`,
              }),
              503
            );
          }
        }
        return await runtime.workbench.applyRepairs(b.candidateIds, {
          dryRun: b.dryRun,
          actorId: actor.id,
          correlationId: req.id,
        });
      } catch (err) {
        return toApiError(err);
      }
    }
  );

  // -- unpack reconciliation (M30 §9 × W1.5) ---------------------------------

  app.get("/workbench/reconciliation", { schema: { tags: ["workbench"] } }, async (req) => {
    requireAdmin(req);
    return { operations: await runtime.workbench.listReconciliation(100) };
  });

  app.get(
    "/workbench/reconciliation/:id",
    { schema: { params: getWorkbenchPlansByIdParamsSchema, tags: ["workbench"] } },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const service = runtime.workbench.reconciliation();
      const recon = (await service.byId(id)) ?? (await service.byGrab(id));
      if (!recon)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.unpack_operation_not_found_457145a550"),
          404
        );
      return recon;
    }
  );

  // -- quarantine + recovery strikes (§28 / §29) -----------------------------

  /** Payloads contained by the pre-import payload gate, with the evidence behind each decision. */
  app.get("/workbench/quarantine", { schema: { tags: ["workbench"] } }, async (req) => {
    requireAdmin(req);
    const items = await runtime.quarantine.list(200);
    return {
      items: items.map((i) => ({
        ...i,
        evidence: ((): unknown => {
          try {
            return JSON.parse(i.evidence);
          } catch {
            return { reason: i.evidence, evidence: [] };
          }
        })(),
      })),
    };
  });

  /**
   * Record an operator decision on a quarantined item. This never deletes the file — purging
   * quarantine is a separate retention-controlled action, so a mis-click cannot destroy evidence.
   */
  app.post(
    "/workbench/quarantine/:id/resolve",
    {
      schema: {
        params: getWorkbenchPlansByIdParamsSchema,
        body: postWorkbenchQuarantineByIdResolveBodySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const b = req.body as { decision: "released" | "discarded"; reason: string };
      await runtime.quarantine.resolve(id, b.decision, b.reason);
      return { id, decision: b.decision };
    }
  );

  /** Strikes recorded against EXACT releases (never groups or indexers). */
  app.get("/workbench/strikes", { schema: { tags: ["workbench"] } }, async (req) => {
    requireAdmin(req);
    return { strikes: await runtime.recovery.list(200) };
  });

  /** Operator override: clear the strikes on one exact release so it becomes eligible again. */
  app.post(
    "/workbench/strikes/:fingerprint/forgive",
    {
      schema: { params: postWorkbenchStrikesByFingerprintForgiveParamsSchema, tags: ["workbench"] },
    },
    async (req) => {
      const user = requireAdmin(req);
      const { fingerprint } = req.params as { fingerprint: string };
      await runtime.recovery.forgive(fingerprint);
      // OP121: the same trace as the Recovery page's forgive
      await recordReleaseAction(_db, { action: "forgiven", fingerprint, actorUserId: user.id });
      return { fingerprint, forgiven: true };
    }
  );

  app.post(
    "/workbench/reconciliation/:id/reject",
    {
      schema: {
        params: getWorkbenchPlansByIdParamsSchema,
        body: postWorkbenchReconciliationByIdRejectBodySchema,
        tags: ["workbench"],
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { reason } = req.body as { reason: string };
      const service = runtime.workbench.reconciliation();
      const recon = await service.byId(id);
      if (!recon)
        throw new AppError(
          ErrorCode.NOT_FOUND,
          applicationMessage("apiMessage.unpack_operation_not_found_457145a550"),
          404
        );
      await service.reject(id, reason);
      return { operationId: id, status: "rejected" };
    }
  );
}

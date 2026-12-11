import { Tooltip } from "../components/ui/Tooltip.js";
import { Link, useRouterState, useSearch } from "@tanstack/react-router";
import { filterByDomain, parseWorkbenchSearch, type UnregisteredDomainFilter } from "../lib/workbench-handoff.js";
import { WorkbenchTargetComparison } from "../components/WorkbenchTargetComparison.js";
import { WorkbenchSlotOverride, type SlotOverride } from "../components/WorkbenchSlotOverride.js";
import { confidenceBlocks, confidenceLevel } from "../lib/confidence-level.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { api, isCursorInvalidError } from "../lib/api.js";
import { ExistingLibraryPanel } from "../components/ExistingLibraryPanel.js";
import { evidenceStrength } from "../lib/match-evidence.js";
import { UnpackFailures } from "../components/UnpackFailures.js";
import { WorkbenchIgnoredFolders } from "../components/WorkbenchIgnoredFolders.js";
import { WorkbenchScanProgress } from "../components/WorkbenchScanProgress.js";
import { rememberWorkbenchScan, rememberedWorkbenchScan, workbenchScanId } from "../lib/workbench-scan.js";
import { handOverJob } from "../lib/background-jobs.js";
import { ImportFolderBrowser } from "../components/ImportFolderBrowser.js";
import {
  Button,
  EmptyState,
  IconStateChip,
  Panel,
  PageHeader,
  SectionLabel,
  SelectInput,
  StateChip,
  type StateTone,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { orderSourceFiles, sourceFileKind } from "../lib/workbench-source-kind.js";
import { importReviewItem } from "../lib/workbench-import-review.js";
import {
  certainMatch,
  defaultSeasonSelection,
  seasonGroup,
  seasonSubmission,
  type CertainReason,
  type SeasonGroup,
  type SeasonRowState,
} from "../lib/workbench-certain.js";
import { ReviewCheckbox } from "../components/ReviewCheckbox.js";
import { confirmAction } from "../components/ConfirmHost.js";
import {
  LAST_ROOT_KEY,
  pathDiff,
  preferredRoot,
  reclaimableOrphans,
  unpackOutputChip,
  workbenchOrigin,
  type PathSegment,
} from "../lib/workbench-view.js";
import { useWorkspaceTab, WorkspacePanel, WorkspaceTabBar, type WorkspaceTab } from "../components/WorkspaceTabs.js";

/**
 * Manual Import & Repair Workbench (M30).
 *
 * Three panes over ONE reviewed plan: sources on the left, the proposed target in the centre, and the
 * evidence the proposal rests on (Media Truth, ownership, match signals) on the right. The review
 * sheet at the bottom shows the exact immutable operations that will run — and nothing executes that
 * was not reviewed there.
 */

// -- contracts --------------------------------------------------------------

interface RegisteredRoot {
  id: string;
  kind: string;
  domain: string | null;
  path: string;
  writable: boolean;
}
interface DiscoveredFile {
  path: string;
  relativePath: string;
  sizeBytes: number;
  ext: string;
  kind: string;
}
interface DiscoveryPage {
  rootId: string;
  files: DiscoveredFile[];
  skipped: { path: string; reason: string }[];
  cursor: string | null;
  truncated: boolean;
}
interface MediaTruth {
  container?: string | null;
  durationSeconds?: number | null;
  video?: { codec: string | null; height: number | null; hdrFormats?: string[] } | null;
  audio?: { codec: string; language: string | null }[];
  subtitles?: { language: string | null }[];
}

export interface Candidate {
  filePath: string;
  fileName: string;
  ext: string;
  sizeBytes: number;
  status: "matched" | "review" | "unsupported";
  confidence: number;
  reason: string | null;
  media: (MediaTruth & Record<string, unknown>) | null;
  match: {
    domain: string;
    title: string;
    /** OP108: `weight` = the analyzer's weight for this signal; absent for an operator's own choice */
    evidence: { signal: string; detail: string; weight?: number }[];
    fields?: Record<string, unknown>;
  } | null;
  alternatives: { domain: string; title: string; confidence: number }[];
  ownership: {
    classification: string;
    torrentOwned: boolean;
    owners: { ownerKind: string; ownerRef: string }[];
  } | null;
  importStrategy: "hardlink" | "copy" | "move" | "register";
  destinationPreview: string | null;
  representationTarget: string | null;
  identityRevision?: string | null;
}
interface PlanConflict {
  code: string;
  sourcePath: string | null;
  message: string;
  remediation: string;
}
interface StoredPlanItem {
  id: string;
  sourcePath: string;
  targetPath: string;
  strategy: string;
  ops: string[];
  warnings: string[];
  storageDeltaBytes: number;
  representationTarget: string | null;
  status: string;
  resultReason: string | null;
}
interface StoredPlan {
  id: string;
  planHash: string;
  status: string;
  operationCount: number;
  totalStorageDeltaBytes: number;
  safeModeAtReview: boolean;
  conflicts: PlanConflict[];
  items: StoredPlanItem[];
}
interface Reconciliation {
  operationId: string;
  grabId: string;
  sourcePath: string;
  stagingPath: string | null;
  declaredEntryCount: number;
  stoppedBecause: string;
  safetyClassification: string;
  outputs: {
    relativePath: string;
    sizeBytes: number | null;
    state: string;
    selectable: boolean;
    note: string | null;
  }[];
}
interface RepairCandidate {
  id: string;
  kind: "restore_presence" | "rebuild_ownership" | "restore_and_rebuild";
  path: string;
  title: string;
  detail: string;
  actions: string[];
  actionable: boolean;
  reviewReason: string | null;
  rootId: string | null;
  rootDomain: string | null;
  bindings: {
    domain: string;
    resourceRef: string;
    targetRef: string;
    representation: string | null;
  }[];
  mediaBytesMutated: false;
}
interface RepairBatch {
  dryRun: boolean;
  requested: number;
  planned: number;
  applied: number;
  mediaBytesMutated: false;
  results: { candidateId: string; kind: RepairCandidate["kind"]; status: "planned" | "applied" }[];
}
interface UnregisteredMediaCandidate {
  id: string;
  status: "available" | "registered" | "stale";
  rootId: string | null;
  domain:
    | "movie"
    | "series"
    | "comic"
    | "book"
    | "audiobook"
    | "music"
    | "podcast"
    | "creator"
    | "rom"
    | "adult"
    | null;
  relativePath: string | null;
  sizeBytes: number | null;
  mtime: string | null;
  reason: string | null;
  /** Older servers omit these; journal provenance is then simply not shown. */
  origin?: "integrity" | "book_import_journal";
  bookImport?: {
    kind: "book_import_journal";
    journalStatus: "completed" | "failed" | "needs_review" | "executing";
    settling?: boolean;
  } | null;
}
interface UnregisteredMediaReport {
  scannedAt: string | null;
  interruptedBookImportsTruncated?: boolean;
  summary: {
    observed: number;
    available: number;
    registered: number;
    stale: number;
    interruptedBookImports?: number;
  };
  candidates: UnregisteredMediaCandidate[];
}
interface UnregisteredMediaBindingTarget {
  id: string;
  label: string;
  detail: string;
  replacesMissingAsset: boolean;
}
interface UnregisteredMediaBindingResult {
  status: "bound" | "already-bound";
  domain: "podcast" | "creator" | "comic" | "book" | "audiobook" | "music" | "rom" | "adult";
  target: UnregisteredMediaBindingTarget;
  fileAssetId: string;
  replacedMissingAssetId: string | null;
  mediaBytesMutated: false;
}
interface RepresentationGap {
  id: string;
  domain:
    "movie" | "series" | "music" | "book" | "audiobook" | "comic" | "podcast" | "creator" | "rom";
  kind: "missing_mapping" | "missing_asset" | "stale_asset";
  resourceRef: string;
  targetRef: string;
  label: string;
  detail: string;
  fileAssetId: string | null;
  handoff: { href: string; label: string };
  repair: {
    candidateId: string;
    kind: RepairCandidate["kind"];
    actionable: boolean;
    reviewReason: string | null;
  } | null;
}
interface RepresentationGapReport {
  generatedAt: string;
  total: number;
  truncated: boolean;
  byDomain: Partial<Record<RepresentationGap["domain"], number>>;
  byKind: Partial<Record<RepresentationGap["kind"], number>>;
  repairSummary: { actionable: number; reviewRequired: number };
  gaps: RepresentationGap[];
}
interface OrphanCandidate {
  id: string;
  rootId: string;
  domain: string | null;
  relativePath: string;
  sizeBytes: number;
  lastSeenAt: string;
  ready: boolean;
  blockers: string[];
}
interface OrphanCandidateReport {
  candidates: OrphanCandidate[];
  truncated: boolean;
  scannedClaims: number;
}
interface OrphanPreview extends OrphanCandidate {
  status: "ready";
  sha256: string;
  evidenceToken: string;
}
interface OrphanApplyResult {
  status: "recycled" | "already-recycled" | "needs-review";
  candidateId: string;
  planId: string;
  recycleItemId: string | null;
  sizeBytes: number;
  mediaBytesHardDeleted: false;
  reason: string | null;
}

interface MovieSeriesRepresentationGapRepairPreview {
  status: "ready";
  domain: "movie" | "series";
  kind: RepresentationGap["kind"];
  resourceRef: string;
  targetRef: string;
  label: string;
  slotKey: string;
  representationStatus: "filled" | "upgradable";
  fileAssetId: string | null;
  mappingCount: number;
  holderCount: number;
  evidenceToken: string;
  mediaBytesMutated: false;
}
interface PodcastRepresentationGapRepairPreview {
  status: "ready";
  domain: "podcast";
  kind: "stale_asset";
  resourceRef: string;
  targetRef: string;
  label: string;
  beforeStatus: "attached";
  afterStatus: "wanted";
  fileAssetId: string;
  mappingCount: 1;
  holderCount: number;
  evidenceToken: string;
  mediaBytesMutated: false;
}
interface BookRepresentationGapRepairPreview {
  status: "ready";
  domain: "book";
  kind: "stale_asset";
  resourceRef: string;
  targetRef: string;
  label: string;
  beforeStatus: "fulfilled";
  afterStatus: "wanted";
  fileAssetId: string;
  mappingCount: 1;
  holderCount: 0;
  evidenceToken: string;
  mediaBytesMutated: false;
}
interface AudiobookRepresentationGapRepairPreview {
  status: "ready";
  domain: "audiobook";
  kind: "stale_asset";
  resourceRef: string;
  targetRef: string;
  label: string;
  beforeStatus: "present";
  afterStatus: "missing";
  representationBeforeStatus: "filled" | "incomplete";
  representationAfterStatus: "incomplete";
  fileAssetId: string;
  mappingCount: 1;
  holderCount: 0;
  evidenceToken: string;
  mediaBytesMutated: false;
}
interface ComicRepresentationGapRepairPreview {
  status: "ready";
  domain: "comic";
  kind: "stale_asset";
  resourceRef: string;
  targetRef: string;
  label: string;
  beforeStatus: "attached";
  afterStatus: "wanted";
  fileAssetId: string;
  mappingCount: 1;
  holderCount: number;
  evidenceToken: string;
  mediaBytesMutated: false;
}
type RepresentationGapRepairPreview =
  | MovieSeriesRepresentationGapRepairPreview
  | PodcastRepresentationGapRepairPreview
  | BookRepresentationGapRepairPreview
  | AudiobookRepresentationGapRepairPreview
  | ComicRepresentationGapRepairPreview;

interface MovieSeriesRepresentationGapRepairResult {
  status: "reconciled";
  domain: "movie" | "series";
  targetRef: string;
  beforeStatus: "filled" | "upgradable";
  afterStatus: "wanted";
  mappingsPreserved: number;
  mediaBytesMutated: false;
}
interface PodcastRepresentationGapRepairResult {
  status: "reconciled";
  domain: "podcast";
  targetRef: string;
  beforeStatus: "attached";
  afterStatus: "wanted";
  mappingsPreserved: 1;
  mediaBytesMutated: false;
}
interface BookRepresentationGapRepairResult {
  status: "reconciled";
  domain: "book";
  targetRef: string;
  beforeStatus: "fulfilled";
  afterStatus: "wanted";
  mappingsPreserved: 1;
  mediaBytesMutated: false;
}
interface AudiobookRepresentationGapRepairResult {
  status: "reconciled";
  domain: "audiobook";
  targetRef: string;
  beforeStatus: "present";
  afterStatus: "missing";
  representationBeforeStatus: "filled" | "incomplete";
  representationAfterStatus: "incomplete";
  mappingsPreserved: 1;
  mediaBytesMutated: false;
}
interface ComicRepresentationGapRepairResult {
  status: "reconciled";
  domain: "comic";
  targetRef: string;
  beforeStatus: "attached";
  afterStatus: "wanted";
  mappingsPreserved: 1;
  mediaBytesMutated: false;
}
type RepresentationGapRepairResult =
  | MovieSeriesRepresentationGapRepairResult
  | PodcastRepresentationGapRepairResult
  | BookRepresentationGapRepairResult
  | AudiobookRepresentationGapRepairResult
  | ComicRepresentationGapRepairResult;

type UnregisteredMediaBindingDomain =
  "podcast" | "creator" | "comic" | "book" | "audiobook" | "music" | "rom" | "adult";

const BOOK_JOURNAL_STATUS_LABEL = {
  completed: "completed",
  failed: "failed",
  needs_review: "needs review",
  executing: "stopped while executing",
} as const;

/** Operator-facing provenance for a finding the Book import journal explains (ledger #282). */
export function unregisteredMediaProvenance(
  candidate: Pick<UnregisteredMediaCandidate, "bookImport">
): string | null {
  const status = candidate.bookImport?.journalStatus;
  if (!status || !(status in BOOK_JOURNAL_STATUS_LABEL)) return null;
  // A recent executing journal cannot yet be told apart from an import that is still running.
  if (status === "executing" && candidate.bookImport?.settling)
    return t("workbenchPage.bookImportInProgressJournal");
  return t("workbenchPage.interruptedBookImportJournal", { value: BOOK_JOURNAL_STATUS_LABEL[status] });
}

export function unregisteredMediaBindingDomain(
  status: UnregisteredMediaCandidate["status"],
  domain: UnregisteredMediaCandidate["domain"]
): UnregisteredMediaBindingDomain | null {
  if (status !== "available") return null;
  return domain === "podcast" ||
    domain === "creator" ||
    domain === "comic" ||
    domain === "book" ||
    domain === "audiobook" ||
    domain === "music" ||
    domain === "rom" ||
    domain === "adult"
    ? domain
    : null;
}

// -- helpers ----------------------------------------------------------------

const STATUS_TONE: Record<Candidate["status"], StateTone> = {
  matched: "success",
  review: "warning",
  unsupported: "neutral",
};

/** The single status vocabulary the operator reads across the whole surface (§21). */
type WorkbenchState = "READY" | "NEEDS_REVIEW" | "CONFLICT" | "STALE" | "PLAN_ONLY" | "EXECUTABLE";

const STATE_TONE: Record<WorkbenchState, StateTone> = {
  READY: "success",
  EXECUTABLE: "success",
  NEEDS_REVIEW: "warning",
  CONFLICT: "danger",
  STALE: "danger",
  PLAN_ONLY: "info",
};

function bytes(n: number): string {
  return formatBytes(Math.max(0, n));
}

function duration(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "—";
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function candidateReviewItem(
  candidate: Candidate,
  targetPath = candidate.destinationPreview,
  representationTarget = candidate.representationTarget
) {
  return importReviewItem(
    {
      ...candidate,
      domain: candidate.match?.domain ?? null,
      targetPath: candidate.destinationPreview,
      strategy: candidate.importStrategy,
      representationTarget,
    },
    targetPath
  );
}

export function WorkbenchPage() {
  const session = useSession(),
    scope = mixedReadScope(session.data),
    role = session.data?.user.role;
  if (!session.isSuccess || !scope || role !== "admin")
    return (
      <EmptyState
        title={t("workbenchReview.unavailable")}
        description={t("videoLibrary.scopeChanged")}
      />
    );
  return <WorkbenchWorkspace key={JSON.stringify([...scope, role])} scope={scope} role={role} />;
}
function WorkbenchWorkspace({ scope, role }: { scope: readonly [string, boolean]; role: string }) {
  const session = useSession(),
    qc = useQueryClient();
  const current = () =>
    isCurrentMixedReadScope(qc, scope) &&
    qc.getQueryData<typeof session.data>(["session"])?.user.role === role;
  const scopedApi = async <T,>(url: string, init?: RequestInit): Promise<T> => {
    if (!current()) throw new Error(t("videoLibrary.scopeChanged"));
    const data = await api<T>(url, init);
    if (!current()) throw new Error(t("videoLibrary.scopeChanged"));
    return data;
  };
  const handoff = parseWorkbenchSearch(useSearch({ strict: false }) as Record<string, unknown>);
  const hash = useRouterState({ select: (state) => state.location.hash }).replace(/^#/, "");
  const integrityDiscovery = handoff.integrity === "unknown" || hash === "workbench-unregistered-media";
  const workspaceTabs: WorkspaceTab[] = [
    { id: "workbench-import", label: t("workbenchPage.importFiles") },
    { id: "workbench-existing", label: t("ux.workbench.existing"), anchors: ["workbench-existing-library"] },
    ...(integrityDiscovery
      ? [{ id: "workbench-unregistered-media", label: t("workbenchPage.unregisteredMedia") }]
      : []),
    { id: "workbench-representation-gaps", label: t("workbenchPage.representationGaps") },
    { id: "workbench-orphans", label: t("workbenchPage.orphanCleanup") },
    { id: "workbench-repairs", label: t("workbenchPage.restoreRebuild") },
  ];
  // Review links ask for unregistered media through the query, so that is what they open on.
  const activeTab = useWorkspaceTab(
    workspaceTabs,
    integrityDiscovery ? "workbench-unregistered-media" : undefined
  );
  const [rootId, setRootId] = useState<string>(handoff.importRoot ?? "");
  const [folderPath, setFolderPath] = useState<string | null>(null);
  const [domain, setDomain] = useState<string>(handoff.importDomain === "series" ? "episode" : handoff.importDomain ?? "");
  const [integrityAnalysis, setIntegrityAnalysis] = useState(false);
  const generation = useRef(0);
  const resetReview = () => {
    generation.current += 1;
    setPlan(null);
    setCandidates([]);
    setSelected(new Set());
    setFocused(null);
    setSlotOverrides({});
    setNotice(null);
    setIntegrityAnalysis(false);
  };
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [focused, setFocused] = useState<string | null>(null);
  // representation overrides chosen for movie candidates (TODO 140), keyed by source path
  const [slotOverrides, setSlotOverrides] = useState<Record<string, SlotOverride>>({});
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [plan, setPlan] = useState<StoredPlan | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [scanJobId, setScanJobId] = useState<string | null>(() => rememberedWorkbenchScan(scope));
  const trackScan = (id: string) => {
    if (!current()) return;
    resetReview(); setScanJobId(id);
    if (!rememberWorkbenchScan(scope, id)) setNotice(t("workbenchScan.storageBlocked"));
  };
  const [reconOpen, setReconOpen] = useState<string | null>(null);
  // §32 — bulk scale. Discovery is already server-paginated; the client accumulates pages and
  // renders only a WINDOW of rows, so a 10k-candidate root never puts 10k nodes in the DOM.
  const [pages, setPages] = useState<DiscoveredFile[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);

  const roots = useQuery({
    queryKey: ["workbench", ...scope, role, "roots"],
    queryFn: () => scopedApi<{ roots: RegisteredRoot[] }>("/workbench/roots"),
  });
  const observe = useObserveMode();
  const reconciliation = useQuery({
    queryKey: ["workbench", ...scope, role, "reconciliation"],
    queryFn: () => scopedApi<{ operations: Reconciliation[] }>("/workbench/reconciliation"),
    enabled: activeTab === "workbench-import",
  });

  // M30 §3 — context follows the operator into the Workbench. An Activity/Attention failure links
  // here with the mode and the reference it was raised against, so the operator lands on the right
  // evidence instead of an empty scan.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const mode = params.get("mode");
    const ref = params.get("ref");
    if (mode === "reconciliation" && ref) setReconOpen(ref);
    if (mode) {
      setNotice(
        mode === "reconciliation"
          ? t("residual.opened_from_an_unpack_reconciliation_item_the_origin_f4ed0e")
          : t("residual.opened_in_repair_mode_from_an_operational_failure_5732a2")
      );
    }
  }, []);

  const sourceRoots = useMemo(
    () => (roots.data?.roots ?? []).filter((r) => r.kind !== "library" || !r.writable),
    [roots.data]
  );
  const allRoots = roots.data?.roots ?? [];

  useEffect(() => {
    if (!rootId && allRoots.length > 0) {
      // OP100: this device opens on the root it used last, while that root still exists
      let stored: string | null = null;
      try {
        stored = localStorage.getItem(LAST_ROOT_KEY);
      } catch {
        /* storage blocked: fall back to the downloads root */
      }
      const initialRoot =
        preferredRoot(stored, allRoots) ??
        sourceRoots.find((root) => root.kind === "downloads") ??
        sourceRoots[0] ??
        allRoots[0]!;
      setRootId(initialRoot.id);
      setDomain(stored && initialRoot.id === stored ? (initialRoot.domain === "series" ? "episode" : initialRoot.domain ?? "") : "");
    }
  }, [allRoots, sourceRoots, rootId]);

  const registrationOnly = ["rom", "podcast", "creator"].includes(domain);
  const discoveryPath = folderPath;

  // a listing position that no longer verifies (e.g. key rotation) offers a fresh listing
  const [cursorExpired, setCursorExpired] = useState(false);
  const [rescan, setRescan] = useState(0);
  const discovery = useQuery({
    queryKey: ["workbench", ...scope, role, "discover", discoveryPath, rescan],
    queryFn: () =>
      scopedApi<DiscoveryPage>(
        `/workbench/discover?path=${encodeURIComponent(discoveryPath!)}&limit=500`
      ),
    enabled: Boolean(discoveryPath),
  });

  // a new root starts a fresh accumulation
  useEffect(() => {
    setPages(discovery.data?.files ?? []);
    setCursor(discovery.data?.cursor ?? null);
    setCursorExpired(false);
    setScrollTop(0);
  }, [discovery.data, discoveryPath]);

  const loadMore = useMutation({
    onMutate: () => generation.current,
    mutationFn: () =>
      scopedApi<DiscoveryPage>(
        `/workbench/discover?path=${encodeURIComponent(discoveryPath!)}&limit=500&cursor=${encodeURIComponent(cursor!)}`
      ),
    onSuccess: (page, _variables, requestGeneration) => {
      if (requestGeneration !== generation.current) return;
      setPages((prev) => [...prev, ...page.files]);
      setCursor(page.cursor);
    },
    onError: (e: Error, _variables, requestGeneration) => {
      if (requestGeneration !== generation.current) return;
      if (isCursorInvalidError(e)) {
        setCursor(null);
        setCursorExpired(true);
      } else setNotice(e.message);
    },
  });

  // Fixed-height rows make the window a pure arithmetic slice — no measurement, no layout thrash.
  const [ROW_HEIGHT, setRowHeight] = useState(28);
  useEffect(() => {
    const measure = () => setRowHeight(Math.max(28, Math.ceil((Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16) * 1.75)));
    const resize = new ResizeObserver(measure); resize.observe(document.documentElement); measure();
    return () => resize.disconnect();
  }, []);
  const VIEWPORT_HEIGHT = 320;
  const OVERSCAN = 8;
  const firstVisible = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(VIEWPORT_HEIGHT / ROW_HEIGHT) + OVERSCAN * 2;
  // OP101: samples and extras sort after the main files and carry a chip
  const orderedPages = useMemo(() => orderSourceFiles(pages), [pages]);
  const windowed = orderedPages.slice(firstVisible, firstVisible + visibleCount);

  const analyze = useMutation({
    onMutate: () => {
      resetReview();
      return generation.current;
    },
    mutationFn: (files: string[]) =>
      scopedApi<{ jobId: unknown }>("/workbench/scans", {
        method: "POST",
        body: JSON.stringify({ files, ...(domain ? { domain } : {}) }),
      }),
    onSuccess: (r, _variables, requestGeneration) => {
      if (!current()) return;
      if (!workbenchScanId(r.jobId)) { setNotice(t("workbenchScan.invalid")); return; }
      if (requestGeneration === generation.current) trackScan(r.jobId);
      else handOverJob({ jobId: r.jobId, actor: scope[0], label: "workbench.scan", refreshKeys: ["workbench-scan"] });
    },
    onError: (e: Error, _variables, requestGeneration) => {
      if (requestGeneration === generation.current) setNotice(e.message);
    },
  });

  const analyzeUnregistered = useMutation({
    onMutate: () => {
      resetReview();
      setFolderPath(null);
      return generation.current;
    },
    mutationFn: (candidateIds: string[]) =>
      scopedApi<{ candidates: Candidate[] }>("/workbench/unregistered-media/analyze", {
        method: "POST",
        body: JSON.stringify({ candidateIds }),
      }),
    onSuccess: (result, _variables, requestGeneration) => {
      if (requestGeneration !== generation.current) return;
      setCandidates(result.candidates);
      setSelected(
        new Set(
          result.candidates
            .filter((candidate) => candidateReviewItem(candidate) !== null)
            .map((candidate) => candidate.filePath)
        )
      );
      setFocused(result.candidates[0]?.filePath ?? null);
      setIntegrityAnalysis(true);
      setNotice(
        t("residual.integrity_findings_were_analyzed_only_no_mapping_inv_279c8f")
      );
    },
    onError: (error: Error, _variables, requestGeneration) => {
      if (requestGeneration === generation.current) setNotice(error.message);
    },
  });

  const itemsFor = (paths: Set<string>) =>
    candidates
      .filter((c) => paths.has(c.filePath) && (!slotOverrides[c.filePath] || ["available","registration"].includes(slotOverrides[c.filePath]?.evidence.disposition ?? "")))
      .map((c) =>
        candidateReviewItem(
          slotOverrides[c.filePath]?.candidate ?? c,
          slotOverrides[c.filePath]?.targetPath ?? c.destinationPreview,
          slotOverrides[c.filePath]?.representationTarget ?? c.representationTarget
        )
      )
      .filter((item): item is NonNullable<typeof item> => item !== null);

  const review = useMutation({
    onMutate: () => generation.current,
    mutationFn: () =>
      scopedApi<StoredPlan>("/workbench/plans", {
        method: "POST",
        body: JSON.stringify({
          items: itemsFor(selected),
          origin: integrityAnalysis ? "library-integrity" : "manual",
        }),
      }),
    onSuccess: (p, _variables, requestGeneration) => {
      if (requestGeneration !== generation.current) return;
      setPlan(p);
      setNotice(null);
    },
    onError: (e: Error, _variables, requestGeneration) => {
      if (requestGeneration === generation.current) setNotice(e.message);
    },
  });

  const verify = useMutation({
    onMutate: () => generation.current,
    mutationFn: () =>
      scopedApi<{ stale: boolean; conflicts: PlanConflict[] }>(`/workbench/plans/${plan!.id}/verify`, {
        method: "POST",
      }),
    onSuccess: (r, _variables, requestGeneration) => {
      if (requestGeneration !== generation.current) return;
      setPlan((p) =>
        p ? { ...p, conflicts: r.conflicts, status: r.stale ? "stale" : p.status } : p
      );
      setNotice(
        r.stale ? t("residual.plan_stale_re_plan_before_executing_08a7d9") : t("residual.plan_re_verified_still_valid_23fd7a")
      );
    },
    onError: (e: Error, _variables, requestGeneration) => {
      if (requestGeneration === generation.current) setNotice(e.message);
    },
  });

  const execute = useMutation({
    onMutate: () => generation.current,
    mutationFn: () =>
      scopedApi<{ jobId: string; operationCount: number }>(`/workbench/plans/${plan!.id}/execute`, {
        method: "POST",
      }),
    onSuccess: (r, _variables, requestGeneration) => {
      if (requestGeneration === generation.current)
        setNotice(t("residual.queued_value0_reviewed_operation_s_job_value1_623191", { value0: r.operationCount, value1: r.jobId }));
    },
    onError: (e: Error, _variables, requestGeneration) => {
      if (requestGeneration === generation.current) setNotice(e.message);
    },
  });

  // OP092 + OP096: accept certain proposals through the SAME reviewed plan and plan execution the
  // manual path uses. Execution follows only when asked for, effects are allowed, the selection did
  // not change meanwhile and the freshly reviewed plan has no conflicts; otherwise the plan stops at
  // the review sheet below.
  const acceptReviewed = useMutation({
    onMutate: () => generation.current,
    mutationFn: async ({ paths, executeWhenClean }: { paths: Set<string>; executeWhenClean: boolean }) => {
      const startedAt = generation.current;
      const created = await scopedApi<StoredPlan>("/workbench/plans", {
        method: "POST",
        body: JSON.stringify({
          items: itemsFor(paths),
          origin: integrityAnalysis ? "library-integrity" : "manual",
        }),
      });
      if (
        !executeWhenClean ||
        effectsDisabled ||
        generation.current !== startedAt ||
        created.status === "stale" ||
        created.conflicts.length > 0
      )
        return { plan: created, executed: null, asked: executeWhenClean };
      const executed = await scopedApi<{ jobId: string; operationCount: number }>(
        `/workbench/plans/${created.id}/execute`,
        { method: "POST" }
      );
      return { plan: created, executed, asked: executeWhenClean };
    },
    onSuccess: (r, _variables, requestGeneration) => {
      if (requestGeneration !== generation.current) return;
      setPlan(r.plan);
      setNotice(
        r.executed
          ? t("residual.queued_value0_reviewed_operation_s_job_value1_623191", {
              value0: r.executed.operationCount,
              value1: r.executed.jobId,
            })
          : r.asked
            ? t("workbenchCertain.stopped")
            : t("workbenchSeason.planReady")
      );
    },
    onError: (e: Error, _variables, requestGeneration) => {
      if (requestGeneration === generation.current) setNotice(e.message);
    },
  });

  const season = useMemo(
    () =>
      seasonGroup(
        candidates,
        (c) => itemsFor(new Set([c.filePath])).length > 0,
        (c) => Boolean(slotOverrides[c.filePath])
      ),
    // itemsFor reads candidates and slotOverrides only
    [candidates, slotOverrides]
  );
  const [seasonChecked, setSeasonChecked] = useState<Set<string>>(new Set());
  useEffect(() => {
    setSeasonChecked(defaultSeasonSelection(season));
    // a new analysis starts from the default selection; an override keeps the operator's choice
  }, [candidates]);

  const focusedCandidate = candidates.find((c) => c.filePath === focused) ?? null;
  const [origin] = useState(() => workbenchOrigin(window.location.search));
  const observing = observe.data?.observe === true;
  const isAdmin = session.data?.user.role === "admin";
  const effectsDisabled =
    !isAdmin ||
    session.isPending ||
    session.isError ||
    // fail closed: effects stay disabled unless a fresh read says Observe is off
    !observe.mutationsAllowed;
  const disabledReason =
    !isAdmin && !session.isPending && !session.isError
      ? t("workbenchPage.administratorAccessIsRequiredTo")
      : observing
        ? t("workbenchPage.shadowObserveIsActiveExecution")
        : t("workbenchPage.runtimeAuthorizationAndEffectState");

  const state: WorkbenchState = plan
    ? plan.status === "stale" || plan.conflicts.length > 0
      ? "STALE"
      : observing
        ? "PLAN_ONLY"
        : "EXECUTABLE"
    : candidates.some((c) => c.status === "review")
      ? "NEEDS_REVIEW"
      : candidates.length > 0
        ? "READY"
        : "READY";

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4 px-5 pb-16 md:px-8">
      <PageHeader
        title={t("workbenchPage.importFiles")}
        subtitle={t("workbenchPage.chooseAMountedFolderSelect")}
        actions={<StateChip tone={STATE_TONE[state]}>{state}</StateChip>}
      />

      {observing && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-panel border border-warning/40 bg-warning/10 px-4 py-3 text-sm text-warning"
        >
          <strong className="font-semibold">{t("workbenchPage.shadowObserveActive")}</strong>{t("workbenchPage.existingFileRegistrationDiscoveryAnalysi")}</div>
      )}
      {scanJobId && <WorkbenchScanProgress key={scanJobId} jobId={scanJobId} scope={scope} reviewGeneration={() => generation.current} onJobId={trackScan} onForget={() => { setScanJobId(null); if (!rememberWorkbenchScan(scope, null)) setNotice(t("workbenchScan.storageBlocked")); }} onResults={(loaded, incomplete) => {
        if (!current()) return;
        resetReview(); setFolderPath(null); setCandidates(loaded);
        setSelected(new Set(loaded.filter(candidate => candidateReviewItem(candidate) !== null).map(candidate => candidate.filePath)));
        setFocused(loaded[0]?.filePath ?? null);
        setNotice(t(incomplete ? "workbenchScan.loadedPartial" : "workbenchScan.loaded"));
      }} />}

      {/* OP107: archive-only downloads whose unpack failed, with the reason and "Unpack again" */}
      <UnpackFailures />
      <WorkspaceTabBar tabs={workspaceTabs} active={activeTab} label={t("ux.workbench.parts")} />
      <WorkspacePanel id="workbench-existing" active={activeTab}>
        <details id="workbench-existing-library" className="rounded-panel border border-rule p-4">
          <summary className="cursor-pointer font-medium text-ink">{t("workbenchPage.registerAnExistingOrganizedLibrary")}</summary>
          <div className="mt-4">
            <ExistingLibraryPanel active={activeTab === "workbench-existing"} />
          </div>
        </details>
      </WorkspacePanel>
      <WorkspacePanel id="workbench-unregistered-media" active={activeTab}>
        <UnregisteredMediaPanel
          enabled={Boolean(isAdmin) && activeTab === "workbench-unregistered-media"}
          visible={integrityDiscovery}
          domainFilter={handoff.domain}
          analyzing={analyzeUnregistered.isPending}
          effectsDisabled={effectsDisabled}
          disabledReason={disabledReason}
          reviewGeneration={() => generation.current}
          onTargetBound={() => resetReview()}
          onAnalyze={(candidateIds) => analyzeUnregistered.mutate(candidateIds)}
        />
      </WorkspacePanel>
      {/* fail closed: unknown or stale Observe state disables these effects too */}
      <WorkspacePanel id="workbench-representation-gaps" active={activeTab}>
        <RepresentationGapPanel enabled={Boolean(isAdmin) && activeTab === "workbench-representation-gaps"} observing={!observe.mutationsAllowed} />
      </WorkspacePanel>
      <WorkspacePanel id="workbench-orphans" active={activeTab}>
        <OrphanRemediationPanel enabled={Boolean(isAdmin) && activeTab === "workbench-orphans"} observing={!observe.mutationsAllowed} />
      </WorkspacePanel>
      <WorkspacePanel id="workbench-repairs" active={activeTab}>
        <RestoreRepairPanel enabled={isAdmin && activeTab === "workbench-repairs"} observing={!observe.mutationsAllowed} />
      </WorkspacePanel>

      {origin && (
        // OP094: where the person came from, with the way back to that Activity item
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-panel border border-accent/40 bg-accent/5 px-4 py-2 text-meta text-ink-2">
          <span>
            {t(origin.mode === "reconciliation" ? "workbenchView.origin.unpack" : "workbenchView.origin.repair")}{" "}
            <code className="break-all text-ink">{origin.ref}</code>
          </span>
          <a className="text-accent underline hover:opacity-90" href={origin.backHref}>
            {t("workbenchView.origin.back")}
          </a>
        </div>
      )}

      {notice && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-panel border border-rule-strong bg-raised px-4 py-3 text-sm text-ink"
        >
          {notice}
        </div>
      )}

      <div hidden={activeTab !== "workbench-import"} className="flex min-w-0 flex-col gap-4">
      {/* unpack reconciliation queue (M30 §9 × W1.5) */}
      {(reconciliation.data?.operations.length ?? 0) > 0 && (
        <Panel title={t("workbenchPage.unpackReconciliation")}>
          <ul className="divide-y divide-rule">
            {reconciliation.data!.operations.map((op) => (
              <li key={op.operationId} className="flex items-center gap-3 py-2 text-sm">
                <StateChip
                  tone={op.safetyClassification === "UNSAFE_ARCHIVE" ? "danger" : "warning"}
                >
                  {op.safetyClassification}
                </StateChip>
                <span className="flex-1 break-all text-ink-2">
                  {op.sourcePath}
                </span>
                <Button
                  variant="secondary"
                  onClick={() => setReconOpen(reconOpen === op.operationId ? null : op.operationId)}
                >
                  {reconOpen === op.operationId ? t("workbenchPage.hide") : t("workbenchPage.inspectExtractedOutput")}
                </Button>
              </li>
            ))}
          </ul>
          {reconOpen && <ReconciliationDetail operationId={reconOpen} active={activeTab === "workbench-import"} />}
        </Panel>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)_minmax(0,1fr)]">
        {/* LEFT — sources */}
        <Panel title={t("workbenchPage.sources")}>
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1 text-xs text-ink-2">{t("workbenchPage.registeredRoot")}<SelectInput
                value={rootId}
                disabled={
                  analyze.isPending || review.isPending || execute.isPending || loadMore.isPending
                }
                onChange={(e) => {
                  resetReview();
                  setRootId(e.target.value);
                  try {
                    localStorage.setItem(LAST_ROOT_KEY, e.target.value);
                  } catch {
                    /* private mode: the choice lasts for this visit */
                  }
                  setFolderPath(null);
                  const rootDomain=allRoots.find((root) => root.id === e.target.value)?.domain;
                  setDomain(rootDomain === "series" ? "episode" : rootDomain ?? "");
                  setSelected(new Set());
                  setCandidates([]);
                  setFocused(null);
                  setPlan(null);
                  setNotice(null);
                }}
              >
                {allRoots.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.id} {r.writable ? "" : "(read-only)"}
                  </option>
                ))}
              </SelectInput>
            </label>
            <label className="flex flex-col gap-1 text-xs text-ink-2">{t("workbenchPage.mediaToImport")}<SelectInput
                value={domain}
                disabled={
                  analyze.isPending || review.isPending || execute.isPending || loadMore.isPending
                }
                onChange={(event) => {
                  resetReview();
                  setDomain(event.target.value);
                  setFolderPath(null);
                  setCandidates([]);
                  setPlan(null);
                  setSelected(new Set());
                  setFocused(null);
                }}
              >
                <option value="">{t("workbenchPage.detectFromFileEvidence")}</option>
                {Object.entries({
                  movie: "Movies",
                  episode: "Series",
                  music: "Music",
                  book: "Books",
                  audiobook: "Audiobooks",
                  comic: "Comics",
                  podcast: "Podcasts",
                  creator: t("existingLibraryPanel.webMedia"),
                  rom: "Games",
                }).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </SelectInput>
            </label>
            {registrationOnly && (
              <p role="status" className="rounded-panel bg-raised p-3 text-sm text-ink-2">{t("workbenchPage.forThisCategoryOpenRegister")}</p>
            )}
            {rootId && !registrationOnly && (
              <ImportFolderBrowser
                key={rootId}
                  {...(rootId === handoff.importRoot && handoff.importFolder
                    ? { initialRelative: handoff.importFolder }
                    : {})}
                rootId={rootId}
                disabled={
                  analyze.isPending || review.isPending || execute.isPending || loadMore.isPending
                }
                onFolder={(path) => {
                  resetReview();
                  setFolderPath(path);
                  setSelected(new Set());
                  setCandidates([]);
                  setPlan(null);
                  setFocused(null);
                }}
                onFile={(path) => analyze.mutate([path])}
              />
            )}
            <p className="text-xs text-ink-3">{t("workbenchPage.theWorkbenchCanOnlySee")}</p>
            {rootId && !registrationOnly && <WorkbenchIgnoredFolders />}

            {roots.isError && (
              <p role="alert" className="text-sm text-danger">{t("workbenchPage.registeredRootsCouldNotBe")}
                <Button onClick={() => void roots.refetch()}>{t("workbenchPage.retryRoots")}</Button>
              </p>
            )}
            {!discoveryPath && !registrationOnly && (
              <p className="text-sm text-ink-2">{t("workbenchPage.openAFolderAboveAnd")}</p>
            )}
            {discovery.isLoading && (
                <p className="text-sm text-ink-2">{t("workbenchPage.scanning")}</p>
              )}
            {discovery.isError && (
              <p className="text-sm text-danger">{(discovery.error as Error).message}</p>
            )}
            {discovery.data && pages.length === 0 && (
              <EmptyState
                title={t("workbenchPage.nothingToImport")}
                description={t("workbenchPage.noCandidateMediaFilesIn")}
              />
            )}
            {discovery.data && pages.length > 0 && (
              <>
                <ul
                  className="divide-y divide-rule overflow-y-auto"
                  style={{ maxHeight: VIEWPORT_HEIGHT }}
                  onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
                >
                  {/* spacers keep the scrollbar honest for the full list while only a window renders */}
                  <li style={{ height: firstVisible * ROW_HEIGHT }} aria-hidden />
                  {windowed.map((f) => (
                    <li
                      key={f.path}
                      style={{ height: ROW_HEIGHT }}
                      className="flex items-center gap-2 text-sm"
                    >
                      <input
                        type="checkbox"
                        aria-label={t("workbenchPage.select", { relativePath: f.relativePath })}
                        checked={selected.has(f.path)}
                        onChange={() =>
                          setSelected((s) => {
                            const n = new Set(s);
                            if (n.has(f.path)) n.delete(f.path);
                            else n.add(f.path);
                            return n;
                          })
                        }
                      />
                      <button
                        type="button"
                        className="flex-1 truncate text-left text-ink-2 hover:text-ink"
                        onClick={() => setFocused(f.path)}
                      >
                        <Tooltip content={f.relativePath}><span>{f.relativePath}</span></Tooltip>
                      </button>
                      {sourceFileKind(f.relativePath) !== "main" && (
                        <StateChip tone="neutral">{t(sourceFileKind(f.relativePath) === "sample" ? "workbenchSource.sample" : "workbenchSource.extra")}</StateChip>
                      )}
                      <span className="shrink-0 text-xs text-ink-3">{bytes(f.sizeBytes)}</span>
                    </li>
                  ))}
                  <li
                    style={{
                      height: Math.max(
                        0,
                        (pages.length - firstVisible - windowed.length) * ROW_HEIGHT
                      ),
                    }}
                    aria-hidden
                  />
                </ul>
                <p className="text-xs text-ink-3">
                  {t("workbenchPage.candidateSLoaded", { length: pages.length, value: cursor ? t("workbenchPage.moreAvailable") : "", length2: discovery.data.skipped.length > 0 &&
                    t("residual.value0_skipped_links_are_never_followed_52fbe1", { value0: discovery.data.skipped.length }) })}
                </p>
                {cursorExpired && (
                  <div role="alert" className="space-y-1 text-xs text-ink-3">
                    <p>{t("workbenchPage.theListingPositionIsNo")}</p>
                    <Button variant="secondary" onClick={() => setRescan((n) => n + 1)}>{t("workbenchPage.rescanFromTheStart")}</Button>
                  </div>
                )}
                {cursor && (
                  <Button
                    variant="secondary"
                    onClick={() => loadMore.mutate()}
                    disabled={loadMore.isPending}
                  >
                    {loadMore.isPending ? t("workbenchPage.loading") : t("workbenchPage.loadMore")}
                  </Button>
                )}
                <Button
                  onClick={() => analyze.mutate([...selected])}
                  disabled={
                    selected.size === 0 ||
                    analyze.isPending ||
                    review.isPending ||
                    execute.isPending ||
                    registrationOnly
                  }
                >
                  {analyze.isPending ? t("workbenchPage.analyzing") : t("workbenchPage.analyzeFileS", { size: selected.size })}
                </Button>
              </>
            )}
          </div>
        </Panel>

        {/* CENTER — match + target + representation */}
        <Panel title={t("workbenchPage.proposedTargets")}>
          {candidates.length === 0 ? (
            <EmptyState
              title={t("workbenchPage.noCandidatesAnalyzed")}
              description={t("workbenchPage.selectSourcesOnTheLeft")}
            />
          ) : (
            <>
              {season && (
                <SeasonPanel
                  group={season}
                  checked={seasonChecked}
                  onChecked={setSeasonChecked}
                  pending={acceptReviewed.isPending}
                  busy={analyze.isPending || review.isPending || execute.isPending}
                  effectsDisabled={effectsDisabled}
                  onSubmit={() => {
                    const submission = seasonSubmission(season, seasonChecked);
                    acceptReviewed.mutate({
                      paths: submission.paths,
                      executeWhenClean: submission.executeWhenClean && !effectsDisabled,
                    });
                  }}
                />
              )}
            <ul className="divide-y divide-rule">
              {candidates.map((original) => {
                  const c = slotOverrides[original.filePath]?.candidate ?? original;
                  return (
                <li key={c.filePath} className="py-2">
                  <button
                    type="button"
                    onClick={() => setFocused(c.filePath)}
                    className={`w-full text-left ${focused === c.filePath ? "opacity-100" : "opacity-80"}`}
                  >
                    <div className="flex items-center gap-2">
                      <StateChip tone={STATUS_TONE[c.status]}>{c.status.toUpperCase()}</StateChip>
                      <span className="flex-1 truncate text-sm text-ink">{c.fileName}</span>
                      {/* VI066: confidence as filled blocks and a word, beside the percentage */}
                      <span className="inline-flex shrink-0 items-center gap-1 text-meta text-ink-3">
                        <span aria-hidden="true" className="inline-flex gap-0.5">
                          {[1, 2, 3].map((block) => (
                            <span
                              key={block}
                              className={`h-2.5 w-1.5 rounded-control ${block <= confidenceBlocks(confidenceLevel(c.confidence)) ? "bg-ink-2" : "bg-interactive"}`}
                            />
                          ))}
                        </span>
                        {t(`confidence.${confidenceLevel(c.confidence)}`)} {" "}
                            {Math.round(c.confidence * 100)}%
                          </span>
                    </div>
                    {c.match && (
                      <p className="mt-1 text-xs text-ink-2">
                        {c.match.domain} · {c.match.title}
                        {c.representationTarget ? ` · ${c.representationTarget}` : ""}
                      </p>
                    )}
                    {c.destinationPreview && (
                      <p className="mt-1 truncate text-xs text-success">
                        → {c.destinationPreview}
                      </p>
                    )}
                    {c.reason && <p className="mt-1 text-xs text-warning">{c.reason}</p>}
                  </button>
                </li>
              );
                })}
            </ul>
            </>
          )}
        </Panel>

        {/* RIGHT — evidence */}
        <Panel title={t("workbenchPage.evidence")}>
          {!focusedCandidate ? (
            <EmptyState
              title={t("workbenchPage.noFileFocused")}
              description={t("workbenchPage.chooseACandidateToInspect")}
            />
          ) : (
            <div className="flex flex-col gap-4 text-sm">
              <CertainMatchCard
                candidate={focusedCandidate}
                overridden={Boolean(slotOverrides[focusedCandidate.filePath])}
                pending={acceptReviewed.isPending}
                busy={analyze.isPending || review.isPending || execute.isPending}
                effectsDisabled={effectsDisabled}
                disabledReason={disabledReason}
                onAccept={() =>
                  acceptReviewed.mutate({
                    paths: new Set([focusedCandidate.filePath]),
                    executeWhenClean: true,
                  })
                }
              />
              {(!domain || domain === "movie" || domain === "episode" || focusedCandidate.match?.domain === "movie" || focusedCandidate.match?.domain === "episode") && (
                <WorkbenchSlotOverride
                  key={focusedCandidate.filePath}
                  sourcePath={focusedCandidate.filePath}
                  initialInPlace={Boolean(handoff.importRoot && handoff.importRoot === rootId)}
                  {...(handoff.importDomain === "series" && handoff.importIdentity ? {initialSeriesId:handoff.importIdentity} : {})}
                    {...(handoff.importDomain === "movie" && handoff.importIdentity
                      ? { initialMovieId: handoff.importIdentity }
                      : {})}
                  current={slotOverrides[focusedCandidate.filePath] ?? null}
                  onChange={(override) =>
                    setSlotOverrides((all) => {
                      const next = { ...all };
                      if (override) next[focusedCandidate.filePath] = override;
                      else delete next[focusedCandidate.filePath];
                        // A changed target is a new proposal. Drop any plan and confirmation bound
                        // to the previous destination immediately, including an in-flight response.
                        generation.current += 1;
                        setPlan(null);
                        setSelected((previous) => {
                          const updated = new Set(previous);
                          if (override && ["available","registration"].includes(override.evidence.disposition)) updated.add(focusedCandidate.filePath);
                          else if (override || !candidateReviewItem(focusedCandidate))
                            updated.delete(focusedCandidate.filePath);
                          return updated;
                        });
                        return next;
                      })
                    }
                  />
                )}

                <div>
                <SectionLabel>{t("workbenchPage.mediaTruth")}</SectionLabel>
                <dl className="mt-1 grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                  <dt className="text-ink-3">{t("workbenchPage.size")}</dt>
                  <dd className="text-ink-2">{bytes(focusedCandidate.sizeBytes)}</dd>
                  <dt className="text-ink-3">{t("workbenchPage.container")}</dt>
                  <dd className="text-ink-2">{focusedCandidate.media?.container ?? "—"}</dd>
                  <dt className="text-ink-3">{t("workbenchPage.duration")}</dt>
                  <dd className="text-ink-2">
                    {duration(focusedCandidate.media?.durationSeconds)}
                  </dd>
                  <dt className="text-ink-3">{t("workbenchPage.video")}</dt>
                  <dd className="text-ink-2">
                    {focusedCandidate.media?.video?.codec ?? "—"}
                      {focusedCandidate.media?.video?.height
                        ? ` · ${focusedCandidate.media.video.height}p` : ""}
                  </dd>
                  <dt className="text-ink-3">{t("workbenchPage.audio")}</dt>
                  <dd className="text-ink-2">{focusedCandidate.media?.audio?.map((row) => row.codec).join(", ") || "—"}</dd>
                  {/* OP104: which audio languages the file carries, next to its subtitle tracks */}
                  <dt className="text-ink-3">{t("workbenchView.languages")}</dt>
                  <dd className="text-ink-2">
                    {focusedCandidate.media?.audio?.some((row) => row.language)
                        ? [
                            ...new Set(
                              focusedCandidate.media.audio.flatMap((row) =>
                                row.language ? [row.language] : []
                              )
                            ),
                          ].join(", ")
                        : "—"}
                    </dd>
                    <dt className="text-ink-3">{t("workbenchPage.subtitles")}</dt>
                    <dd className="text-ink-2">
                      {focusedCandidate.media?.subtitles?.length ?? "—"}</dd>
                </dl>
              </div>

              <div>
                <SectionLabel>{t("workbenchPage.ownership")}</SectionLabel>
                {focusedCandidate.ownership ? (
                  <div className="mt-1 text-xs text-ink-2">
                    <p>{focusedCandidate.ownership.classification}</p>
                    {focusedCandidate.ownership.torrentOwned && (
                      <p className="mt-1 text-warning">{t("workbenchPage.torrentOwnedTheSourceIs")}</p>
                    )}
                    {focusedCandidate.ownership.owners.map((o) => (
                      <p key={`${o.ownerKind}:${o.ownerRef}`} className="truncate text-ink-2">
                        {o.ownerKind}: {o.ownerRef}
                      </p>
                    ))}
                  </div>
                ) : (
                  <p className="mt-1 text-xs text-ink-3">{t("workbenchPage.noOwnershipEvidence")}</p>
                )}
              </div>

              {focusedCandidate.match && (
                <div>
                  <SectionLabel>{t("workbenchPage.whyThisMatch")}</SectionLabel>
                  <ul className="mt-1 space-y-1 text-xs text-ink-2">
                    {focusedCandidate.match.evidence.map((e) => {
                      // OP108: strong and weak evidence at a glance — a short bar with a word
                      const strength = evidenceStrength(e.weight);
                      return (
                        <li key={e.signal} className="flex flex-wrap items-center gap-x-2">
                          <span className="min-w-0 flex-1 break-words">
                            <span className="text-ink-2">{e.signal}</span>: {e.detail}
                          </span>
                          {strength && (
                            <span className="flex items-center gap-1.5 text-meta text-ink-3">
                              <span aria-hidden="true" className="h-1.5 w-12 overflow-hidden rounded-full bg-rule">
                                <span
                                  className={`block h-full rounded-full ${strength.strength === "strong" ? "bg-success" : strength.strength === "medium" ? "bg-accent" : "bg-warning"}`}
                                  style={{ width: `${strength.widthPercent}%` }}
                                />
                              </span>
                              {strength.word}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
        </Panel>
      </div>

      {focusedCandidate ? <WorkbenchTargetComparison
    sourcePath={focusedCandidate.filePath}
    sizeBytes={focusedCandidate.sizeBytes}
    media={focusedCandidate.media}
    targetPath={
      slotOverrides[focusedCandidate.filePath]?.targetPath ??
      focusedCandidate.destinationPreview
    }
    strategy={slotOverrides[focusedCandidate.filePath]?.candidate.importStrategy ?? focusedCandidate.importStrategy}
          representationTarget={
      slotOverrides[focusedCandidate.filePath]?.representationTarget ??
      focusedCandidate.representationTarget
    }
  /> : null}

      {/* BOTTOM — the immutable review sheet */}
      <Panel title={t("workbenchPage.reviewedOperations")}>
        {!plan ? (
          <div className="flex flex-col gap-3">
            <p className="text-sm text-ink-2">{t("workbenchPage.createAReviewedPlanTo")}</p>
            <div>
              <Button
                onClick={() => review.mutate()}
                disabled={
                  itemsFor(selected).length === 0 || review.isPending || analyze.isPending || execute.isPending
                }
              >
                {review.isPending ? t("workbenchPage.building") : t("workbenchPage.reviewPlan")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-3 text-xs text-ink-2">
              <StateChip tone={STATE_TONE[state]}>{state}</StateChip>
              <span>
                {t("workbenchPage.operationSDiskDelta", { operationCount: plan.operationCount, bytes: bytes(plan.totalStorageDeltaBytes) })}
              </span>
              <span className="font-mono text-ink-3">{t("workbenchPage.plan", { slice: plan.planHash.slice(0, 12) })}</span>
            </div>

            {plan.conflicts.length > 0 && (
              <ul className="space-y-2">
                {plan.conflicts.map((c, i) => (
                  <li
                    key={`${c.code}-${i}`}
                    className="rounded-control border border-danger/40 bg-danger/10 px-3 py-2 text-xs"
                  >
                    <p className="font-semibold text-danger">{c.code}</p>
                    <p className="text-danger">{c.message}</p>
                    <p className="mt-1 text-ink-2">{c.remediation}</p>
                  </li>
                ))}
              </ul>
            )}

            <div className="overflow-x-auto">
              <table className="w-full min-w-[48rem] text-left text-xs">
                <thead className="text-ink-3">
                  <tr>
                    <th className="py-1 pr-3">{t("workbenchPage.source")}</th>
                    <th className="py-1 pr-3">{t("workbenchPage.target")}</th>
                    <th className="py-1 pr-3">{t("workbenchPage.strategy")}</th>
                    <th className="py-1 pr-3">{t("workbenchPage.representation")}</th>
                    <th className="py-1 pr-3">{t("workbenchPage.disk")}</th>
                    <th className="py-1">{t("workbenchPage.status")}</th>
                  </tr>
                </thead>
                <tbody className="text-ink-2">
                  {plan.items.map((i) => (
                    <tr key={i.id} className="border-t border-rule">
                      <td className="max-w-[16rem] break-all py-1 pr-3">
                        <MarkedPath segments={pathDiff(i.sourcePath, i.targetPath).from} />
                      </td>
                      <td className="max-w-[16rem] break-all py-1 pr-3">
                        <MarkedPath segments={pathDiff(i.sourcePath, i.targetPath).to} />
                      </td>
                      <td className="py-1 pr-3 uppercase">{i.strategy}</td>
                      <td className="py-1 pr-3">{i.representationTarget ?? "—"}</td>
                      <td className="py-1 pr-3">{bytes(i.storageDeltaBytes)}</td>
                      <td className="py-1">{i.resultReason ?? i.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                onClick={() => verify.mutate()}
                disabled={verify.isPending}
              >{t("workbenchPage.reVerify")}</Button>
              <Button
                onClick={() => execute.mutate()}
                disabled={
                  effectsDisabled ||
                  analyze.isPending ||
                  review.isPending ||
                  plan.status === "stale" ||
                  plan.conflicts.length > 0 ||
                  execute.isPending
                }
                title={
                  effectsDisabled
                    ? disabledReason
                    : plan.conflicts.length > 0
                      ? t("workbenchPage.resolveTheConflictsAndRe")
                      : undefined
                }
              >
                {observing ? t("workbenchPage.executeDeniedInObserve") : t("workbenchPage.executeReviewedPlan")}
              </Button>
              <Button variant="secondary" onClick={() => resetReview()}>{t("workbenchPage.discardPlan")}</Button>
            </div>
          </div>
        )}
      </Panel>
      </div>
    </div>
  );
}

function certainReasonText(reason: CertainReason): string {
  switch (reason.kind) {
    case "confidence":
      return t("workbenchCertain.reason.confidence", { percent: reason.percent });
    case "single":
      return t("workbenchCertain.reason.single");
    case "ownership":
      return `${t("workbenchCertain.reason.ownership", { classification: reason.classification })} · ${t(
        reason.preserveSource ? "workbenchCertain.reason.preserve" : "workbenchCertain.reason.move"
      )}`;
    case "target":
      return t("workbenchCertain.reason.target", { path: reason.path });
    case "evidence":
      return t("workbenchCertain.reason.evidence", { signal: reason.signal, detail: reason.detail });
  }
}

/**
 * OP092: one click for a certain proposal. It only appears when certainMatch() says so and shows the
 * evidence it rests on; the click builds the same reviewed plan as the manual path and runs it.
 */
function CertainMatchCard({
  candidate,
  overridden,
  pending,
  busy,
  effectsDisabled,
  disabledReason,
  onAccept,
}: {
  candidate: Candidate;
  overridden: boolean;
  pending: boolean;
  busy: boolean;
  effectsDisabled: boolean;
  disabledReason: string;
  onAccept: () => void;
}) {
  const verdict = certainMatch(candidate, { overridden });
  if (!verdict.certain) return null;
  return (
    <section
      aria-label={t("workbenchCertain.title")}
      className="flex flex-col gap-2 rounded-panel border border-success/40 bg-success/5 p-3"
    >
      <SectionLabel>{t("workbenchCertain.title")}</SectionLabel>
      <p className="text-meta text-ink-2">{t("workbenchCertain.why")}</p>
      <ul className="space-y-0.5 text-meta text-ink-2">
        {verdict.reasons.map((reason, index) => (
          <li key={`${reason.kind}-${index}`} className="break-words">
            {certainReasonText(reason)}
          </li>
        ))}
      </ul>
      <div>
        <Button variant="primary" onClick={onAccept} disabled={effectsDisabled || pending || busy}>
          {pending ? t("workbenchCertain.accepting") : t("workbenchCertain.accept", { title: verdict.title })}
        </Button>
      </div>
      <p className="text-meta text-ink-3">{effectsDisabled ? disabledReason : t("workbenchCertain.note")}</p>
    </section>
  );
}

const SEASON_ROW_TONE: Record<SeasonRowState, { tone: StateTone; icon: string }> = {
  certain: { tone: "success", icon: "verified" },
  matched: { tone: "info", icon: "check_circle" },
  ambiguous: { tone: "warning", icon: "help" },
  blocked: { tone: "danger", icon: "block" },
};

/**
 * OP096: a season folder as one list of episodes with a checkbox each. Matched episodes start
 * checked, doubtful ones unchecked, and episodes that need review cannot be chosen at all.
 */
function SeasonPanel({
  group,
  checked,
  onChecked,
  pending,
  busy,
  effectsDisabled,
  onSubmit,
}: {
  group: SeasonGroup;
  checked: Set<string>;
  onChecked: (next: Set<string>) => void;
  pending: boolean;
  busy: boolean;
  effectsDisabled: boolean;
  onSubmit: () => void;
}) {
  const submission = seasonSubmission(group, checked);
  const direct = submission.executeWhenClean && !effectsDisabled;
  const selectable = group.rows.filter((row) => row.selectable);
  return (
    <section
      aria-label={t("workbenchSeason.title")}
      className="mb-4 flex flex-col gap-3 rounded-panel border border-rule p-3"
    >
      <SectionLabel>{t("workbenchSeason.title")}</SectionLabel>
        <p className="text-sm text-ink-2">
          {t("workbenchSeason.summary", { series: group.series, season: group.season, count: group.rows.length })}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            disabled={pending || selectable.length === 0}
            onClick={() => onChecked(new Set(selectable.map((row) => row.filePath)))}
          >
            {t("workbenchSeason.all")}
          </Button>
          <Button variant="secondary" disabled={pending} onClick={() => onChecked(new Set())}>
            {t("workbenchSeason.none")}
          </Button>
        </div>
        <ul aria-label={t("workbenchSeason.list")} className="divide-y divide-rule">
          {group.rows.map((row) => {
            const chip = SEASON_ROW_TONE[row.state];
            return (
              <li key={row.filePath} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-start sm:gap-3">
                <ReviewCheckbox
                  className="flex-1 text-sm text-ink"
                  checked={row.selectable && checked.has(row.filePath)}
                  disabled={!row.selectable || pending}
                  label={t("workbenchSeason.row", {
                    episode: row.episodeLabel ?? t("workbenchSeason.noEpisode"),
                    file: row.fileName,
                  })}
                  onChange={(value) => {
                    const next = new Set(checked);
                    if (value) next.add(row.filePath);
                    else next.delete(row.filePath);
                    onChecked(next);
                  }}
                />
                <div className="flex min-w-0 flex-col gap-1 sm:items-end">
                  <IconStateChip tone={chip.tone} icon={chip.icon} label={t(`workbenchSeason.state.${row.state}`)} />
                  {row.targetPath && (
                    <span className="break-all text-meta text-ink-3">→ {row.targetPath}</span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
        {submission.ambiguous > 0 && (
          <p role="status" className="text-meta text-warning">
            {t("workbenchSeason.ambiguousChosen", { count: submission.ambiguous })}
          </p>
        )}
        <p className="text-meta text-ink-3">
          {t(direct ? "workbenchSeason.hint.direct" : "workbenchSeason.hint.review")}
        </p>
        <div>
          <Button
            variant="primary"
            disabled={submission.paths.size === 0 || pending || busy}
            onClick={onSubmit}
          >
            {t(direct ? "workbenchSeason.submit" : "workbenchSeason.submitReview", {
              count: submission.paths.size,
            })}
          </Button>
        </div>
    </section>
  );
}

/** OP097: a path with the segments that change set apart in weight and underline, not colour alone. */
function MarkedPath({ segments }: { segments: PathSegment[] }) {
  return (
    <>
      {segments.map((segment, index) => (
        <span key={index}>
          {index > 0 && "/"}
          {segment.changed ? (
            <span className="font-semibold text-ink underline decoration-accent underline-offset-2">{segment.text}</span>
          ) : (
            segment.text
          )}
        </span>
      ))}
    </>
  );
}

function UnregisteredMediaPanel({
  enabled,
  visible,
  domainFilter,
  analyzing,
  effectsDisabled,
  disabledReason,
  reviewGeneration,
  onTargetBound,
  onAnalyze,
}: {
  enabled: boolean;
  visible: boolean;
  domainFilter?: UnregisteredDomainFilter | undefined;
  analyzing: boolean;
  effectsDisabled: boolean;
  disabledReason: string;
  reviewGeneration: () => number;
  onTargetBound: () => void;
  onAnalyze: (candidateIds: string[]) => void;
}) {
  const queryClient = useQueryClient();
  const queryKey = ["workbench", "unregistered-media"];
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bindingCandidateId, setBindingCandidateId] = useState<string | null>(null);
  const [targetQuery, setTargetQuery] = useState("");
  const [selectedTargetId, setSelectedTargetId] = useState<string | null>(null);
  const [bindingMessage, setBindingMessage] = useState<string | null>(null);
  const report = useQuery({
    queryKey,
    queryFn: () => api<UnregisteredMediaReport>("/workbench/unregistered-media"),
    enabled: enabled && visible,
  });

  useEffect(() => {
    setSelectedIds(new Set());
  }, [report.data]);

  // OM017: a library header may open this list filtered on its own domain; the filter can be lifted.
  const [filter, setFilter] = useState<UnregisteredDomainFilter | undefined>(domainFilter);
  const candidates = filterByDomain(report.data?.candidates ?? [], filter);
  const bindingCandidate =
    candidates.find((candidate) => candidate.id === bindingCandidateId) ?? null;
  const bindingDomain = bindingCandidate
    ? unregisteredMediaBindingDomain(bindingCandidate.status, bindingCandidate.domain)
    : null;
  const targets = useQuery({
    queryKey: ["workbench", "unregistered-media", bindingCandidateId, "targets", targetQuery],
    queryFn: () =>
      api<{ targets: UnregisteredMediaBindingTarget[] }>(
        `/workbench/unregistered-media/${encodeURIComponent(bindingCandidateId!)}/targets?query=${encodeURIComponent(targetQuery)}`
      ),
    enabled: enabled && visible && bindingCandidateId !== null && bindingDomain !== null,
  });
  const bind = useMutation({
    onMutate: () => reviewGeneration(),
    mutationFn: ({ candidateId, targetId }: { candidateId: string; targetId: string }) =>
      api<UnregisteredMediaBindingResult>(
        `/workbench/unregistered-media/${encodeURIComponent(candidateId)}/bind`,
        { method: "POST", body: JSON.stringify({ targetId }) }
      ),
    onSuccess: (result, _variables, requestGeneration) => {
      if (reviewGeneration() !== requestGeneration) return;
      onTargetBound();
      setBindingMessage(
        result.status === "already-bound"
          ? t("workbenchPage.theExactFileIsAlready", { label: result.target.label })
          : t("workbenchPage.boundMediarrChangedDatabaseAnd", { label: result.target.label })
      );
      setBindingCandidateId(null);
      setTargetQuery("");
      setSelectedTargetId(null);
      void queryClient.invalidateQueries({ queryKey, exact: true });
    },
    onError: (error: Error, _variables, requestGeneration) => {
      if (reviewGeneration() === requestGeneration) setBindingMessage(error.message);
    },
  });

  useEffect(() => {
    setSelectedTargetId(null);
  }, [bindingCandidateId, targetQuery]);

  useEffect(() => {
    if (bindingCandidateId !== null && bindingDomain === null) setBindingCandidateId(null);
  }, [bindingCandidateId, bindingDomain]);

  if (!visible) return null;
  if (!enabled) {
    return (
      <Panel title={t("workbenchPage.unregisteredMedia")}>
        <p className="text-sm text-ink-2">{t("workbenchPage.administratorAccessIsRequiredTo2")}</p>
      </Panel>
    );
  }
  const available = candidates.filter(
    (candidate) => candidate.status === "available" && candidate.domain !== "adult"
  );
  const selectedTarget =
    targets.data?.targets.find((target) => target.id === selectedTargetId) ?? null;

  return (
    <Panel id="workbench-unregistered-media" title={t("workbenchPage.unregisteredMedia")}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-ink-2">{t("workbenchPage.theseAreSupportedMediaFiles")}</p>
        {filter && (
          <p role="status" className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
            {t("unregisteredFilter.only", { domain: filter, count: candidates.length })}
            <Button variant="ghost" onClick={() => setFilter(undefined)}>{t("unregisteredFilter.showAll")}</Button>
          </p>
        )}
        {report.isLoading && (
          <p role="status" className="text-sm text-ink-2">{t("workbenchPage.revalidatingFindings")}</p>
        )}
        {report.isError && (
          <p role="alert" className="text-sm text-danger">{t("workbenchPage.unregisteredMediaFindingsCouldNot", { message: (report.error as Error).message })}
            <Button onClick={() => void report.refetch()}>{t("workbenchPage.retry")}</Button>
          </p>
        )}
        {report.data && !report.data.scannedAt && candidates.length === 0 && (
          <div className="flex flex-col items-start gap-2">
            <EmptyState
              title={t("workbenchPage.noLibraryIntegrityReport")}
              description={t("workbenchPage.runALibraryIntegrityScan")}
            />
            <Link
              to="/studio" hash="studio-integrity"
              className="text-sm font-medium text-accent underline underline-offset-2"
            >{t("workbenchPage.openLibraryIntegrity")}</Link>
          </div>
        )}
        {report.data?.scannedAt && (
          <div className="flex flex-wrap gap-3 text-xs text-ink-3">
            <span>{t("workbenchPage.observed", { observed: report.data.summary.observed })}</span>
            <span>{t("workbenchPage.availableToAnalyze", { available: report.data.summary.available })}</span>
            <span>{t("workbenchPage.alreadyRegistered", { registered: report.data.summary.registered })}</span>
            <span>{t("workbenchPage.staleOrUnsafe", { stale: report.data.summary.stale })}</span>
          </div>
        )}
        {(report.data?.summary.interruptedBookImports ?? 0) > 0 && (
          <p role="status" className="text-xs text-ink-2">
            {Boolean(report.data!.summary.interruptedBookImports === 1) ? t("workbenchPage.interruptedBookImportRecoveredFrom", { interruptedBookImports: report.data!.summary.interruptedBookImports }) : t("workbenchPage.interruptedBookImportsRecoveredFrom", { interruptedBookImports: report.data!.summary.interruptedBookImports })}</p>
        )}
        {report.data?.interruptedBookImportsTruncated && (
          <p role="status" className="text-xs text-warning">{t("workbenchPage.moreBookImportJournalEvidence")}</p>
        )}
        {candidates.length > 0 && (
          <ul className="max-h-72 divide-y divide-rule overflow-y-auto rounded-panel border border-rule">
            {candidates.map((candidate) => {
              const selectable = candidate.status === "available";
              // Adult findings have no analyzer (the server refuses them); they are bound only.
              const analyzable = selectable && candidate.domain !== "adult";
              const candidateBindingDomain = unregisteredMediaBindingDomain(
                candidate.status,
                candidate.domain
              );
              const tone: StateTone =
                candidate.status === "available"
                  ? "info"
                  : candidate.status === "registered"
                    ? "success"
                    : "warning";
              return (
                <li key={candidate.id} className="flex items-start gap-3 px-3 py-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    aria-label={t("workbenchPage.analyze", { relativePath: candidate.relativePath ?? t("residual.unavailable_integrity_finding_51c6b8") })}
                    disabled={!analyzable || analyzing}
                    checked={selectedIds.has(candidate.id)}
                    onChange={() => {
                      if (!analyzable) return;
                      setSelectedIds((previous) => {
                        const next = new Set(previous);
                        if (next.has(candidate.id)) next.delete(candidate.id);
                        else next.add(candidate.id);
                        return next;
                      });
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <p
                      className="truncate font-mono text-xs text-ink"
                      title={candidate.relativePath ?? undefined}
                    >
                      {candidate.relativePath ?? t("workbenchPage.unavailableHistoricalFinding")}
                    </p>
                    <p className="mt-1 text-xs text-ink-3">
                      {candidate.rootId ?? t("workbenchPage.unregisteredRoot")}
                      {candidate.domain ? ` · ${candidate.domain}` : ""}
                      {candidate.sizeBytes != null ? ` · ${bytes(candidate.sizeBytes)}` : ""}
                    </p>
                    {unregisteredMediaProvenance(candidate) && (
                      <p className="mt-1 text-xs text-ink-2">
                        {unregisteredMediaProvenance(candidate)}
                      </p>
                    )}
                    {candidate.reason && (
                      <p className="mt-1 text-xs text-warning">{candidate.reason}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-2">
                    <StateChip tone={tone}>{candidate.status}</StateChip>
                    {selectable && candidateBindingDomain !== null && (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          setBindingCandidateId(candidate.id);
                          setTargetQuery("");
                          setSelectedTargetId(null);
                          setBindingMessage(null);
                        }}
                        disabled={effectsDisabled || bind.isPending}
                        title={effectsDisabled ? disabledReason : undefined}
                      >{t("workbenchPage.chooseExistingTarget")}</Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {bindingCandidate && bindingDomain && (
          <div className="rounded-panel border border-accent/40 bg-accent/5 p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <p className="text-sm font-medium text-ink">{t("workbenchPage.bindAnExistingTarget", { bindingDomain })}</p>
                <p className="mt-1 text-xs text-ink-3">
                  {t("workbenchPage.theSourceRemainsInPlace", { relativePath: bindingCandidate.relativePath ?? t("residual.current_integrity_finding_90d1a2") })}</p>
              </div>
              <Button
                variant="secondary"
                onClick={() => {
                  setBindingCandidateId(null);
                  setTargetQuery("");
                  setSelectedTargetId(null);
                }}
                disabled={bind.isPending}
              >{t("workbenchPage.cancel")}</Button>
            </div>
            <label className="mt-3 flex flex-col gap-1 text-sm font-medium text-ink">{t("workbenchPage.searchExistingTargets")}<input
                type="search"
                value={targetQuery}
                onChange={(event) => setTargetQuery(event.target.value)}
                maxLength={160}
                placeholder={t("workbenchPage.searchTargets", { bindingDomain })}
                className="rounded-panel border border-rule bg-canvas px-3 py-2 text-sm text-ink"
              />
            </label>
            {targets.isLoading && (
              <p role="status" className="mt-3 text-sm text-ink-2">{t("workbenchPage.loadingEligibleExistingTargets")}</p>
            )}
            {targets.isError && (
              <p role="alert" className="mt-3 text-sm text-danger">{t("workbenchPage.targetsCouldNotBeLoaded", { message: (targets.error as Error).message })}
                <Button onClick={() => void targets.refetch()}>{t("workbenchPage.retry")}</Button>
              </p>
            )}
            {targets.data && targets.data.targets.length === 0 && (
              <p className="mt-3 text-sm text-ink-2">{t("workbenchPage.noEligibleExistingTargetMatched")}</p>
            )}
            {(targets.data?.targets.length ?? 0) > 0 && (
              <fieldset className="mt-3 max-h-56 overflow-y-auto rounded-panel border border-rule p-2">
                <legend className="px-1 text-xs text-ink-3">{t("workbenchPage.eligibleExistingTargets")}</legend>
                <div className="flex flex-col gap-2">
                  {targets.data!.targets.map((target) => (
                    <label
                      key={target.id}
                      className="flex cursor-pointer items-start gap-2 rounded-panel px-2 py-1 hover:bg-raised"
                    >
                      <input
                        type="radio"
                        name={`unregistered-target-${bindingCandidate.id}`}
                        checked={selectedTargetId === target.id}
                        onChange={() => setSelectedTargetId(target.id)}
                      />
                      <span className="min-w-0">
                        <span className="block text-sm text-ink">{target.label}</span>
                        <span className="block text-xs text-ink-3">
                          {target.detail}
                          {target.replacesMissingAsset
                            ? t("workbenchPage.replacesAPreviouslyVerifiedMissing")
                            : ""}
                        </span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}
            {selectedTarget?.replacesMissingAsset && (
              <p className="mt-3 rounded-panel border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">{t("workbenchPage.theTargetSEarlierAttachment")}</p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button
                onClick={async () => {
                  if (!bindingCandidate || !selectedTarget) return;
                  if (
                    !(await confirmAction(
                      t("workbenchPage.bindThisIntegrityFindingTo", { label: selectedTarget.label })
                    ))
                  )
                    return;
                  bind.mutate({ candidateId: bindingCandidate.id, targetId: selectedTarget.id });
                }}
                disabled={!selectedTarget || effectsDisabled || bind.isPending}
                title={effectsDisabled ? disabledReason : undefined}
              >
                {bind.isPending ? t("workbenchPage.binding") : t("workbenchPage.confirmDatabaseOnlyBinding")}
              </Button>
              <span className="text-xs text-ink-3">{t("workbenchPage.thisCanNeverCreateA")}</span>
            </div>
          </div>
        )}
        {bindingMessage && (
          <p
            role="status"
            aria-live="polite"
            className="rounded-panel bg-raised px-3 py-2 text-sm text-ink"
          >
            {bindingMessage}
          </p>
        )}
        {report.data?.scannedAt && candidates.length === 0 && (
          <EmptyState
            title={t("workbenchPage.noUnregisteredMedia")}
            description={t("workbenchPage.allReportedFilesAreNow")}
          />
        )}
        {available.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => onAnalyze([...selectedIds])}
              disabled={selectedIds.size === 0 || analyzing}
            >
              {analyzing ? t("workbenchPage.analyzing") : t("workbenchPage.analyzeSelectedFindingS", { size: selectedIds.size })}
            </Button>
            <span className="text-xs text-ink-3">{t("workbenchPage.chooseOnlyFilesYouWant")}</span>
          </div>
        )}
      </div>
    </Panel>
  );
}

export function representationGapCanReconcile(
  domain: RepresentationGap["domain"],
  kind: RepresentationGap["kind"],
  repair: RepresentationGap["repair"],
  targetRef?: string
): boolean {
  return (
    ((domain === "movie" || domain === "series") && repair === null) ||
    ((domain === "podcast" || domain === "book" || domain === "comic") &&
      kind === "stale_asset" &&
      repair === null) ||
    (domain === "audiobook" &&
      kind === "stale_asset" &&
      repair === null &&
      typeof targetRef === "string" &&
      /^audiobook-part:[^\s:]{1,200}$/.test(targetRef))
  );
}

export function representationGapReconciliationApplyBody(
  reviewed: RepresentationGapRepairPreview
): { targetRef: string; evidenceToken: string; reviewed: true } {
  return {
    targetRef: reviewed.targetRef,
    evidenceToken: reviewed.evidenceToken,
    reviewed: true,
  };
}

export function RepresentationGapReconciliationControls({
  domain,
  targetRef,
  preview,
  reviewing,
  applying,
  observing,
  onPreview,
  onApply,
}: {
  domain: RepresentationGap["domain"];
  targetRef: string;
  preview: RepresentationGapRepairPreview | null;
  reviewing: boolean;
  applying: boolean;
  observing: boolean;
  onPreview: () => void;
  onApply: (reviewed: RepresentationGapRepairPreview) => void;
}) {
  const currentReview =
    preview?.domain === domain && preview.targetRef === targetRef ? preview : null;

  return (
    <div className="flex flex-col gap-2">
      <Button
        className="self-start"
        variant="secondary"
        onClick={onPreview}
        disabled={reviewing || applying}
      >
        {reviewing
          ? t("workbenchPage.reviewing")
          : domain === "podcast"
            ? t("workbenchPage.reviewEpisodeReconciliation")
            : domain === "book"
              ? t("workbenchPage.reviewBookFormatReconciliation")
              : domain === "audiobook"
                ? t("workbenchPage.reviewAudiobookPartReconciliation")
                : domain === "comic"
                  ? t("workbenchPage.reviewComicIssueReconciliation")
                  : t("workbenchPage.reviewReconciliation")}
      </Button>
      {currentReview && (
        <div className="rounded-panel border border-rule bg-raised px-3 py-2 text-xs text-ink-2">
          {currentReview.domain === "audiobook" ? (
            <>
              <p>{t("workbenchPage.reviewedAudiobookPart")}<strong>{currentReview.label}</strong>{t("workbenchPage.target2")}
                <strong>{currentReview.targetRef}</strong>{t("workbenchPage.fileasset")}
                <strong>{currentReview.fileAssetId}</strong>.
              </p>
              <p className="mt-1">{t("workbenchPage.part")}<strong>{currentReview.beforeStatus}</strong> →{" "}
                <strong>{currentReview.afterStatus}</strong>{t("workbenchPage.representation2")}
                <strong>{currentReview.representationBeforeStatus}</strong> →{" "}
                <strong>{currentReview.representationAfterStatus}</strong>{t("workbenchPage.1MappingAnd0Active")}</p>
              <p className="mt-1 text-ink-3">{t("workbenchPage.applyMarksOnlyThisPart")}</p>
            </>
          ) : currentReview.domain === "book" ? (
            <>
              <p>{t("workbenchPage.reviewedBookFormat")}<strong>{currentReview.label}</strong>{t("workbenchPage.target2")}
                <strong>{currentReview.targetRef}</strong>{t("workbenchPage.fileasset")}
                <strong>{currentReview.fileAssetId}</strong>.
              </p>
              <p className="mt-1">{t("workbenchPage.status2")}<strong>{currentReview.beforeStatus}</strong> →{" "}
                <strong>{currentReview.afterStatus}</strong>{t("workbenchPage.1MappingAnd0Active")}</p>
              <p className="mt-1 text-ink-3">{t("workbenchPage.applyClearsThisTargetS")}</p>
            </>
          ) : currentReview.domain === "comic" ? (
            <>
              <p>{t("workbenchPage.reviewedComicIssue")}<strong>{currentReview.label}</strong>{t("workbenchPage.target2")}
                <strong>{currentReview.targetRef}</strong>.
              </p>
              <p className="mt-1">{t("workbenchPage.status2")}<strong>{currentReview.beforeStatus}</strong> →{" "}
                <strong>{currentReview.afterStatus}</strong>{t("workbenchPage.fileasset")}
                <strong>{currentReview.fileAssetId}</strong>{Boolean(currentReview.mappingCount === 1)
                  ? Boolean(currentReview.holderCount === 1) ? t("workbenchPage.mappingAndActiveHolderRecorded", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount }) : t("workbenchPage.mappingAndActiveHoldersRecorded", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount })
                  : Boolean(currentReview.holderCount === 1) ? t("workbenchPage.mappingsAndActiveHolderRecorded", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount }) : t("workbenchPage.mappingsAndActiveHoldersRecorded", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount })}</p>
              <p className="mt-1 text-ink-3">{t("workbenchPage.applyChangesThisExactComic")}</p>
            </>
          ) : currentReview.domain === "podcast" ? (
            <>
              <p>{t("workbenchPage.reviewedPodcastEpisodeStatus")}<strong>{currentReview.beforeStatus}</strong> →{" "}
                <strong>{currentReview.afterStatus}</strong>{t("workbenchPage.fileasset")}
                <strong>{currentReview.fileAssetId}</strong>{Boolean(currentReview.mappingCount === 1)
                  ? Boolean(currentReview.holderCount === 1) ? t("workbenchPage.mappingAndActiveHolderRecorded", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount }) : t("workbenchPage.mappingAndActiveHoldersRecorded", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount })
                  : Boolean(currentReview.holderCount === 1) ? t("workbenchPage.mappingsAndActiveHolderRecorded", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount }) : t("workbenchPage.mappingsAndActiveHoldersRecorded", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount })}</p>
              <p className="mt-1 text-ink-3">{t("workbenchPage.applyChangesThisExactEpisode")}</p>
            </>
          ) : (
            <>
              <p>{t("workbenchPage.reviewed")}<strong>{currentReview.representationStatus}</strong>{t("workbenchPage.slot")}
                <strong>{currentReview.slotKey}</strong>{t("workbenchPage.historicalMappingSAndActive", { mappingCount: currentReview.mappingCount, holderCount: currentReview.holderCount })}</p>
              <p className="mt-1 text-ink-3">{t("workbenchPage.applyChangesOnlyThisExact")}</p>
            </>
          )}
          <Button
            className="mt-2"
            onClick={() => onApply(currentReview)}
            disabled={observing || applying}
            title={
              observing
                ? t("workbenchPage.shadowObserveIsActiveApply")
                : undefined
            }
          >
            {applying
              ? t("workbenchPage.applying")
              : currentReview.domain === "podcast"
                ? t("workbenchPage.setPodcastEpisodeToWanted")
                : currentReview.domain === "book"
                  ? t("workbenchPage.setBookFormatToWanted")
                  : currentReview.domain === "audiobook"
                    ? t("workbenchPage.markAudiobookPartMissing")
                    : currentReview.domain === "comic"
                      ? t("workbenchPage.setComicIssueToWanted")
                      : t("workbenchPage.applyReviewedReconciliation")}
          </Button>
        </div>
      )}
    </div>
  );
}

function RepresentationGapPanel({ enabled, observing }: { enabled: boolean; observing: boolean }) {
  const queryClient = useQueryClient();
  const queryKey = ["workbench", "representation-gaps"];
  const [restorePreviewCandidateId, setRestorePreviewCandidateId] = useState<string | null>(null);
  const [restorePreview, setRestorePreview] = useState<RepairBatch | null>(null);
  const [reconciliationReview, setReconciliationReview] =
    useState<RepresentationGapRepairPreview | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const report = useQuery({
    queryKey,
    queryFn: () => api<RepresentationGapReport>("/workbench/representation-gaps?limit=200"),
    enabled,
  });
  const restoreRepair = useMutation({
    mutationFn: ({ candidateId, dryRun }: { candidateId: string; dryRun: boolean }) =>
      api<RepairBatch>(dryRun ? "/workbench/repairs/preview" : "/workbench/repairs/apply", {
        method: "POST",
        body: JSON.stringify({ candidateIds: [candidateId], dryRun }),
      }),
    onSuccess: (result, variables) => {
      if (result.dryRun) {
        setRestorePreviewCandidateId(variables.candidateId);
        setRestorePreview(result);
        setMessage(
          t("residual.repair_preview_verified_current_root_binding_content_6d9d7c")
        );
      } else {
        setRestorePreviewCandidateId(null);
        setRestorePreview(null);
        setMessage(
          t("residual.applied_value0_database_only_repair_s_media_bytes_we_d3319d", { value0: result.applied })
        );
        void queryClient.invalidateQueries({ queryKey });
      }
    },
    onError: (error: Error) => {
      setRestorePreviewCandidateId(null);
      setRestorePreview(null);
      setMessage(error.message);
      void queryClient.invalidateQueries({ queryKey });
    },
  });
  const reconcilePreview = useMutation({
    mutationFn: (targetRef: string) =>
      api<RepresentationGapRepairPreview>("/workbench/representation-gaps/preview", {
        method: "POST",
        body: JSON.stringify({ targetRef }),
      }),
    onSuccess: (result) => {
      setReconciliationReview(result);
      setMessage(null);
    },
    onError: (error: Error) => {
      setReconciliationReview(null);
      setMessage(error.message);
    },
  });
  const reconcileApply = useMutation({
    mutationFn: (reviewed: RepresentationGapRepairPreview) =>
      api<RepresentationGapRepairResult>("/workbench/representation-gaps/apply", {
        method: "POST",
        body: JSON.stringify(representationGapReconciliationApplyBody(reviewed)),
      }),
    onSuccess: (result) => {
      setReconciliationReview(null);
      setMessage(
        result.domain === "audiobook"
          ? t("residual.reconciled_audiobook_part_value0_from_present_to_mis_e765fb", { value0: result.targetRef, value1: result.representationBeforeStatus })
          : result.domain === "book"
            ? t("residual.reconciled_book_format_value0_from_fulfilled_to_want_9a2844", { value0: result.targetRef })
            : result.domain === "podcast"
              ? t("residual.reconciled_podcast_episode_value0_from_attached_to_w_61521e", { value0: result.targetRef })
              : result.domain === "comic"
                ? t("residual.reconciled_comic_issue_value0_from_attached_to_wante_4a2a68", { value0: result.targetRef })
                : t("residual.reconciled_value0_from_value1_to_wanted_value2_mappi_696235", { value0: result.targetRef, value1: result.beforeStatus, value2: result.mappingsPreserved })
      );
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (error: Error) => {
      setReconciliationReview(null);
      setMessage(error.message);
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  if (!enabled) {
    return (
      <Panel id="workbench-representation-gaps" title={t("workbenchPage.representationGaps")}>
        <p className="text-sm text-ink-2">{t("workbenchPage.administratorAccessIsRequiredTo3")}</p>
      </Panel>
    );
  }

  const gaps = report.data?.gaps ?? [];
  const domainSummary = report.data
    ? Object.entries(report.data.byDomain)
        .filter((entry): entry is [string, number] => typeof entry[1] === "number")
        .sort(([left], [right]) => left.localeCompare(right))
    : [];

  return (
    <Panel id="workbench-representation-gaps" title={t("workbenchPage.representationGaps")}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-ink-2">{t("workbenchPage.integrityViewForCanonicalState")}</p>
        {observing && (
          <p className="rounded-panel border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">{t("workbenchPage.observeIsActiveSafeRepairs")}</p>
        )}
        {report.isLoading && (
          <p role="status" className="text-sm text-ink-2">{t("workbenchPage.checkingCanonicalRepresentationState")}</p>
        )}
        {report.isError && (
          <p role="alert" className="text-sm text-danger">{t("workbenchPage.representationGapsCouldNotBe", { message: (report.error as Error).message })}
            <Button onClick={() => void report.refetch()}>{t("workbenchPage.retry")}</Button>
          </p>
        )}
        {report.data && (
          <div className="flex flex-wrap gap-2 text-xs text-ink-3">
            <StateChip tone={report.data.total > 0 ? "warning" : "success"}>
              {Boolean(report.data.total === 1) ? t("workbenchPage.gap", { total: report.data.total }) : t("workbenchPage.gaps", { total: report.data.total })}
            </StateChip>
            {report.data.repairSummary.actionable > 0 && (
              <StateChip tone="success">
                {Boolean(report.data.repairSummary.actionable === 1) ? t("workbenchPage.safeRepair", { actionable: report.data.repairSummary.actionable }) : t("workbenchPage.safeRepairs", { actionable: report.data.repairSummary.actionable })}
              </StateChip>
            )}
            {report.data.repairSummary.reviewRequired > 0 && (
              <StateChip tone="warning">
                {t("workbenchPage.needReview", { reviewRequired: report.data.repairSummary.reviewRequired })}</StateChip>
            )}
            {domainSummary.map(([domain, count]) => (
              <span key={domain}>
                {domain} · {count}
              </span>
            ))}
            {report.data.truncated && (
              <span>{t("workbenchPage.boundedResultMoreEvidenceExists")}</span>
            )}
          </div>
        )}
        {report.data && gaps.length === 0 && (
          <EmptyState
            title={t("workbenchPage.noRepresentationContradictions")}
            description={t("workbenchPage.noMonitoredFulfilledPresentRepresentatio")}
          />
        )}
        {gaps.length > 0 && (
          <ul className="max-h-96 divide-y divide-rule overflow-y-auto rounded-panel border border-rule">
            {gaps.map((item) => {
              const restorePreviewed =
                item.repair?.actionable === true &&
                restorePreviewCandidateId === item.repair.candidateId &&
                restorePreview?.planned === 1;
              const canReconcile = representationGapCanReconcile(
                item.domain,
                item.kind,
                item.repair,
                item.targetRef
              );
              return (
                <li key={item.id} className="flex flex-col gap-2 px-3 py-2">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-medium text-ink">{item.label}</p>
                        <StateChip tone="warning">{item.kind}</StateChip>
                        <StateChip tone="neutral">{item.domain}</StateChip>
                        {item.repair?.actionable && (
                          <StateChip tone="success">{t("workbenchPage.safeDbRepair")}</StateChip>
                        )}
                        {item.repair && !item.repair.actionable && (
                          <StateChip tone="warning">{t("workbenchPage.repairNeedsReview")}</StateChip>
                        )}
                      </div>
                      <p className="mt-1 text-xs text-ink-3">{item.detail}</p>
                      <p className="mt-1 break-all text-meta text-ink-3">
                        {item.targetRef}
                        {item.fileAssetId ? t("workbenchPage.asset", { fileAssetId: item.fileAssetId }) : ""}
                      </p>
                      {item.repair && !item.repair.actionable && item.repair.reviewReason && (
                        <p className="mt-1 text-xs text-warning">{item.repair.reviewReason}</p>
                      )}
                    </div>
                    {!item.repair?.actionable && !canReconcile && (
                      <a
                        href={item.handoff.href}
                        className="shrink-0 text-xs font-medium text-accent underline underline-offset-2"
                      >
                        {item.handoff.label}
                      </a>
                    )}
                  </div>
                  {item.repair?.actionable && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="secondary"
                        onClick={() =>
                          restoreRepair.mutate({
                            candidateId: item.repair!.candidateId,
                            dryRun: true,
                          })
                        }
                        disabled={restoreRepair.isPending}
                      >
                        {restoreRepair.isPending &&
                        restorePreviewCandidateId === item.repair.candidateId
                          ? t("workbenchPage.checking")
                          : t("workbenchPage.previewSafeRepair")}
                      </Button>
                      <Button
                        onClick={async () => {
                          if (
                            !(await confirmAction(
                              t("workbenchPage.applyThisReviewedDatabaseOnly")
                            ))
                          )
                            return;
                          restoreRepair.mutate({
                            candidateId: item.repair!.candidateId,
                            dryRun: false,
                          });
                        }}
                        disabled={!restorePreviewed || observing || restoreRepair.isPending}
                        title={
                          observing
                            ? t("workbenchPage.observeIsActiveEnableEffects")
                            : !restorePreviewed
                              ? t("workbenchPage.previewThisExactRepairFirst")
                              : undefined
                        }
                      >
                        {restoreRepair.isPending ? t("workbenchPage.applying") : t("workbenchPage.applyReviewedRepair")}
                      </Button>
                      <span className="text-xs text-ink-3">
                        {item.repair.kind.replaceAll("_", " ")}
                      </span>
                    </div>
                  )}
                  {canReconcile && (
                    <RepresentationGapReconciliationControls
                      domain={item.domain}
                      targetRef={item.targetRef}
                      preview={reconciliationReview}
                      reviewing={
                        reconcilePreview.isPending && reconcilePreview.variables === item.targetRef
                      }
                      applying={reconcileApply.isPending}
                      observing={observing}
                      onPreview={() => {
                        setReconciliationReview(null);
                        setMessage(null);
                        reconcilePreview.mutate(item.targetRef);
                      }}
                      onApply={(reviewed) => reconcileApply.mutate(reviewed)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {message && (
          <p
            role="status"
            aria-live="polite"
            className="rounded-panel bg-raised px-3 py-2 text-sm text-ink"
          >
            {message}
          </p>
        )}
        <p className="text-xs text-ink-3">{t("workbenchPage.existingWorkbenchRepairEvidenceIs")}</p>
      </div>
    </Panel>
  );
}

function OrphanRemediationPanel({ enabled, observing }: { enabled: boolean; observing: boolean }) {
  const queryClient = useQueryClient();
  const queryKey = ["workbench", "orphans"];
  const [review, setReview] = useState<OrphanPreview | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const report = useQuery({
    queryKey,
    queryFn: () => api<OrphanCandidateReport>("/workbench/orphans?limit=100"),
    enabled,
  });
  const preview = useMutation({
    mutationFn: (candidateId: string) =>
      api<OrphanPreview>("/workbench/orphans/preview", {
        method: "POST",
        body: JSON.stringify({ candidateId }),
      }),
    onSuccess: (result) => {
      setReview(result);
      setMessage(null);
    },
    onError: (error: Error) => {
      setReview(null);
      setMessage(error.message);
      void queryClient.invalidateQueries({ queryKey });
    },
  });
  const apply = useMutation({
    mutationFn: (reviewed: OrphanPreview) =>
      api<OrphanApplyResult>("/workbench/orphans/apply", {
        method: "POST",
        body: JSON.stringify({
          candidateId: reviewed.id,
          evidenceToken: reviewed.evidenceToken,
          reviewed: true,
        }),
      }),
    onSuccess: (result) => {
      setReview(null);
      setMessage(
        result.status === "needs-review"
          ? (result.reason ?? t("residual.orphan_evidence_changed_review_the_candidate_again_7f618f"))
          : result.status === "already-recycled"
            ? t("residual.this_reviewed_orphan_was_already_moved_to_the_recove_e4f675")
            : t("residual.reviewed_orphan_moved_to_the_recoverable_recycle_bin_d36970")
      );
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (error: Error) => {
      setMessage(error.message);
      void queryClient.invalidateQueries({ queryKey });
    },
  });

  if (!enabled) {
    return (
      <Panel id="workbench-orphans" title={t("workbenchPage.orphanCleanup")}>
        <p className="text-sm text-ink-2">{t("workbenchPage.administratorAccessIsRequiredTo4")}</p>
      </Panel>
    );
  }

  const candidates = report.data?.candidates ?? [];
  return (
    <Panel id="workbench-orphans" title={t("workbenchPage.orphanCleanup")}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-ink-2">{t("workbenchPage.onlyPreviouslyLibraryOwnedPhysical")}</p>
        {observing && (
          <p className="rounded-panel border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">{t("workbenchPage.shadowObserveIsActiveRead")}</p>
        )}
        {report.isLoading && (
          <p className="text-sm text-ink-2">{t("workbenchPage.checkingOrphanEvidence")}</p>
        )}
        {report.isError && (
          <p role="alert" className="text-sm text-danger">{t("workbenchPage.orphanEvidenceCouldNotBe", { message: (report.error as Error).message })}
            <Button onClick={() => void report.refetch()}>{t("workbenchPage.retry")}</Button>
          </p>
        )}
        {report.data && (
          <div className="flex flex-wrap gap-2 text-xs text-ink-3">
            <span>{t("workbenchPage.ownershipClaimsScanned", { scannedClaims: report.data.scannedClaims })}</span>
            <span>
              {Boolean(candidates.length === 1) ? t("workbenchPage.boundedCandidate", { length: candidates.length }) : t("workbenchPage.boundedCandidates", { length: candidates.length })}
            </span>
            {report.data.truncated && <span>{t("workbenchPage.moreEvidenceExists")}</span>}
            {/* OP103: how much space the reviewable orphans hold together */}
            {reclaimableOrphans(candidates).count > 0 && (
              <span className="font-medium text-ink-2">
                {t("workbenchView.orphanSpace", {
                  size: bytes(reclaimableOrphans(candidates).bytes),
                  count: reclaimableOrphans(candidates).count,
                })}
              </span>
            )}
          </div>
        )}
        {report.data && candidates.length === 0 && (
          <EmptyState
            title={t("workbenchPage.noOwnershipProvenOrphans")}
            description={t("workbenchPage.noPreviouslyLibraryOwnedPhysical")}
          />
        )}
        {candidates.length > 0 && (
          <ul className="max-h-80 divide-y divide-rule overflow-y-auto rounded-panel border border-rule">
            {candidates.map((candidate) => (
              <li key={candidate.id} className="flex items-start gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="break-all font-mono text-xs text-ink">{candidate.relativePath}</p>
                    <StateChip tone={candidate.ready ? "warning" : "neutral"}>
                      {candidate.ready ? t("workbenchPage.reviewable") : t("workbenchPage.blocked")}
                    </StateChip>
                    {candidate.domain && <StateChip tone="neutral">{candidate.domain}</StateChip>}
                  </div>
                  <p className="mt-1 text-xs text-ink-3">
                    {t("workbenchPage.lastSeen", { bytes: bytes(candidate.sizeBytes), value: formatDateTime(candidate.lastSeenAt) })}
                  </p>
                  {candidate.blockers.length > 0 && (
                    <p className="mt-1 text-xs text-warning">{candidate.blockers.join(" · ")}</p>
                  )}
                </div>
                <Button
                  variant="secondary"
                  disabled={!candidate.ready || preview.isPending || apply.isPending}
                  onClick={() => preview.mutate(candidate.id)}
                >{t("workbenchPage.reviewRecycle")}</Button>
              </li>
            ))}
          </ul>
        )}
        {review && (
          <div className="rounded-panel border border-warning/40 bg-warning/5 p-3">
            <p className="text-sm font-medium text-ink">{t("workbenchPage.reviewedOrphanRecycle")}</p>
            <p className="mt-1 break-all font-mono text-xs text-ink-2">{review.relativePath}</p>
            <p className="mt-1 break-all font-mono text-meta text-ink-3">{t("workbenchPage.sha256", { sha256: review.sha256 })}
            </p>
            <p className="mt-2 text-xs text-ink-3">{t("workbenchPage.applyWillReProveThe")}</p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                disabled={observing || apply.isPending}
                title={observing ? t("workbenchPage.shadowObserveDeniesDestructiveEffects") : undefined}
                onClick={async () => {
                  if (
                    !(await confirmAction(
                      t("workbenchPage.moveToMediarrSRecoverable", { relativePath: review.relativePath })
                    ))
                  )
                    return;
                  apply.mutate(review);
                }}
              >
                {apply.isPending ? t("workbenchPage.recycling") : t("workbenchPage.confirmSoftRecycle")}
              </Button>
              <Button
                variant="secondary"
                disabled={apply.isPending}
                onClick={() => setReview(null)}
              >{t("workbenchPage.cancel")}</Button>
            </div>
          </div>
        )}
        {message && (
          <p
            role="status"
            aria-live="polite"
            className="rounded-panel bg-raised px-3 py-2 text-sm text-ink"
          >
            {message}
          </p>
        )}
      </div>
    </Panel>
  );
}

function RestoreRepairPanel({ enabled, observing }: { enabled: boolean; observing: boolean }) {
  const queryClient = useQueryClient();
  const queryKey = ["workbench", "repairs"];
  const [mode, setMode] = useState<"all" | "restore" | "rebuild">("all");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<RepairBatch | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const repairs = useQuery({
    queryKey: [...queryKey, mode],
    queryFn: () =>
      api<{
        candidates: RepairCandidate[];
        summary: {
          total: number;
          actionable: number;
          reviewRequired: number;
          restore: number;
          rebuild: number;
          mediaBytesMutated: false;
        };
      }>(`/workbench/repairs?mode=${mode}&limit=200`),
    enabled,
  });
  const selectionKey = [...selectedIds].sort().join("|");

  useEffect(() => {
    setSelectedIds(new Set());
    setPreview(null);
    setMessage(null);
  }, [mode, repairs.data]);
  useEffect(() => {
    setPreview(null);
  }, [selectionKey]);

  const apply = useMutation({
    mutationFn: (dryRun: boolean) =>
      api<RepairBatch>(dryRun ? "/workbench/repairs/preview" : "/workbench/repairs/apply", {
        method: "POST",
        body: JSON.stringify({ candidateIds: [...selectedIds], dryRun }),
      }),
    onSuccess: (result) => {
      if (result.dryRun) {
        setPreview(result);
        setMessage(t("residual.preview_ready_for_value0_repair_s_83a080", { value0: result.planned }));
      } else {
        setPreview(null);
        setSelectedIds(new Set());
        setMessage(t("residual.applied_value0_database_repair_s_media_bytes_were_no_6da9af", { value0: result.applied }));
        void queryClient.invalidateQueries({ queryKey });
      }
    },
    onError: (error: Error) => setMessage(error.message),
  });

  if (!enabled) return null;
  const candidates = repairs.data?.candidates ?? [];
  const applyDisabled = !preview || observing || apply.isPending;

  return (
    <Panel id="workbench-repairs" title={t("workbenchPage.restoreRebuild")}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-ink-2">{t("workbenchPage.reconcileFilePresenceAndLibrary")}</p>
        {observing && (
          <p className="rounded-panel border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-warning">{t("workbenchPage.observeIsActiveYouCan")}</p>
        )}
        <label className="flex max-w-sm flex-col gap-1 text-xs text-ink-2">{t("workbenchPage.repairScope")}<SelectInput
            value={mode}
            disabled={repairs.isPending || apply.isPending}
            onChange={(event) => setMode(event.target.value as typeof mode)}
          >
            <option value="all">{t("workbenchPage.allCandidateRepairs")}</option>
            <option value="restore">{t("workbenchPage.restoreFilePresence")}</option>
            <option value="rebuild">{t("workbenchPage.rebuildOwnership")}</option>
          </SelectInput>
        </label>
        {repairs.isLoading && (
          <p className="text-sm text-ink-2">{t("workbenchPage.checkingRegisteredMedia")}</p>
        )}
        {repairs.isError && (
          <p role="alert" className="text-sm text-danger">{t("workbenchPage.repairCandidatesCouldNotBe", { message: (repairs.error as Error).message })}
            <Button onClick={() => void repairs.refetch()}>{t("workbenchPage.retry")}</Button>
          </p>
        )}
        {!repairs.isLoading && !repairs.isError && candidates.length === 0 && (
          <EmptyState
            title={t("workbenchPage.noRepairCandidates")}
            description={t("workbenchPage.allRegisteredFilesCurrentlyHave")}
          />
        )}
        {candidates.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-3 text-xs text-ink-3">
              <span>{t("workbenchPage.candidateSFound", { total: repairs.data!.summary.total })}</span>
              <span>{t("workbenchPage.ready", { actionable: repairs.data!.summary.actionable })}</span>
              <span>{t("workbenchPage.reviewOnly", { reviewRequired: repairs.data!.summary.reviewRequired })}</span>
              <span>{t("workbenchPage.presence", { restore: repairs.data!.summary.restore })}</span>
              <span>{t("workbenchPage.ownership2", { rebuild: repairs.data!.summary.rebuild })}</span>
              <span>{t("workbenchPage.mediaBytesMutatedNo")}</span>
            </div>
            <ul className="max-h-72 divide-y divide-rule overflow-y-auto rounded-panel border border-rule">
              {candidates.map((candidate) => (
                <li key={candidate.id} className="flex items-start gap-3 px-3 py-2">
                  <input
                    type="checkbox"
                    className="mt-1"
                    aria-label={`${candidate.title}: ${candidate.path}`}
                    disabled={!candidate.actionable || apply.isPending}
                    checked={selectedIds.has(candidate.id)}
                    onChange={() => {
                      if (!candidate.actionable) return;
                      setSelectedIds((previous) => {
                        const next = new Set(previous);
                        if (next.has(candidate.id)) next.delete(candidate.id);
                        else next.add(candidate.id);
                        return next;
                      });
                    }}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm text-ink">{candidate.title}</p>
                    <p className="break-all font-mono text-xs text-ink-3">
                      {candidate.path}
                    </p>
                    <details className="mt-1 text-xs text-ink-2">
                      <summary className="cursor-pointer">{t("workbenchPage.whyThisIsOffered")}</summary>
                      <p className="mt-1">{candidate.detail}</p>
                      {candidate.reviewReason && (
                        <p className="mt-1 text-warning">{candidate.reviewReason}</p>
                      )}
                      <ul className="mt-1 list-disc pl-4">
                        {candidate.actions.map((action) => (
                          <li key={action}>{action}</li>
                        ))}
                      </ul>
                    </details>
                  </div>
                  <StateChip tone={candidate.actionable ? "info" : "warning"}>
                    {candidate.actionable ? t("workbenchPage.dbOnly") : t("workbenchPage.reviewOnly2")}
                  </StateChip>
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                onClick={() => apply.mutate(true)}
                disabled={selectedIds.size === 0 || apply.isPending}
              >
                {apply.isPending
                  ? t("workbenchPage.preparing")
                  : t("workbenchPage.previewRepairS", { size: selectedIds.size || t("detail.decisions.selected") })}
              </Button>
              <Button
                onClick={() => apply.mutate(false)}
                disabled={applyDisabled}
                title={
                  observing
                    ? t("workbenchPage.observeIsActiveEnableEffects")
                    : !preview
                      ? t("workbenchPage.previewTheSelectedRepairsFirst")
                      : undefined
                }
              >
                {apply.isPending ? t("workbenchPage.applying") : t("workbenchPage.applyReviewedRepairs")}
              </Button>
              <span className="text-xs text-ink-3">{t("workbenchPage.selected", { size: selectedIds.size })}</span>
            </div>
          </>
        )}
        {preview && (
          <div
            role="status"
            aria-live="polite"
            className="rounded-panel border border-success/40 bg-success/10 px-3 py-2 text-sm text-success"
          >{t("workbenchPage.previewVerifiedRepairSApplying", { planned: preview.planned })}</div>
        )}
        {message && !preview && (
          <p role="status" aria-live="polite" className="text-sm text-ink-2">
            {message}
          </p>
        )}
      </div>
    </Panel>
  );
}

/** Declared-vs-actual output for one unpack operation. Undeclared output is never selectable. */
function ReconciliationDetail({ operationId, active }: { operationId: string; active: boolean }) {
  const detail = useQuery({
    queryKey: ["workbench", "reconciliation", operationId],
    queryFn: () => api<Reconciliation>(`/workbench/reconciliation/${operationId}`),
    enabled: active,
  });

  if (detail.isLoading) return <p className="mt-3 text-sm text-ink-2">{t("workbenchPage.loading")}</p>;
  if (!detail.data) return null;
  const r = detail.data;

  return (
    <div className="mt-3 flex flex-col gap-3 rounded-control border border-rule p-3 text-xs">
      <div>
        <SectionLabel>{t("workbenchPage.whyAutomaticImportStopped")}</SectionLabel>
        <p className="mt-1 text-ink-2">{r.stoppedBecause}</p>
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
        <dt className="text-ink-3">{t("workbenchPage.originalPayloadPreserved")}</dt>
        <dd className="truncate font-mono text-ink-2">{r.sourcePath}</dd>
        <dt className="text-ink-3">{t("workbenchPage.declaredEntries")}</dt>
        <dd className="text-ink-2">{r.declaredEntryCount}</dd>
      </dl>
      <div>
        <SectionLabel>{t("workbenchPage.declaredVsActualOutput")}</SectionLabel>
        <ul className="mt-1 divide-y divide-rule">
          {r.outputs.map((o) => (
            <li key={o.relativePath} className="flex items-start gap-2 py-1">
              <IconStateChip {...unpackOutputChip(o.state)} />
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-ink-2">{o.relativePath}</p>
                {o.note && <p className="text-ink-3">{o.note}</p>}
              </div>
              <span className="shrink-0 text-ink-3">
                {o.sizeBytes === null ? "—" : bytes(o.sizeBytes)}
              </span>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-ink-3">{t("workbenchPage.undeclaredOutputCannotBeApproved")}</p>
      </div>
    </div>
  );
}

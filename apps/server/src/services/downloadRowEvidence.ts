import type { DownloadRowImport, DownloadRowQueue } from "@mediarr/contracts/list-responses";

/**
 * OP125 — a queued job's place in its client's own queue and, only when it can be computed from
 * what the client reports, when it is expected to start.
 *
 * Position: the client's queue order among the jobs it reports as queued (1 = next). Unknown when the
 * client does not report an order for this job or for any other queued job (a partial order would be
 * a guess).
 *
 * Expected start: the bytes still to move for everything ahead of it (jobs downloading now plus queued
 * jobs earlier in the order) divided by the client's current total download speed. Unknown when any job
 * ahead has no known remaining size, when any downloading job reports no speed, or when nothing is
 * moving (speed 0). It is an estimate for a saturated line, labelled "±" in the UI.
 */
export interface QueueEvidenceJob {
  id: string;
  state: string;
  queuePosition: number | null;
  sizeBytes: number | null;
  downloadedBytes: number | null;
  downloadSpeed: number | null;
}

const num = (value: unknown): number | null => {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** An observed-job row as queue evidence (bigint columns may arrive as strings on Postgres). */
export function evidenceJob(row: {
  id: string;
  state: string;
  queue_position?: unknown;
  size_bytes?: unknown;
  downloaded_bytes?: unknown;
  download_speed?: unknown;
}): QueueEvidenceJob {
  return {
    id: row.id,
    state: row.state,
    queuePosition: num(row.queue_position),
    sizeBytes: num(row.size_bytes),
    downloadedBytes: num(row.downloaded_bytes),
    downloadSpeed: num(row.download_speed),
  };
}

export function queueEstimate(target: QueueEvidenceJob, clientJobs: readonly QueueEvidenceJob[]): DownloadRowQueue | null {
  if (target.state !== "queued") return null;
  const unknown: DownloadRowQueue = { position: null, expectedStartSeconds: null };
  if (target.queuePosition == null) return unknown;
  const queued = clientJobs.filter((job) => job.state === "queued" && job.id !== target.id);
  if (queued.some((job) => job.queuePosition == null)) return unknown;
  const queuedAhead = queued.filter((job) => (job.queuePosition as number) < target.queuePosition!);
  const position = queuedAhead.length + 1;
  const downloading = clientJobs.filter((job) => job.state === "downloading" && job.id !== target.id);
  const ahead = [...downloading, ...queuedAhead];
  const remaining = (job: QueueEvidenceJob) =>
    job.sizeBytes == null || job.downloadedBytes == null ? null : Math.max(0, job.sizeBytes - job.downloadedBytes);
  const remainders = ahead.map(remaining);
  if (remainders.some((value) => value === null)) return { position, expectedStartSeconds: null };
  if (downloading.some((job) => job.downloadSpeed == null)) return { position, expectedStartSeconds: null };
  const speed = downloading.reduce((sum, job) => sum + (job.downloadSpeed ?? 0), 0);
  const bytes = (remainders as number[]).reduce((sum, value) => sum + value, 0);
  if (bytes === 0) return { position, expectedStartSeconds: 0 };
  if (speed <= 0) return { position, expectedStartSeconds: null };
  return { position, expectedStartSeconds: Math.round(bytes / speed) };
}

/**
 * OP039 / OP063 — where an imported grab's files landed, read from the import journal: the plan's
 * own file list (target path, size, the strategy it chose: hardlink, reflink, copy or move) and the
 * journaled operations that placed each target. Media files only when the plan marks any; a plan
 * that cannot be read yields null (the UI then says the landing place is unknown).
 */
const PLACING_KINDS = new Set(["hardlink", "reflink", "place"]);
const MODES = new Set(["hardlink", "reflink", "copy", "move"]);
const MAX_FILES = 20;

export interface JournalOperation {
  kind: string;
  target_path: string | null;
  state: string;
}

export function importOutcomeFromPlan(
  planStatus: string,
  planJson: string,
  operations: readonly JournalOperation[]
): DownloadRowImport | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(planJson);
  } catch {
    return null;
  }
  const files = (parsed as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) return null;
  const rows = files.flatMap((file) => {
    if (!file || typeof file !== "object") return [];
    const value = file as { targetPath?: unknown; sizeBytes?: unknown; strategy?: unknown; role?: unknown };
    if (typeof value.targetPath !== "string" || value.targetPath === "") return [];
    return [{
      path: value.targetPath,
      sizeBytes: typeof value.sizeBytes === "number" && Number.isFinite(value.sizeBytes) ? value.sizeBytes : null,
      mode: typeof value.strategy === "string" && MODES.has(value.strategy) ? (value.strategy as NonNullable<DownloadRowImport["files"][number]["mode"]>) : null,
      media: value.role === "media",
    }];
  });
  const chosen = rows.some((row) => row.media) ? rows.filter((row) => row.media) : rows;
  const placingOps = operations.filter((op) => PLACING_KINDS.has(op.kind));
  return {
    planStatus,
    totalFiles: chosen.length,
    files: chosen.slice(0, MAX_FILES).map((row) => {
      const ops = placingOps.filter((op) => op.target_path === row.path);
      return {
        path: row.path,
        sizeBytes: row.sizeBytes,
        mode: row.mode,
        // without journaled steps (legacy plans) only a completed plan proves placement
        placed: ops.length > 0 ? ops.some((op) => op.state === "done") : planStatus === "completed",
      };
    }),
  };
}

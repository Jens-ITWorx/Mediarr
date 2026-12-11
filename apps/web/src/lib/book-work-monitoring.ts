export interface BookWorkMonitoringView {
  workId: string;
  authorId: string;
  stored: boolean;
  authorStored: boolean;
  effective: boolean;
  parentSuppressed: boolean;
}

export interface BookWorkMonitoringChange {
  workId: string;
  expectedMonitored: boolean;
  expectedAuthorId: string;
  expectedAuthorMonitored: boolean;
  monitored: boolean;
}

export interface BookWorkMonitoringAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  work: unknown;
  author: unknown;
}

export type BookWorkMonitoringAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "detail-unknown"
        | "work-unknown";
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function resolveBookWorkMonitoring(
  work: unknown,
  author: unknown
): BookWorkMonitoringView | null {
  if (!isRecord(work) || !isRecord(author)) return null;
  if (!nonEmptyId(work.identityId) || !nonEmptyId(work.authorIdentityId)) return null;
  if (!nonEmptyId(author.identityId) || author.identityId !== work.authorIdentityId) return null;
  if (!isRecord(work.monitoring) || !isRecord(author.monitoring)) return null;

  const stored = work.monitoring.stored;
  const authorStored = work.monitoring.author;
  const effective = work.monitoring.effective;
  if (
    typeof stored !== "boolean" ||
    typeof authorStored !== "boolean" ||
    typeof effective !== "boolean" ||
    typeof author.monitoring.stored !== "boolean"
  ) {
    return null;
  }
  if (authorStored !== author.monitoring.stored || effective !== (stored && authorStored)) {
    return null;
  }

  return {
    workId: work.identityId,
    authorId: author.identityId,
    stored,
    authorStored,
    effective,
    parentSuppressed: stored && !effective,
  };
}

export function bookWorkMonitoringAccess(
  input: BookWorkMonitoringAccessInput
): BookWorkMonitoringAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (!input.detailReady) return { allowed: false, reason: "detail-unknown" };
  if (!resolveBookWorkMonitoring(input.work, input.author)) {
    return { allowed: false, reason: "work-unknown" };
  }
  return { allowed: true };
}

export function createBookWorkMonitoringChange(
  work: unknown,
  author: unknown,
  monitored: boolean
): BookWorkMonitoringChange | null {
  const current = resolveBookWorkMonitoring(work, author);
  if (!current || current.stored === monitored) return null;
  return {
    workId: current.workId,
    expectedMonitored: current.stored,
    expectedAuthorId: current.authorId,
    expectedAuthorMonitored: current.authorStored,
    monitored,
  };
}

export function isCurrentBookWorkMonitoringChange(
  work: unknown,
  author: unknown,
  change: BookWorkMonitoringChange | null
): boolean {
  const current = resolveBookWorkMonitoring(work, author);
  return Boolean(
    current &&
    change &&
    current.workId === change.workId &&
    current.stored === change.expectedMonitored &&
    current.authorId === change.expectedAuthorId &&
    current.authorStored === change.expectedAuthorMonitored &&
    change.expectedMonitored !== change.monitored
  );
}

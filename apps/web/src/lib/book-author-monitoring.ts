export interface BookAuthorMonitoringView {
  authorId: string;
  stored: boolean;
}

export interface BookAuthorMonitoringChange {
  authorId: string;
  expectedMonitored: boolean;
  monitored: boolean;
}

export interface BookAuthorMonitoringAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  author: unknown;
}

export type BookAuthorMonitoringAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "detail-unknown"
        | "author-unknown";
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveBookAuthorMonitoring(author: unknown): BookAuthorMonitoringView | null {
  if (!isRecord(author) || typeof author.identityId !== "string" || !author.identityId.trim()) {
    return null;
  }
  if (!isRecord(author.monitoring) || typeof author.monitoring.stored !== "boolean") return null;
  return { authorId: author.identityId, stored: author.monitoring.stored };
}

export function bookAuthorMonitoringAccess(
  input: BookAuthorMonitoringAccessInput
): BookAuthorMonitoringAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (!input.detailReady) return { allowed: false, reason: "detail-unknown" };
  if (!resolveBookAuthorMonitoring(input.author)) {
    return { allowed: false, reason: "author-unknown" };
  }
  return { allowed: true };
}

export function createBookAuthorMonitoringChange(
  author: unknown,
  monitored: boolean
): BookAuthorMonitoringChange | null {
  const current = resolveBookAuthorMonitoring(author);
  if (!current || current.stored === monitored) return null;
  return {
    authorId: current.authorId,
    expectedMonitored: current.stored,
    monitored,
  };
}

export function isCurrentBookAuthorMonitoringChange(
  author: unknown,
  change: BookAuthorMonitoringChange | null
): boolean {
  const current = resolveBookAuthorMonitoring(author);
  return Boolean(
    current &&
    change &&
    current.authorId === change.authorId &&
    current.stored === change.expectedMonitored &&
    change.expectedMonitored !== change.monitored
  );
}

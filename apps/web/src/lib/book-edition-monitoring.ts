export interface BookEditionMonitoringView {
  workId: string;
  editionId: string;
  authorId: string;
  stored: boolean;
  workStored: boolean;
  authorStored: boolean;
  effective: boolean;
  suppressedBy: ("Work" | "Author")[];
}

export interface BookEditionMonitoringChange {
  workId: string;
  editionId: string;
  expectedMonitored: boolean;
  expectedWorkMonitored: boolean;
  expectedAuthorId: string;
  expectedAuthorMonitored: boolean;
  monitored: boolean;
}

export interface BookEditionMonitoringResponse {
  ok: true;
  monitoring: {
    stored: boolean;
    work: boolean;
    author: boolean;
    effective: boolean;
  };
}

export interface BookEditionMonitoringAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  expectedWorkId: string;
  work: unknown;
  author: unknown;
  edition: unknown;
}

export type BookEditionMonitoringAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "detail-unknown"
        | "edition-unknown";
    };

export function resolveBookEditionMonitoring(
  work: unknown,
  author: unknown,
  edition: unknown,
  expectedWorkId: string
): BookEditionMonitoringView | null {
  if (!isRecord(work) || !isRecord(author) || !isRecord(edition)) return null;
  if (!nonEmptyId(expectedWorkId) || !nonEmptyId(work.identityId)) return null;
  if (work.identityId !== expectedWorkId || !nonEmptyId(work.authorIdentityId)) return null;
  if (!nonEmptyId(author.identityId) || author.identityId !== work.authorIdentityId) return null;
  if (!isRecord(author.monitoring) || typeof author.monitoring.stored !== "boolean") return null;
  if (!isRecord(work.monitoring)) return null;

  const workStored = work.monitoring.stored;
  const workAuthorStored = work.monitoring.author;
  const workEffective = work.monitoring.effective;
  const authorStored = author.monitoring.stored;
  if (
    typeof workStored !== "boolean" ||
    typeof workAuthorStored !== "boolean" ||
    typeof workEffective !== "boolean" ||
    workAuthorStored !== authorStored ||
    workEffective !== (workStored && authorStored)
  ) {
    return null;
  }

  if (
    !nonEmptyId(edition.id) ||
    edition.kind !== "ebook" ||
    typeof edition.monitored !== "boolean"
  ) {
    return null;
  }
  if (!Array.isArray(work.editions)) return null;
  const matchingEditions = work.editions.filter(
    (candidate) => isRecord(candidate) && candidate.id === edition.id
  );
  if (matchingEditions.length !== 1) return null;
  const currentEdition = matchingEditions[0];
  if (
    !isRecord(currentEdition) ||
    currentEdition.kind !== edition.kind ||
    currentEdition.monitored !== edition.monitored ||
    !isRecord(currentEdition.monitoring) ||
    !isRecord(edition.monitoring)
  ) {
    return null;
  }

  const stored = edition.monitoring.stored;
  const editionWorkStored = edition.monitoring.work;
  const editionAuthorStored = edition.monitoring.author;
  const effective = edition.monitoring.effective;
  if (
    typeof stored !== "boolean" ||
    typeof editionWorkStored !== "boolean" ||
    typeof editionAuthorStored !== "boolean" ||
    typeof effective !== "boolean" ||
    currentEdition.monitoring.stored !== stored ||
    currentEdition.monitoring.work !== editionWorkStored ||
    currentEdition.monitoring.author !== editionAuthorStored ||
    currentEdition.monitoring.effective !== effective ||
    stored !== edition.monitored ||
    editionWorkStored !== workStored ||
    editionAuthorStored !== authorStored ||
    effective !== (stored && workStored && authorStored)
  ) {
    return null;
  }

  const suppressedBy: BookEditionMonitoringView["suppressedBy"] = [];
  if (stored && !effective) {
    if (!workStored) suppressedBy.push("Work");
    if (!authorStored) suppressedBy.push("Author");
  }
  return {
    workId: work.identityId,
    editionId: edition.id,
    authorId: author.identityId,
    stored,
    workStored,
    authorStored,
    effective,
    suppressedBy,
  };
}

export function bookEditionMonitoringAccess(
  input: BookEditionMonitoringAccessInput
): BookEditionMonitoringAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (!input.detailReady) return { allowed: false, reason: "detail-unknown" };
  if (
    !resolveBookEditionMonitoring(input.work, input.author, input.edition, input.expectedWorkId)
  ) {
    return { allowed: false, reason: "edition-unknown" };
  }
  return { allowed: true };
}

export function createBookEditionMonitoringChange(
  work: unknown,
  author: unknown,
  edition: unknown,
  expectedWorkId: string,
  monitored: boolean
): BookEditionMonitoringChange | null {
  const current = resolveBookEditionMonitoring(work, author, edition, expectedWorkId);
  if (!current || current.stored === monitored) return null;
  return {
    workId: current.workId,
    editionId: current.editionId,
    expectedMonitored: current.stored,
    expectedWorkMonitored: current.workStored,
    expectedAuthorId: current.authorId,
    expectedAuthorMonitored: current.authorStored,
    monitored,
  };
}

export function isCurrentBookEditionMonitoringChange(
  work: unknown,
  author: unknown,
  edition: unknown,
  expectedWorkId: string,
  change: BookEditionMonitoringChange | null
): boolean {
  const current = resolveBookEditionMonitoring(work, author, edition, expectedWorkId);
  return Boolean(
    current &&
    change &&
    change.workId === current.workId &&
    change.editionId === current.editionId &&
    change.expectedMonitored === current.stored &&
    change.expectedWorkMonitored === current.workStored &&
    change.expectedAuthorId === current.authorId &&
    change.expectedAuthorMonitored === current.authorStored &&
    change.expectedMonitored !== change.monitored
  );
}

export function isBookEditionMonitoringResponse(
  value: unknown,
  change: BookEditionMonitoringChange
): value is BookEditionMonitoringResponse {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.monitoring)) return false;
  const monitoring = value.monitoring;
  if (
    typeof monitoring.stored !== "boolean" ||
    typeof monitoring.work !== "boolean" ||
    typeof monitoring.author !== "boolean" ||
    typeof monitoring.effective !== "boolean"
  ) {
    return false;
  }
  return (
    monitoring.stored === change.monitored &&
    monitoring.work === change.expectedWorkMonitored &&
    monitoring.author === change.expectedAuthorMonitored &&
    monitoring.effective === (monitoring.stored && monitoring.work && monitoring.author)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

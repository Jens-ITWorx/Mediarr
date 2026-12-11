export type BookSearchIdentity =
  | { kind: "new" }
  | { kind: "existing"; workId: string }
  | { kind: "conflict" }
  | { kind: "unavailable" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWorkId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
  );
}

function isNewChoice(value: unknown): value is Record<string, unknown> & { olid: string } {
  return (
    isRecord(value) &&
    typeof value.olid === "string" &&
    value.olid.length > 0 &&
    value.olid.trim() === value.olid &&
    resolveBookSearchIdentity(value).kind === "new"
  );
}

export function resolveBookSearchIdentity(candidate: unknown): BookSearchIdentity {
  if (!isRecord(candidate)) return { kind: "unavailable" };

  if (candidate.identityState === "new" && candidate.workId === null) return { kind: "new" };
  if (candidate.identityState === "conflict" && candidate.workId === null)
    return { kind: "conflict" };
  if (candidate.identityState === "existing" && isWorkId(candidate.workId)) {
    return { kind: "existing", workId: candidate.workId };
  }
  return { kind: "unavailable" };
}

export function isCurrentNewBookSearchChoice(selected: unknown, current: unknown): boolean {
  return isNewChoice(selected) && isNewChoice(current) && selected.olid === current.olid;
}

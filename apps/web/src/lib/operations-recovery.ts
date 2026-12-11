export interface UndoSelection {
  kind: "config-change" | "recycle-item";
  id: string;
}
export interface UndoResult extends UndoSelection {
  ok: boolean;
  message: string;
}
export type UndoOutcome =
  | { known: false }
  | {
      known: true;
      succeeded: number;
      failed: number;
      results: UndoResult[];
      retryKeys: string[];
    };

/** Heterogeneous recovery is not atomic. A missing reply cannot prove that nothing changed. */
export function classifyUndoResponse(
  response: unknown,
  requested: readonly UndoSelection[]
): UndoOutcome {
  if (!response || typeof response !== "object") return { known: false };
  const value = response as Record<string, unknown>;
  const expected = new Set(requested.map((item) => `${item.kind}:${item.id}`));
  if (
    !expected.size ||
    expected.size !== requested.length ||
    !Array.isArray(value.results) ||
    value.results.length !== expected.size
  )
    return { known: false };
  const seen = new Set<string>();
  const results: UndoResult[] = [];
  for (const entry of value.results) {
    if (
      !entry ||
      typeof entry !== "object" ||
      !["config-change", "recycle-item"].includes(entry.kind) ||
      typeof entry.id !== "string" ||
      typeof entry.ok !== "boolean" ||
      typeof entry.message !== "string"
    )
      return { known: false };
    const key = `${entry.kind}:${entry.id}`;
    if (!expected.has(key) || seen.has(key)) return { known: false };
    seen.add(key);
    results.push({ kind: entry.kind, id: entry.id, ok: entry.ok, message: entry.message });
  }
  const succeeded = results.filter((result) => result.ok).length;
  const failed = results.length - succeeded;
  if (value.succeeded !== succeeded || value.failed !== failed) return { known: false };
  return {
    known: true,
    succeeded,
    failed,
    results,
    retryKeys: results
      .filter((result) => !result.ok)
      .map((result) => `${result.kind}:${result.id}`),
  };
}

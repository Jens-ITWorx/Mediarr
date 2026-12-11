/**
 * ST030: what changed in each custom-format version compared to the version before it — formats
 * added or removed and, per format, the conditions added (+) or removed (-). Pure: the input is
 * the stored desired-state documents, newest first. A document that cannot be read yields `null`
 * changes for that version instead of a guessed diff.
 */
export interface FormatVersionChanges {
  formatsAdded: string[];
  formatsRemoved: string[];
  conditions: { format: string; added: string[]; removed: string[] }[];
}

type Doc = { version: number; content: string };
type DesiredFormat = { name: string; conditions: unknown[] };

function read(content: string): DesiredFormat[] | null {
  try {
    const value: unknown = JSON.parse(content);
    if (!Array.isArray(value)) return null;
    const out: DesiredFormat[] = [];
    for (const item of value) {
      if (!item || typeof item !== "object" || typeof (item as { name?: unknown }).name !== "string") return null;
      const spec = (item as { spec?: { conditions?: unknown } }).spec;
      out.push({ name: (item as { name: string }).name, conditions: Array.isArray(spec?.conditions) ? spec.conditions : [] });
    }
    return out;
  } catch {
    return null;
  }
}

/** A short, stable, human-readable label for one condition. */
export function conditionLabel(condition: unknown): string {
  if (!condition || typeof condition !== "object") return String(condition);
  const { type, negate, ...rest } = condition as Record<string, unknown>;
  const values = Object.entries(rest)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => (Array.isArray(value) ? value.join(", ") : `${key} ${String(value)}`))
    .join("; ");
  return `${negate === true ? "not " : ""}${String(type)}: ${values}`;
}

function diff(previous: DesiredFormat[], current: DesiredFormat[]): FormatVersionChanges {
  const before = new Map(previous.map((format) => [format.name, format]));
  const after = new Map(current.map((format) => [format.name, format]));
  const changes: FormatVersionChanges = {
    formatsAdded: current.filter((format) => !before.has(format.name)).map((format) => format.name),
    formatsRemoved: previous.filter((format) => !after.has(format.name)).map((format) => format.name),
    conditions: [],
  };
  for (const format of current) {
    const old = before.get(format.name);
    if (!old) continue;
    const oldLabels = new Set(old.conditions.map(conditionLabel));
    const newLabels = new Set(format.conditions.map(conditionLabel));
    const added = [...newLabels].filter((label) => !oldLabels.has(label));
    const removed = [...oldLabels].filter((label) => !newLabels.has(label));
    if (added.length || removed.length) changes.conditions.push({ format: format.name, added, removed });
  }
  return changes;
}

export function formatHistoryChanges(docsNewestFirst: readonly Doc[]): Map<number, FormatVersionChanges | null> {
  const out = new Map<number, FormatVersionChanges | null>();
  docsNewestFirst.forEach((doc, index) => {
    const current = read(doc.content);
    const older = docsNewestFirst[index + 1];
    const previous = older ? read(older.content) : [];
    out.set(doc.version, current && previous ? diff(previous, current) : null);
  });
  return out;
}

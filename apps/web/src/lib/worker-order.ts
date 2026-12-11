/**
 * MA047: searching and sorting a large book or music library off the main thread. The page turns
 * its rows into plain records once per data change (a lowercase search text plus sort keys); a Web
 * Worker then answers each keystroke with the order of the matching rows, so typing stays smooth with
 * tens of thousands of items. Small libraries, and browsers without workers, use the same pure
 * function synchronously, so the result is identical either way.
 */
export type OrderKey = string | number | null;

export interface OrderRecord {
  /** lowercase text the search box matches against */
  text: string;
  keys: OrderKey[];
}

/** One sort step per record key: text through a collator, numbers with unknown (null) always last. */
export interface OrderStep {
  kind: "text" | "number";
  dir: "asc" | "desc";
}

/** Above this many rows the page hands the work to a worker. */
export const WORKER_THRESHOLD = 2000;

export function compareKey(a: OrderKey, b: OrderKey, step: OrderStep, collator: Intl.Collator): number {
  if (step.kind === "number") {
    const knownA = typeof a === "number" && Number.isFinite(a);
    const knownB = typeof b === "number" && Number.isFinite(b);
    if (!knownA || !knownB) return knownA ? -1 : knownB ? 1 : 0;
    return step.dir === "asc" ? (a as number) - (b as number) : (b as number) - (a as number);
  }
  const result = collator.compare(String(a ?? ""), String(b ?? ""));
  return step.dir === "asc" ? result : -result;
}

/** The indexes of the records whose text holds the needle, in sort order (stable on ties). */
export function orderRecords(records: readonly OrderRecord[], needle: string, steps: readonly OrderStep[], collator?: Intl.Collator): number[] {
  const compare = collator ?? new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
  const query = needle.trim().toLocaleLowerCase();
  const matches: number[] = [];
  for (let index = 0; index < records.length; index++)
    if (!query || records[index]!.text.includes(query)) matches.push(index);
  if (steps.length === 0) return matches;
  return matches.sort((left, right) => {
    const a = records[left]!.keys;
    const b = records[right]!.keys;
    for (let step = 0; step < steps.length; step++) {
      const result = compareKey(a[step] ?? null, b[step] ?? null, steps[step]!, compare);
      if (result !== 0) return result;
    }
    return left - right;
  });
}

export type WorkerRequest =
  | { type: "load"; version: number; records: OrderRecord[] }
  | { type: "order"; version: number; requestId: number; needle: string; steps: OrderStep[] };

export interface WorkerReply {
  requestId: number;
  version: number;
  order: number[];
}

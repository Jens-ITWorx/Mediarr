import type { ActivityItem } from "@mediarr/contracts";

/** OP070: one heading over several failed releases of the same title. */
export interface EntityGroupHeader {
  entityRef: string;
  title: string;
  count: number;
}

/**
 * OP070 — for the Attention tab: the rows in their original order, each title that failed more than
 * once preceded by one header row at its first occurrence, its other rows pulled up under it.
 */
export function groupAttentionByEntity(
  rows: readonly ActivityItem[]
): ({ kind: "header"; header: EntityGroupHeader } | { kind: "row"; item: ActivityItem })[] {
  const byEntity = new Map<string, ActivityItem[]>();
  for (const row of rows) {
    if (!row.entityRef) continue;
    const list = byEntity.get(row.entityRef) ?? [];
    list.push(row);
    byEntity.set(row.entityRef, list);
  }
  const out: ({ kind: "header"; header: EntityGroupHeader } | { kind: "row"; item: ActivityItem })[] = [];
  const placed = new Set<string>();
  for (const row of rows) {
    if (placed.has(row.id)) continue;
    const siblings = row.entityRef ? (byEntity.get(row.entityRef) ?? []) : [];
    if (siblings.length > 1) {
      out.push({
        kind: "header",
        header: { entityRef: row.entityRef!, title: row.entityTitle, count: siblings.length },
      });
      for (const sibling of siblings) {
        out.push({ kind: "row", item: sibling });
        placed.add(sibling.id);
      }
    } else {
      out.push({ kind: "row", item: row });
      placed.add(row.id);
    }
  }
  return out;
}

/** OP005: failures that share one cause, with the distinct titles one action can retry. */
export interface CauseGroup {
  code: string;
  label: string;
  count: number;
  resourceRefs: string[];
}

export function groupAttentionByCause(rows: readonly ActivityItem[], minimum = 2): CauseGroup[] {
  const groups = new Map<string, CauseGroup>();
  for (const row of rows) {
    if (!row.error) continue;
    const group = groups.get(row.error.code) ?? {
      code: row.error.code,
      label: row.error.whatHappened,
      count: 0,
      resourceRefs: [],
    };
    group.count += 1;
    if (row.entityRef && !group.resourceRefs.includes(row.entityRef))
      group.resourceRefs.push(row.entityRef);
    groups.set(row.error.code, group);
  }
  return [...groups.values()]
    .filter((group) => group.count >= minimum)
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

import { createHash, randomUUID } from "node:crypto";
import type { Db, PolicyAssignmentsTable, PolicyScopeType } from "@mediarr/database";
import { hasConsistentReadIsolation, isPostgresDb, nowIso } from "@mediarr/database";
import { withRepresentationWrite } from "./representation-write.js";
import { PolicyWriteConflict } from "./policy-errors.js";
export { PolicyWriteConflict } from "./policy-errors.js";

/**
 * Hierarchical policy inheritance engine (M27). Entity-agnostic: a caller supplies the ordered scope
 * chain for an item (Global → Domain → Library → Source → Tag(s) → Entity → Edition → Representation)
 * and the resolver merges the attached partial policy documents most-general → most-specific, with
 * field-level PROVENANCE (which scope set each field), CONFLICT detection (same-level disagreements,
 * e.g. two tags), CONDITIONAL application, RESET-to-inherited, and VERSIONING so a historical decision
 * can retain the exact policy version it used.
 */

export const SCOPE_ORDER: PolicyScopeType[] = ["global", "domain", "library", "source", "tag", "entity", "edition", "representation"];
export function levelOf(scope: PolicyScopeType): number {
  return SCOPE_ORDER.indexOf(scope);
}

/** A sentinel field value meaning "explicitly reset to inherited" (distinct from never-set). */
export const INHERIT = { $inherit: true } as const;
function isInherit(v: unknown): boolean {
  return typeof v === "object" && v !== null && (v as { $inherit?: boolean }).$inherit === true;
}

export type PolicyDocument = Record<string, unknown>;
export type ConditionOp = "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "nin" | "contains" | "exists";
export interface PolicyCondition {
  path: string;
  op: ConditionOp;
  value?: unknown;
}

export interface ResolvedAssignment {
  id: string;
  scopeType: PolicyScopeType;
  scopeId: string | null;
  fields: PolicyDocument;
  conditions?: PolicyCondition[] | null;
  priority: number;
  version: number;
  enabled: boolean;
}

export interface FieldProvenance {
  value: unknown;
  scopeType: PolicyScopeType;
  scopeId: string | null;
  assignmentId: string;
  version: number;
}

export interface PolicyConflict {
  field: string;
  scopeType: PolicyScopeType;
  winner: { scopeId: string | null; value: unknown };
  candidates: { scopeId: string | null; value: unknown; priority: number }[];
}

export interface FieldContribution {
  scopeType: PolicyScopeType;
  scopeId: string | null;
  value: unknown;
  /** true for every contribution that a more-specific scope later overrode */
  overridden: boolean;
}

export interface EffectivePolicy {
  fields: PolicyDocument;
  provenance: Record<string, FieldProvenance>;
  /** per-field ordered contribution list (general→specific): last entry is effective; earlier were inherited/overridden */
  history: Record<string, FieldContribution[]>;
  conflicts: PolicyConflict[];
  versions: Record<string, number>;
  /** deterministic composite version of the contributing assignments (stored on historical decisions) */
  policyVersion: string;
  /** which assignments (in resolution order) contributed */
  chain: { assignmentId: string; scopeType: PolicyScopeType; scopeId: string | null; applied: boolean; reason?: string }[];
}

function getPath(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => (acc != null && typeof acc === "object" ? (acc as Record<string, unknown>)[key] : undefined), obj);
}

export function evaluateConditions(conditions: PolicyCondition[] | null | undefined, context: Record<string, unknown>): boolean {
  if (!conditions || conditions.length === 0) return true;
  return conditions.every((c) => {
    const actual = getPath(context, c.path);
    switch (c.op) {
      case "eq":
        return actual === c.value;
      case "ne":
        return actual !== c.value;
      case "gt":
        return typeof actual === "number" && typeof c.value === "number" && actual > c.value;
      case "gte":
        return typeof actual === "number" && typeof c.value === "number" && actual >= c.value;
      case "lt":
        return typeof actual === "number" && typeof c.value === "number" && actual < c.value;
      case "lte":
        return typeof actual === "number" && typeof c.value === "number" && actual <= c.value;
      case "in":
        return Array.isArray(c.value) && c.value.includes(actual);
      case "nin":
        return Array.isArray(c.value) && !c.value.includes(actual);
      case "contains":
        return Array.isArray(actual) && actual.includes(c.value);
      case "exists":
        return actual !== undefined && actual !== null;
      default:
        return false;
    }
  });
}

/**
 * Resolves the effective policy from a set of scope assignments. Pure — no I/O. Assignments are
 * grouped by scope level and applied general→specific; within one level (tags), disagreements on a
 * field are recorded as a conflict and broken deterministically by priority then scopeId.
 */
export function resolveEffectivePolicy(assignments: ResolvedAssignment[], context: Record<string, unknown> = {}): EffectivePolicy {
  const fields: PolicyDocument = {};
  const provenance: Record<string, FieldProvenance> = {};
  const history: Record<string, FieldContribution[]> = {};
  const conflicts: PolicyConflict[] = [];
  const versions: Record<string, number> = {};
  const chain: EffectivePolicy["chain"] = [];

  const active = assignments
    .map((a) => ({ a, applies: a.enabled && evaluateConditions(a.conditions, context) }))
    .sort((x, y) => levelOf(x.a.scopeType) - levelOf(y.a.scopeType) || y.a.priority - x.a.priority || (x.a.scopeId ?? "").localeCompare(y.a.scopeId ?? ""));

  // group by level so same-level (tag) conflicts can be detected
  const byLevel = new Map<number, ResolvedAssignment[]>();
  for (const { a, applies } of active) {
    chain.push({ assignmentId: a.id, scopeType: a.scopeType, scopeId: a.scopeId, applied: applies, ...(applies ? {} : { reason: a.enabled ? "conditions not met" : "disabled" }) });
    if (!applies) continue;
    const lvl = levelOf(a.scopeType);
    (byLevel.get(lvl) ?? byLevel.set(lvl, []).get(lvl)!).push(a);
    versions[a.id] = a.version;
  }

  for (const lvl of [...byLevel.keys()].sort((a, b) => a - b)) {
    const group = byLevel.get(lvl)!; // already priority-sorted within the active list order
    // collect same-level field candidates for conflict detection
    const perField = new Map<string, { scopeId: string | null; value: unknown; priority: number; assignmentId: string; version: number; scopeType: PolicyScopeType }[]>();
    for (const a of group) {
      for (const [field, value] of Object.entries(a.fields)) {
        if (isInherit(value)) continue; // explicit reset → inherit (no-op at resolution)
        (perField.get(field) ?? perField.set(field, []).get(field)!).push({ scopeId: a.scopeId, value, priority: a.priority, assignmentId: a.id, version: a.version, scopeType: a.scopeType });
      }
    }
    for (const [field, cands] of perField) {
      // winner = highest priority (stable order already applied)
      const winner = cands[0]!;
      const distinct = new Set(cands.map((c) => JSON.stringify(c.value)));
      if (cands.length > 1 && distinct.size > 1) {
        conflicts.push({ field, scopeType: winner.scopeType, winner: { scopeId: winner.scopeId, value: winner.value }, candidates: cands.map((c) => ({ scopeId: c.scopeId, value: c.value, priority: c.priority })) });
      }
      // more-specific level overrides less-specific: last level processed wins
      const prior = history[field];
      if (prior) for (const c of prior) c.overridden = true; // everything set at an earlier level is now overridden
      (history[field] ??= []).push({ scopeType: winner.scopeType, scopeId: winner.scopeId, value: winner.value, overridden: false });
      fields[field] = winner.value;
      provenance[field] = { value: winner.value, scopeType: winner.scopeType, scopeId: winner.scopeId, assignmentId: winner.assignmentId, version: winner.version };
    }
  }

  const versionKey = Object.entries(versions)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, v]) => `${id}:${v}`)
    .join("|");
  const policyVersion = versionKey ? createHash("sha1").update(versionKey).digest("hex").slice(0, 16) : "empty";
  return { fields, provenance, history, conflicts, versions, policyVersion, chain };
}

// -- persistence -------------------------------------------------------------

export interface PolicyScopeNode {
  scopeType: PolicyScopeType;
  scopeId: string | null;
}

/**
 * A domain-agnostic descriptor for a concrete item. Every consumer (movie representation, slskd
 * acquisition, podcast/creator MonitorableSource, audiobook representation, …) builds one of these and
 * resolves through the SAME service — there is no per-domain policy-resolution logic.
 */
export interface PolicyDescriptor {
  domain: string;
  libraryId?: string | null;
  sourceId?: string | null;
  tags?: string[];
  entityId?: string | null;
  editionId?: string | null;
  representationId?: string | null;
}

/** Builds the canonical scope chain (Global → … → Representation) from a descriptor. */
export function buildPolicyScopeChain(d: PolicyDescriptor): PolicyScopeNode[] {
  const chain: PolicyScopeNode[] = [{ scopeType: "global", scopeId: null }];
  chain.push({ scopeType: "domain", scopeId: d.domain });
  if (d.libraryId) chain.push({ scopeType: "library", scopeId: d.libraryId });
  if (d.sourceId) chain.push({ scopeType: "source", scopeId: d.sourceId });
  for (const tag of d.tags ?? []) chain.push({ scopeType: "tag", scopeId: tag });
  if (d.entityId) chain.push({ scopeType: "entity", scopeId: d.entityId });
  if (d.editionId) chain.push({ scopeType: "edition", scopeId: d.editionId });
  if (d.representationId) chain.push({ scopeType: "representation", scopeId: d.representationId });
  return chain;
}

// Only callbacks already holding the shared fence may skip nested admission.
const admittedPolicyWrites = new WeakSet<Db>();

/** Enter before domain locks or snapshot reads; callers must roll back their transaction on error. */
export async function withPolicyWrite<T>(db: Db, edit: (trx: Db) => Promise<T>): Promise<T> {
  if (db.isTransaction && admittedPolicyWrites.has(db)) return edit(db);
  const admit = async (trx: Db): Promise<T> => {
    if (isPostgresDb(trx) && await hasConsistentReadIsolation(trx))
      throw new PolicyWriteConflict("Policy changes require a fresh READ COMMITTED transaction; retry.");
    return withRepresentationWrite(trx, async (locked) => {
      admittedPolicyWrites.add(locked);
      try { return await edit(locked); }
      finally { admittedPolicyWrites.delete(locked); }
    });
  };
  try {
    if (db.isTransaction) return await admit(db);
    const transaction = db.transaction();
    return await (isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction).execute(admit);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (typeof code === "string" && ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED", "SQLITE_CONSTRAINT_UNIQUE", "23505", "40001", "40P01", "55P03"].includes(code))
      throw new PolicyWriteConflict(undefined, { cause: error });
    throw error;
  }
}

export class PolicyRepository {
  constructor(private readonly db: Db) {}

  /**
   * Set/merge fields on a scope node (creates the assignment if absent). Bumps version + audits.
   *
   * The configuration fence serializes even absent scopes. Version CAS remains defensive;
   * conflicts escape so a caller never retries statements inside an aborted PostgreSQL transaction.
   */
  async setFields(node: PolicyScopeNode, fields: PolicyDocument, opts: { conditions?: PolicyCondition[]; priority?: number; note?: string; actor?: string } = {}): Promise<string> {
    if (!admittedPolicyWrites.has(this.db))
      return withPolicyWrite(this.db, (trx) => new PolicyRepository(trx).setFields(node, fields, opts));
    const now = nowIso();
    const existing = await this.#find(node);
    if (existing) {
      const merged = { ...(JSON.parse(existing.fields) as PolicyDocument), ...fields };
      const version = existing.version + 1;
      const res = await this.db
        .updateTable("policy_assignments")
        .set({ fields: JSON.stringify(merged), version, updated_at: now, ...(opts.conditions !== undefined ? { conditions: JSON.stringify(opts.conditions) } : {}), ...(opts.priority !== undefined ? { priority: opts.priority } : {}), ...(opts.note !== undefined ? { note: opts.note } : {}) })
        .where("id", "=", existing.id)
        .where("version", "=", existing.version)
        .executeTakeFirst();
      if (Number(res.numUpdatedRows ?? 0n) !== 1) throw new PolicyWriteConflict();
      await this.#audit(existing.id, version, merged, opts.actor ?? null, now);
      return existing.id;
    }
    const id = randomUUID();
    await this.db
      .insertInto("policy_assignments")
      .values({ id, scope_type: node.scopeType, scope_id: node.scopeId, fields: JSON.stringify(fields), conditions: opts.conditions ? JSON.stringify(opts.conditions) : null, priority: opts.priority ?? 0, version: 1, enabled: 1, note: opts.note ?? null, created_at: now, updated_at: now })
      .execute();
    await this.#audit(id, 1, fields, opts.actor ?? null, now);
    return id;
  }

  /** Reset a single field to inherited (removes the override; version bumped + audited). CAS-safe (R8). */
  async resetField(node: PolicyScopeNode, field: string, actor?: string): Promise<void> {
    if (!admittedPolicyWrites.has(this.db))
      return withPolicyWrite(this.db, (trx) => new PolicyRepository(trx).resetField(node, field, actor));
    const existing = await this.#find(node);
    if (!existing) return;
    const fields = JSON.parse(existing.fields) as PolicyDocument;
    if (!(field in fields)) return;
    delete fields[field];
    const now = nowIso();
    const version = existing.version + 1;
    const res = await this.db
      .updateTable("policy_assignments")
      .set({ fields: JSON.stringify(fields), version, updated_at: now })
      .where("id", "=", existing.id)
      .where("version", "=", existing.version)
      .executeTakeFirst();
    if (Number(res.numUpdatedRows ?? 0n) !== 1) throw new PolicyWriteConflict();
    await this.#audit(existing.id, version, fields, actor ?? null, now);
  }

  async setEnabled(node: PolicyScopeNode, enabled: boolean, actor?: string): Promise<void> {
    if (!admittedPolicyWrites.has(this.db))
      return withPolicyWrite(this.db, (trx) => new PolicyRepository(trx).setEnabled(node, enabled, actor));
    const existing = await this.#find(node);
    if (!existing || existing.enabled === (enabled ? 1 : 0)) return;
    const fields = JSON.parse(existing.fields) as PolicyDocument;
    const now = nowIso();
    const version = existing.version + 1;
    const result = await this.db.updateTable("policy_assignments")
      .set({ enabled: enabled ? 1 : 0, version, updated_at: now })
      .where("id", "=", existing.id).where("version", "=", existing.version).executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) throw new PolicyWriteConflict();
    await this.#audit(existing.id, version, fields, actor ?? null, now);
  }

  /** Bulk-apply the same fields onto many scope nodes (e.g. tag every 2024 movie). */
  async bulkAssign(nodes: PolicyScopeNode[], fields: PolicyDocument, opts: { actor?: string } = {}): Promise<string[]> {
    if (!admittedPolicyWrites.has(this.db))
      return withPolicyWrite(this.db, (trx) => new PolicyRepository(trx).bulkAssign(nodes, fields, opts));
    const ids: string[] = [];
    for (const node of nodes) ids.push(await this.setFields(node, fields, opts));
    return ids;
  }

  async #find(node: PolicyScopeNode) {
    return this.db.selectFrom("policy_assignments").select(["id", "scope_type", "scope_id", "fields", "conditions", "priority", "version", "enabled"]).where("scope_type", "=", node.scopeType).where("scope_id", node.scopeId === null ? "is" : "=", node.scopeId).executeTakeFirst();
  }

  #toResolved(row: Pick<PolicyAssignmentsTable, "id" | "scope_type" | "scope_id" | "fields" | "conditions" | "priority" | "version" | "enabled">): ResolvedAssignment {
    return { id: row.id, scopeType: row.scope_type, scopeId: row.scope_id, fields: JSON.parse(row.fields) as PolicyDocument, conditions: row.conditions ? (JSON.parse(row.conditions) as PolicyCondition[]) : null, priority: row.priority, version: row.version, enabled: row.enabled === 1 };
  }

  async #audit(assignmentId: string, version: number, fields: PolicyDocument, actor: string | null, at: string): Promise<void> {
    await this.db.insertInto("policy_revisions").values({ id: randomUUID(), assignment_id: assignmentId, version, fields: JSON.stringify(fields), changed_at: at, actor }).execute();
  }

  /** Load the assignments attached to a caller-supplied scope chain (tags may be many). */
  async assignmentsForChain(nodes: PolicyScopeNode[]): Promise<ResolvedAssignment[]> {
    const out: ResolvedAssignment[] = [];
    for (const node of nodes) {
      const row = await this.#find(node);
      if (row) out.push(this.#toResolved(row));
    }
    return out;
  }

  /** Resolve the effective policy for a scope chain (loads + resolves). */
  async resolveForChain(nodes: PolicyScopeNode[], context: Record<string, unknown> = {}): Promise<EffectivePolicy> {
    return resolveEffectivePolicy(await this.assignmentsForChain(nodes), context);
  }

  /**
   * THE canonical read-through every domain uses: build the scope chain from a {@link PolicyDescriptor}
   * and resolve. `context` (year/genres/language/…) drives conditional policies. No consumer implements
   * its own inheritance — they all call this.
   */
  async effectiveFor(descriptor: PolicyDescriptor, context: Record<string, unknown> = {}): Promise<EffectivePolicy> {
    return this.resolveForChain(buildPolicyScopeChain(descriptor), context);
  }

  /**
   * Simulate: resolve as if `overrides` (hypothetical assignments, keyed by scope) were applied on top
   * of the stored chain — WITHOUT persisting. Powers the "what would change?" inspector.
   */
  async simulate(nodes: PolicyScopeNode[], overrides: { node: PolicyScopeNode; fields: PolicyDocument; conditions?: PolicyCondition[]; priority?: number }[], context: Record<string, unknown> = {}): Promise<EffectivePolicy> {
    const stored = await this.assignmentsForChain(nodes);
    const merged = [...stored];
    for (const o of overrides) {
      const idx = merged.findIndex((a) => a.scopeType === o.node.scopeType && a.scopeId === o.node.scopeId);
      const synthetic: ResolvedAssignment = { id: `sim:${o.node.scopeType}:${o.node.scopeId ?? "global"}`, scopeType: o.node.scopeType, scopeId: o.node.scopeId, fields: idx >= 0 ? { ...merged[idx]!.fields, ...o.fields } : o.fields, conditions: o.conditions ?? null, priority: o.priority ?? (idx >= 0 ? merged[idx]!.priority : 0), version: idx >= 0 ? merged[idx]!.version + 1 : 1, enabled: true };
      if (idx >= 0) merged[idx] = synthetic;
      else merged.push(synthetic);
    }
    return resolveEffectivePolicy(merged, context);
  }

  /** Descriptor-based simulation through the same canonical chain as effectiveFor. */
  async simulateFor(descriptor: PolicyDescriptor, overrides: { node: PolicyScopeNode; fields: PolicyDocument; conditions?: PolicyCondition[]; priority?: number }[], context: Record<string, unknown> = {}): Promise<EffectivePolicy> {
    return this.simulate(buildPolicyScopeChain(descriptor), overrides, context);
  }

  // -- templates / presets ---------------------------------------------------

  async createTemplate(input: { name: string; domain?: string | null; fields: PolicyDocument }): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    await this.db.insertInto("policy_templates").values({ id, name: input.name, domain: input.domain ?? null, fields: JSON.stringify(input.fields), created_at: now, updated_at: now }).execute();
    return id;
  }

  async listTemplates(domain?: string) {
    let q = this.db.selectFrom("policy_templates").selectAll();
    if (domain) q = q.where((eb) => eb.or([eb("domain", "=", domain), eb("domain", "is", null)]));
    return q.orderBy("name").execute();
  }

  /** Apply a template's fields onto a scope node (merges like a normal setFields). */
  async applyTemplate(node: PolicyScopeNode, templateId: string, actor?: string): Promise<string> {
    if (!admittedPolicyWrites.has(this.db))
      return withPolicyWrite(this.db, (trx) => new PolicyRepository(trx).applyTemplate(node, templateId, actor));
    const tpl = await this.db.selectFrom("policy_templates").selectAll().where("id", "=", templateId).executeTakeFirst();
    if (!tpl) throw new Error(`policy template ${templateId} not found`);
    return this.setFields(node, JSON.parse(tpl.fields) as PolicyDocument, { ...(actor ? { actor } : {}) });
  }

  async revisions(assignmentId: string) {
    return this.db.selectFrom("policy_revisions").selectAll().where("assignment_id", "=", assignmentId).orderBy("version", "desc").execute();
  }
}

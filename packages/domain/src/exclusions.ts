import { randomUUID } from "node:crypto";
import type {
  AcquisitionExclusionScope,
  AcquisitionExclusionsTable,
  Db,
  DeletionTombstonesTable,
} from "@mediarr/database";
import { nowIso } from "@mediarr/database";

export const ACQUISITION_EXCLUSION_SCOPES = [
  "global",
  "domain",
  "item",
  "representation",
] as const satisfies readonly AcquisitionExclusionScope[];

export type { AcquisitionExclusionScope } from "@mediarr/database";

const REPRESENTATION_SCOPE = "#representation=";
const DOMAIN_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;

export interface AcquisitionExclusionInput {
  scopeType: AcquisitionExclusionScope;
  domain?: string | null;
  resourceRef?: string | null;
  representationSlot?: string | null;
  /** Human-readable label. For global/domain scopes this describes the fence, not a title match. */
  title: string;
  reason: string;
  detail?: string | null;
  createdBy?: string | null;
}

export interface AcquisitionExclusion {
  id: string;
  scopeType: AcquisitionExclusionScope;
  domain: string | null;
  resourceRef: string | null;
  representationSlot: string | null;
  title: string;
  reason: string;
  detail: string | null;
  createdAt: string;
  createdBy: string | null;
  clearedAt: string | null;
  clearedBy: string | null;
}

export type AcquisitionBlockKind = "exclusion" | "tombstone";

export interface AcquisitionBlock {
  id: string;
  kind: AcquisitionBlockKind;
  scopeType: AcquisitionExclusionScope;
  domain: string | null;
  /** Unscoped resource reference; representation slot is kept separately for explanation. */
  resourceRef: string | null;
  representationSlot: string | null;
  identityId: string | null;
  title: string;
  reason: string;
  detail: string | null;
  createdAt: string;
}

export interface AcquisitionMatchInput {
  resourceRef?: string | null;
  domain?: string | null;
  representationSlot?: string | null;
  title?: string | null;
}

/** Split the durable representation suffix used by grabs and deletion tombstones. */
export function splitScopedResourceRef(value: string | null): {
  resourceRef: string | null;
  representationSlot: string | null;
} {
  if (!value) return { resourceRef: null, representationSlot: null };
  const at = value.indexOf(REPRESENTATION_SCOPE);
  if (at < 0) return { resourceRef: value, representationSlot: null };
  const encoded = value.slice(at + REPRESENTATION_SCOPE.length);
  let slot: string;
  try {
    slot = decodeURIComponent(encoded);
  } catch {
    // A malformed historical row remains exact-matchable instead of crashing an acquisition loop.
    slot = encoded;
  }
  return { resourceRef: value.slice(0, at), representationSlot: slot || null };
}

export function scopedResourceRef(resourceRef: string, representationSlot?: string | null): string {
  const split = splitScopedResourceRef(resourceRef);
  const base = split.resourceRef ?? resourceRef;
  const slot = representationSlot ?? split.representationSlot;
  return slot ? `${base}${REPRESENTATION_SCOPE}${encodeURIComponent(slot)}` : base;
}

/** Map the resource-ref vocabulary used by acquisition into the policy/list domain vocabulary. */
export function domainFromResourceRef(resourceRef: string | null): string | null {
  const prefix = resourceRef ? splitScopedResourceRef(resourceRef).resourceRef?.split(":")[0] : null;
  switch (prefix) {
    case "movie":
      return "movie";
    case "episode":
    case "season":
    case "series":
      return "series";
    case "book-work":
    case "book-edition":
    case "work":
      return "book";
    case "audiobook":
    case "audiobook-edition":
      return "audiobook";
    case "comic-issue":
    case "comic-volume":
    case "comic":
      return "comic";
    case "album":
    case "track":
    case "music":
      return "music";
    case "podcast":
    case "podcast-show":
    case "podcast-episode":
      return "podcast";
    case "creator":
    case "creator-media":
      return "creator";
    case "game":
      return "game";
    default:
      return null;
  }
}

function clean(value: string | null | undefined, label: string, max: number): string {
  const result = value?.trim() ?? "";
  if (!result) throw new Error(`${label} is required`);
  if (result.length > max) throw new Error(`${label} exceeds ${max} characters`);
  if (result.includes("\0")) throw new Error(`${label} contains an invalid character`);
  return result;
}

function optionalClean(value: string | null | undefined, label: string, max: number): string | null {
  if (value == null || value.trim() === "") return null;
  return clean(value, label, max);
}

function normalizeRecord(input: AcquisitionExclusionInput): {
  scopeType: AcquisitionExclusionScope;
  domain: string | null;
  resourceRef: string | null;
  title: string;
  reason: string;
  detail: string | null;
} {
  if (!ACQUISITION_EXCLUSION_SCOPES.includes(input.scopeType))
    throw new Error(`unknown exclusion scope "${String(input.scopeType)}"`);
  const title = clean(input.title, "exclusion title", 300);
  const reason = clean(input.reason, "exclusion reason", 500);
  const detail = optionalClean(input.detail, "exclusion detail", 2000);
  const requestedDomain = optionalClean(input.domain, "exclusion domain", 40);
  if (requestedDomain && !DOMAIN_PATTERN.test(requestedDomain))
    throw new Error("exclusion domain must be lowercase letters, numbers or hyphens");
  const suppliedRef = optionalClean(input.resourceRef, "resource reference", 300);
  const split = splitScopedResourceRef(suppliedRef);
  const suppliedSlot = optionalClean(input.representationSlot, "representation slot", 100);
  const derivedDomain = domainFromResourceRef(split.resourceRef);

  if (input.scopeType === "global") {
    if (requestedDomain || suppliedRef || suppliedSlot)
      throw new Error("global exclusions cannot include a domain, resource reference or slot");
    return { scopeType: input.scopeType, domain: null, resourceRef: null, title, reason, detail };
  }
  if (input.scopeType === "domain") {
    if (!requestedDomain) throw new Error("domain exclusions require a domain");
    if (suppliedRef || suppliedSlot)
      throw new Error("domain exclusions cannot include a resource reference or slot");
    return {
      scopeType: input.scopeType,
      domain: requestedDomain,
      resourceRef: null,
      title,
      reason,
      detail,
    };
  }
  if (!suppliedRef) throw new Error(`${input.scopeType} exclusions require a resource reference`);
  if (requestedDomain && derivedDomain && requestedDomain !== derivedDomain)
    throw new Error("exclusion domain does not match the resource reference");
  const domain = requestedDomain ?? derivedDomain;
  if (!domain) throw new Error("item exclusions require a recognizable resource domain");
  if (input.scopeType === "item" && suppliedSlot)
    throw new Error("item exclusions cannot include a representation slot; use representation scope");
  if (input.scopeType === "representation" && !suppliedSlot && !split.representationSlot)
    throw new Error("representation exclusions require a representation slot");
  const resourceRef =
    input.scopeType === "representation"
      ? scopedResourceRef(split.resourceRef!, suppliedSlot ?? split.representationSlot)
      : split.resourceRef!;
  return { scopeType: input.scopeType, domain, resourceRef, title, reason, detail };
}

export function acquisitionExclusionFromRow(row: AcquisitionExclusionsTable): AcquisitionExclusion {
  const scoped = splitScopedResourceRef(row.resource_ref);
  return {
    id: row.id,
    scopeType: row.scope_type,
    domain: row.domain,
    resourceRef: scoped.resourceRef,
    representationSlot: scoped.representationSlot,
    title: row.title,
    reason: row.reason,
    detail: row.detail,
    createdAt: row.created_at,
    createdBy: row.created_by,
    clearedAt: row.cleared_at,
    clearedBy: row.cleared_by,
  };
}

function blockFromExclusion(row: AcquisitionExclusionsTable): AcquisitionBlock {
  const view = acquisitionExclusionFromRow(row);
  return {
    id: view.id,
    kind: "exclusion",
    scopeType: view.scopeType,
    domain: view.domain,
    resourceRef: view.resourceRef,
    representationSlot: view.representationSlot,
    identityId: null,
    title: view.title,
    reason: view.reason,
    detail: view.detail,
    createdAt: view.createdAt,
  };
}

function blockFromTombstone(row: DeletionTombstonesTable): AcquisitionBlock {
  const scoped = splitScopedResourceRef(row.resource_ref);
  return {
    id: row.id,
    kind: "tombstone",
    scopeType: scoped.representationSlot ? "representation" : "item",
    domain: domainFromResourceRef(scoped.resourceRef),
    resourceRef: scoped.resourceRef,
    representationSlot: scoped.representationSlot,
    identityId: row.identity_id,
    title: row.title,
    reason: row.reason,
    detail: row.detail,
    createdAt: row.created_at,
  };
}

const specificity: Record<AcquisitionExclusionScope, number> = {
  global: 1,
  domain: 2,
  item: 3,
  representation: 4,
};

/** Pure, snapshot-based matching so Wanted and list preview do not issue one query per item. */
export class AcquisitionBlockMatcher {
  constructor(readonly blocks: readonly AcquisitionBlock[]) {}

  match(input: AcquisitionMatchInput): AcquisitionBlock | null {
    const supplied = splitScopedResourceRef(input.resourceRef ?? null);
    const actualResourceRef = supplied.resourceRef;
    const actualSlot = input.representationSlot ?? supplied.representationSlot;
    const actualScoped = actualResourceRef
      ? scopedResourceRef(actualResourceRef, actualSlot)
      : null;
    const actualDomain = input.domain ?? domainFromResourceRef(actualResourceRef);
    const identityId = actualResourceRef?.split(":").slice(1).join(":") ?? null;
    const matches = this.blocks.filter((block) => {
      if (block.kind === "exclusion" && block.scopeType === "global") return true;
      if (block.scopeType === "domain") return block.domain !== null && block.domain === actualDomain;
      if (block.scopeType === "representation")
        return block.resourceRef !== null && actualScoped === scopedResourceRef(block.resourceRef, block.representationSlot);
      if (block.resourceRef !== null && block.resourceRef === actualResourceRef) return true;
      // Identity-backed tombstones created before a resource reference was known still protect the
      // canonical identity. UUID identity ids are globally unique, so the prefix is unambiguous.
      return block.kind === "tombstone" && block.identityId !== null && block.identityId === identityId;
    });
    matches.sort(
      (a, b) => specificity[b.scopeType] - specificity[a.scopeType] || b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)
    );
    return matches[0] ?? null;
  }
}

/** Durable acquisition exclusions plus the deliberate-deletion fences they must respect. */
export class AcquisitionExclusionRepository {
  constructor(private readonly db: Db) {}

  async record(input: AcquisitionExclusionInput): Promise<AcquisitionExclusion> {
    const normalized = normalizeRecord(input);
    // Restrict duplicate detection to this resource, also for large library migrations.
    const active = await this.db
      .selectFrom("acquisition_exclusions")
      .selectAll()
      .where("cleared_at", "is", null)
      .where("resource_ref", normalized.resourceRef === null ? "is" : "=", normalized.resourceRef)
      .where("scope_type", "=", normalized.scopeType)
      .execute();
    const duplicate = active.find(
      (row) =>
        row.scope_type === normalized.scopeType &&
        row.domain === normalized.domain &&
        row.resource_ref === normalized.resourceRef &&
        row.title === normalized.title &&
        row.reason === normalized.reason
    );
    if (duplicate) return acquisitionExclusionFromRow(duplicate);
    const row: AcquisitionExclusionsTable = {
      id: randomUUID(),
      scope_type: normalized.scopeType,
      domain: normalized.domain,
      resource_ref: normalized.resourceRef,
      title: normalized.title,
      reason: normalized.reason,
      detail: normalized.detail,
      created_at: nowIso(),
      created_by: input.createdBy ?? null,
      cleared_at: null,
      cleared_by: null,
    };
    await this.db.insertInto("acquisition_exclusions").values(row).execute();
    return acquisitionExclusionFromRow(row);
  }

  async list(options: { includeCleared?: boolean; domain?: string | null; limit?: number } = {}) {
    let query = this.db.selectFrom("acquisition_exclusions").selectAll();
    if (!options.includeCleared) query = query.where("cleared_at", "is", null);
    if (options.domain) {
      query = query.where((eb) =>
        eb.or([eb("domain", "=", options.domain!), eb("scope_type", "=", "global")])
      );
    }
    const rows = await query
      .orderBy("created_at", "desc")
      .limit(Math.max(1, Math.min(500, options.limit ?? 200)))
      .execute();
    return rows.map(acquisitionExclusionFromRow);
  }

  async clear(id: string, clearedBy: string | null = null): Promise<boolean> {
    const result = await this.db
      .updateTable("acquisition_exclusions")
      .set({ cleared_at: nowIso(), cleared_by: clearedBy })
      .where("id", "=", id)
      .where("cleared_at", "is", null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0) > 0;
  }

  async get(id: string): Promise<AcquisitionExclusion | null> {
    const row = await this.db
      .selectFrom("acquisition_exclusions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    return row ? acquisitionExclusionFromRow(row) : null;
  }

  async matcher(options: { includeTombstones?: boolean } = {}): Promise<AcquisitionBlockMatcher> {
    const exclusions = await this.db
      .selectFrom("acquisition_exclusions")
      .selectAll()
      .where("cleared_at", "is", null)
      .execute();
    const tombstones = options.includeTombstones === false
      ? []
      : await this.db
          .selectFrom("deletion_tombstones")
          .selectAll()
          .where("cleared_at", "is", null)
          .where("blocks_reacquire", "=", 1)
          .execute();
    return new AcquisitionBlockMatcher([
      ...exclusions.map(blockFromExclusion),
      ...tombstones.map(blockFromTombstone),
    ]);
  }

  async find(input: AcquisitionMatchInput): Promise<AcquisitionBlock | null> {
    return (await this.matcher()).match(input);
  }
}
